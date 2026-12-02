// The Desktop-owned, versioned Vibe ACP runtime.
//
// Vibe is a Python package installed by `uv tool`, so its global layout is a
// venv whose `bin/python` symlinks out to a shared interpreter and whose
// `lib64` symlinks to `lib`. That layout is fine for a global tool and wrong for
// a Desktop runtime: a symlink out of the tree is an escaped dependency, and a
// hardlink into a vendor-managed tree is not an independent copy.
//
// The private closure is therefore a self-contained copy under
// `acp-agents/vibe-acp/<version>/<platform>/<digest>`: the interpreter lives inside the tree, every
// entry is owner-only and single-linked, and a manifest records the exact
// closure digest. Verification fails closed - a missing, tampered or unpinned
// closure is a refusal, never a fallback to `PATH` or to the global launcher.
//
// A platform without a reviewed artifact remains unpinned and cannot run.
// Publishing a digest that was not measured from reviewed bytes would make
// every later check meaningless.

import fs from 'node:fs/promises';
import { constants as FS_CONSTANTS } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { VIBE_ACP_INSTALL_ROOT } from './host-vibe-catalog.mjs';
import { VIBE_PLATFORM_POLICY, verifyVibeNativePlatform } from './host-vibe-platform.mjs';

// Retained legacy closures have their own version and digest. Updating the
// system CLI's tested version must not rename an existing retained closure.
export const VIBE_PRIVATE_CLI_VERSION = '3.1.1';
export const VIBE_PRIVATE_CLI_PACKAGE = 'mistral-vibe';
// Each target needs its own reviewed closure and platform evidence. The AMD64
// entry identifies the reviewed 3.0.4 candidate; ARM64 remains unpinned.
export const VIBE_PRIVATE_CLI_PINS = Object.freeze({ schema: 1, platforms: Object.freeze({
  'linux-amd64': Object.freeze({ policy: VIBE_PLATFORM_POLICY,
    sha256: '07cf72a15952936dd48e823f4b90f8eca6669ebb3c3c00a9776454ca26e1d13b' }),
  'linux-arm64': null,
}) });

export function vibePlatformKey({ platform = process.platform, arch = process.arch } = {}) {
  const architecture = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null;
  if (platform !== 'linux' || !architecture) throw Error('VIBE_PLATFORM_UNSUPPORTED');
  return `linux-${architecture}`;
}

export function validateVibePlatformPin(entry) {
  if (entry === null) return null;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      Object.keys(entry).sort().join(',') !== 'policy,sha256' || entry.policy !== VIBE_PLATFORM_POLICY ||
      !/^[a-f0-9]{64}$/u.test(entry.sha256 ?? '')) throw Error('VIBE_PLATFORM_PIN_INVALID');
  return entry.sha256;
}

export function vibePublishedPin(platform = {}) {
  return validateVibePlatformPin(VIBE_PRIVATE_CLI_PINS.platforms[vibePlatformKey(platform)]);
}

export const VIBE_RUNTIME_MANIFEST = 'vibe-runtime.json';
export const VIBE_TREE_DIGEST_ALGORITHM = 'sha256-framed-v2';
const MANIFEST_SCHEMA = 2;
const MAX_MANIFEST_BYTES = 64 * 1024;
const GROUP_OTHER = 0o022;
const MAX_TREE_ENTRIES = 200_000;
const MAX_TREE_BYTES = 1024n * 1024n * 1024n;
const MAX_TREE_PATH_BYTES = 4096;
const MAX_TREE_DEPTH = 128;
const MAX_NATIVE_FILES = 4096;
const MAX_RELOCATABLE_PYTHON_SCRIPTS = 64;

// A namespace without a digest is for discovery only, not an executable root.
// Production verification obtains the digest from the published platform map;
// this path helper does not turn a caller's digest into an admission or pin.
export function retainedVibeRoot(home = os.homedir(), { digest, platform, arch } = {}) {
  const root = path.join(home, VIBE_ACP_INSTALL_ROOT, VIBE_PRIVATE_CLI_VERSION,
    vibePlatformKey({ platform, arch }));
  if (digest === undefined) return root;
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) throw Error('VIBE_RETAINED_CLI_UNPINNED');
  return path.join(root, digest);
}

// An unreviewed comparison artifact never occupies the production store.
// The digest is required for an individual candidate; without one this returns
// only the platform namespace and is never used for verification or staging.
export function vibeCandidateRoot(home = os.homedir(), { digest, platform, arch } = {}) {
  const root = path.join(home, '.cache/codex-desktop-dev/vibe-acp-candidates-v2',
    VIBE_PRIVATE_CLI_VERSION, vibePlatformKey({ platform, arch }));
  if (digest === undefined) return root;
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) throw Error('VIBE_RETAINED_CLI_UNPINNED');
  return path.join(root, digest);
}

export function vibeInstallPaths(home = os.homedir()) {
  const pin = vibePublishedPin();
  const root = retainedVibeRoot(home, { digest: pin ?? undefined });
  return { root, manifest: pin ? path.join(root, VIBE_RUNTIME_MANIFEST) : null,
    cli: pin ? path.join(root, VIBE_RUNTIME_ENTRY) : null,
    interpreter: pin ? path.join(root, VIBE_RUNTIME_INTERPRETER) : null };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function relativeInside(root, relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) return null;
  const resolved = path.resolve(root, relative);
  return resolved.startsWith(root + path.sep) ? resolved : null;
}

// Version 2 is a domain-separated, length-framed digest. Directory and file
// permission bits are included; symlinks include their mode and target bytes.
// The manifest is excluded because it declares the digest of the other bytes.
export async function vibeTreeDigest(root, { nativePlatform = null, nativeInventory = null } = {}) {
  if (await fs.realpath(root) !== root) throw Error('VIBE_RETAINED_CLI_IDENTITY_INVALID');
  const expectedMachine = nativePlatform === 'linux-amd64' ? 62 : nativePlatform === 'linux-arm64' ? 183 : null;
  if (nativePlatform !== null && expectedMachine === null) throw Error('VIBE_PLATFORM_UNSUPPORTED');
  if (nativeInventory !== null && (!Array.isArray(nativeInventory) || nativePlatform === null)) {
    throw Error('VIBE_NATIVE_INVENTORY_INVALID');
  }
  const nativeFiles = [], nativeLinks = [], elfPaths = new Set();
  let interpreterReal = null, interpreterRelative = null, interpreterSeen = false;
  if (nativePlatform !== null) {
    try { interpreterReal = await fs.realpath(path.join(root, VIBE_RUNTIME_INTERPRETER)); }
    catch { throw Error('VIBE_ELF_INTERPRETER_INVALID'); }
    if (!interpreterReal.startsWith(root + path.sep)) throw Error('VIBE_RETAINED_CLI_ESCAPED_DEPENDENCY');
    interpreterRelative = path.relative(root, interpreterReal).split(path.sep).join('/');
  }
  const hash = createHash('sha256');
  hash.update(Buffer.from('codex-desktop/vibe-tree/v2\0', 'utf8'));
  let entryCount = 0;
  let totalBytes = 0n;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const owner = BigInt(process.getuid());
  const same = (left, right) => ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'size', 'mtimeNs', 'ctimeNs']
    .every(key => left[key] === right[key]);
  const requirePrivate = info => {
    if (info.uid !== owner || (!info.isSymbolicLink() && (info.mode & 0o022n) !== 0n)) {
      throw Error('VIBE_RETAINED_CLI_IDENTITY_INVALID');
    }
    if (info.isFile() && info.nlink !== 1n) throw Error('VIBE_RETAINED_CLI_SHARED_DEPENDENCY');
  };
  const frame = (kind, relative, mode, length) => {
    const name = Buffer.from(relative, 'utf8');
    if (name.length > MAX_TREE_PATH_BYTES || length < 0n || length > 0xffffffffffffffffn) {
      throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
    }
    const nameLength = Buffer.allocUnsafe(8);
    const modeBytes = Buffer.allocUnsafe(4);
    const contentLength = Buffer.allocUnsafe(8);
    nameLength.writeBigUInt64BE(BigInt(name.length));
    modeBytes.writeUInt32BE(Number(mode & 0o7777n));
    contentLength.writeBigUInt64BE(length);
    hash.update(kind).update(nameLength).update(name).update(modeBytes).update(contentLength);
  };
  const infoAt = async file => {
    try { return await fs.lstat(file, { bigint: true }); }
    catch { throw Error('VIBE_RETAINED_CLI_CHANGED'); }
  };
  const rootInfo = await infoAt(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw Error('VIBE_RETAINED_CLI_IDENTITY_INVALID');
  requirePrivate(rootInfo);
  const openDirectory = async (directory, expected) => {
    let handle;
    try { handle = await fs.open(directory, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_DIRECTORY | FS_CONSTANTS.O_NOFOLLOW); }
    catch { throw Error('VIBE_RETAINED_CLI_CHANGED'); }
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isDirectory() || !same(expected, opened)) throw Error('VIBE_RETAINED_CLI_CHANGED');
      return { handle, opened };
    } catch (error) { await handle.close(); throw error; }
  };
  const visit = async (handle, relative, directoryInfo, depth) => {
    // /proc/self/fd resolves relative names from the opened directory inode,
    // even if an ancestor path is renamed or replaced during traversal.
    const directory = `/proc/self/fd/${handle.fd}`;
    if (!same(directoryInfo, await handle.stat({ bigint: true }))) throw Error('VIBE_RETAINED_CLI_CHANGED');
    const entries = [];
    const reader = await fs.opendir(directory, { encoding: 'buffer' });
    try {
      while (true) {
        const entry = await reader.read();
        if (entry === null) break;
        const name = entry.name.toString('utf8');
        if (!Buffer.from(name, 'utf8').equals(entry.name)) throw Error('VIBE_RETAINED_CLI_UNSUPPORTED_PATH');
        const next = relative ? `${relative}/${name}` : name;
        if (next === VIBE_RUNTIME_MANIFEST) continue;
        if (++entryCount > MAX_TREE_ENTRIES || Buffer.byteLength(next, 'utf8') > MAX_TREE_PATH_BYTES) {
          throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
        }
        entries.push({ name, next, raw: entry.name });
      }
    } finally { await reader.close(); }
    entries.sort((a, b) => Buffer.compare(a.raw, b.raw));
    for (const { name, next } of entries) {
      const file = path.join(directory, name);
      const info = await infoAt(file);
      requirePrivate(info);
      if (info.isDirectory()) {
        if (depth >= MAX_TREE_DEPTH) throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
        const child = await openDirectory(file, info);
        try {
          frame('D', next, child.opened.mode, 0n);
          await visit(child.handle, next, child.opened, depth + 1);
          if (!same(child.opened, await infoAt(file))) throw Error('VIBE_RETAINED_CLI_CHANGED');
        } finally { await child.handle.close(); }
      } else if (info.isFile()) {
        totalBytes += info.size;
        if (totalBytes > MAX_TREE_BYTES) throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
        let handle;
        try { handle = await fs.open(file, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW | FS_CONSTANTS.O_NONBLOCK); }
        catch { throw Error('VIBE_RETAINED_CLI_CHANGED'); }
        try {
          const opened = await handle.stat({ bigint: true });
          if (!opened.isFile() || !same(info, opened)) throw Error('VIBE_RETAINED_CLI_CHANGED');
          frame('F', next, opened.mode, opened.size);
          let read = 0n;
          const header = nativePlatform === null ? null : Buffer.alloc(64);
          const fileHash = nativePlatform === null ? null : createHash('sha256');
          let headerBytes = 0;
          while (true) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            read += BigInt(bytesRead);
            if (read > opened.size) throw Error('VIBE_RETAINED_CLI_CHANGED');
            hash.update(buffer.subarray(0, bytesRead));
            if (fileHash) {
              fileHash.update(buffer.subarray(0, bytesRead));
              const copy = Math.min(bytesRead, header.length - headerBytes);
              if (copy > 0) { buffer.copy(header, headerBytes, 0, copy); headerBytes += copy; }
            }
          }
          if (read !== opened.size || !same(opened, await handle.stat({ bigint: true })) ||
              !same(opened, await infoAt(file))) throw Error('VIBE_RETAINED_CLI_CHANGED');
          if (fileHash) {
            const elf = headerBytes >= 4 && header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
            if (next === interpreterRelative) interpreterSeen = true;
            if (!elf && (next === interpreterRelative || /\.so(?:\.\d+)*$/u.test(next))) {
              throw Error('VIBE_ELF_HEADER_INVALID');
            }
            if (elf) {
              if (headerBytes < 64 || header[4] !== 2 || header[5] !== 1 || header[6] !== 1 ||
                  ![0, 3].includes(header[7]) || ![2, 3].includes(header.readUInt16LE(16)) ||
                  header.readUInt32LE(20) !== 1 || header.readUInt16LE(52) !== 64) throw Error('VIBE_ELF_HEADER_INVALID');
              if (header.readUInt16LE(18) !== expectedMachine) throw Error('VIBE_ELF_ARCH_MISMATCH');
              if (nativeFiles.length >= MAX_NATIVE_FILES) throw Error('VIBE_NATIVE_INVENTORY_LIMIT');
              elfPaths.add(next);
              nativeFiles.push(Object.freeze({ path: next, sha256: fileHash.digest('hex'), machine: expectedMachine }));
            }
          }
        } finally { await handle.close(); }
      } else if (info.isSymbolicLink()) {
        const target = await fs.readlink(file, { encoding: 'buffer' });
        if (!Buffer.from(target.toString('utf8'), 'utf8').equals(target)) {
          throw Error('VIBE_RETAINED_CLI_UNSUPPORTED_PATH');
        }
        const targetName = target.toString('utf8');
        // Do not normalize `..` before /proc resolves the directory descriptor.
        const targetPath = path.isAbsolute(targetName) ? targetName : `${directory}/${targetName}`;
        const resolved = await fs.realpath(targetPath);
        if (!resolved.startsWith(root + path.sep)) throw Error('VIBE_RETAINED_CLI_ESCAPED_DEPENDENCY');
        if (nativePlatform !== null && /\.so(?:\.\d+)*$/u.test(next)) {
          if (nativeLinks.length >= MAX_NATIVE_FILES) throw Error('VIBE_NATIVE_INVENTORY_LIMIT');
          nativeLinks.push(path.relative(root, resolved).split(path.sep).join('/'));
        }
        if (!same(info, await infoAt(file))) throw Error('VIBE_RETAINED_CLI_CHANGED');
        frame('L', next, info.mode, BigInt(target.length));
        hash.update(target);
      } else {
        throw Error('VIBE_RETAINED_CLI_UNSUPPORTED_ENTRY');
      }
    }
    if (!same(directoryInfo, await handle.stat({ bigint: true }))) throw Error('VIBE_RETAINED_CLI_CHANGED');
  };
  const openedRoot = await openDirectory(root, rootInfo);
  try {
    frame('D', '', openedRoot.opened.mode, 0n);
    await visit(openedRoot.handle, '', openedRoot.opened, 0);
    if (!same(openedRoot.opened, await infoAt(root))) throw Error('VIBE_RETAINED_CLI_CHANGED');
    if (nativePlatform !== null && (!interpreterSeen || !elfPaths.has(interpreterRelative) ||
        await fs.realpath(path.join(root, VIBE_RUNTIME_INTERPRETER)) !== interpreterReal)) {
      throw Error('VIBE_ELF_INTERPRETER_INVALID');
    }
    if (nativePlatform !== null && nativeLinks.some(target => !elfPaths.has(target))) throw Error('VIBE_ELF_NATIVE_LINK_INVALID');
    if (nativeInventory !== null) nativeInventory.push(...nativeFiles);
    return hash.digest('hex');
  } finally { await openedRoot.handle.close(); }
}

// Every entry must be owned by this user, unwritable by group/other, and either a
// plain single-linked file or a symlink that stays inside the tree. A symlink's
// own mode is meaningless on Linux (lstat reports 0o777), so it is judged only by
// where it points.
async function validateTree(root) {
  const uid = process.getuid();
  const visit = async (relative) => {
    const directory = path.join(root, relative);
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      const next = relative ? path.join(relative, item.name) : item.name;
      const child = path.join(root, next);
      const info = await fs.lstat(child);
      if (info.uid !== uid) throw Error('VIBE_RETAINED_CLI_IDENTITY_INVALID');
      if (info.isSymbolicLink()) {
        const target = await fs.realpath(child);
        if (!target.startsWith(root + path.sep)) throw Error('VIBE_RETAINED_CLI_ESCAPED_DEPENDENCY');
        continue;
      }
      if (info.mode & GROUP_OTHER) throw Error('VIBE_RETAINED_CLI_IDENTITY_INVALID');
      if (info.isDirectory()) { await visit(next); continue; }
      if (!info.isFile()) throw Error('VIBE_RETAINED_CLI_UNSUPPORTED_ENTRY');
      if (info.nlink !== 1) throw Error('VIBE_RETAINED_CLI_SHARED_DEPENDENCY');
    }
  };
  await visit('');
}

async function readBoundedManifest(file, invalidCode, missingCode = null) {
  let handle;
  try {
    // A nonblocking open also prevents a substituted FIFO from hanging verification.
    handle = await fs.open(file, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW | FS_CONSTANTS.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || before.nlink !== 1n ||
        (before.mode & 0o022n) !== 0n || before.size > BigInt(MAX_MANIFEST_BYTES)) throw Error(invalidCode);
    const bytes = Buffer.allocUnsafe(MAX_MANIFEST_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, null);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    const visible = await fs.lstat(file, { bigint: true });
    const same = (a, b) => ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'size', 'mtimeNs', 'ctimeNs']
      .every(key => a[key] === b[key]);
    if (offset > MAX_MANIFEST_BYTES || BigInt(offset) !== before.size ||
        !same(before, after) || !same(before, visible)) throw Error(invalidCode);
    const contents = bytes.subarray(0, offset);
    const text = contents.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(contents)) throw Error(invalidCode);
    return JSON.parse(text);
  } catch (error) {
    if (!handle && error.code === 'ENOENT' && missingCode) throw Error(missingCode);
    throw Error(invalidCode);
  } finally { if (handle) await handle.close(); }
}

async function readManifest(manifestPath) {
  const manifest = await readBoundedManifest(manifestPath, 'VIBE_RETAINED_CLI_MANIFEST_INVALID',
    'VIBE_RETAINED_CLI_MISSING');
  if (isObject(manifest) && manifest.schema === 1) throw Error('VIBE_RETAINED_CLI_LEGACY_DIGEST_HELD');
  if (!isObject(manifest) || manifest.schema !== MANIFEST_SCHEMA ||
      manifest.package !== VIBE_PRIVATE_CLI_PACKAGE ||
      typeof manifest.version !== 'string' || !manifest.version ||
      typeof manifest.entry !== 'string' || typeof manifest.interpreter !== 'string' ||
      !isObject(manifest.closure) || !/^[a-f0-9]{64}$/.test(manifest.closure.sha256 ?? '')) {
    throw Error('VIBE_RETAINED_CLI_MANIFEST_INVALID');
  }
  if (manifest.closure.algorithm !== VIBE_TREE_DIGEST_ALGORITHM) {
    throw Error('VIBE_RETAINED_CLI_DIGEST_ALGORITHM_UNSUPPORTED');
  }
  return manifest;
}

// Shared byte inspection. It does not establish a published pin or admission.
async function verifyWithPin({ home = os.homedir(), pin, verifyPlatform = false,
  root = retainedVibeRoot(home, { digest: pin ?? undefined }) } = {}) {
  let info;
  try { info = await fs.lstat(root); }
  catch (error) { if (error.code === 'ENOENT') throw Error('VIBE_RETAINED_CLI_MISSING'); throw error; }
  // Absence is reported before the pin: "nothing staged" is a different owner
  // action from "staged but unpublished", and only one of them needs a digest.
  if (typeof pin !== 'string' || !/^[a-f0-9]{64}$/.test(pin)) throw Error('VIBE_RETAINED_CLI_UNPINNED');
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      info.mode & GROUP_OTHER || await fs.realpath(root) !== root) {
    throw Error('VIBE_RETAINED_CLI_IDENTITY_INVALID');
  }
  const result = await verifyTreeAt(root, pin);
  if (verifyPlatform) await verifyVibeNativePlatform(result);
  return result;
}

// Production verification only accepts the reviewed pin for this actual host.
// A comparison digest supplied by a caller is never a published identity.
export async function verifyRetainedVibe(options = {}) {
  if (Object.hasOwn(options, 'expected')) throw Error('VIBE_CALLER_PIN_FORBIDDEN');
  return verifyWithPin({ home: options.home, pin: vibePublishedPin(), verifyPlatform: true });
}

// Explicitly unadmitted candidate inspection for offline review and fixtures.
// Its comparison digest is not a pin and its result must not enable a route.
export async function verifyVibeCandidate({ home = os.homedir(), expected } = {}) {
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/u.test(expected)) throw Error('VIBE_RETAINED_CLI_UNPINNED');
  const result = await verifyWithPin({ home, pin: expected, root: vibeCandidateRoot(home, { digest: expected }) });
  return { ...result, candidateOnly: true };
}

// Verify any closure root against an expected digest. Shared by the live check
// and by the pre-promotion check, so a staged tree is validated by exactly the
// rules that will later accept it.
// The exact entry and interpreter this route ships. They are constants, not
// manifest fields: the manifest is excluded from the tree digest, so a manifest
// that could choose them would let the same pinned closure return a different
// executable.
export const VIBE_RUNTIME_ENTRY = 'bin/vibe-acp';
export const VIBE_RUNTIME_INTERPRETER = 'runtime/bin/python3';
export const VIBE_INTERPRETER_MANIFEST = 'libexec/vibe-interpreter.json';
// Every host-specific path in a copied text file is replaced with this
// inert marker, so the digest does not depend on where the source lived.
export const VIBE_CLOSURE_ROOT_PLACEHOLDER = '__VIBE_CLOSURE_ROOT__';
// A shared system prefix is not an interpreter installation to copy.
const SYSTEM_PREFIXES = new Set(['/', '/usr', '/usr/local', '/opt', '/bin', '/lib']);

async function verifyInterpreterManifest(root) {
  const invalid = () => { throw Error('VIBE_RETAINED_CLI_INTERPRETER_MANIFEST_INVALID'); };
  let descriptor, bootstrap, entries, executableInfo, entryReal, executableReal;
  try {
    descriptor = await readBoundedManifest(path.join(root, VIBE_INTERPRETER_MANIFEST),
      'VIBE_RETAINED_CLI_INTERPRETER_MANIFEST_INVALID');
    bootstrap = await fs.lstat(path.join(root, 'libexec/vibe-bootstrap.py'));
  } catch { invalid(); }
  if (!isObject(descriptor) || Object.keys(descriptor).sort().join(',') !== 'entry,executable,helpers,schema' ||
      descriptor.schema !== 1 || descriptor.entry !== VIBE_RUNTIME_INTERPRETER ||
      typeof descriptor.executable !== 'string' ||
      !/^runtime\/bin\/python(?:3(?:\.\d+)?)?$/u.test(descriptor.executable) ||
      !Array.isArray(descriptor.helpers) || descriptor.helpers.length !== 0 ||
      !bootstrap.isFile() || bootstrap.isSymbolicLink() || bootstrap.size === 0) invalid();
  try {
    entries = await fs.readdir(path.join(root, 'runtime/bin'));
    executableInfo = await fs.lstat(path.join(root, descriptor.executable));
    entryReal = await fs.realpath(path.join(root, descriptor.entry));
    executableReal = await fs.realpath(path.join(root, descriptor.executable));
  } catch { invalid(); }
  const expected = new Set([path.basename(descriptor.entry), path.basename(descriptor.executable)]);
  if (entries.length !== expected.size || entries.some(name => !expected.has(name)) ||
      !executableInfo.isFile() || executableInfo.isSymbolicLink() || !(executableInfo.mode & 0o111) ||
      entryReal !== executableReal || !entryReal.startsWith(root + path.sep)) invalid();
}

async function verifyTreeAt(root, pin) {
  const manifest = await readManifest(path.join(root, VIBE_RUNTIME_MANIFEST));
  if (manifest.version !== VIBE_PRIVATE_CLI_VERSION) throw Error('VIBE_RETAINED_CLI_VERSION_MISMATCH');
  if (manifest.entry !== VIBE_RUNTIME_ENTRY || manifest.interpreter !== VIBE_RUNTIME_INTERPRETER) {
    throw Error('VIBE_RETAINED_CLI_MANIFEST_INVALID');
  }
  const entry = relativeInside(root, VIBE_RUNTIME_ENTRY);
  const interpreter = relativeInside(root, VIBE_RUNTIME_INTERPRETER);
  if (!entry || !interpreter) throw Error('VIBE_RETAINED_CLI_MANIFEST_INVALID');
  // Finding 4: apply the same root identity and permission checks before
  // promotion that the live verifier applies after it.
  const rootInfo = await fs.lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || rootInfo.uid !== process.getuid() ||
      rootInfo.mode & GROUP_OTHER || await fs.realpath(root) !== root) {
    throw Error('VIBE_RETAINED_CLI_IDENTITY_INVALID');
  }
  await validateTree(root);
  await verifyInterpreterManifest(root);
  // Entry validity is checked before hashing so a tree whose wrapper lost its
  // execute bit reports the specific defect rather than a digest mismatch.
  for (const [file, label] of [[entry, 'VIBE_RETAINED_CLI_ENTRY_INVALID'], [interpreter, 'VIBE_RETAINED_CLI_INTERPRETER_INVALID']]) {
    // A venv interpreter is normally a symlink; the tree walk already proved it
    // stays inside, so follow it and check the file it lands on.
    const stat = await fs.stat(file);
    if (!stat.isFile() || !(stat.mode & 0o111)) throw Error(label);
    if (!(await fs.realpath(file)).startsWith(root + path.sep)) throw Error(label);
  }
  const nativeFiles = [];
  const nativeArchitecture = vibePlatformKey();
  const digest = await vibeTreeDigest(root, { nativePlatform: nativeArchitecture, nativeInventory: nativeFiles });
  if (digest !== manifest.closure.sha256) throw Error('VIBE_RETAINED_CLI_DIGEST_MISMATCH');
  if (digest !== pin) throw Error('VIBE_RETAINED_CLI_PIN_MISMATCH');
  return { version: manifest.version, sha256: digest, cli: entry, interpreter, root,
    nativeArchitecture, nativeFiles: Object.freeze(nativeFiles) };
}

// Build a self-contained source tree from an installed `uv tool` closure.
//
// Three properties matter, and the first version got all three wrong:
//
//   * **Relocatable.** Nothing inside the tree may name the scratch directory
//     it was built in. The launcher is a shell wrapper that resolves its own
//     location, and the venv configuration is relative, so two builds in
//     different scratch roots produce identical bytes and a promoted tree does
//     not point at a deleted directory.
//   * **Complete.** A `uv tool` venv links its interpreter but not the standard
//     library, which lives beside it. Copying the binary alone yields a Python
//     that cannot start. The whole interpreter installation is copied.
//   * **Provenanced.** The source tree is untrusted until a pin exists, so it
//     may not choose what gets read from outside. The interpreter root must
//     have a real CPython topology, and only files under it are copied.
async function assertLegacySourceVersion(toolRoot) {
  const libRoot = path.join(toolRoot, 'lib');
  const libraries = await fs.readdir(libRoot, { withFileTypes: true }).catch(() => []);
  const versions = new Set();
  let containsVibe = false;
  for (const library of libraries.filter(entry => entry.isDirectory() && /^python3\.\d+$/u.test(entry.name))) {
    for (const kind of ['site-packages', 'dist-packages']) {
      const site = path.join(libRoot, library.name, kind);
      const entries = await fs.readdir(site, { withFileTypes: true }).catch(() => []);
      containsVibe ||= entries.some(item => item.name === 'vibe');
      for (const entry of entries.filter(item => item.isDirectory() && /^mistral[_-]vibe-.+\.dist-info$/iu.test(item.name))) {
        const metadata = path.join(site, entry.name, 'METADATA');
        const info = await fs.lstat(metadata).catch(() => null);
        if (!info?.isFile() || info.isSymbolicLink() || info.size > 256 * 1024)
          throw Error('VIBE_CLOSURE_SOURCE_VERSION_INVALID');
        const text = await fs.readFile(metadata, 'utf8');
        const version = /^Version:\s*([^\s]+)\s*$/mu.exec(text)?.[1];
        if (!version) throw Error('VIBE_CLOSURE_SOURCE_VERSION_INVALID');
        versions.add(version);
      }
    }
  }
  // Synthetic closure tests may contain no Vibe package. Real source must
  // identify its version before the builder can label it as a legacy closure.
  if (containsVibe && versions.size === 0) throw Error('VIBE_CLOSURE_SOURCE_VERSION_INVALID');
  if ([...versions].some(version => version !== VIBE_PRIVATE_CLI_VERSION))
    throw Error('VIBE_CLOSURE_SOURCE_VERSION_MISMATCH');
}

export async function buildVibeClosureSource({ toolRoot, outputDir, maxCopiedBytes = 1024 * 1024 * 1024 } = {}) {
  if (typeof toolRoot !== 'string' || !path.isAbsolute(toolRoot)) throw Error('VIBE_CLOSURE_SOURCE_INVALID');
  if (typeof outputDir !== 'string' || !path.isAbsolute(outputDir)) throw Error('VIBE_CLOSURE_OUTPUT_INVALID');
  if (await fs.realpath(toolRoot) !== toolRoot) throw Error('VIBE_CLOSURE_SOURCE_INVALID');
  try { await fs.lstat(outputDir); throw Error('VIBE_CLOSURE_OUTPUT_EXISTS'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const reserved of ['runtime', VIBE_RUNTIME_MANIFEST]) {
    try { await fs.lstat(path.join(toolRoot, reserved)); throw Error('VIBE_CLOSURE_RESERVED_PATH'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  // This builder writes the retained legacy version into its manifest. Never
  // label a different installed distribution as that legacy version.
  await assertLegacySourceVersion(toolRoot);
  const uid = process.getuid();

  // The venv names its interpreter's `bin` directory. That value is a claim, not
  // provenance, so it is validated by topology: a real CPython installation has
  // a sibling `lib/python3.X/encodings/__init__.py`. A forged `home` pointing at
  // a private directory does not.
  const configPath = path.join(toolRoot, 'pyvenv.cfg');
  let config;
  try { config = await fs.readFile(configPath, 'utf8'); }
  catch { throw Error('VIBE_CLOSURE_SOURCE_INVALID'); }
  const home = /^home\s*=\s*(\S+)\s*$/mu.exec(config)?.[1] ?? null;
  if (home === null || !path.isAbsolute(home)) throw Error('VIBE_CLOSURE_SOURCE_INVALID');
  const interpreterBin = await fs.realpath(home);
  const interpreterRoot = path.dirname(interpreterBin);
  // A CPython-shaped directory is not provenance: a crafted source can create
  // the sentinel or links. Check that the tool's interpreter links resolve into
  // the claimed bin directory; the resulting closure still needs review and a
  // pin before it can be trusted or executed.
  const linked = [];
  const pythonTargets = new Set();
  for (const name of await fs.readdir(path.join(toolRoot, 'bin'))) {
    const candidate = path.join(toolRoot, 'bin', name);
    const info = await fs.lstat(candidate);
    if (!info.isSymbolicLink()) continue;
    const target = await fs.realpath(candidate);
    linked.push(target);
    if (/^python[\d.]*$/u.test(name)) pythonTargets.add(target);
  }
  const target = pythonTargets.size === 1 ? [...pythonTargets][0] : null;
  const targetName = target === null ? '' : path.basename(target);
  if (target !== null && !/^(?:python|python3|python3\.\d+)$/u.test(targetName)) {
    throw Error('VIBE_CLOSURE_INTERPRETER_UNPROVEN');
  }
  const nameVersion = /^python(3\.\d+)$/u.exec(targetName)?.[1] ?? null;
  const versionLines = config.split(/\r?\n/u).filter(line => /^[ \t]*(?:version_info|version)[ \t]*=/u.test(line));
  const versions = versionLines.map(line =>
    /^[ \t]*(?:version_info|version)[ \t]*=[ \t]*(3\.\d+)(?:\.\d+)?[ \t]*$/u.exec(line)?.[1] ?? null);
  if (versions.includes(null) || new Set(versions).size > 1 ||
      (nameVersion !== null && versions.length && versions[0] !== nameVersion)) {
    throw Error('VIBE_CLOSURE_INTERPRETER_VERSION_MISMATCH');
  }
  const stdlib = await findStdlib(interpreterRoot, nameVersion ?? versions[0] ?? null);
  if (stdlib === null) throw Error('VIBE_CLOSURE_INTERPRETER_INCOMPLETE');
  if (linked.length === 0 || pythonTargets.size !== 1 ||
      path.dirname(target) !== interpreterBin ||
      !linked.every((target) => target.startsWith(interpreterRoot + path.sep))) {
    throw Error('VIBE_CLOSURE_INTERPRETER_UNPROVEN');
  }
  const interpreterInfo = await fs.lstat(target);
  if (!interpreterInfo.isFile() || interpreterInfo.isSymbolicLink() || !(interpreterInfo.mode & 0o111)) {
    throw Error('VIBE_CLOSURE_INTERPRETER_UNPROVEN');
  }
  // A system prefix is never a private interpreter, even though only one
  // executable and its required alias will be copied from the private bin.
  if (SYSTEM_PREFIXES.has(interpreterRoot)) throw Error('VIBE_CLOSURE_INTERPRETER_NOT_PRIVATE');
  const allowedRoots = [target, stdlib];
  const allowed = (target) => allowedRoots.some((root) => target === root || target.startsWith(root + path.sep));

  await fs.mkdir(path.dirname(outputDir), { recursive: true, mode: 0o700 });
  // The tool tree is copied before the byte budget below, so it is validated
  // and stripped here: a writable source tree must not contribute altered
  // bytes to a candidate that a reviewer will later pin.
  await validateSourceTree(toolRoot, uid);
  // The tool tree is copied wholesale, so its bytes are measured before the
  // copy and count against the same budget as everything else.
  const toolBytes = await directoryBytes(toolRoot);
  if (toolBytes > maxCopiedBytes) throw Error('VIBE_CLOSURE_SOURCE_TOO_LARGE');
  await fs.cp(toolRoot, outputDir, { recursive: true, force: false, errorOnExist: true,
    verbatimSymlinks: true, filter: (source) => path.basename(source) !== '__pycache__' });

  // The complete interpreter installation, at a fixed relative location.
  const runtimeDir = path.join(outputDir, 'runtime');
  await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  const copied = new Map();
  let copiedBytes = toolBytes;
  const copyExternal = async (source) => {
    if (copied.has(source)) return copied.get(source);
    if (!allowed(source)) {
      if (source.startsWith(interpreterBin + path.sep)) throw Error('VIBE_CLOSURE_UNPINNED_HELPER');
      throw Error('VIBE_CLOSURE_SOURCE_ESCAPES');
    }
    const stat = await fs.lstat(source);
    if (source === target && (!stat.isFile() || stat.isSymbolicLink() || !(stat.mode & 0o111))) {
      throw Error('VIBE_CLOSURE_INTERPRETER_UNPROVEN');
    }
    if (!stat.isFile() && !stat.isDirectory()) throw Error('VIBE_CLOSURE_SOURCE_UNSUPPORTED');
    if (stat.uid !== uid || stat.mode & 0o002) throw Error('VIBE_CLOSURE_SOURCE_UNSAFE');
    // Local account files cannot prove that an external identity source has no
    // other group members. Normalising the copy cannot repair untrusted input.
    if (stat.mode & 0o020) {
      throw Error('VIBE_CLOSURE_SOURCE_GROUP_UNTRUSTED');
    }
    const inTree = path.join(runtimeDir, path.relative(interpreterRoot, source));
    // A whole-directory copy (`bin`, the stdlib) already placed this target.
    // Reuse it instead of copying the same bytes twice.
    if (await fs.lstat(inTree).then(() => true, () => false)) {
      copied.set(source, inTree);
      return inTree;
    }
    // The whole subtree must satisfy the same trust rule, not just its root.
    if (stat.isDirectory()) await validateSourceTree(source, uid);
    const targetBytes = stat.isFile() ? stat.size : await directoryBytes(source);
    if (copiedBytes + targetBytes > maxCopiedBytes) throw Error('VIBE_CLOSURE_SOURCE_TOO_LARGE');
    // A directory copy moves every byte under it, so the whole subtree counts.
    copiedBytes += targetBytes;
    await fs.mkdir(path.dirname(inTree), { recursive: true, mode: 0o700 });
    await fs.cp(source, inTree, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
    copied.set(source, inTree);
    return inTree;
  };
  // Bring in only the selected interpreter and the standard library. The
  // stable `python3` entry is either that file or one relative in-tree alias.
  const copiedInterpreter = await copyExternal(target);
  const runtimeEntry = path.join(runtimeDir, 'bin/python3');
  if (copiedInterpreter !== runtimeEntry) {
    await fs.symlink(path.relative(path.dirname(runtimeEntry), copiedInterpreter), runtimeEntry);
  }
  await copyExternal(stdlib);

  // Resolve the tool's own escaping links to the in-tree copies. No absolute
  // scratch path is written anywhere.
  const rewritten = [];
  const visit = async (relative) => {
    for (const item of await fs.readdir(path.join(outputDir, relative), { withFileTypes: true })) {
      const next = relative ? path.join(relative, item.name) : item.name;
      const child = path.join(outputDir, next);
      const info = await fs.lstat(child);
      if (info.isSymbolicLink()) {
        const target = await fs.realpath(child);
        if (target.startsWith(outputDir + path.sep)) continue;
        const inTree = await copyExternal(target);
        await fs.unlink(child);
        await fs.symlink(path.relative(path.dirname(child), inTree), child);
        rewritten.push(next);
        continue;
      }
      if (info.isDirectory()) await visit(next);
    }
  };
  await visit('');

  // The venv's own site-packages, relative to the closure root. Without it the
  // base interpreter cannot import `vibe`: the package lives in the venv, not in
  // the interpreter's own site-packages.
  const sitePackages = path.join(outputDir, 'lib', path.basename(stdlib), 'site-packages');
  if (!await fs.lstat(sitePackages).then(() => true, () => false)) {
    throw Error('VIBE_CLOSURE_SITE_PACKAGES_MISSING');
  }
  const siteRelative = path.relative(outputDir, sitePackages);
  const libexec = path.join(outputDir, 'libexec');
  try { await fs.mkdir(libexec, { recursive: true, mode: 0o700 }); }
  catch (error) {
    if (['EEXIST', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw Error('VIBE_CLOSURE_LAUNCHER_COLLISION');
    throw error;
  }
  const libexecInfo = await fs.lstat(libexec);
  if (!libexecInfo.isDirectory() || libexecInfo.isSymbolicLink() ||
      await fs.realpath(libexec) !== path.join(await fs.realpath(outputDir), 'libexec')) {
    throw Error('VIBE_CLOSURE_LAUNCHER_COLLISION');
  }
  try {
    await fs.writeFile(path.join(libexec, 'vibe-bootstrap.py'),
      await fs.readFile(new URL('./host-vibe-bootstrap.py', import.meta.url)), { mode: 0o644, flag: 'wx' });
    await fs.writeFile(path.join(outputDir, VIBE_INTERPRETER_MANIFEST), JSON.stringify({
      schema: 1, entry: VIBE_RUNTIME_INTERPRETER,
      executable: `runtime/bin/${path.basename(target)}`, helpers: [],
    }, null, 2) + '\n', { mode: 0o644, flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw Error('VIBE_CLOSURE_LAUNCHER_COLLISION');
    throw error;
  }

  // A console script whose shebang names the global installation must not
  // survive: it would select the global interpreter and put a host-specific path
  // into the hashed bytes. Only Python scripts are rewritten into the
  // relocatable wrapper. A shell or Node helper is left runnable and its
  // interpreter is checked to be inside the closure; anything else is refused,
  // because feeding a shell script to python3 fails with a SyntaxError.
  const wrappers = [];
  for (const name of await fs.readdir(path.join(outputDir, 'bin'))) {
    const file = path.join(outputDir, 'bin', name);
    const info = await fs.lstat(file);
    if (!info.isFile()) continue;
    const text = await fs.readFile(file, 'utf8');
    if (!text.startsWith('#!')) continue;
    const newline = text.indexOf('\n');
    const shebang = text.slice(0, newline < 0 ? text.length : newline);
    // /bin/sh is the explicitly required platform shell used by the wrapper.
    // Other external interpreters, including /usr/bin/env, are unpinned.
    if (/^#!\s*\/bin\/sh\s*$/u.test(shebang)) continue;
    const interpreter = /^#!\s*(\/[^\s]+)\s*$/u.exec(shebang)?.[1];
    if (!interpreter) throw Error('VIBE_CLOSURE_UNPINNED_INTERPRETER');
    let resolved;
    try { resolved = await fs.realpath(interpreter); }
    catch { throw Error('VIBE_CLOSURE_UNPINNED_INTERPRETER'); }
    if (!pythonTargets.has(resolved)) {
      throw Error('VIBE_CLOSURE_UNPINNED_INTERPRETER');
    }
    if (newline < 0) {
      throw Error('VIBE_CLOSURE_LAUNCHER_INVALID');
    }
    // A source-controlled filename becomes part of a shell wrapper. Refuse
    // shell syntax and path separators rather than interpolating either.
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u.test(name)) {
      throw Error('VIBE_CLOSURE_LAUNCHER_NAME_INVALID');
    }
    // `sys.path[0]` is the script's directory, so a file named `vibe.py` here
    // would shadow the `vibe` package. The suffix keeps the module name distinct.
    const entryScript = path.join(libexec, `${name}-entry.py`);
    try { await fs.writeFile(entryScript, text.slice(newline + 1), { mode: 0o644, flag: 'wx' }); }
    catch (error) {
      if (error.code === 'EEXIST') throw Error('VIBE_CLOSURE_LAUNCHER_COLLISION');
      throw error;
    }
    await fs.writeFile(file, wrapperFor(siteRelative, `libexec/${name}-entry.py`), { mode: 0o755 });
    wrappers.push(name);
  }
  if (!wrappers.includes('vibe-acp')) throw Error('VIBE_CLOSURE_LAUNCHER_INVALID');

  // Some Python libraries ship executable .py files with an env-based
  // interpreter. Keep their import path and direct execution, but never let
  // that shebang select an ambient Python. Unsupported external interpreters
  // are still refused by canonicalise below.
  const relocatedScripts = new Set();
  const stdlibRelative = path.join('runtime', 'lib', path.basename(stdlib));
  const relocateLibraryScripts = async (relative) => {
    for (const item of await fs.readdir(path.join(outputDir, relative), { withFileTypes: true })) {
      const next = relative ? path.join(relative, item.name) : item.name;
      const child = path.join(outputDir, next), info = await fs.lstat(child);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) { await relocateLibraryScripts(next); continue; }
      if (!info.isFile() || !(info.mode & 0o111) || !next.endsWith('.py') ||
          !(next.startsWith(stdlibRelative + path.sep) || next.startsWith(siteRelative + path.sep))) continue;
      const source = await fs.open(child, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW | FS_CONSTANTS.O_NONBLOCK);
      let bytes, newline, before;
      try {
        before = await source.stat({ bigint: true });
        if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(uid) || (before.mode & 0o022n) !== 0n) {
          throw Error('VIBE_CLOSURE_SOURCE_UNSAFE');
        }
        const prefix = Buffer.alloc(512);
        const { bytesRead } = await source.read(prefix, 0, prefix.length, 0);
        newline = prefix.subarray(0, bytesRead).indexOf(0x0a);
        if (newline < 0) continue;
        const firstLine = prefix.subarray(0, newline).toString('utf8').replace(/\r$/u, '');
        const python = /^#!\s*\/usr\/bin\/env[ \t]+(python(?:3(?:\.\d+)?)?)[ \t]*$/u.exec(firstLine)?.[1];
        if (!python) continue;
        if (python !== 'python' && python !== 'python3' && python !== path.basename(stdlib)) {
          throw Error('VIBE_CLOSURE_SCRIPT_VERSION_MISMATCH');
        }
        if (before.size > 512n * 1024n) throw Error('VIBE_CLOSURE_SCRIPT_TOO_LARGE');
        const buffer = Buffer.alloc(Number(before.size) + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const result = await source.read(buffer, offset, buffer.length - offset, offset);
          if (!result.bytesRead) break;
          offset += result.bytesRead;
        }
        const after = await source.stat({ bigint: true }), named = await fs.lstat(child, { bigint: true });
        if (BigInt(offset) !== before.size || [after, named].some(value =>
          !value.isFile() || value.dev !== before.dev || value.ino !== before.ino || value.size !== before.size ||
          value.mtimeNs !== before.mtimeNs || value.ctimeNs !== before.ctimeNs || value.nlink !== 1n ||
          value.uid !== before.uid || value.gid !== before.gid || value.mode !== before.mode)) {
          throw Error('VIBE_CLOSURE_SOURCE_CHANGED');
        }
        bytes = buffer.subarray(0, offset);
      } finally { await source.close(); }
      if (relocatedScripts.size >= MAX_RELOCATABLE_PYTHON_SCRIPTS) throw Error('VIBE_CLOSURE_SCRIPT_LIMIT');
      const entryName = 'python-script-' + createHash('sha256').update(next).digest('hex') + '-entry.py';
      const entryRelative = `libexec/${entryName}`;
      const runner = [
        'import os, runpy, sys',
        'root = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))',
        `expected = os.path.join(root, ${JSON.stringify(next)})`,
        'if len(sys.argv) < 2 or os.path.realpath(sys.argv[1]) != os.path.realpath(expected):',
        ' raise SystemExit("VIBE_CLOSURE_SCRIPT_TARGET_INVALID")',
        'parent = os.path.dirname(os.path.abspath(sys.argv[1]))',
        'if os.path.commonpath((root, os.path.realpath(parent))) != root:',
        ' raise SystemExit("VIBE_CLOSURE_SCRIPT_TARGET_INVALID")',
        'sys.path.insert(0, parent)',
        'sys.argv = sys.argv[1:]',
        'runpy.run_path(sys.argv[0], run_name="__main__")',
        '',
      ].join('\n');
      try {
        await fs.writeFile(child + '.vibe-source', Buffer.concat([
          Buffer.from('# Private Vibe Python source\n'), bytes.subarray(newline + 1),
        ]), { mode: 0o644, flag: 'wx' });
        await fs.writeFile(path.join(libexec, entryName), runner, { mode: 0o644, flag: 'wx' });
      } catch (error) {
        if (error.code === 'EEXIST') throw Error('VIBE_CLOSURE_LAUNCHER_COLLISION');
        throw error;
      }
      const depth = path.dirname(next).split(path.sep).length;
      const up = Array(depth).fill('..').join('/');
      const baseWrapper = wrapperFor(siteRelative, entryRelative);
      const rootAnchor = 'root=$(CDPATH= cd -- "$self/.." && pwd -P)';
      const entryAnchor = `"$root/${entryRelative}" "$@"`;
      if (!baseWrapper.includes('set -eu\n') || !baseWrapper.includes(rootAnchor) || !baseWrapper.includes(entryAnchor)) {
        throw Error('VIBE_CLOSURE_LAUNCHER_INVALID');
      }
      const wrapper = baseWrapper
        .replace('set -eu\n', '""":"\nset -eu\n')
        .replace(rootAnchor,
          `root=$(CDPATH= cd -- "$self/${up}" && pwd -P)`)
        .replace(entryAnchor, `"$root/${entryRelative}" "$0" "$@"`)
        + '":"""\n__doc__ = None\nexec(compile(open(__file__ + ".vibe-source", "rb").read(), __file__ + ".vibe-source", "exec"), globals())\n';
      const writer = await fs.open(child, FS_CONSTANTS.O_WRONLY | FS_CONSTANTS.O_NOFOLLOW | FS_CONSTANTS.O_NONBLOCK);
      try {
        const current = await writer.stat({ bigint: true });
        if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino ||
            current.size !== before.size || current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs ||
            current.nlink !== 1n || current.uid !== before.uid || current.gid !== before.gid || current.mode !== before.mode) {
          throw Error('VIBE_CLOSURE_SOURCE_CHANGED');
        }
        await writer.truncate(0);
        await writer.writeFile(wrapper);
        const after = await writer.stat({ bigint: true }), named = await fs.lstat(child, { bigint: true });
        if ([after, named].some(value => !value.isFile() || value.dev !== current.dev || value.ino !== current.ino ||
          value.nlink !== 1n || value.size !== BigInt(Buffer.byteLength(wrapper)))) {
          throw Error('VIBE_CLOSURE_SOURCE_CHANGED');
        }
      } finally { await writer.close(); }
      relocatedScripts.add(await fs.realpath(child));
    }
  };
  await relocateLibraryScripts('');

  // Canonicalise the rest: any remaining global path in a copied text file
  // would make the digest depend on the host and could still be executed. The
  // placeholder is inert and identical across installations.
  const canonicalised = [];
  const canonicalise = async (relative) => {
    for (const item of await fs.readdir(path.join(outputDir, relative), { withFileTypes: true })) {
      const next = relative ? path.join(relative, item.name) : item.name;
      const child = path.join(outputDir, next);
      const info = await fs.lstat(child);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) { await canonicalise(next); continue; }
      if (!info.isFile()) continue;
      if (info.size > 512 * 1024) {
        if (info.mode & 0o111) {
          const file = await fs.open(child, 'r');
          let prefix;
          try { prefix = Buffer.alloc(2); await file.read(prefix, 0, 2, 0); }
          finally { await file.close(); }
          if (prefix.toString() === '#!') throw Error('VIBE_CLOSURE_UNPINNED_INTERPRETER');
        }
        continue;
      }
      const bytes = await fs.readFile(child);
      if (bytes.includes(0)) continue;
      let text = bytes.toString('utf8');
      let changed = false;
      for (const needle of [toolRoot, interpreterRoot]) {
        if (text.includes(needle)) { text = text.split(needle).join(VIBE_CLOSURE_ROOT_PLACEHOLDER); changed = true; }
      }
      const firstLine = text.slice(0, text.indexOf('\n') === -1 ? text.length : text.indexOf('\n'));
      if (firstLine.startsWith('#!') && firstLine.includes(VIBE_CLOSURE_ROOT_PLACEHOLDER)) {
        throw Error('VIBE_CLOSURE_SHEBANG_PLACEHOLDER');
      }
      if ((info.mode & 0o111) && firstLine.startsWith('#!') && !/^#!\s*\/bin\/sh\s*$/u.test(firstLine)) {
        throw Error('VIBE_CLOSURE_UNPINNED_INTERPRETER');
      }
      if (changed) {
        // A shebang cannot contain the placeholder: the kernel would try to
        // execute `__VIBE_CLOSURE_ROOT__/bin/python3` and fail with ENOENT.
        await fs.writeFile(child, text, { mode: info.mode & 0o777 });
        canonicalised.push(next);
      }
    }
  };
  await canonicalise('');
  // The closure is owner-private. Normalise every copied mode.
  const normalise = async (relative) => {
    for (const item of await fs.readdir(path.join(outputDir, relative), { withFileTypes: true })) {
      const next = relative ? path.join(relative, item.name) : item.name;
      const child = path.join(outputDir, next);
      const info = await fs.lstat(child);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) { await fs.chmod(child, 0o700); await normalise(next); continue; }
      if (info.isFile()) await fs.chmod(child, info.mode & 0o111 ? 0o755 : 0o644);
    }
  };
  await normalise('');
  // A relative venv home, so the copy does not name the scratch directory.
  await fs.writeFile(path.join(outputDir, 'pyvenv.cfg'),
    config.replace(/^home\s*=.*$/mu, 'home = ../runtime'), { mode: 0o644 });

  const verify = async (relative) => {
    for (const item of await fs.readdir(path.join(outputDir, relative), { withFileTypes: true })) {
      const next = relative ? path.join(relative, item.name) : item.name;
      const child = path.join(outputDir, next);
      const info = await fs.lstat(child);
      if (info.isSymbolicLink()) {
        const resolved = await fs.realpath(child);
        if (!resolved.startsWith(outputDir + path.sep)) throw Error('VIBE_CLOSURE_SOURCE_ESCAPES');
        // Importing a file alias would look for the companion under the alias
        // name. Directory aliases preserve the companion path and the shell
        // resolves their physical parent before finding the closure root.
        if (relocatedScripts.has(resolved)) throw Error('VIBE_CLOSURE_SCRIPT_ALIAS_UNSUPPORTED');
        continue;
      }
      if (info.isDirectory()) await verify(next);
    }
  };
  await verify('');

  const sha256 = await vibeTreeDigest(outputDir);
  await fs.writeFile(path.join(outputDir, VIBE_RUNTIME_MANIFEST), JSON.stringify({
    schema: MANIFEST_SCHEMA, package: VIBE_PRIVATE_CLI_PACKAGE, version: VIBE_PRIVATE_CLI_VERSION,
    entry: 'bin/vibe-acp', interpreter: 'runtime/bin/python3',
    closure: { algorithm: VIBE_TREE_DIGEST_ALGORITHM, sha256 } }, null, 2) + '\n', { mode: 0o644 });
  return { outputDir, rewritten, sha256, allowedRoots, stdlib };
}

// A CPython installation needs `lib/python3.X/encodings/__init__.py` beside its
// `bin`. This structural check is necessary but does not prove provenance.
async function findStdlib(interpreterRoot, version) {
  // The candidate is not a reviewed executable. Never run it to discover a
  // version, or silently fall back to a different installed standard library.
  if (!/^3\.\d+$/u.test(version ?? '')) return null;
  const candidate = path.join(interpreterRoot, 'lib', `python${version}`);
  try {
    const stat = await fs.lstat(path.join(candidate, 'encodings', '__init__.py'));
    if (stat.isFile()) return candidate;
  } catch { /* Missing or uninspectable standard-library evidence holds. */ }
  return null;
}

// A relocatable entry wrapper: it resolves its own directory, so the same bytes
// work from any location, and it puts the copied venv's site-packages on the
// import path so the application package is found.
function wrapperFor(siteRelative, entryRelative) {
  if (!/^lib\/python3\.\d+\/site-packages$/u.test(siteRelative) ||
      !/^libexec\/[A-Za-z0-9][A-Za-z0-9._+-]{0,127}-entry\.py$/u.test(entryRelative)) {
    throw Error('VIBE_CLOSURE_LAUNCHER_INVALID');
  }
  return [
    '#!/bin/sh',
    'set -eu',
    'case "$0" in',
    '  */*) parent=${0%/*}; [ -n "$parent" ] || parent=/ ;;',
    '  *) exit 64 ;;',
    'esac',
    'self=$(CDPATH= cd -- "$parent" && pwd -P)',
    'root=$(CDPATH= cd -- "$self/.." && pwd -P)',
    // Isolated/no-site startup ignores ambient Python paths; the closure-owned
    // bootstrap validates and adds the reviewed site paths before the entry.
    'unset PYTHONHOME PYTHONPATH PYTHONSTARTUP PYTHONUSERBASE',
    `exec "$root/runtime/bin/python3" -I -S -B "$root/libexec/vibe-bootstrap.py" ` +
      `"$root/${siteRelative}" "$root/${entryRelative}" "$@"`,
    '',
  ].join('\n');
}

// Every copied descendant carries the same trust requirement as its root: a
// directory that looks safe can hold one group-writable file.
async function validateSourceTree(root, uid) {
  const validate = (info) => {
    if (info.uid !== uid || info.mode & 0o002) throw Error('VIBE_CLOSURE_SOURCE_UNSAFE');
    if (info.mode & 0o020) throw Error('VIBE_CLOSURE_SOURCE_GROUP_UNTRUSTED');
  };
  const rootInfo = await fs.lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw Error('VIBE_CLOSURE_SOURCE_UNSAFE');
  validate(rootInfo);
  const visit = async (relative) => {
    for (const item of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
      const next = relative ? path.join(relative, item.name) : item.name;
      const child = path.join(root, next);
      const info = await fs.lstat(child);
      if (info.isSymbolicLink()) continue;
      validate(info);
      if (info.isDirectory()) await visit(next);
    }
  };
  await visit('');
}

// A stage lock is stale when the pid recorded in it no longer exists. An
// unreadable or malformed lock is not treated as stale: it is safer to report
// a busy stage than to delete a lock another process may own.
async function staleStageLock(lock) {
  let text;
  try {
    text = await fs.readFile(lock, 'utf8');
  } catch {
    return false;
  }
  const pid = Number(text.trim());
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

async function directoryBytes(root) {
  let total = 0;
  const visit = async (relative) => {
    for (const item of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
      const next = relative ? path.join(relative, item.name) : item.name;
      const info = await fs.lstat(path.join(root, next));
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) await visit(next);
      else if (info.isFile()) total += info.size;
      else throw Error('VIBE_CLOSURE_SOURCE_UNSUPPORTED');
    }
  };
  await visit('');
  return total;
}

// Recheck limits as a copy observes each source entry. This does not fence a
// same-UID actor that changes an already-open file; the digest is rechecked
// after copying and the guarded runner still owns the storage envelope.
function boundedCandidateCopy(root) {
  let entries = 0, bytes = 0n;
  return async (source) => {
    const relative = path.relative(root, source);
    if (relative === '') return true;
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
        ++entries > MAX_TREE_ENTRIES || Buffer.byteLength(relative, 'utf8') > MAX_TREE_PATH_BYTES) {
      throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
    }
    const depth = relative.split(path.sep).length;
    const info = await fs.lstat(source, { bigint: true });
    if (depth > MAX_TREE_DEPTH + 1 || (info.isDirectory() && depth > MAX_TREE_DEPTH)) {
      throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
    }
    if (info.isFile()) {
      if (relative === VIBE_RUNTIME_MANIFEST) {
        if (info.size > BigInt(MAX_MANIFEST_BYTES)) throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
      } else {
        bytes += info.size;
        if (bytes > MAX_TREE_BYTES) throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
      }
    } else if (!info.isDirectory() && !info.isSymbolicLink()) {
      throw Error('VIBE_RETAINED_CLI_UNSUPPORTED_ENTRY');
    }
    return true;
  };
}

// Sync through opened directory descriptors without following file symlinks.
// A concurrent same-UID actor is outside this component's fencing boundary;
// the subsequent digest check still refuses a changed or incomplete tree.
async function syncCandidateTree(directory, depth = 0, budget = { entries: 0 }) {
  if (depth > MAX_TREE_DEPTH) throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
  const anchor = `/proc/self/fd/${directory.fd}`;
  const reader = await fs.opendir(anchor, { encoding: 'buffer' });
  try {
    while (true) {
      const entry = await reader.read();
      if (entry === null) break;
      if (++budget.entries > MAX_TREE_ENTRIES) throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
      const name = entry.name.toString('utf8');
      if (!Buffer.from(name, 'utf8').equals(entry.name)) throw Error('VIBE_RETAINED_CLI_UNSUPPORTED_PATH');
      const file = path.join(anchor, name);
      const info = await fs.lstat(file);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        const child = await fs.open(file, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_DIRECTORY | FS_CONSTANTS.O_NOFOLLOW);
        try { await syncCandidateTree(child, depth + 1, budget); } finally { await child.close(); }
      } else if (info.isFile()) {
        const child = await fs.open(file, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW | FS_CONSTANTS.O_NONBLOCK);
        try { if (!(await child.stat()).isFile()) throw Error('VIBE_RETAINED_CLI_CHANGED'); await child.sync(); }
        finally { await child.close(); }
      } else throw Error('VIBE_RETAINED_CLI_UNSUPPORTED_ENTRY');
    }
  } finally { await reader.close(); }
  await directory.sync();
}

// Stage a reviewed source tree without replacing an existing target. An
// interrupted publication leaves its partially populated directory held for
// inspection; verification accepts no tree before its manifest is published.
async function provisionWithPin({ home = os.homedir(), source, pin, verifyPlatform = false,
  root = retainedVibeRoot(home, { digest: pin ?? undefined }) } = {}) {
  if (typeof pin !== 'string' || !/^[a-f0-9]{64}$/.test(pin)) throw Error('VIBE_RETAINED_CLI_UNPINNED');
  // An already-retained closure needs no source: staging is only for the first
  // publication. Checking the source first made a published digest useless for
  // the common case of a host that already holds the reviewed tree.
  try { return { status: 'retained', ...await verifyWithPin({ home, pin, root, verifyPlatform }) }; }
  catch (error) { if (error.message !== 'VIBE_RETAINED_CLI_MISSING') throw error; }
  if (typeof source !== 'string' || !path.isAbsolute(source)) throw Error('VIBE_RETAINED_CLI_SOURCE_INVALID');
  // The source must already be the reviewed closure; staging copies it, it does
  // not repair it.
  if (await fs.realpath(source) !== source) throw Error('VIBE_RETAINED_CLI_SOURCE_INVALID');
  const parent = path.dirname(root);
  const destinationFromSource = path.relative(source, parent);
  if (destinationFromSource === '' || (destinationFromSource !== '..' &&
      !destinationFromSource.startsWith(`..${path.sep}`) && !path.isAbsolute(destinationFromSource))) {
    throw Error('VIBE_RETAINED_CLI_SOURCE_CONTAINS_TARGET');
  }
  const sourceDigest = await vibeTreeDigest(source);
  if (sourceDigest !== pin) throw Error('VIBE_RETAINED_CLI_SOURCE_DIGEST_MISMATCH');
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const parentInfo = await fs.lstat(parent);
  if (!parentInfo.isDirectory() || parentInfo.uid !== process.getuid() || parentInfo.mode & GROUP_OTHER ||
      await fs.realpath(parent) !== parent) throw Error('VIBE_RETAINED_CLI_DIRECTORY_UNSAFE');
  const lock = path.join(parent, '.stage-' + VIBE_PRIVATE_CLI_VERSION);
  // A crash between creating the lock and removing it would otherwise block
  // every later staging attempt. The lock records the pid that owns it; a lock
  // whose owner is gone is stale and may be replaced.
  let handle;
  try {
    handle = await fs.open(lock, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stale = await staleStageLock(lock);
    if (!stale) throw Error('VIBE_RETAINED_CLI_STAGE_BUSY');
    await fs.unlink(lock);
    handle = await fs.open(lock, 'wx', 0o600);
  }
  await handle.writeFile(`${process.pid}\n`);
  const temporary = path.join(parent, '.stage-' + randomUUID());
  try {
    try { return { status: 'retained', ...await verifyWithPin({ home, pin, root, verifyPlatform }) }; }
    catch (error) { if (error.message !== 'VIBE_RETAINED_CLI_MISSING') throw error; }
    await fs.cp(source, temporary, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true,
      filter: boundedCandidateCopy(source) });
    await validateTree(temporary);
    // Verify the temporary tree with the same rules that will accept it, before
    // it is promoted. A missing or invalid manifest used to fail only after the
    // rename, leaving an invalid final root that blocked a later retry.
    const staged = await verifyTreeAt(temporary, pin);
    if (verifyPlatform) await verifyVibeNativePlatform(staged);
    const parentHandle = await fs.open(parent, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_DIRECTORY | FS_CONSTANTS.O_NOFOLLOW);
    let targetHandle;
    try {
      const targetPath = `/proc/self/fd/${parentHandle.fd}/${path.basename(root)}`;
      const mode = (await fs.lstat(temporary)).mode & 0o7777;
      try { await fs.mkdir(targetPath, { mode }); }
      catch (error) {
        if (error.code === 'EEXIST') throw Error('VIBE_RETAINED_CLI_TARGET_EXISTS');
        throw error;
      }
      targetHandle = await fs.open(targetPath, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_DIRECTORY | FS_CONSTANTS.O_NOFOLLOW);
      await targetHandle.chmod(mode);
      const targetAnchor = `/proc/self/fd/${targetHandle.fd}`;
      const copyFilter = boundedCandidateCopy(temporary);
      const reader = await fs.opendir(temporary, { encoding: 'buffer' });
      try {
        let count = 0;
        while (true) {
          const entry = await reader.read();
          if (entry === null) break;
          if (++count > MAX_TREE_ENTRIES) throw Error('VIBE_RETAINED_CLI_TREE_LIMIT');
          const name = entry.name.toString('utf8');
          if (!Buffer.from(name, 'utf8').equals(entry.name)) throw Error('VIBE_RETAINED_CLI_UNSUPPORTED_PATH');
          if (name === VIBE_RUNTIME_MANIFEST) continue;
          await fs.cp(path.join(temporary, name), `${targetAnchor}/${name}`, {
            recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, filter: copyFilter,
          });
        }
      } finally { await reader.close(); }
      await syncCandidateTree(targetHandle);
      if (await vibeTreeDigest(root) !== pin) throw Error('VIBE_RETAINED_CLI_DIGEST_MISMATCH');
      await verifyInterpreterManifest(root);
      const sourceManifest = path.join(temporary, VIBE_RUNTIME_MANIFEST);
      const manifestHandle = await fs.open(sourceManifest, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW);
      try { await manifestHandle.sync(); } finally { await manifestHandle.close(); }
      // link() is an atomic create-only publication of the acceptance marker.
      // It becomes single-linked only after the temporary name is removed.
      await fs.link(sourceManifest, `${targetAnchor}/${VIBE_RUNTIME_MANIFEST}`);
      await fs.unlink(sourceManifest);
      await targetHandle.sync();
      await parentHandle.sync();
    } finally { await targetHandle?.close(); await parentHandle.close(); }
    return { status: 'published', ...await verifyWithPin({ home, pin, root, verifyPlatform }) };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
    await handle.close();
    await fs.unlink(lock).catch(() => {});
  }
}

export async function provisionRetainedVibe(options = {}) {
  if (Object.hasOwn(options, 'expected')) throw Error('VIBE_CALLER_PIN_FORBIDDEN');
  return provisionWithPin({ home: options.home, source: options.source, pin: vibePublishedPin(), verifyPlatform: true });
}

// Candidate staging is deliberately separate from the published verifier. It
// can prepare review fixtures but cannot make a platform eligible or admitted.
export async function provisionVibeCandidate({ home = os.homedir(), source, expected } = {}) {
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/u.test(expected)) throw Error('VIBE_RETAINED_CLI_UNPINNED');
  const result = await provisionWithPin({ home, source, pin: expected, root: vibeCandidateRoot(home, { digest: expected }) });
  return { ...result, status: result.status === 'published' ? 'candidate-prepared' : 'candidate-retained',
    candidateOnly: true };
}

// Passive discovery of the owner's global `uv tool` installation. This reads
// metadata only: it never executes the launcher and never treats the result as
// the production runtime. It exists so diagnostics can say what the global is
// without implying it is usable.
export async function vibeGlobalDiscovery(home = os.homedir()) {
  const toolRoot = path.join(home, '.local/share/uv/tools', VIBE_PRIVATE_CLI_PACKAGE);
  const launcher = path.join(home, '.local/bin/vibe-acp');
  const discovered = { toolRoot, launcher, version: null, launcherTarget: null };
  try {
    const info = await fs.lstat(launcher);
    if (info.isSymbolicLink()) discovered.launcherTarget = await fs.readlink(launcher);
  } catch { /* absent launcher is not an error */ }
  try {
    const libRoot = path.join(toolRoot, 'lib');
    const pythonRoots = (await fs.readdir(libRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('python'))
      .map((entry) => entry.name).sort();
    for (const pythonRoot of pythonRoots) {
      const sitePackages = path.join(libRoot, pythonRoot, 'site-packages');
      const distInfo = (await fs.readdir(sitePackages, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && entry.name.startsWith(VIBE_PRIVATE_CLI_PACKAGE.replace('-', '_') + '-') &&
          entry.name.endsWith('.dist-info'))
        .map((entry) => entry.name).sort();
      for (const name of distInfo) {
        const metadata = await fs.readFile(path.join(sitePackages, name, 'METADATA'), 'utf8');
        const version = /^Version:\s*(\S+)\s*$/m.exec(metadata)?.[1] ?? null;
        if (version) { discovered.version = version; return discovered; }
      }
    }
  } catch { /* a missing or unreadable global tree is simply not discovered */ }
  return discovered;
}
