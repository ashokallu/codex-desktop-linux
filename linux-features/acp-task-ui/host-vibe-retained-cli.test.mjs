import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs, { chmod, copyFile, cp, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  VIBE_PRIVATE_CLI_PINS, VIBE_PRIVATE_CLI_VERSION, VIBE_RUNTIME_MANIFEST, VIBE_TREE_DIGEST_ALGORITHM,
  VIBE_RUNTIME_ENTRY, VIBE_RUNTIME_INTERPRETER, VIBE_INTERPRETER_MANIFEST, buildVibeClosureSource,
  provisionVibeCandidate as provisionRetainedVibe, vibeCandidateRoot as retainedVibeRoot, vibeGlobalDiscovery, vibeInstallPaths,
  vibeTreeDigest, verifyVibeCandidate as verifyRetainedVibe,
} from './host-vibe-retained-cli.mjs';
import { VIBE_ACP_CLI_VERSION } from './host-vibe-catalog.mjs';
import { inspectSystemVibe } from './host-vibe-system.mjs';

test('the tested system Vibe version does not rename a retained legacy closure', () => {
  assert.equal(VIBE_PRIVATE_CLI_VERSION, '3.1.1');
  assert.notEqual(VIBE_PRIVATE_CLI_VERSION, VIBE_ACP_CLI_VERSION);
});

// A private, canonical, disk-backed directory. `/tmp/fixture`, a symlink to
// tmpfs and a world-readable directory are all refused, because the test copies
// a real interpreter into it and calls the result private.
async function privateDiskBackedWorkspace() {
  const tmp = process.env.TMPDIR;
  if (!tmp || !path.isAbsolute(tmp)) return { reason: 'set TMPDIR to a private disk-backed directory' };
  let info;
  try { info = await lstat(tmp); } catch { return { reason: `TMPDIR ${tmp} does not exist` }; }
  if (!info.isDirectory() || info.isSymbolicLink()) return { reason: `TMPDIR ${tmp} is not a real directory` };
  if (info.uid !== process.getuid()) return { reason: `TMPDIR ${tmp} is not owned by this user` };
  if (info.mode & 0o077) return { reason: `TMPDIR ${tmp} is not owner-private (mode ${(info.mode & 0o777).toString(8)})` };
  if (await realpath(tmp) !== tmp) return { reason: `TMPDIR ${tmp} is not canonical` };
  // A RAM-backed filesystem would consume memory for a real interpreter copy.
  let mounts;
  try { mounts = await readFile('/proc/mounts', 'utf8'); }
  catch { return { reason: 'cannot read /proc/mounts to prove TMPDIR is disk-backed' }; }
  const best = mounts.split('\n')
    .map((line) => line.split(' '))
    .filter((fields) => fields.length >= 3 && (tmp === fields[1] || tmp.startsWith(fields[1].replace(/\/$/u, '') + '/')))
    .sort((a, b) => b[1].length - a[1].length)[0];
  if (!best) return { reason: `cannot determine the filesystem backing ${tmp}` };
  if (/^(tmpfs|ramfs|devtmpfs)$/u.test(best[2])) return { reason: `TMPDIR ${tmp} is on ${best[2]}, not disk` };
  return { reason: null, path: tmp, filesystem: best[2] };
}

async function home(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-retained-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fileSha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// A self-contained closure: the interpreter lives inside the tree, so nothing
// links out to a vendor-managed Python.
async function buildClosure(root, { version = VIBE_PRIVATE_CLI_VERSION } = {}) {
  await mkdir(path.join(root, 'bin'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(root, 'runtime/bin'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(root, 'libexec'), { recursive: true, mode: 0o700 });
  // This fixture exercises header and digest validation only. It is not an
  // executable Python and must never be treated as runtime qualification.
  await writeFile(path.join(root, 'runtime/bin/python3'), elfHeader(process.arch === 'x64' ? 62 : 183), { mode: 0o755 });
  await writeFile(path.join(root, 'bin/vibe-acp'), '#!/bin/sh\nexec "$0"\n', { mode: 0o755 });
  await writeFile(path.join(root, 'libexec/vibe-bootstrap.py'), '# fixture bootstrap\n', { mode: 0o644 });
  await writeFile(path.join(root, VIBE_INTERPRETER_MANIFEST), JSON.stringify({
    schema: 1, entry: VIBE_RUNTIME_INTERPRETER, executable: VIBE_RUNTIME_INTERPRETER, helpers: [],
  }), { mode: 0o644 });
  await writeFile(path.join(root, 'pyvenv.cfg'), 'home = ../runtime\n', { mode: 0o644 });
  const digest = await vibeTreeDigest(root);
  await writeFile(path.join(root, VIBE_RUNTIME_MANIFEST), JSON.stringify({
    schema: 2, package: 'mistral-vibe', version, entry: 'bin/vibe-acp', interpreter: 'runtime/bin/python3',
    closure: { algorithm: VIBE_TREE_DIGEST_ALGORITHM, sha256: digest },
  }), { mode: 0o644 });
  return digest;
}

async function staged(home_, options) {
  const source = path.join(home_, 'candidate-fixture-source');
  await mkdir(source, { mode: 0o700 });
  const digest = await buildClosure(source, options);
  const root = await moveCandidateToDigest(home_, source, digest);
  return { root, digest };
}

async function moveCandidateToDigest(home_, source, digest) {
  const root = retainedVibeRoot(home_, { digest });
  await mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
  if (source !== root) await rename(source, root);
  return root;
}

test('the private closure is versioned under the Desktop store, not a global tool', () => {
  const paths = vibeInstallPaths('/fake-home');
  const platform = process.arch === 'x64' ? 'linux-amd64' : 'linux-arm64';
  const pin = VIBE_PRIVATE_CLI_PINS.platforms[platform];
  const namespace = '/fake-home/.local/share/codex-desktop/acp-agents/vibe-acp/' +
    VIBE_PRIVATE_CLI_VERSION + '/' + platform;
  assert.deepEqual(Object.keys(VIBE_PRIVATE_CLI_PINS.platforms).sort(), ['linux-amd64', 'linux-arm64']);
  assert.equal(paths.root, pin ? path.join(namespace, pin.sha256) : namespace);
  assert.equal(paths.cli, pin ? path.join(paths.root, VIBE_RUNTIME_ENTRY) : null);
  assert.equal(paths.interpreter, pin ? path.join(paths.root, VIBE_RUNTIME_INTERPRETER) : null);
  assert.equal(paths.manifest, pin ? path.join(paths.root, VIBE_RUNTIME_MANIFEST) : null);
});

test('published locations separate platform and exact closure digest', async () => {
  const { retainedVibeRoot } = await import('./host-vibe-retained-cli.mjs');
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const x64 = retainedVibeRoot('/fake-home', { platform: 'linux', arch: 'x64', digest: a });
  const arm64 = retainedVibeRoot('/fake-home', { platform: 'linux', arch: 'arm64', digest: a });
  const next = retainedVibeRoot('/fake-home', { platform: 'linux', arch: 'x64', digest: b });
  assert.notEqual(x64, arm64);
  assert.notEqual(x64, next);
  assert.equal(path.basename(x64), a);
  assert.equal(path.basename(path.dirname(x64)), 'linux-amd64');
  assert.equal(path.basename(path.dirname(arm64)), 'linux-arm64');
  assert.throws(() => retainedVibeRoot('/fake-home', { digest: '../escape' }), /VIBE_RETAINED_CLI_UNPINNED/u);
});

test('a legacy version-only Vibe directory cannot become the published platform closure', async t => {
  const home_ = await home(t);
  const published = await import('./host-vibe-retained-cli.mjs');
  const legacy = path.join(home_, '.local/share/codex-desktop/acp-agents/vibe-acp', VIBE_PRIVATE_CLI_VERSION);
  await mkdir(legacy, { recursive: true, mode: 0o700 });
  await writeFile(path.join(legacy, VIBE_RUNTIME_MANIFEST), '{"schema":2}');
  await assert.rejects(published.verifyRetainedVibe({ home: home_ }), /VIBE_RETAINED_CLI_MISSING/u);
  assert.equal((await readFile(path.join(legacy, VIBE_RUNTIME_MANIFEST), 'utf8')), '{"schema":2}');
});

test('published Vibe verification refuses a caller-supplied candidate digest', async t => {
  const home_ = await home(t);
  const { digest } = await staged(home_);
  const published = await import('./host-vibe-retained-cli.mjs');
  await assert.rejects(published.verifyRetainedVibe({ home: home_, expected: digest }), /VIBE_CALLER_PIN_FORBIDDEN/u);
  await assert.rejects(published.provisionRetainedVibe({ home: home_, expected: digest }), /VIBE_CALLER_PIN_FORBIDDEN/u);
});

test('published Vibe identities select only the exact supported platform', async () => {
  const published = await import('./host-vibe-retained-cli.mjs');
  assert.equal(typeof published.vibePlatformKey, 'function');
  assert.equal(typeof published.vibePublishedPin, 'function');
  assert.equal(published.vibePlatformKey({ platform: 'linux', arch: 'x64' }), 'linux-amd64');
  assert.equal(published.vibePlatformKey({ platform: 'linux', arch: 'arm64' }), 'linux-arm64');
  assert.equal(published.vibePublishedPin({ platform: 'linux', arch: 'x64' }),
    VIBE_PRIVATE_CLI_PINS.platforms['linux-amd64']?.sha256 ?? null);
  assert.equal(published.vibePublishedPin({ platform: 'linux', arch: 'arm64' }),
    VIBE_PRIVATE_CLI_PINS.platforms['linux-arm64']?.sha256 ?? null);
  assert.throws(() => published.vibePlatformKey({ platform: 'darwin', arch: 'arm64' }), /VIBE_PLATFORM_UNSUPPORTED/u);
  assert.throws(() => published.vibePlatformKey({ platform: 'linux', arch: 'ia32' }), /VIBE_PLATFORM_UNSUPPORTED/u);
  assert.throws(() => published.vibePlatformKey({ platform: 'linux', arch: 'toString' }), /VIBE_PLATFORM_UNSUPPORTED/u);
});

test('candidate locations separate digest and target architecture', async t => {
  const home_ = await home(t);
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const x64 = retainedVibeRoot(home_, { digest: a, platform: 'linux', arch: 'x64' });
  const arm64 = retainedVibeRoot(home_, { digest: a, platform: 'linux', arch: 'arm64' });
  const next = retainedVibeRoot(home_, { digest: b, platform: 'linux', arch: 'x64' });
  assert.notEqual(x64, arm64);
  assert.notEqual(x64, next);
  assert.equal(path.basename(x64), a);
  assert.equal(path.basename(path.dirname(x64)), 'linux-amd64');
  assert.equal(path.basename(path.dirname(arm64)), 'linux-arm64');
  assert.throws(() => retainedVibeRoot(home_, { digest: '../escape' }), /VIBE_RETAINED_CLI_UNPINNED/u);
});

test('distinct candidate digests coexist without replacing either closure', async t => {
  const home_ = await home(t);
  const first = path.join(home_, 'source-first');
  const second = path.join(home_, 'source-second');
  await mkdir(first, { mode: 0o700 });
  await mkdir(second, { mode: 0o700 });
  const firstDigest = await buildClosure(first);
  await buildClosure(second);
  await writeFile(path.join(second, 'extra.py'), 'VALUE = 2\n');
  const secondDigest = await vibeTreeDigest(second);
  const manifestPath = path.join(second, VIBE_RUNTIME_MANIFEST);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.closure.sha256 = secondDigest;
  await writeFile(manifestPath, JSON.stringify(manifest));
  const firstResult = await provisionRetainedVibe({ home: home_, source: first, expected: firstDigest });
  const secondResult = await provisionRetainedVibe({ home: home_, source: second, expected: secondDigest });
  assert.notEqual(firstResult.root, secondResult.root);
  assert.equal((await verifyRetainedVibe({ home: home_, expected: firstDigest })).sha256, firstDigest);
  assert.equal((await verifyRetainedVibe({ home: home_, expected: secondDigest })).sha256, secondDigest);
  assert.equal(firstResult.candidateOnly, true);
  assert.equal(secondResult.candidateOnly, true);
});

test('legacy candidates require explicit import and remain untouched', async t => {
  const home_ = await home(t);
  const legacy = path.join(home_, '.cache/codex-desktop-dev/vibe-acp-candidates', VIBE_PRIVATE_CLI_VERSION);
  await mkdir(legacy, { recursive: true, mode: 0o700 });
  const digest = await buildClosure(legacy);
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }), /VIBE_RETAINED_CLI_MISSING/u);
  const imported = await provisionRetainedVibe({ home: home_, source: legacy, expected: digest });
  assert.equal(imported.status, 'candidate-prepared');
  assert.equal(imported.candidateOnly, true);
  assert.notEqual(imported.root, legacy);
  assert.equal(await vibeTreeDigest(legacy), digest);
  assert.equal((await verifyRetainedVibe({ home: home_, expected: digest })).sha256, digest);
});

test('candidate staging refuses a source containing its destination', async t => {
  const home_ = await home(t);
  const digest = await buildClosure(home_);
  await assert.rejects(provisionRetainedVibe({ home: home_, source: home_, expected: digest }),
    /VIBE_RETAINED_CLI_SOURCE_CONTAINS_TARGET/u);
  assert.equal(await vibeTreeDigest(home_), digest, 'a refused stage must not add paths to its source');
});

test('candidate staging refuses a target created at the publication boundary', async t => {
  const home_ = await home(t);
  const source = path.join(home_, 'source');
  await mkdir(source, { mode: 0o700 });
  const digest = await buildClosure(source);
  const target = retainedVibeRoot(home_, { digest });
  const originalMkdir = fs.mkdir;
  let injected = false;
  t.mock.method(fs, 'mkdir', async (directory, options) => {
    if (!injected && path.basename(String(directory)) === digest) {
      await originalMkdir(directory, { mode: 0o700 });
      injected = true;
    }
    return originalMkdir(directory, options);
  });
  try {
    await assert.rejects(provisionRetainedVibe({ home: home_, source, expected: digest }),
      /VIBE_RETAINED_CLI_TARGET_EXISTS/u);
    assert.equal(injected, true);
    assert.deepEqual(await readdir(target), []);
  } finally { t.mock.restoreAll(); }
});

test('a candidate has no acceptance manifest until its copied tree is complete', async t => {
  const home_ = await home(t);
  const source = path.join(home_, 'source');
  await mkdir(source, { mode: 0o700 });
  const digest = await buildClosure(source);
  const originalLink = fs.link;
  let inspected = false;
  t.mock.method(fs, 'link', async (from, to) => {
    if (String(to).endsWith(`/${VIBE_RUNTIME_MANIFEST}`)) {
      await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }), /VIBE_RETAINED_CLI_MISSING/u);
      inspected = true;
    }
    return originalLink(from, to);
  });
  try {
    const result = await provisionRetainedVibe({ home: home_, source, expected: digest });
    assert.equal(inspected, true);
    assert.equal(result.candidateOnly, true);
    assert.equal((await verifyRetainedVibe({ home: home_, expected: digest })).sha256, digest);
  } finally { t.mock.restoreAll(); }
});

test('an interrupted candidate copy remains held instead of being replaced', async t => {
  const home_ = await home(t);
  const source = path.join(home_, 'source');
  await mkdir(source, { mode: 0o700 });
  const digest = await buildClosure(source);
  const originalCp = fs.cp;
  let injected = false;
  t.mock.method(fs, 'cp', async (from, to, options) => {
    if (String(to).startsWith('/proc/self/fd/') && !injected) {
      injected = true;
      throw Object.assign(new Error('copy interrupted'), { code: 'EIO' });
    }
    return originalCp(from, to, options);
  });
  try {
    await assert.rejects(provisionRetainedVibe({ home: home_, source, expected: digest }), { code: 'EIO' });
    assert.equal(injected, true);
  } finally { t.mock.restoreAll(); }
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }), /VIBE_RETAINED_CLI_MISSING/u);
  await assert.rejects(provisionRetainedVibe({ home: home_, source, expected: digest }), /VIBE_RETAINED_CLI_TARGET_EXISTS/u);
  assert.equal(await vibeTreeDigest(source), digest);
});

test('candidate syncing enforces the entry limit during enumeration', async t => {
  const home_ = await home(t);
  const source = path.join(home_, 'source');
  await mkdir(source, { mode: 0o700 });
  await buildClosure(source);
  await symlink('pyvenv.cfg', path.join(source, 'repeated-link'));
  const digest = await vibeTreeDigest(source);
  const manifestPath = path.join(source, VIBE_RUNTIME_MANIFEST);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.closure.sha256 = digest;
  await writeFile(manifestPath, JSON.stringify(manifest));
  const target = retainedVibeRoot(home_, { digest });
  const originalOpenDir = fs.opendir;
  let injected = false, reads = 0, closed = false;
  t.mock.method(fs, 'opendir', async (directory, ...args) => {
    if (!injected && await fs.realpath(directory).catch(() => null) === target) {
      injected = true;
      return {
        async read() { reads += 1; return { name: Buffer.from('repeated-link') }; },
        async close() { closed = true; },
      };
    }
    return originalOpenDir(directory, ...args);
  });
  try {
    await assert.rejects(provisionRetainedVibe({ home: home_, source, expected: digest }),
      /VIBE_RETAINED_CLI_TREE_LIMIT/u);
    assert.equal(injected, true);
    assert.equal(reads, 200_001);
    assert.equal(closed, true);
  } finally { t.mock.restoreAll(); }
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }), /VIBE_RETAINED_CLI_MISSING/u);
});

test('candidate copying rejects a source file that grows beyond the budget after hashing', async t => {
  const home_ = await home(t);
  const source = path.join(home_, 'source');
  await mkdir(source, { mode: 0o700 });
  await buildClosure(source);
  const growing = path.join(source, 'growing');
  await writeFile(growing, 'small');
  const digest = await vibeTreeDigest(source);
  const manifestPath = path.join(source, VIBE_RUNTIME_MANIFEST);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.closure.sha256 = digest;
  await writeFile(manifestPath, JSON.stringify(manifest));
  const originalCp = fs.cp;
  let injected = false;
  t.mock.method(fs, 'cp', async (from, to, options) => {
    if (from === source && !injected) {
      injected = true;
      // This is sparse and is never copied: exercise the actual copy filter
      // directly so a failing pre-fix test does not materialize a large file.
      await fs.truncate(growing, 1024 * 1024 * 1024 + 1);
      if (typeof options.filter !== 'function') throw Error('VIBE_COPY_HAS_NO_BUDGET');
      await options.filter(growing, path.join(String(to), 'growing'));
      throw Error('VIBE_COPY_BUDGET_ALLOWED_OVERSIZE');
    }
    return originalCp(from, to, options);
  });
  try {
    await assert.rejects(provisionRetainedVibe({ home: home_, source, expected: digest }),
      /VIBE_RETAINED_CLI_TREE_LIMIT/u);
    assert.equal(injected, true);
  } finally { t.mock.restoreAll(); }
});

test('a missing private closure is a refusal, and a global tool cannot substitute', async (t) => {
  const home_ = await home(t);
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: 'a'.repeat(64) }),
    /VIBE_RETAINED_CLI_MISSING/);
  // The owner's global uv tool is present and complete, and still not the runtime.
  const globalRoot = path.join(home_, '.local/share/uv/tools/mistral-vibe');
  const sitePackages = path.join(globalRoot, 'lib/python3.14/site-packages');
  await mkdir(path.join(sitePackages, 'mistral_vibe-3.0.4.dist-info'), { recursive: true });
  await writeFile(path.join(sitePackages, 'mistral_vibe-3.0.4.dist-info/METADATA'),
    'Metadata-Version: 2.1\nName: mistral-vibe\nVersion: 3.0.4\n');
  await mkdir(path.join(home_, '.local/bin'), { recursive: true });
  await symlink(path.join(globalRoot, 'bin/vibe-acp'), path.join(home_, '.local/bin/vibe-acp'));
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: 'a'.repeat(64) }),
    /VIBE_RETAINED_CLI_MISSING/, 'a global installation is discovery input, never a runtime');
  const discovery = await vibeGlobalDiscovery(home_);
  assert.equal(discovery.version, '3.0.4');
  assert.equal(discovery.launcherTarget, path.join(globalRoot, 'bin/vibe-acp'));
});

test('an unpinned closure refuses to report eligibility', async (t) => {
  const home_ = await home(t);
  await staged(home_);
  // No expected digest and no module pin: the verifier must not guess one.
  await assert.rejects(verifyRetainedVibe({ home: home_ }), /VIBE_RETAINED_CLI_UNPINNED/);
  await assert.rejects(provisionRetainedVibe({ home: home_, source: retainedVibeRoot(home_) }),
    /VIBE_RETAINED_CLI_UNPINNED/);
  const published = await import('./host-vibe-retained-cli.mjs');
  if (published.vibePublishedPin() === null) {
    await mkdir(published.retainedVibeRoot(home_), { recursive: true, mode: 0o700 });
    await assert.rejects(published.verifyRetainedVibe({ home: home_ }), /VIBE_RETAINED_CLI_UNPINNED/);
    await assert.rejects(published.provisionRetainedVibe({ home: home_, source: retainedVibeRoot(home_) }),
      /VIBE_RETAINED_CLI_UNPINNED/);
  } else {
    await assert.rejects(published.verifyRetainedVibe({ home: home_ }), /VIBE_RETAINED_CLI_MISSING/);
  }
});

test('a complete private closure verifies against its measured digest', async (t) => {
  const home_ = await home(t);
  const { digest } = await staged(home_);
  const verified = await verifyRetainedVibe({ home: home_, expected: digest });
  assert.equal(verified.version, VIBE_PRIVATE_CLI_VERSION);
  assert.equal(verified.sha256, digest);
  assert.equal(verified.cli, retainedVibeRoot(home_, { digest }) + '/bin/vibe-acp');
  assert.equal(verified.interpreter, retainedVibeRoot(home_, { digest }) + '/runtime/bin/python3');
  assert.equal(verified.candidateOnly, true);
  assert.equal(verified.nativeArchitecture, process.arch === 'x64' ? 'linux-amd64' : 'linux-arm64');
  assert.deepEqual(verified.nativeFiles.map(file => file.path), [VIBE_RUNTIME_INTERPRETER]);
  assert.equal(verified.nativeFiles[0].sha256,
    createHash('sha256').update(elfHeader(process.arch === 'x64' ? 62 : 183)).digest('hex'));
});

function elfHeader(machine) {
  const bytes = Buffer.alloc(64);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  bytes.writeUInt16LE(3, 16); bytes.writeUInt16LE(machine, 18); bytes.writeUInt32LE(1, 20);
  bytes.writeUInt16LE(64, 52);
  return bytes;
}

test('candidate verification rejects wrong-architecture interpreter and native library despite matching hashes', async t => {
  const wrongMachine = process.arch === 'x64' ? 183 : 62;
  for (const relative of [VIBE_RUNTIME_INTERPRETER, 'lib/native-extension.so', 'lib/native-helper']) {
    const home_ = await home(t);
    const { root } = await staged(home_);
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, elfHeader(wrongMachine), { mode: 0o755 });
    const digest = await vibeTreeDigest(root);
    const manifest = JSON.parse(await readFile(path.join(root, VIBE_RUNTIME_MANIFEST), 'utf8'));
    manifest.closure.sha256 = digest;
    await writeFile(path.join(root, VIBE_RUNTIME_MANIFEST), JSON.stringify(manifest));
    await moveCandidateToDigest(home_, root, digest);
    await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }), /VIBE_ELF_ARCH_MISMATCH/u);
  }
});

test('candidate native inventory follows the in-tree versioned interpreter alias', async t => {
  const home_ = await home(t);
  const { root } = await staged(home_);
  const runtime = path.join(root, 'runtime/bin');
  await rename(path.join(runtime, 'python3'), path.join(runtime, 'python3.14'));
  await symlink('python3.14', path.join(runtime, 'python3'));
  await writeFile(path.join(root, VIBE_INTERPRETER_MANIFEST), JSON.stringify({ schema: 1,
    entry: VIBE_RUNTIME_INTERPRETER, executable: 'runtime/bin/python3.14', helpers: [] }));
  const digest = await vibeTreeDigest(root);
  const manifest = JSON.parse(await readFile(path.join(root, VIBE_RUNTIME_MANIFEST), 'utf8'));
  manifest.closure.sha256 = digest;
  await writeFile(path.join(root, VIBE_RUNTIME_MANIFEST), JSON.stringify(manifest));
  await moveCandidateToDigest(home_, root, digest);
  const verified = await verifyRetainedVibe({ home: home_, expected: digest });
  assert.deepEqual(verified.nativeFiles.map(file => file.path), ['runtime/bin/python3.14']);
  assert.equal(verified.candidateOnly, true);
});

test('candidate verification refuses malformed native files and native links despite matching hashes', async t => {
  for (const linked of [false, true]) {
    const home_ = await home(t);
    const { root } = await staged(home_);
    const lib = path.join(root, 'lib'); await mkdir(lib, { mode: 0o700 });
    if (linked) {
      await writeFile(path.join(lib, 'not-elf'), 'not an ELF\n');
      await symlink('not-elf', path.join(lib, 'extension.so'));
    } else await writeFile(path.join(lib, 'extension.so'), 'not an ELF\n');
    const digest = await vibeTreeDigest(root);
    const manifest = JSON.parse(await readFile(path.join(root, VIBE_RUNTIME_MANIFEST), 'utf8'));
    manifest.closure.sha256 = digest;
    await writeFile(path.join(root, VIBE_RUNTIME_MANIFEST), JSON.stringify(manifest));
    await moveCandidateToDigest(home_, root, digest);
    await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
      linked ? /VIBE_ELF_NATIVE_LINK_INVALID/u : /VIBE_ELF_HEADER_INVALID/u);
  }
});

test('the closure digest distinguishes content framing from additional files', async t => {
  const root = await home(t);
  const single = path.join(root, 'single');
  const pair = path.join(root, 'pair');
  await mkdir(single, { mode: 0o700 });
  await mkdir(pair, { mode: 0o700 });
  await writeFile(path.join(single, 'a'), Buffer.from('x\0F\0b\0-\0y'), { mode: 0o644 });
  await writeFile(path.join(pair, 'a'), 'x', { mode: 0o644 });
  await writeFile(path.join(pair, 'b'), 'y', { mode: 0o644 });
  await Promise.all([chmod(path.join(single, 'a'), 0o644), chmod(path.join(pair, 'a'), 0o644),
    chmod(path.join(pair, 'b'), 0o644)]);
  const pairDigest = await vibeTreeDigest(pair);
  assert.notEqual(await vibeTreeDigest(single), pairDigest);
  // Independently calculated from the documented v2 framing with Python's
  // hashlib and struct modules: root mode 0700, two 0644 one-byte files.
  assert.equal(pairDigest, 'b2e60c807f3f81899d08a6712f919edee1d5e0d2eefd9bbdf48e510b568e456c');
});

test('the closure digest binds directory permissions', async t => {
  const root = await home(t);
  const dir = path.join(root, 'dir');
  await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(dir, 'file'), 'fixture');
  await chmod(dir, 0o700);
  const before = await vibeTreeDigest(root);
  await chmod(dir, 0o755);
  assert.notEqual(await vibeTreeDigest(root), before);
});

test('the closure digest binds non-executable file permissions and symlink targets', async t => {
  const root = await home(t);
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  await writeFile(first, 'same', { mode: 0o644 });
  await writeFile(second, 'same', { mode: 0o644 });
  await chmod(first, 0o644);
  await chmod(second, 0o644);
  await symlink('first', path.join(root, 'link'));
  const initial = await vibeTreeDigest(root);
  await chmod(first, 0o600);
  assert.notEqual(await vibeTreeDigest(root), initial);
  await chmod(first, 0o644);
  await rm(path.join(root, 'link'));
  await symlink('second', path.join(root, 'link'));
  assert.notEqual(await vibeTreeDigest(root), initial);
});

test('the closure digest refuses group-writable files and roots', async t => {
  const root = await home(t);
  const file = path.join(root, 'file');
  await writeFile(file, 'fixture', { mode: 0o644 });
  await chmod(file, 0o664);
  await assert.rejects(vibeTreeDigest(root), /VIBE_RETAINED_CLI_IDENTITY_INVALID/u);
  await chmod(file, 0o644);
  await chmod(root, 0o770);
  try { await assert.rejects(vibeTreeDigest(root), /VIBE_RETAINED_CLI_IDENTITY_INVALID/u); }
  finally { await chmod(root, 0o700); }
});

test('the closure digest refuses a file that changes during hashing', async t => {
  const root = await home(t);
  const file = path.join(root, 'file');
  await writeFile(file, 'original', { mode: 0o644 });
  await chmod(file, 0o644);
  const originalOpen = fs.open;
  let mutated = false;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (await fs.realpath(args[0]).catch(() => null) === file) {
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await read(...readArgs);
        if (!mutated && result.bytesRead > 0) {
          mutated = true;
          await writeFile(file, 'changed!');
          await chmod(file, 0o600);
        }
        return result;
      };
    }
    return handle;
  });
  try {
    await assert.rejects(vibeTreeDigest(root), /VIBE_RETAINED_CLI_CHANGED/u);
    assert.equal(mutated, true);
  } finally { t.mock.restoreAll(); }
});

test('the closure digest cannot hash an ancestor-substituted tree', async t => {
  const parent = await home(t);
  const base = path.join(parent, 'base');
  const other = path.join(parent, 'other');
  const saved = path.join(parent, 'saved');
  const root = path.join(base, 'closure');
  const alternate = path.join(other, 'closure');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(alternate, { recursive: true, mode: 0o700 });
  await writeFile(path.join(root, 'a'), 'INSIDE!', { mode: 0o644 });
  await writeFile(path.join(alternate, 'a'), 'OUTSIDE', { mode: 0o644 });
  await chmod(path.join(root, 'a'), 0o644);
  await chmod(path.join(alternate, 'a'), 0o644);
  const expected = await vibeTreeDigest(root);
  assert.notEqual(await vibeTreeDigest(alternate), expected);
  const originalOpenDir = fs.opendir;
  const originalLstat = fs.lstat;
  let swapped = false;
  let restored = false;
  t.mock.method(fs, 'opendir', async (directory, ...args) => {
    if (!swapped && await fs.realpath(directory).catch(() => null) === root) {
      await rename(base, saved);
      await symlink(other, base);
      swapped = true;
    }
    return originalOpenDir(directory, ...args);
  });
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    if (file === root && swapped && !restored) {
      await rm(base);
      await rename(saved, base);
      restored = true;
    }
    return originalLstat(file, ...args);
  });
  try {
    try { assert.equal(await vibeTreeDigest(root), expected); }
    catch (error) { assert.match(error.message, /VIBE_RETAINED_CLI_CHANGED/u); }
    assert.equal(swapped, true, 'the substitution barrier was not reached');
  } finally {
    t.mock.restoreAll();
    if (swapped && !restored) {
      const current = await lstat(base).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
      if (current?.isSymbolicLink()) await rm(base);
      await rename(saved, base);
    }
  }
});

test('the closure digest refuses non-UTF-8 path bytes', async t => {
  const root = await home(t);
  const file = Buffer.concat([Buffer.from(root + path.sep), Buffer.from([0xff])]);
  await writeFile(file, 'fixture');
  try { await assert.rejects(vibeTreeDigest(root), /VIBE_RETAINED_CLI_UNSUPPORTED_PATH/u); }
  finally { await rm(file); }
});

test('the closure digest enforces its entry limit during directory enumeration', async t => {
  const root = await home(t);
  const originalOpenDir = fs.opendir;
  let readCount = 0;
  let closed = false;
  t.mock.method(fs, 'opendir', async (directory, ...args) => {
    if (await fs.realpath(directory).catch(() => null) !== root) return originalOpenDir(directory, ...args);
    return {
      async read() { readCount += 1; return { name: Buffer.from(`entry-${readCount}`) }; },
      async close() { closed = true; },
    };
  });
  try {
    await assert.rejects(vibeTreeDigest(root), /VIBE_RETAINED_CLI_TREE_LIMIT/u);
    assert.equal(readCount, 200_001);
    assert.equal(closed, true);
  } finally { t.mock.restoreAll(); }
});

test('the closure digest refuses excessive directory nesting', async t => {
  const root = await home(t);
  let dir = root;
  for (let depth = 0; depth < 129; depth++) {
    dir = path.join(dir, 'd');
    await mkdir(dir, { mode: 0o700 });
  }
  await assert.rejects(vibeTreeDigest(root), /VIBE_RETAINED_CLI_TREE_LIMIT/u);
});

test('a legacy Vibe digest manifest remains held rather than silently migrated', async t => {
  const home_ = await home(t);
  const { root, digest } = await staged(home_);
  const manifestPath = path.join(root, VIBE_RUNTIME_MANIFEST);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, schema: 1 }));
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_LEGACY_DIGEST_HELD/u);
  await writeFile(manifestPath, JSON.stringify({ ...manifest,
    closure: { ...manifest.closure, algorithm: 'unknown-digest-format' } }));
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_DIGEST_ALGORITHM_UNSUPPORTED/u);
});

test('a tampered byte fails the closure identity', async (t) => {
  const home_ = await home(t);
  const { root, digest } = await staged(home_);
  await writeFile(path.join(root, 'pyvenv.cfg'), 'home = ./elsewhere\n');
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_DIGEST_MISMATCH/);
  // The same tree against a different reviewed digest is also a refusal, so a
  // manifest cannot vouch for itself.
  const other = await home(t);
  const stagedOther = await staged(other);
  const wrongRoot = retainedVibeRoot(other, { digest: 'b'.repeat(64) });
  await cp(stagedOther.root, wrongRoot, { recursive: true });
  await assert.rejects(verifyRetainedVibe({ home: other, expected: 'b'.repeat(64) }),
    /VIBE_RETAINED_CLI_PIN_MISMATCH/);
  assert.notEqual(stagedOther.digest, 'b'.repeat(64));
});

test('a symlink out of the tree is an escaped dependency', async (t) => {
  const home_ = await home(t);
  const { root, digest } = await staged(home_);
  const outside = path.join(home_, 'outside-python');
  await writeFile(outside, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await rm(path.join(root, 'runtime/bin/python3'));
  await symlink(outside, path.join(root, 'runtime/bin/python3'));
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_ESCAPED_DEPENDENCY/);
});

test('a hardlink to a shared file is not an independent copy', async (t) => {
  const home_ = await home(t);
  const { root, digest } = await staged(home_);
  const shared = path.join(home_, 'shared-module.py');
  await writeFile(shared, 'x = 1\n');
  await link(shared, path.join(root, 'module.py'));
  assert.equal((await stat(path.join(root, 'module.py'))).nlink, 2);
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_SHARED_DEPENDENCY/);
});

test('group- or other-writable entries and a symlinked root are refused', async (t) => {
  const home_ = await home(t);
  const { root, digest } = await staged(home_);
  await chmod(path.join(root, 'pyvenv.cfg'), 0o664);
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_IDENTITY_INVALID/);
  await chmod(path.join(root, 'pyvenv.cfg'), 0o644);
  assert.equal((await verifyRetainedVibe({ home: home_, expected: digest })).sha256, digest);

  // A root reached through a symlink is not the canonical store.
  const moved = path.join(home_, 'moved');
  await rm(moved, { recursive: true, force: true });
  await writeFile(moved + '-target', '');
  await rm(moved + '-target');
  await mkdir(moved, { mode: 0o700 });
  await rm(root, { recursive: true });
  await symlink(moved, root);
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_IDENTITY_INVALID/);
});

test('a malformed manifest, a wrong version and a missing entry are refused', async (t) => {
  const home_ = await home(t);
  const { root, digest } = await staged(home_);
  const manifestPath = path.join(root, VIBE_RUNTIME_MANIFEST);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  for (const broken of [
    { ...manifest, schema: 3 },
    { ...manifest, package: 'not-vibe' },
    { ...manifest, closure: { sha256: 'not-a-digest' } },
    { ...manifest, entry: '../escape' },
  ]) {
    await writeFile(manifestPath, JSON.stringify(broken));
    await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
      /VIBE_RETAINED_CLI_MANIFEST_INVALID/);
  }
  await writeFile(manifestPath, JSON.stringify({ ...manifest, version: '0.0.1' }));
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_VERSION_MISMATCH/);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await chmod(path.join(root, 'bin/vibe-acp'), 0o644);
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_ENTRY_INVALID/);
});

test('candidate staging verifies the closure and preserves an existing target', async (t) => {
  const home_ = await home(t);
  const source = path.join(home_, 'reviewed');
  await mkdir(source, { mode: 0o700 });
  const digest = await buildClosure(source);
  const published = await provisionRetainedVibe({ home: home_, source, expected: digest });
  assert.equal(published.status, 'candidate-prepared');
  assert.equal(published.candidateOnly, true);
  assert.equal(published.sha256, digest);
  assert.equal(published.root, retainedVibeRoot(home_, { digest }));
  const productionRoot = (await import('./host-vibe-retained-cli.mjs')).retainedVibeRoot(home_);
  await assert.rejects(lstat(productionRoot), { code: 'ENOENT' });
  // A second run finds the retained version and does not touch it.
  assert.equal((await provisionRetainedVibe({ home: home_, source, expected: digest })).status, 'candidate-retained');
  // A second source whose manifest does not match its bytes is refused, and
  // the first candidate remains intact.
  const other = path.join(home_, 'other');
  await mkdir(other, { mode: 0o700 });
  const otherDigest = await buildClosure(other, { version: VIBE_PRIVATE_CLI_VERSION });
  await writeFile(path.join(other, 'extra.py'), 'y = 2\n');
  const changed = await vibeTreeDigest(other);
  assert.notEqual(changed, otherDigest);
  await assert.rejects(provisionRetainedVibe({ home: home_, source: other, expected: changed }),
    /VIBE_RETAINED_CLI_DIGEST_MISMATCH/);
  assert.equal((await verifyRetainedVibe({ home: home_, expected: digest })).sha256, digest);
  // A source that does not match the reviewed digest is never copied.
  const fresh = await home(t);
  await assert.rejects(provisionRetainedVibe({ home: fresh, source: other, expected: 'c'.repeat(64) }),
    /VIBE_RETAINED_CLI_SOURCE_DIGEST_MISMATCH/);
  // Nothing was published by the refused staging.
  await assert.rejects(verifyRetainedVibe({ home: fresh, expected: 'c'.repeat(64) }),
    /VIBE_RETAINED_CLI_MISSING/);
  // The source cannot be staged under an unrelated candidate digest.
  await assert.rejects(provisionRetainedVibe({ home: home_, source, expected: 'd'.repeat(64) }),
    /VIBE_RETAINED_CLI_SOURCE_DIGEST_MISMATCH/);
});

test('a repointed or removed global tool cannot change the private identity', async (t) => {
  const home_ = await home(t);
  const { digest } = await staged(home_);
  const before = await verifyRetainedVibe({ home: home_, expected: digest });
  const globalRoot = path.join(home_, '.local/share/uv/tools/mistral-vibe');
  const sitePackages = path.join(globalRoot, 'lib/python3.14/site-packages');
  await mkdir(path.join(sitePackages, 'mistral_vibe-3.0.4.dist-info'), { recursive: true });
  await writeFile(path.join(sitePackages, 'mistral_vibe-3.0.4.dist-info/METADATA'), 'Version: 3.0.4\n');
  await mkdir(path.join(home_, '.local/bin'), { recursive: true });
  await symlink(path.join(globalRoot, 'bin/vibe-acp'), path.join(home_, '.local/bin/vibe-acp'));
  assert.deepEqual(await verifyRetainedVibe({ home: home_, expected: digest }), before);
  // An upgraded global is a new discovery version and the same runtime.
  await writeFile(path.join(sitePackages, 'mistral_vibe-3.0.4.dist-info/METADATA'), 'Version: 9.9.9\n');
  assert.equal((await vibeGlobalDiscovery(home_)).version, '9.9.9');
  assert.deepEqual(await verifyRetainedVibe({ home: home_, expected: digest }), before);
  // Removing it changes nothing either.
  await rm(globalRoot, { recursive: true });
  assert.equal((await vibeGlobalDiscovery(home_)).version, null);
  assert.deepEqual(await verifyRetainedVibe({ home: home_, expected: digest }), before);
});

test('an already-retained closure verifies without a source', async (t) => {
  const home_ = await home(t);
  const { digest } = await staged(home_);
  // A published digest used to be useless for a host that already held the
  // reviewed tree, because the provisioner demanded a source first.
  const retained = await provisionRetainedVibe({ home: home_, expected: digest });
  assert.equal(retained.status, 'candidate-retained');
  assert.equal(retained.sha256, digest);
  // A first publication still requires a source.
  const fresh = await home(t);
  await assert.rejects(provisionRetainedVibe({ home: fresh, expected: digest }),
    /VIBE_RETAINED_CLI_SOURCE_INVALID/);
});

function candidateProbeScript(marker) {
  const quoted = `'${marker.replace(/'/gu, "'\\''")}'`;
  return `#!/bin/sh\nprintf probe > ${quoted}\nprintf "3.14\\n"\n`;
}

async function versionProbeFixture(t, stdlibVersions) {
  const root = await home(t);
  const marker = path.join(root, 'candidate-interpreter-executed');
  const toolRoot = path.join(root, 'tool');
  const install = path.join(root, 'python-install');
  const bin = path.join(install, 'bin');
  await mkdir(path.join(toolRoot, 'bin'), { recursive: true, mode: 0o700 });
  await mkdir(bin, { recursive: true, mode: 0o700 });
  for (const version of stdlibVersions) {
    await mkdir(path.join(install, 'lib', `python${version}`, 'encodings'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(install, 'lib', `python${version}`, 'encodings', '__init__.py'), '# fixture\n');
    await mkdir(path.join(toolRoot, 'lib', `python${version}`, 'site-packages'), { recursive: true, mode: 0o700 });
  }
  // This is deliberately executable so an unsafe version probe leaves proof.
  await writeFile(path.join(bin, 'python3.14'), candidateProbeScript(marker), { mode: 0o755 });
  await symlink('python3.14', path.join(bin, 'python3'));
  await symlink(path.join(bin, 'python3.14'), path.join(toolRoot, 'bin/python'));
  await writeFile(path.join(toolRoot, 'bin/vibe-acp'),
    `#!${path.join(toolRoot, 'bin/python')}\nprint('fixture')\n`, { mode: 0o755 });
  await writeFile(path.join(toolRoot, 'pyvenv.cfg'), `home = ${bin}\nversion_info = 3.14.0\n`);
  return { toolRoot, outputDir: path.join(root, 'closure'), marker };
}

test('the retained closure builder refuses a different installed Vibe version', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const site = path.join(fixture.toolRoot, 'lib/python3.14/site-packages');
  const metadata = path.join(site, 'mistral_vibe-3.1.2.dist-info');
  await mkdir(metadata);
  await writeFile(path.join(metadata, 'METADATA'), 'Name: mistral-vibe\nVersion: 3.1.2\n');
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_SOURCE_VERSION_MISMATCH/u);
  await assert.rejects(lstat(fixture.outputDir), { code: 'ENOENT' });
});

async function skipIfInstalledVibeIsNotLegacy(t, toolRoot) {
  const installed = await inspectSystemVibe();
  if (installed.root !== toolRoot || installed.version !== VIBE_PRIVATE_CLI_VERSION) {
    t.skip(`installed Vibe is ${installed.version}; retained closure tests require ${VIBE_PRIVATE_CLI_VERSION}`);
    return true;
  }
  return false;
}

test('the closure builder refuses group-writable source inputs even for the current group', async t => {
  for (const [label, select] of [
    ['tool root', async fixture => fixture.toolRoot],
    ['tool file', async fixture => path.join(fixture.toolRoot, 'bin/vibe-acp')],
    ['interpreter', async fixture => realpath(path.join(fixture.toolRoot, 'bin/python'))],
    ['standard library root', async fixture => path.join(path.dirname(path.dirname(
      await realpath(path.join(fixture.toolRoot, 'bin/python')))), 'lib/python3.14')],
    ['standard library file', async fixture => path.join(path.dirname(path.dirname(
      await realpath(path.join(fixture.toolRoot, 'bin/python')))), 'lib/python3.14/encodings/__init__.py')],
  ]) {
    await t.test(label, async t => {
      const fixture = await versionProbeFixture(t, ['3.14']);
      const source = await select(fixture);
      const current = await lstat(source);
      assert.equal(current.gid, process.getgid(), 'fixture must use the current primary group');
      await chmod(source, (current.mode & 0o777) | 0o020);
      await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_SOURCE_GROUP_UNTRUSTED/u);
      if (source.startsWith(fixture.toolRoot)) await assert.rejects(lstat(fixture.outputDir), { code: 'ENOENT' });
      await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
    });
  }
});

test('the closure builder refuses a world-writable tool root before copying', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  await chmod(fixture.toolRoot, 0o707);
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_SOURCE_UNSAFE/u);
  await assert.rejects(lstat(fixture.outputDir), { code: 'ENOENT' });
  await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
});

test('the candidate-interpreter execution marker detects a real fixture execution', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const executable = await realpath(path.join(fixture.toolRoot, 'bin/python'));
  const run = spawnSync(executable, [], { encoding: 'utf8', timeout: 5000 });
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  assert.equal(await readFile(fixture.marker, 'utf8'), 'probe');
  await rm(fixture.marker);
  const alias = spawnSync(path.join(fixture.toolRoot, 'bin/python'), [], { encoding: 'utf8', timeout: 5000 });
  assert.equal(alias.status, 0, alias.stderr || alias.error?.message);
  assert.equal(await readFile(fixture.marker, 'utf8'), 'probe');
});

test('the closure builder selects a matching stdlib without executing the candidate interpreter', async t => {
  const fixture = await versionProbeFixture(t, ['3.9', '3.14']);
  const built = await buildVibeClosureSource(fixture);
  assert.equal(path.basename(built.stdlib), 'python3.14');
  await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
});

test('the closure builder refuses a stdlib for a different interpreter version', async t => {
  const fixture = await versionProbeFixture(t, ['3.9']);
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_INTERPRETER_INCOMPLETE/u);
  await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
});

test('the closure builder refuses contradictory interpreter version metadata', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const bin = path.dirname(await realpath(path.join(fixture.toolRoot, 'bin/python')));
  await writeFile(path.join(fixture.toolRoot, 'pyvenv.cfg'),
    `home = ${bin}\nversion_info = 3.14.0\nversion = 3.9.0\n`);
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_INTERPRETER_VERSION_MISMATCH/u);
  await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
});

test('the closure builder refuses metadata that disagrees with the interpreter filename', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const bin = path.dirname(await realpath(path.join(fixture.toolRoot, 'bin/python')));
  await writeFile(path.join(fixture.toolRoot, 'pyvenv.cfg'), `home = ${bin}\nversion_info = 3.9.0\n`);
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_INTERPRETER_VERSION_MISMATCH/u);
  await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
});

test('the closure builder refuses an interpreter linked outside its claimed bin', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const bin = path.dirname(await realpath(path.join(fixture.toolRoot, 'bin/python')));
  const misplaced = path.join(path.dirname(bin), 'lib/python3.14/python3.14');
  await writeFile(misplaced, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await rm(path.join(fixture.toolRoot, 'bin/python'));
  await symlink(misplaced, path.join(fixture.toolRoot, 'bin/python'));
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_INTERPRETER_UNPROVEN/u);
  await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
});

test('an unversioned interpreter without version metadata is held', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const bin = path.dirname(await realpath(path.join(fixture.toolRoot, 'bin/python')));
  await rm(path.join(bin, 'python3'));
  await writeFile(path.join(bin, 'python3'), candidateProbeScript(fixture.marker), { mode: 0o755 });
  await rm(path.join(fixture.toolRoot, 'bin/python'));
  await symlink(path.join(bin, 'python3'), path.join(fixture.toolRoot, 'bin/python'));
  await writeFile(path.join(fixture.toolRoot, 'pyvenv.cfg'), `home = ${bin}\n`);
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_INTERPRETER_INCOMPLETE/u);
  await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
});

test('an unversioned interpreter can use consistent version metadata without execution', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const bin = path.dirname(await realpath(path.join(fixture.toolRoot, 'bin/python')));
  await rm(path.join(bin, 'python3'));
  await writeFile(path.join(bin, 'python3'), candidateProbeScript(fixture.marker), { mode: 0o755 });
  await rm(path.join(fixture.toolRoot, 'bin/python'));
  await symlink(path.join(bin, 'python3'), path.join(fixture.toolRoot, 'bin/python'));
  const built = await buildVibeClosureSource(fixture);
  assert.equal(path.basename(built.stdlib), 'python3.14');
  await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
});

test('the closure builder copies only the selected interpreter and its required alias', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const bin = path.dirname(await realpath(path.join(fixture.toolRoot, 'bin/python')));
  await writeFile(path.join(bin, 'unreviewed-helper'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await buildVibeClosureSource(fixture);
  assert.deepEqual((await readdir(path.join(fixture.outputDir, 'runtime/bin'))).sort(), ['python3', 'python3.14']);
});

test('the closure builder refuses a tool link to an unapproved interpreter-bin helper', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const bin = path.dirname(await realpath(path.join(fixture.toolRoot, 'bin/python')));
  await writeFile(path.join(bin, 'unreviewed-helper'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await symlink(path.join(bin, 'unreviewed-helper'), path.join(fixture.toolRoot, 'bin/helper-link'));
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_UNPINNED_HELPER/u);
});

test('the closure builder refuses a source-supplied runtime directory', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const injected = path.join(fixture.toolRoot, 'runtime/bin');
  await mkdir(injected, { recursive: true, mode: 0o700 });
  await writeFile(path.join(injected, 'python3.14'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await symlink('python3.14', path.join(injected, 'python3'));
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_RESERVED_PATH/u);
});

test('the closure builder refuses a source-supplied runtime manifest', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  await writeFile(path.join(fixture.toolRoot, VIBE_RUNTIME_MANIFEST), '{}');
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_RESERVED_PATH/u);
});

test('the closure builder refuses a non-executable interpreter target', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const target = await realpath(path.join(fixture.toolRoot, 'bin/python'));
  await chmod(target, 0o644);
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_INTERPRETER_UNPROVEN/u);
});

test('the closure builder refuses a directory as the interpreter target', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const target = await realpath(path.join(fixture.toolRoot, 'bin/python'));
  await rm(target);
  await mkdir(target, { mode: 0o700 });
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_INTERPRETER_UNPROVEN/u);
});

test('the retained interpreter manifest refuses substituted or unlisted executables', async t => {
  const home_ = await home(t);
  const { root, digest } = await staged(home_);
  const descriptorPath = path.join(root, VIBE_INTERPRETER_MANIFEST);
  const original = JSON.parse(await readFile(descriptorPath, 'utf8'));
  for (const invalid of [
    { ...original, entry: 'runtime/bin/python' },
    { ...original, executable: 'runtime/bin/other' },
    { ...original, executable: 'runtime/bin/python3.15' },
    { ...original, helpers: ['runtime/bin/helper'] },
    { ...original, extra: true },
  ]) {
    await writeFile(descriptorPath, JSON.stringify(invalid));
    await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
      /VIBE_RETAINED_CLI_INTERPRETER_MANIFEST_INVALID/u);
  }
  await writeFile(descriptorPath, JSON.stringify(original));
  const helper = path.join(root, 'runtime/bin/helper');
  await writeFile(helper, '#!/bin/sh\n', { mode: 0o755 });
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_INTERPRETER_MANIFEST_INVALID/u);
  await rm(helper);
  await rm(path.join(root, 'libexec/vibe-bootstrap.py'));
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_INTERPRETER_MANIFEST_INVALID/u);
});

for (const [label, relative, expectedError] of [
  ['closure', VIBE_RUNTIME_MANIFEST, /VIBE_RETAINED_CLI_MANIFEST_INVALID/u],
  ['interpreter', VIBE_INTERPRETER_MANIFEST, /VIBE_RETAINED_CLI_INTERPRETER_MANIFEST_INVALID/u],
]) {
  test(`the ${label} manifest is refused if it changes while read`, async t => {
    const home_ = await home(t);
    const { root, digest } = await staged(home_);
    const file = path.join(root, relative);
    const original = await readFile(file, 'utf8');
    const changed = original.replace('"schema":1', '"schema":9').replace('"schema":2', '"schema":9');
    assert.notEqual(changed, original);
    const originalOpen = fs.open;
    let mutated = false;
    t.mock.method(fs, 'open', async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] === file) {
        const read = handle.read.bind(handle);
        handle.read = async (...readArgs) => {
          const result = await read(...readArgs);
          if (!mutated && result.bytesRead > 0) {
            mutated = true;
            await writeFile(file, changed);
            await chmod(file, 0o600);
          }
          return result;
        };
      }
      return handle;
    });
    try {
      await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }), expectedError);
      assert.equal(mutated, true, 'the manifest read barrier was not reached');
    } finally { t.mock.restoreAll(); }
  });
}

test('the closure builder refuses shell metacharacters in Python launcher names', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  await writeFile(path.join(fixture.toolRoot, 'bin', 'unsafe$(false)'),
    `#!${path.join(fixture.toolRoot, 'bin/python')}\nprint('fixture')\n`, { mode: 0o755 });
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_LAUNCHER_NAME_INVALID/u);
  await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
});

test('the closure builder refuses source collisions with generated entry files', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  const libexec = path.join(fixture.toolRoot, 'libexec');
  await mkdir(libexec);
  const original = path.join(libexec, 'vibe-acp-entry.py');
  await writeFile(original, 'source-owned fixture\n');
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_LAUNCHER_COLLISION/u);
  assert.equal(await readFile(original, 'utf8'), 'source-owned fixture\n');
});

test('the closure builder refuses a symlinked generated-file directory', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  await symlink('bin', path.join(fixture.toolRoot, 'libexec'));
  await assert.rejects(buildVibeClosureSource(fixture), /VIBE_CLOSURE_LAUNCHER_COLLISION/u);
  await assert.rejects(lstat(fixture.marker), { code: 'ENOENT' });
});

test('the closure builder installs an isolated no-site Python bootstrap', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  await buildVibeClosureSource(fixture);
  const wrapper = await readFile(path.join(fixture.outputDir, 'bin/vibe-acp'), 'utf8');
  assert.match(wrapper, /\s-I\s+-S\s+-B\s/u);
  assert.doesNotMatch(wrapper, /PYTHONHOME=|PYTHONPATH=/u);
  assert.ok((await lstat(path.join(fixture.outputDir, 'libexec/vibe-bootstrap.py'))).isFile());
});

test('the generated launcher does not resolve dirname through ambient PATH', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  fixture.outputDir = path.join(path.dirname(fixture.outputDir), 'closure with spaces');
  await buildVibeClosureSource(fixture);
  const fakeBin = path.join(path.dirname(fixture.outputDir), 'fake-bin');
  const marker = path.join(path.dirname(fixture.outputDir), 'dirname-executed');
  await mkdir(fakeBin);
  await writeFile(path.join(fakeBin, 'dirname'),
    '#!/bin/sh\nprintf hijacked > "$MALICIOUS_MARKER"\nexec /usr/bin/dirname "$@"\n', { mode: 0o755 });
  const result = spawnSync(path.join(fixture.outputDir, 'bin/vibe-acp'), [],
    { encoding: 'utf8', timeout: 5000, env: { PATH: fakeBin, MALICIOUS_MARKER: marker } });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
});

test('the generated bootstrap is part of the retained closure identity', async t => {
  const fixture = await versionProbeFixture(t, ['3.14']);
  // Use a real same-architecture ELF solely for the candidate header check;
  // this fixture does not claim that Node is a Python interpreter.
  await copyFile(process.execPath, await realpath(path.join(fixture.toolRoot, 'bin/python')));
  const built = await buildVibeClosureSource(fixture);
  const testHome = path.join(path.dirname(fixture.toolRoot), 'retained-home');
  await mkdir(testHome, { mode: 0o700 });
  const published = await provisionRetainedVibe({ home: testHome, source: built.outputDir, expected: built.sha256 });
  assert.equal((await verifyRetainedVibe({ home: testHome, expected: built.sha256 })).sha256, built.sha256);
  const bootstrap = path.join(published.root, 'libexec/vibe-bootstrap.py');
  await writeFile(bootstrap, (await readFile(bootstrap, 'utf8')) + '\n# changed fixture byte\n');
  await assert.rejects(verifyRetainedVibe({ home: testHome, expected: built.sha256 }),
    /VIBE_RETAINED_CLI_DIGEST_MISMATCH/u);
});

test('the closure builder resolves a real uv layout into a self-contained tree', async (t) => {
  const home_ = await home(t);
  // The real layout: three interpreter aliases to one shared Python, lib64 -> lib,
  // a launcher whose shebang names the global tree, and pyvenv.cfg naming an
  // absolute home outside the tool root.
  const toolRoot = path.join(home_, 'uv-tool');
  // A real CPython installation: `bin/python3.14` with `lib/python3.14/encodings`
  // beside it. The venv names the `bin` directory.
  const install = path.join(home_, 'python-install');
  const shared = path.join(install, 'bin');
  await mkdir(path.join(toolRoot, 'bin'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(toolRoot, 'lib', 'python3.14', 'site-packages'), { recursive: true, mode: 0o700 });
  await mkdir(shared, { recursive: true, mode: 0o700 });
  await mkdir(path.join(install, 'lib', 'python3.14', 'encodings'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(install, 'lib', 'python3.14', 'encodings', '__init__.py'), '# encodings\n');
  await writeFile(path.join(shared, 'python3.14'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  for (const name of ['vibe-acp', 'vibe', 'mcp']) {
    await writeFile(path.join(toolRoot, 'bin', name),
      `#!${path.join(toolRoot, 'bin/python')}\nimport sys\n`, { mode: 0o755 });
  }
  const shellHelper = '#!/bin/sh\nprintf helper\\n\n';
  await writeFile(path.join(toolRoot, 'bin/helper'), shellHelper, { mode: 0o755 });
  await writeFile(path.join(toolRoot, 'lib/python3.14/site-packages/mod.py'), 'x = 1\n');
  await writeFile(path.join(toolRoot, 'pyvenv.cfg'), `home = ${shared}\ninclude-system-site-packages = false\n`);
  for (const alias of ['python', 'python3', 'python3.14']) {
    await symlink(path.join(shared, 'python3.14'), path.join(toolRoot, 'bin', alias));
  }
  await symlink('lib', path.join(toolRoot, 'lib64'));

  const outputDir = path.join(home_, 'closure');
  const built = await buildVibeClosureSource({ toolRoot, outputDir });
  // All three aliases resolve to one in-tree copy, not three colliding copies.
  assert.deepEqual(built.rewritten.sort(), ['bin/python', 'bin/python3', 'bin/python3.14']);
  const resolved = await realpath(path.join(outputDir, 'bin/python'));
  assert.ok(resolved.startsWith(outputDir + path.sep), resolved);
  assert.equal(await realpath(path.join(outputDir, 'bin/python3')), resolved);
  // The launcher is relocatable: it resolves its own directory and names no
  // absolute path at all, so the same bytes work from any location.
  const launcher = await readFile(path.join(outputDir, 'bin/vibe-acp'), 'utf8');
  assert.equal(await readFile(path.join(outputDir, 'bin/helper'), 'utf8'), shellHelper);
  assert.equal(launcher.split('\n')[0], '#!/bin/sh');
  assert.match(launcher, /self=\$\(CDPATH= cd -- "\$parent" && pwd -P\)/u);
  // The closure-owned bootstrap admits the venv site only after isolated
  // interpreter startup; ambient Python path settings cannot select it.
  assert.match(launcher, /exec "\$root\/runtime\/bin\/python3" -I -S -B/u);
  assert.match(launcher, /"\$root\/libexec\/vibe-bootstrap\.py"/u);
  assert.match(launcher, /"\$root\/lib\/python3\.14\/site-packages"/u);
  assert.doesNotMatch(launcher, /PYTHONHOME=|PYTHONPATH=/u);
  assert.doesNotMatch(launcher, new RegExp(outputDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'the launcher must not embed the scratch path');
  // pyvenv.cfg is relative for the same reason.
  assert.match(await readFile(path.join(outputDir, 'pyvenv.cfg'), 'utf8'), /^home = \.\.\/runtime$/mu);
  // The original console script moved into libexec so the wrapper can exec it.
  assert.ok((await readFile(path.join(outputDir, 'libexec/vibe-acp-entry.py'), 'utf8')).includes('import sys'));
  // Every other console script is wrapped too: leaving `vibe` or `mcp` with a
  // global shebang would let them select the global interpreter.
  for (const name of ['vibe', 'mcp']) {
    const text = await readFile(path.join(outputDir, 'bin', name), 'utf8');
    assert.equal(text.split('\n')[0], '#!/bin/sh', name);
    assert.doesNotMatch(text, new RegExp(toolRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), name);
  }
  // No copied text file still names the global installation.
  const leftovers = [];
  const scan = async (relative) => {
    for (const item of await readdir(path.join(outputDir, relative), { withFileTypes: true })) {
      const next = relative ? path.join(relative, item.name) : item.name;
      const child = path.join(outputDir, next);
      const info = await lstat(child);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) { await scan(next); continue; }
      if (!info.isFile() || info.size > 512 * 1024) continue;
      const bytes = await readFile(child);
      if (bytes.includes(0)) continue;
      if (bytes.toString('utf8').includes(toolRoot)) leftovers.push(next);
    }
  };
  await scan('');
  assert.deepEqual(leftovers, [], 'a global path in the tree makes the digest host-specific');
  // The manifest the verifier requires is written, and its digest matches.
  const manifest = JSON.parse(await readFile(path.join(outputDir, VIBE_RUNTIME_MANIFEST), 'utf8'));
  assert.equal(manifest.closure.sha256, built.sha256);
  assert.equal(await vibeTreeDigest(outputDir), built.sha256);
  // Every remaining symlink stays inside.
  const walk = async (relative) => {
    for (const item of await readdir(path.join(outputDir, relative), { withFileTypes: true })) {
      const next = relative ? path.join(relative, item.name) : item.name;
      const child = path.join(outputDir, next);
      const info = await lstat(child);
      if (info.isSymbolicLink()) {
        assert.ok((await realpath(child)).startsWith(outputDir + path.sep), `${next} escapes`);
        continue;
      }
      if (info.isDirectory()) await walk(next);
    }
  };
  await walk('');
});

test('executable Python library entries retain a private relocatable launcher', async (t) => {
  const home_ = await home(t), toolRoot = path.join(home_, 'tool'), install = path.join(home_, 'python-install');
  const bin = path.join(install, 'bin'), stdlib = path.join(install, 'lib/python3.14');
  const site = path.join(toolRoot, 'lib/python3.14/site-packages');
  await mkdir(path.join(toolRoot, 'bin'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(stdlib, 'encodings'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(site, 'example'), { recursive: true, mode: 0o700 });
  await mkdir(bin, { recursive: true, mode: 0o700 });
  await writeFile(path.join(stdlib, 'encodings/__init__.py'), '# fixture\n');
  await writeFile(path.join(bin, 'python3.14'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await symlink(path.join(bin, 'python3.14'), path.join(toolRoot, 'bin/python'));
  await writeFile(path.join(toolRoot, 'pyvenv.cfg'), `home = ${bin}\n`);
  await writeFile(path.join(toolRoot, 'bin/vibe-acp'), `#!${path.join(toolRoot, 'bin/python')}\nprint(1)\n`, { mode: 0o755 });
  const body = '"""Fixture module."""\nfrom __future__ import annotations\nanswer: MissingType = 42\n';
  await writeFile(path.join(stdlib, 'encodings/demo.py'), `#!/usr/bin/env python3\n${body}`, { mode: 0o755 });
  await writeFile(path.join(site, 'example/demo.py'), `#!/usr/bin/env python\n${body}`, { mode: 0o755 });
  // A large executable file without a shebang was already permitted; it does
  // not need the bounded script rewrite and must not be rejected by it.
  await writeFile(path.join(site, 'example/large.py'), Buffer.alloc(512 * 1024 + 1, 0x23), { mode: 0o755 });

  const outputDir = path.join(home_, 'out');
  const first = await buildVibeClosureSource({ toolRoot, outputDir });
  const second = await buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'other-out') });
  assert.equal(first.sha256, second.sha256, 'generated library launchers depend on the output path');
  for (const relative of ['runtime/lib/python3.14/encodings/demo.py', 'lib/python3.14/site-packages/example/demo.py']) {
    const file = path.join(outputDir, relative);
    const wrapper = await readFile(file, 'utf8');
    assert.equal(wrapper.split('\n')[0], '#!/bin/sh');
    assert.ok((await lstat(file)).mode & 0o111, `${relative} lost direct execution`);
    assert.match(wrapper, /runtime\/bin\/python3/u);
    assert.doesNotMatch(wrapper, /#!.*\/usr\/bin\/env/u);
    const companion = await readFile(file + '.vibe-source', 'utf8');
    assert.ok(companion.includes(body));
    assert.equal((await lstat(file + '.vibe-source')).mode & 0o111, 0);
  }
  const alias = path.join(stdlib, 'alias.py');
  await symlink('encodings/demo.py', alias);
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'alias-out') }),
    /VIBE_CLOSURE_SCRIPT_ALIAS_UNSUPPORTED/u);
  await rm(alias);
  const sameDirectoryAlias = path.join(stdlib, 'encodings/alias.py');
  await symlink('demo.py', sameDirectoryAlias);
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'same-alias-out') }),
    /VIBE_CLOSURE_SCRIPT_ALIAS_UNSUPPORTED/u);
  await rm(sameDirectoryAlias);
  const nested = path.join(stdlib, 'encodings/nested');
  await mkdir(nested);
  await writeFile(path.join(nested, 'nested.py'), `#!/usr/bin/env python3\n${body}`, { mode: 0o755 });
  const directoryAlias = path.join(stdlib, 'shortcut');
  await symlink('encodings/nested', directoryAlias);
  await buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'directory-alias-out') });
  await rm(directoryAlias);
  await rm(nested, { recursive: true });
  const collision = path.join(site, 'example/demo.py.vibe-source');
  await writeFile(collision, 'pre-existing source\n');
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'collision-out') }),
    /VIBE_CLOSURE_LAUNCHER_COLLISION/u);
  await rm(collision);
  const script = path.join(site, 'example/demo.py');
  await writeFile(script, `#!/usr/bin/env python3.99\n${body}`, { mode: 0o755 });
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'version-out') }),
    /VIBE_CLOSURE_SCRIPT_VERSION_MISMATCH/u);
  await writeFile(script, `#!/usr/bin/env python3 -I\n${body}`, { mode: 0o755 });
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'option-out') }),
    /VIBE_CLOSURE_UNPINNED_INTERPRETER/u);
  await writeFile(script, Buffer.concat([Buffer.from('#!/usr/bin/env python3\n'), Buffer.alloc(512 * 1024, 0x23)]));
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'large-script-out') }),
    /VIBE_CLOSURE_SCRIPT_TOO_LARGE/u);
  await rm(script);
  for (let index = 0; index < 65; index++) {
    await writeFile(path.join(site, `example/script-${index}.py`), `#!/usr/bin/env python3\n${body}`, { mode: 0o755 });
  }
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'many-scripts-out') }),
    /VIBE_CLOSURE_SCRIPT_LIMIT/u);
});

test('the closure builder refuses an unpinned external script interpreter', async (t) => {
  const home_ = await home(t);
  const toolRoot = path.join(home_, 'tool');
  const install = path.join(home_, 'python-install');
  const bin = path.join(install, 'bin');
  await mkdir(path.join(toolRoot, 'bin'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(toolRoot, 'lib/python3.14/site-packages'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(install, 'lib/python3.14/encodings'), { recursive: true, mode: 0o700 });
  await mkdir(bin, { recursive: true, mode: 0o700 });
  await writeFile(path.join(install, 'lib/python3.14/encodings/__init__.py'), '# fixture\n');
  await writeFile(path.join(bin, 'python3.14'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await symlink(path.join(bin, 'python3.14'), path.join(toolRoot, 'bin/python'));
  await writeFile(path.join(toolRoot, 'pyvenv.cfg'), `home = ${bin}\n`);
  await writeFile(path.join(toolRoot, 'bin/vibe-acp'), `#!${path.join(toolRoot, 'bin/python')}\nprint(1)\n`, { mode: 0o755 });
  for (const [index, shebang] of ['#!/bin/echo', '#!/usr/bin/env python3', '#!/usr/bin/python3'].entries()) {
    await writeFile(path.join(toolRoot, 'bin/unpinned'), `${shebang}\nprint(2)\n`, { mode: 0o755 });
    await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, `out-${index}`) }),
      /VIBE_CLOSURE_UNPINNED_INTERPRETER/u);
  }
});

test('the builder refuses a symlink to an unrelated private file', async (t) => {
  const home_ = await home(t);
  const toolRoot = path.join(home_, 'tool');
  const install = path.join(home_, 'python-install');
  const shared = path.join(install, 'bin');
  await mkdir(path.join(toolRoot, 'bin'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(toolRoot, 'lib'), { recursive: true, mode: 0o700 });
  await mkdir(shared, { recursive: true, mode: 0o700 });
  await mkdir(path.join(install, 'lib', 'python3.14', 'encodings'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(install, 'lib', 'python3.14', 'encodings', '__init__.py'), '# encodings\n');
  await writeFile(path.join(shared, 'python3.14'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(path.join(toolRoot, 'bin/vibe-acp'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(path.join(toolRoot, 'pyvenv.cfg'), `home = ${shared}\n`);
  await symlink(path.join(shared, 'python3.14'), path.join(toolRoot, 'bin/python'));
  // A link to a private file outside the reviewed interpreter home.
  const secret = path.join(home_, 'private-notes.txt');
  await writeFile(secret, 'do not copy me\n');
  await symlink(secret, path.join(toolRoot, 'lib/leak'));
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'out') }),
    /SOURCE_ESCAPES/u);
});

test('the builder refuses a source that is not a uv tool layout', async (t) => {
  const home_ = await home(t);
  const toolRoot = path.join(home_, 'tool');
  await mkdir(toolRoot, { recursive: true, mode: 0o700 });
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'out') }),
    /SOURCE_INVALID/u);
});

test('the closure builder refuses an existing output or an escaping source', async (t) => {
  const home_ = await home(t);
  const toolRoot = path.join(home_, 'tool');
  await mkdir(toolRoot, { recursive: true, mode: 0o700 });
  const outputDir = path.join(home_, 'out');
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir }), /OUTPUT_EXISTS/u);
  await assert.rejects(buildVibeClosureSource({ toolRoot: 'rel', outputDir: path.join(home_, 'x') }),
    /SOURCE_INVALID/u);
});

test('two builds in different scratch roots produce the same digest', async (t) => {
  const home_ = await home(t);
  const make = async (label) => {
    const toolRoot = path.join(home_, `tool-${label}`);
    const install = path.join(home_, 'python-install');
    const bin = path.join(install, 'bin');
    await mkdir(path.join(toolRoot, 'bin'), { recursive: true, mode: 0o700 });
    await mkdir(bin, { recursive: true, mode: 0o700 });
    await mkdir(path.join(install, 'lib', 'python3.14', 'encodings'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(toolRoot, 'lib', 'python3.14', 'site-packages'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(install, 'lib', 'python3.14', 'encodings', '__init__.py'), '# encodings\n');
    await writeFile(path.join(bin, 'python3.14'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(path.join(toolRoot, 'bin/vibe-acp'),
      `#!${path.join(bin, 'python3.14')}\nimport sys\n`, { mode: 0o755 });
    await writeFile(path.join(toolRoot, 'pyvenv.cfg'), `home = ${bin}\n`);
    await symlink(path.join(bin, 'python3.14'), path.join(toolRoot, 'bin/python'));
    return toolRoot;
  };
  const first = await buildVibeClosureSource({ toolRoot: await make('a'), outputDir: path.join(home_, 'scratch-a', 'closure') });
  const second = await buildVibeClosureSource({ toolRoot: await make('b'), outputDir: path.join(home_, 'scratch-b', 'closure') });
  // The digests must match, or a published pin could never be reproduced.
  assert.equal(first.sha256, second.sha256);
});

test('a forged pyvenv home without CPython topology is refused', async (t) => {
  const home_ = await home(t);
  const toolRoot = path.join(home_, 'tool');
  await mkdir(path.join(toolRoot, 'bin'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(toolRoot, 'bin/vibe-acp'), '#!/bin/sh\n', { mode: 0o755 });
  // `home` points at the user's home, which has no lib/python3.X/encodings.
  await writeFile(path.join(toolRoot, 'pyvenv.cfg'), `home = ${home_}\n`);
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'out') }),
    /INTERPRETER_INCOMPLETE/u);
});

test('a manifest cannot select a different executable for the same digest', async (t) => {
  const home_ = await home(t);
  const { root, digest } = await staged(home_);
  const manifestPath = path.join(root, VIBE_RUNTIME_MANIFEST);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  // Change ONLY the manifest. `runtime/bin/python3` already exists and is
  // executable, so a generic "is an executable inside the tree" check would
  // accept it; the tree digest is untouched because the manifest is excluded.
  assert.equal(await vibeTreeDigest(root), digest, 'the tree must be unchanged');
  await writeFile(manifestPath, JSON.stringify({ ...manifest, entry: VIBE_RUNTIME_INTERPRETER }));
  assert.equal(await vibeTreeDigest(root), digest, 'still unchanged after the manifest edit');
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_MANIFEST_INVALID/u);
  // The interpreter field is bound the same way.
  await writeFile(manifestPath, JSON.stringify({ ...manifest, interpreter: VIBE_RUNTIME_ENTRY }));
  assert.equal(await vibeTreeDigest(root), digest);
  await assert.rejects(verifyRetainedVibe({ home: home_, expected: digest }),
    /VIBE_RETAINED_CLI_MANIFEST_INVALID/u);
});

// The reviewer's point stands - a production pin is not needed to test a private
// runtime - but this host's `python3` resolves to a system prefix (`/usr`), and
// copying that is exactly what the builder now refuses. A real private-runtime
// startup test therefore needs a `uv`-managed interpreter, which this host does
// not expose to the test process. Recorded as Pending Verification.
test('the builder refuses a shared system prefix as the interpreter', async (t) => {
  const home_ = await home(t);
  const toolRoot = path.join(home_, 'tool');
  await mkdir(path.join(toolRoot, 'bin'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(toolRoot, 'bin/vibe-acp'), '#!/bin/sh\n', { mode: 0o755 });
  // `home` names a system bin, whose parent is a shared prefix.
  await writeFile(path.join(toolRoot, 'pyvenv.cfg'), 'home = /usr/bin\n');
  await symlink('/usr/bin/python3', path.join(toolRoot, 'bin/python'));
  await assert.rejects(buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'out') }),
    /INTERPRETER_NOT_PRIVATE|INTERPRETER_INCOMPLETE/u);
});

test('the real Vibe interpreter locates its relocated stdlib in isolated no-site mode', async t => {
  const workspace = await privateDiskBackedWorkspace();
  if (workspace.reason !== null) { t.skip(workspace.reason); return; }
  const tool = path.join(os.homedir(), '.local/share/uv/tools/mistral-vibe');
  let interpreter;
  try { interpreter = await realpath(path.join(tool, 'bin/python')); }
  catch { t.skip('the installed Vibe tool has no interpreter link'); return; }
  const version = path.basename(interpreter);
  assert.match(version, /^python3\.\d+$/u);
  const sourceRoot = path.dirname(path.dirname(interpreter));
  const sourceLib = path.join(sourceRoot, 'lib', version);
  assert.equal((await lstat(path.join(sourceLib, 'encodings/__init__.py'))).isFile(), true);
  const interpreterDigest = await fileSha256(interpreter);
  t.diagnostic(`source interpreter SHA-256: ${interpreterDigest}`);
  const root = await home(t);
  const probe = `import encodings, json, os, sys, _ssl, _sqlite3, zlib\n` +
    `print(json.dumps({'executable':sys.executable,'encodings':encodings.__file__,` +
    `'path':sys.path,'isolated':sys.flags.isolated,'ignore_environment':sys.flags.ignore_environment,` +
    `'no_site':sys.flags.no_site,'no_bytecode':sys.flags.dont_write_bytecode,` +
    `'source_hidden':not os.path.exists(${JSON.stringify(sourceRoot)}),` +
    `'tool_hidden':not os.path.exists(${JSON.stringify(tool)})}))`;
  for (const name of ['relocated-one', 'relocated-two']) {
    const runtime = path.join(root, name, 'runtime');
    await mkdir(path.join(runtime, 'bin'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(runtime, 'lib'), { recursive: true, mode: 0o700 });
    await copyFile(interpreter, path.join(runtime, 'bin/python3'));
    await chmod(path.join(runtime, 'bin/python3'), 0o755);
    assert.equal(await fileSha256(path.join(runtime, 'bin/python3')), interpreterDigest);
    await cp(sourceLib, path.join(runtime, 'lib', version), { recursive: true, verbatimSymlinks: true,
      filter: source => path.basename(source) !== '__pycache__' });
    const before = await vibeTreeDigest(runtime);
    t.diagnostic(`${name} copied runtime SHA-256: ${before}`);
    const result = spawnSync('/usr/bin/bwrap', ['--die-with-parent', '--unshare-user', '--unshare-pid',
      '--unshare-net', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
      '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev',
      '--ro-bind', runtime, '/closure', '--chdir', '/closure', '--', '/closure/bin/python3',
      '-I', '-S', '-B', '-c', probe], { encoding: 'utf8', timeout: 30000,
      env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LANG: 'C.UTF-8',
        PYTHONHOME: '/outside', PYTHONPATH: '/outside', PYTHONSTARTUP: '/outside' } });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    const observed = JSON.parse(result.stdout);
    assert.equal(observed.executable, '/closure/bin/python3');
    assert.equal(observed.encodings, `/closure/lib/${version}/encodings/__init__.py`);
    assert.ok(observed.path.length > 0 && observed.path.every(entry => entry.startsWith('/closure/')));
    assert.deepEqual([observed.isolated, observed.ignore_environment, observed.no_site, observed.no_bytecode], [1, 1, 1, 1]);
    assert.equal(observed.source_hidden, true);
    assert.equal(observed.tool_hidden, true);
    assert.equal(await vibeTreeDigest(runtime), before, 'the relocated interpreter changed its closure');
  }
  assert.equal(await fileSha256(interpreter), interpreterDigest, 'the source interpreter changed during the fixture');
});

test('the isolated Vibe bootstrap admits closure-owned paths and the reviewed uv hook', async t => {
  const workspace = await privateDiskBackedWorkspace();
  if (workspace.reason !== null) { t.skip(workspace.reason); return; }
  const installedTool = path.join(os.homedir(), '.local/share/uv/tools/mistral-vibe');
  let interpreter;
  try { interpreter = await realpath(path.join(installedTool, 'bin/python')); }
  catch { t.skip('the installed Vibe tool has no interpreter link'); return; }
  const version = path.basename(interpreter);
  assert.match(version, /^python3\.\d+$/u);
  const sourceRoot = path.dirname(path.dirname(interpreter));
  const root = await home(t);
  const fixturePython = path.join(root, 'fixture-python');
  const fixtureBin = path.join(fixturePython, 'bin');
  const fixtureLib = path.join(fixturePython, 'lib', version);
  const tool = path.join(root, 'fixture-tool');
  const sourceSite = path.join(tool, 'lib', version, 'site-packages');
  await mkdir(fixtureBin, { recursive: true, mode: 0o700 });
  await mkdir(path.dirname(fixtureLib), { recursive: true, mode: 0o700 });
  await copyFile(interpreter, path.join(fixtureBin, version));
  await chmod(path.join(fixtureBin, version), 0o755);
  await symlink(version, path.join(fixtureBin, 'python3'));
  await cp(path.join(sourceRoot, 'lib', version), fixtureLib, { recursive: true, verbatimSymlinks: true,
    filter: source => path.basename(source) !== '__pycache__' });
  await mkdir(path.join(tool, 'bin'), { recursive: true, mode: 0o700 });
  await mkdir(sourceSite, { recursive: true, mode: 0o700 });
  await writeFile(path.join(sourceSite, 'fake_vibe.py'), 'VALUE = 42\n');
  const installedSite = path.join(installedTool, 'lib', version, 'site-packages');
  let reviewedHookAvailable = false;
  let hook = null, pth = null;
  try {
    hook = await readFile(path.join(installedSite, '_virtualenv.py'));
    pth = await readFile(path.join(installedSite, '_virtualenv.pth'));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (hook && pth && createHash('sha256').update(hook).digest('hex') ===
      '6cf30c56faf2a55228914dbbd17f8088ed371ebb08f5e7fa6fd931f913fcaf1d' &&
      pth.equals(Buffer.from('import _virtualenv'))) {
    await writeFile(path.join(sourceSite, '_virtualenv.py'), hook);
    await writeFile(path.join(sourceSite, '_virtualenv.pth'), pth);
    reviewedHookAvailable = true;
  }
  await writeFile(path.join(tool, 'pyvenv.cfg'),
    `home = ${fixtureBin}\nversion_info = ${version.slice('python'.length)}.0\n`);
  await symlink(path.join(fixtureBin, version), path.join(tool, 'bin/python'));
  const entry = `import fake_vibe, json, os, sys\n` +
    `extra = None\nif '--extra' in sys.argv:\n import chosen\n extra = chosen.VALUE\n` +
    `print(json.dumps({'flags':[sys.flags.isolated,sys.flags.no_site,sys.flags.dont_write_bytecode],` +
    `'executable':sys.executable,'module':fake_vibe.__file__,'path':sys.path,'extra':extra,` +
    `'python_env':[key for key in os.environ if key.startswith('PYTHON')],` +
    `'uv_hook':any(getattr(item, '__module__', '') == '_virtualenv' for item in sys.meta_path),` +
    `'source_hidden':not os.path.exists(${JSON.stringify(sourceRoot)}),` +
    `'tool_hidden':not os.path.exists(${JSON.stringify(installedTool)})}))\n`;
  await writeFile(path.join(tool, 'bin/vibe-acp'), `#!${path.join(fixtureBin, version)}\n${entry}`, { mode: 0o755 });
  const closure = path.join(root, 'closure');
  const built = await buildVibeClosureSource({ toolRoot: tool, outputDir: closure });
  const site = path.join(closure, 'lib', version, 'site-packages');
  const sandbox = (...command) => spawnSync('/usr/bin/bwrap', ['--die-with-parent', '--unshare-user', '--unshare-pid',
    '--unshare-net', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev',
    '--ro-bind', closure, '/closure', '--chdir', '/closure', '--', ...command],
  { encoding: 'utf8', timeout: 30000, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LANG: 'C.UTF-8',
    PYTHONHOME: '/outside', PYTHONPATH: '/outside', PYTHONBREAKPOINT: 'outside' } });
  const run = (...args) => sandbox('/closure/bin/vibe-acp', ...args);

  const baseline = run();
  assert.equal(baseline.status, 0, baseline.stderr || baseline.error?.message);
  const observed = JSON.parse(baseline.stdout);
  assert.deepEqual(observed.flags, [1, 1, 1]);
  assert.equal(observed.executable, '/closure/runtime/bin/python3');
  assert.equal(observed.module, `/closure/lib/${version}/site-packages/fake_vibe.py`);
  assert.ok(observed.path.every(item => item.startsWith('/closure/')));
  assert.deepEqual(observed.python_env, []);
  assert.equal(observed.uv_hook, reviewedHookAvailable);
  assert.equal(observed.source_hidden, true);
  assert.equal(observed.tool_hidden, true);
  assert.equal(await vibeTreeDigest(closure), built.sha256, 'baseline execution changed the closure');
  if (reviewedHookAvailable) {
    const hook = path.join(site, '_virtualenv.py');
    const original = await readFile(hook);
    await writeFile(hook, Buffer.concat([original, Buffer.from('\n# altered\n')]));
    const rejected = run();
    assert.equal(rejected.status, 78, rejected.stderr || rejected.error?.message);
    assert.match(rejected.stderr, /^VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED$/mu);
    await writeFile(hook, original);
    assert.equal(await vibeTreeDigest(closure), built.sha256, 'restored fixture changed the closure');
  } else t.diagnostic('reviewed uv 0.9.8 hook unavailable; isolated hook-positive case not exercised');
  const bootstrap = '/closure/libexec/vibe-bootstrap.py';
  const validSite = `/closure/lib/${version}/site-packages`;
  const validEntry = '/closure/libexec/vibe-acp-entry.py';
  for (const [args, reason] of [
    [['-I', '-S', bootstrap, validSite, validEntry], 'VIBE_BOOTSTRAP_MODE_INVALID'],
    [['-I', '-S', '-B', bootstrap, '/usr', validEntry], 'VIBE_BOOTSTRAP_SITE_INVALID'],
    [['-I', '-S', '-B', bootstrap, validSite, '/usr/bin/python3'], 'VIBE_BOOTSTRAP_ENTRY_INVALID'],
  ]) {
    const refused = sandbox('/closure/runtime/bin/python3', ...args);
    assert.equal(refused.status, 78, refused.stderr || refused.error?.message);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, new RegExp(`^${reason}$`, 'mu'));
  }
  const otherInterpreter = sandbox('/usr/bin/python3', '-I', '-S', '-B', bootstrap, validSite, validEntry);
  assert.equal(otherInterpreter.status, 78, otherInterpreter.stderr || otherInterpreter.error?.message);
  assert.match(otherInterpreter.stderr, /^VIBE_BOOTSTRAP_INTERPRETER_INVALID$/mu);

  for (const [dir, value] of [['first', 'first'], ['second', 'second']]) {
    await mkdir(path.join(site, dir));
    await writeFile(path.join(site, dir, 'chosen.py'), `VALUE = '${value}'\n`);
  }
  await writeFile(path.join(site, '20-second.pth'), 'second\n');
  await writeFile(path.join(site, '10-first.pth'), '# comment\n\nfirst\n');
  const ordered = run('--extra');
  assert.equal(ordered.status, 0, ordered.stderr || ordered.error?.message);
  assert.equal(JSON.parse(ordered.stdout).extra, 'first');

  const bad = path.join(site, '00-bad.pth');
  for (const [content, reason] of [
    ['import os; print("PTH_EXECUTED")\n', 'VIBE_BOOTSTRAP_PTH_EXECUTABLE'],
    ['import _virtualenv\n', 'VIBE_BOOTSTRAP_PTH_EXECUTABLE'],
    ['/usr\n', 'VIBE_BOOTSTRAP_PTH_PATH'],
    ['../outside\n', 'VIBE_BOOTSTRAP_PTH_PATH'],
    ['missing\n', 'VIBE_BOOTSTRAP_PTH_PATH'],
    ['x'.repeat(4097) + '\n', 'VIBE_BOOTSTRAP_PTH_PATH'],
    ['\n'.repeat(4097), 'VIBE_BOOTSTRAP_PTH_LIMIT'],
    ['x'.repeat(256 * 1024 + 1), 'VIBE_BOOTSTRAP_PTH_LIMIT'],
  ]) {
    await writeFile(bad, content);
    const refused = run();
    assert.equal(refused.status, 78, refused.stderr || refused.error?.message);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, new RegExp(`^${reason}$`, 'mu'));
  }
  await rm(bad);
  await symlink('/usr', path.join(site, 'escape'));
  await writeFile(bad, 'escape\n');
  const escaped = run();
  assert.equal(escaped.status, 78, escaped.stderr || escaped.error?.message);
  assert.match(escaped.stderr, /^VIBE_BOOTSTRAP_PTH_PATH$/mu);
  await rm(bad);
  await symlink('/usr/share/zoneinfo/UTC', bad);
  const linkedPth = run();
  assert.equal(linkedPth.status, 78, linkedPth.stderr || linkedPth.error?.message);
  assert.match(linkedPth.stderr, /^VIBE_BOOTSTRAP_PTH_INVALID$/mu);
  await rm(bad);
  await writeFile(bad, Buffer.from([0xff]));
  const invalidUtf8 = run();
  assert.equal(invalidUtf8.status, 78, invalidUtf8.stderr || invalidUtf8.error?.message);
  assert.match(invalidUtf8.stderr, /^VIBE_BOOTSTRAP_PTH_INVALID$/mu);
  await rm(bad);
  const extras = [];
  for (let index = 0; index < 127; index++) {
    const file = path.join(site, `extra-${index}.pth`);
    await writeFile(file, '');
    extras.push(file);
  }
  const tooMany = run();
  assert.equal(tooMany.status, 78, tooMany.stderr || tooMany.error?.message);
  assert.match(tooMany.stderr, /^VIBE_BOOTSTRAP_PTH_LIMIT$/mu);
  await Promise.all(extras.map(file => rm(file)));
});

// The goal's pre-pin test. It binds the interpreter the installed Vibe tool
// actually uses - not the first uv installation on the host - and asserts that
// the retained entry runs from the closure rather than through a source path.
test('a real Vibe-interpreter closure starts and imports only from its own venv', async (t) => {
  // This copies a real interpreter, so the workspace must actually be private
  // and disk-backed - not merely a path that is not literally /tmp.
  const workspace = await privateDiskBackedWorkspace();
  if (workspace.reason !== null) { t.skip(workspace.reason); return; }
  // Finding 1: the interpreter is the one the installed Vibe tool links to.
  const vibeTool = path.join(os.homedir(), '.local/share/uv/tools/mistral-vibe');
  let interpreter = null, installRoot = null, version = null;
  try {
    interpreter = await realpath(path.join(vibeTool, 'bin/python'));
    installRoot = path.dirname(path.dirname(interpreter));
    version = path.basename(interpreter).replace(/^python/u, 'python');
  } catch { interpreter = null; }
  if (interpreter === null) { t.skip('the installed Vibe tool has no interpreter link'); return; }
  // The identity is asserted, not assumed: a different interpreter would make
  // the result unattributable to the Vibe route.
  assert.match(version, /^python3\.\d+$/u, `unexpected interpreter ${interpreter}`);
  assert.equal(await lstat(path.join(installRoot, 'lib', version, 'encodings', '__init__.py'))
    .then(() => true, () => false), true, `${installRoot} is not a CPython installation`);
  t.diagnostic(`Vibe interpreter: ${interpreter} (${version})`);

  const home_ = await home(t);
  const toolRoot = path.join(home_, 'uv-tool');
  await mkdir(path.join(toolRoot, 'bin'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(toolRoot, 'lib', version, 'site-packages', 'vibetest'), { recursive: true, mode: 0o700 });
  // A package that exists only in the tool venv, never in the base interpreter.
  await writeFile(path.join(toolRoot, 'lib', version, 'site-packages', 'vibetest', '__init__.py'),
    'VALUE = 4242\n');
  const libraryDir = path.join(toolRoot, 'lib', version, 'site-packages', 'vibetest');
  await writeFile(path.join(libraryDir, 'executable.py'), [
    '#!/usr/bin/env python3',
    '"""Private library documentation."""',
    'from __future__ import annotations',
    'answer: MissingType = 42',
    'if __name__ == "__main__":',
    ' import json, sys',
    ' print(json.dumps({"executable": sys.executable, "file": __file__, "args": sys.argv[1:]}))',
    '',
  ].join('\n'), { mode: 0o755 });
  await writeFile(path.join(libraryDir, 'plain.py'), '#!/usr/bin/env python\nvalue = 1\n', { mode: 0o755 });
  const aliasedDirectory = path.join(libraryDir, 'nested', 'target');
  await mkdir(aliasedDirectory, { recursive: true });
  await writeFile(path.join(aliasedDirectory, '__init__.py'), '');
  await writeFile(path.join(aliasedDirectory, 'sibling_helper.py'), 'VALUE = 73\n');
  await writeFile(path.join(aliasedDirectory, 'probe.py'), [
    '#!/usr/bin/env python3',
    '"""Directory alias module."""',
    'if __name__ == "__main__":',
    ' import json, sys, sibling_helper',
    ' print(json.dumps({"file": __file__, "argv0": sys.argv[0], "sibling": sibling_helper.VALUE}))',
    '',
  ].join('\n'), { mode: 0o755 });
  await symlink('nested/target', path.join(libraryDir, 'shortcut'));
  const oddName = "odd'; touch VIBE_SHOULD_NOT_EXIST; #.py";
  await writeFile(path.join(libraryDir, oddName), '#!/usr/bin/env python3\nprint("safe name")\n', { mode: 0o755 });
  await writeFile(path.join(toolRoot, 'pyvenv.cfg'), `home = ${path.join(installRoot, 'bin')}\n`);
  // The entry prints the executable and the module path, so the test can assert
  // both came from the retained tree rather than from any source path.
  for (const name of ['vibe-acp', 'vibe']) {
    await writeFile(path.join(toolRoot, 'bin', name),
      `#!${interpreter}\nimport vibetest, vibetest.executable, vibetest.plain, vibetest.shortcut.probe, sys\nprint(sys.executable)\nprint(vibetest.__file__)\nprint(vibetest.VALUE)\nprint(vibetest.executable.__doc__)\nprint(vibetest.executable.__annotations__['answer'])\nprint(vibetest.plain.__doc__)\nprint(vibetest.shortcut.probe.__doc__)\n`,
      { mode: 0o755 });
  }
  await symlink(interpreter, path.join(toolRoot, 'bin/python'));

  const built = await buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'build', 'closure') });
  const published = await provisionRetainedVibe({ home: home_, source: built.outputDir, expected: built.sha256 });
  assert.equal(published.status, 'candidate-prepared');
  await rm(path.join(home_, 'build'), { recursive: true, force: true });

  const env = { PATH: '/usr/bin:/bin', HOME: home_, PYTHONNOUSERSITE: '1', LANG: 'C.UTF-8' };
  for (const name of ['vibe-acp', 'vibe']) {
    const run = spawnSync(path.join(published.root, 'bin', name), [], { encoding: 'utf8', env });
    assert.equal(run.status, 0, `${name} stderr: ${run.stderr}`);
    const [executable, modulePath, value, documentation, annotation, plainDocumentation, aliasDocumentation] = run.stdout.trim().split('\n');
    // Finding 2: the executable and the imported module must both live inside
    // the retained closure. An absolute source path would show up here.
    assert.ok(executable.startsWith(published.root + path.sep), `${name} ran ${executable}`);
    assert.ok(modulePath.startsWith(published.root + path.sep), `${name} imported ${modulePath}`);
    assert.equal(value, '4242');
    assert.equal(documentation, 'Private library documentation.');
    assert.equal(annotation, 'MissingType');
    assert.equal(plainDocumentation, 'None');
    assert.equal(aliasDocumentation, 'Directory alias module.');
    // The source interpreter is still reachable by absolute path, but the
    // closure did not use it.
    assert.notEqual(executable, interpreter);
  }

  const site = path.join(published.root, 'lib', version, 'site-packages', 'vibetest');
  const script = path.join(site, 'executable.py');
  const direct = spawnSync(script, ['one', 'two words'], { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(direct.status, 0, direct.stderr);
  const directResult = JSON.parse(direct.stdout);
  assert.equal(directResult.executable, path.join(published.root, 'runtime/bin/python3'));
  assert.equal(directResult.file, script);
  assert.deepEqual(directResult.args, ['one', 'two words']);
  const aliasScript = path.join(site, 'shortcut/probe.py');
  const alias = spawnSync(aliasScript, [], { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(alias.status, 0, alias.stderr);
  assert.deepEqual(JSON.parse(alias.stdout), { file: aliasScript, argv0: aliasScript, sibling: 73 });
  const relativeAlias = spawnSync('./shortcut/probe.py', [], { encoding: 'utf8', env, cwd: site, timeout: 30000 });
  assert.equal(relativeAlias.status, 0, relativeAlias.stderr);
  assert.deepEqual(JSON.parse(relativeAlias.stdout), { file: './shortcut/probe.py', argv0: './shortcut/probe.py', sibling: 73 });
  const scriptRelative = path.join('lib', version, 'site-packages', 'vibetest', 'executable.py');
  const entryName = 'python-script-' + createHash('sha256').update(scriptRelative).digest('hex') + '-entry.py';
  const wrongTarget = spawnSync(path.join(published.root, 'runtime/bin/python3'), [
    '-I', '-S', '-B', path.join(published.root, 'libexec/vibe-bootstrap.py'),
    path.join(published.root, 'lib', version, 'site-packages'),
    path.join(published.root, 'libexec', entryName), aliasScript,
  ], { encoding: 'utf8', env, timeout: 30000 });
  assert.notEqual(wrongTarget.status, 0);
  assert.match(wrongTarget.stderr, /VIBE_CLOSURE_SCRIPT_TARGET_INVALID/u);
  const outsideAlias = path.join(home_, 'outside-alias.py');
  await symlink(script, outsideAlias);
  const outside = spawnSync(path.join(published.root, 'runtime/bin/python3'), [
    '-I', '-S', '-B', path.join(published.root, 'libexec/vibe-bootstrap.py'),
    path.join(published.root, 'lib', version, 'site-packages'),
    path.join(published.root, 'libexec', entryName), outsideAlias,
  ], { encoding: 'utf8', env, timeout: 30000 });
  assert.notEqual(outside.status, 0);
  assert.match(outside.stderr, /VIBE_CLOSURE_SCRIPT_TARGET_INVALID/u);
  const odd = spawnSync(path.join(site, oddName), [], { encoding: 'utf8', env, cwd: home_, timeout: 30000 });
  assert.equal(odd.status, 0, odd.stderr);
  assert.equal(odd.stdout.trim(), 'safe name');
  assert.equal(await lstat(path.join(home_, 'VIBE_SHOULD_NOT_EXIST')).then(() => true, () => false), false);
  const rot13 = path.join(published.root, 'runtime/lib', version, 'encodings/rot_13.py');
  const rot = spawnSync(rot13, [], { encoding: 'utf8', env, input: 'Hello\n', timeout: 30000 });
  assert.equal(rot.status, 0, rot.stderr);
  assert.equal(rot.stdout, 'Uryyb\n');
  assert.equal((await verifyRetainedVibe({ home: home_, expected: built.sha256 })).sha256, built.sha256);

  // The installed Vibe tool's own link is unchanged: the test never touched it.
  assert.equal(await realpath(path.join(vibeTool, 'bin/python')), interpreter);
});

test('the installed Vibe tree produces a private candidate without executing it', async (t) => {
  const workspace = await privateDiskBackedWorkspace();
  if (workspace.reason !== null) { t.skip(workspace.reason); return; }
  const toolRoot = path.join(os.homedir(), '.local/share/uv/tools/mistral-vibe');
  if (!await lstat(toolRoot).then(() => true, () => false)) { t.skip('the Vibe tool is not installed'); return; }
  if (await skipIfInstalledVibeIsNotLegacy(t, toolRoot)) return;
  const interpreter = await realpath(path.join(toolRoot, 'bin/python'));
  const version = path.basename(interpreter);
  assert.match(version, /^python3\.\d+$/u);
  const interpreterRoot = path.dirname(path.dirname(interpreter));
  const relatives = [];
  for (const [sourceRoot, destination] of [
    [path.join(interpreterRoot, 'lib', version), `runtime/lib/${version}`],
    [path.join(toolRoot, 'lib', version, 'site-packages'), `lib/${version}/site-packages`],
  ]) {
    const scan = async relative => {
      for (const item of await readdir(path.join(sourceRoot, relative), { withFileTypes: true })) {
        const next = relative ? path.join(relative, item.name) : item.name;
        const file = path.join(sourceRoot, next), info = await lstat(file);
        if (info.isSymbolicLink()) continue;
        if (info.isDirectory()) { if (item.name !== '__pycache__') await scan(next); continue; }
        if (!info.isFile() || !(info.mode & 0o111) || !next.endsWith('.py')) continue;
        const handle = await fs.open(file, 'r');
        let prefix;
        try { prefix = Buffer.alloc(512); const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0); prefix = prefix.subarray(0, bytesRead); }
        finally { await handle.close(); }
        const first = prefix.toString('utf8').split('\n', 1)[0].replace(/\r$/u, '');
        if (/^#!\s*\/usr\/bin\/env[ \t]+python(?:3(?:\.\d+)?)?[ \t]*$/u.test(first)) {
          relatives.push(path.join(destination, next));
        }
      }
    };
    await scan('');
  }
  if (!relatives.length) { t.skip('the installed source has no executable env-python library entries'); return; }
  const home_ = await home(t);
  const built = await buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'build', 'closure') });
  const candidate = await provisionRetainedVibe({ home: home_, source: built.outputDir, expected: built.sha256 });
  assert.equal(candidate.status, 'candidate-prepared');
  for (const relative of relatives) {
    const file = path.join(candidate.root, relative);
    assert.equal((await readFile(file, 'utf8')).split('\n')[0], '#!/bin/sh', relative);
    assert.ok((await lstat(file)).mode & 0o111, relative);
    assert.equal((await lstat(file + '.vibe-source')).mode & 0o111, 0, relative);
  }
  assert.equal((await verifyRetainedVibe({ home: home_, expected: built.sha256 })).sha256, built.sha256);
  const { inspectVibeCandidateNative } = await import('../../scripts/acp/vibe-native-inventory.mjs');
  const native = await inspectVibeCandidateNative({ home: home_, expected: built.sha256 });
  assert.equal(native.status, 'candidate-metadata-only');
  assert.equal(native.candidateDigest, built.sha256);
  assert.ok(native.nativeFiles.length > 0, 'the copied interpreter must have native ELF metadata');
  assert.ok(native.nativeFiles.every(file => file.machine === (process.arch === 'x64' ? 62 : 183)));
  assert.equal(native.verified.abiCompatibility, false);
  assert.equal(native.verified.productionPin, false);
  t.diagnostic(JSON.stringify({ candidateDigest: native.candidateDigest, platform: native.platform,
    nativeFileCount: native.nativeFiles.length,
    declaredDependencies: [...new Set(native.nativeFiles.flatMap(file => file.needed))].sort(),
    declaredInterpreters: [...new Set(native.nativeFiles.map(file => file.interpreter).filter(Boolean))].sort() }));
  assert.equal(await realpath(path.join(toolRoot, 'bin/python')), interpreter);
});

// The checklist is explicit that a synthetic fixture does not complete Vibe.
// The real entry is limited to --version in an isolated network namespace
// without the owner's home or credentials. This does not qualify an ACP route.
test('the real installed Vibe version runs only in an isolated private closure', async (t) => {
  const workspace = await privateDiskBackedWorkspace();
  if (workspace.reason !== null) { t.skip(workspace.reason); return; }
  const toolRoot = path.join(os.homedir(), '.local/share/uv/tools/mistral-vibe');
  if (!await lstat(toolRoot).then(() => true, () => false)) { t.skip('the Vibe tool is not installed'); return; }
  if (await skipIfInstalledVibeIsNotLegacy(t, toolRoot)) return;

  const home_ = await home(t);
  const built = await buildVibeClosureSource({ toolRoot, outputDir: path.join(home_, 'build', 'closure') });
  const published = await provisionRetainedVibe({ home: home_, source: built.outputDir, expected: built.sha256 });
  assert.equal(published.status, 'candidate-prepared');
  await rm(path.join(home_, 'build'), { recursive: true, force: true });

  const sandbox = (...command) => spawnSync('/usr/bin/bwrap', [
    '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', published.root, '/closure', '--chdir', '/tmp', '--', ...command,
  ], { encoding: 'utf8', timeout: 120000, env: {
    PATH: '/usr/bin:/bin', HOME: '/tmp', XDG_CONFIG_HOME: '/tmp/config',
    XDG_CACHE_HOME: '/tmp/cache', XDG_STATE_HOME: '/tmp/state', LANG: 'C.UTF-8',
  } });
  // Argument parsing exits on --version before provider setup. The namespace
  // also prevents network contact and does not mount the user's home.
  const version = sandbox('/closure/bin/vibe-acp', '--version');
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim().split(/\s+/u).at(-1), VIBE_PRIVATE_CLI_VERSION);

  // The real `vibe` package imports, and both the executable and the module
  // come from the retained closure rather than the global tool.
  const site = (await readdir(path.join(published.root, 'lib'))).find((name) => name.startsWith('python3.'));
  assert.ok(site, 'the closure has no stdlib directory');
  // Probe only a local package import; isolated mode ignores ambient Python
  // paths and the namespace hides the installed tool's source directory.
  const probeCode = `import os, sys\nsys.path.insert(0, '/closure/lib/${site}/site-packages')\n` +
    `import vibe\nprint(sys.executable)\nprint(vibe.__file__)\nprint(not os.path.exists(${JSON.stringify(toolRoot)}))\n`;
  const probe = sandbox('/closure/runtime/bin/python3', '-I', '-S', '-B', '-c', probeCode);
  assert.equal(probe.status, 0, probe.stderr);
  const [executable, modulePath, sourceHidden] = probe.stdout.trim().split('\n');
  assert.equal(executable, '/closure/runtime/bin/python3');
  assert.ok(modulePath.startsWith('/closure/'), `imported ${modulePath}`);
  assert.equal(sourceHidden, 'True');

  // These are the installed source's six executable env-Python library
  // entries. Trace the actual direct exec in the network-isolated namespace:
  // script failures caused by unavailable optional test/GUI dependencies are
  // reported separately from which interpreter the launcher selected.
  await t.test('six installed Python entries start the retained interpreter', async subtest => {
    const tracer = spawnSync('/usr/bin/strace', ['--version'], { encoding: 'utf8', timeout: 5000,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    if (tracer.error?.code === 'ENOENT') { subtest.skip('strace is unavailable for exec identity observation'); return; }
    assert.equal(tracer.status, 0, 'strace is not usable');
    const directEntries = [
      [`runtime/lib/${site}/idlelib/pyshell.py`, '-h'],
      [`runtime/lib/${site}/encodings/rot_13.py`],
      ...['test_croniter.py', 'test_croniter_dst_repetition.py', 'test_croniter_speed.py', 'test_croniter_range.py']
        .map(name => [`lib/${site}/site-packages/croniter/tests/${name}`, '--help']),
    ];
    for (const [relative, ...args] of directEntries) {
      const script = `/closure/${relative}`;
      const run = sandbox('/usr/bin/strace', '-f', '-qq', '-e', 'trace=execve', script, ...args);
      assert.equal(run.signal, null, `${relative} did not finish`);
      assert.match(run.stderr, /execve\("\/closure\/runtime\/bin\/python3",/u,
        `${relative} did not start the retained interpreter`);
      assert.doesNotMatch(run.stderr, /execve\("\/(?:usr\/bin\/env|usr\/bin\/python[^" ]*)"/u,
        `${relative} selected an ambient interpreter`);
      if (run.status !== 0) {
        assert.match(run.stderr, /(?:ModuleNotFoundError|ImportError|TclError|IDLE can't import Tkinter)/u,
          `${relative} failed for an unclassified reason`);
        const missing = run.stderr.match(/ModuleNotFoundError: No module named ['"]([A-Za-z0-9_.]+)['"]/u)?.[1];
        subtest.diagnostic(`${relative}: retained interpreter started; ${missing ? `missing ${missing}` : 'import or GUI dependency unavailable'}`);
      } else subtest.diagnostic(`${relative}: retained interpreter started; command exited 0`);
    }
  });

  // The closure must still verify after it has run. Without -B and
  // PYTHONDONTWRITEBYTECODE the first launch rewrites .pyc files inside the
  // tree and the published digest no longer matches.
  // The digest is the stronger check: any new or rewritten file, including a
  // bytecode cache, changes it. The source stdlib already ships __pycache__
  // directories, so their presence alone proves nothing.
  const afterRun = await verifyRetainedVibe({ home: home_, expected: built.sha256 });
  assert.equal(afterRun.sha256, built.sha256);
  assert.match(modulePath, /site-packages\/vibe\//u);
});

test('a private pytz and timezone candidate runs all six Python entries directly', async t => {
  const workspace = await privateDiskBackedWorkspace();
  if (workspace.reason !== null) { t.skip(workspace.reason); return; }
  const toolRoot = path.join(os.homedir(), '.local/share/uv/tools/mistral-vibe');
  const pytz = '/usr/lib/python3/dist-packages/pytz';
  const timezone = '/usr/share/zoneinfo';
  if (!await lstat(toolRoot).then(() => true, () => false) || !await lstat(pytz).then(() => true, () => false) ||
      !await lstat(path.join(timezone, 'tzdata.zi')).then(() => true, () => false)) {
    t.skip('the installed Vibe source, local pytz, or timezone data is unavailable'); return;
  }
  if (await skipIfInstalledVibeIsNotLegacy(t, toolRoot)) return;
  const tracer = spawnSync('/usr/bin/strace', ['--version'], { encoding: 'utf8', timeout: 5000,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  if (tracer.error?.code === 'ENOENT') { t.skip('strace is unavailable for exec identity observation'); return; }
  assert.equal(tracer.status, 0, 'strace is not usable');
  const version = path.basename(await realpath(path.join(toolRoot, 'bin/python')));
  assert.match(version, /^python3\.\d+$/u);
  const home_ = await home(t), source = path.join(home_, 'prepared-source');
  // Prepare only a test-owned copy. The installed tool and system package are
  // read-only inputs; the candidate digest below is not a production pin.
  await cp(toolRoot, source, { recursive: true, verbatimSymlinks: true,
    filter: file => path.basename(file) !== '__pycache__' });
  const site = path.join(source, 'lib', version, 'site-packages');
  assert.equal(await lstat(path.join(site, 'pytz')).then(() => true, () => false), false);
  await cp(pytz, path.join(site, 'pytz'), { recursive: true, verbatimSymlinks: true,
    filter: file => path.basename(file) !== '__pycache__' });
  const privateTimezone = path.join(source, 'share', 'zoneinfo');
  await mkdir(path.dirname(privateTimezone), { recursive: true, mode: 0o700 });
  // The system localtime link points outside this candidate and is not needed
  // for a named timezone. All other copied links must pass closure validation.
  await cp(timezone, privateTimezone, { recursive: true, verbatimSymlinks: true,
    filter: file => file !== path.join(timezone, 'localtime') });
  await writeFile(path.join(privateTimezone, 'ACP_CANDIDATE_TIMEZONE'), 'fixture-only\n');
  const built = await buildVibeClosureSource({ toolRoot: source, outputDir: path.join(home_, 'build', 'closure') });
  const candidate = await provisionRetainedVibe({ home: home_, source: built.outputDir, expected: built.sha256 });
  await rm(source, { recursive: true, force: true });
  await rm(path.join(home_, 'build'), { recursive: true, force: true });
  const sandbox = (...command) => spawnSync('/usr/bin/bwrap', [
    '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind', path.join(candidate.root, 'share', 'zoneinfo'), '/usr/share/zoneinfo',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', candidate.root, '/closure', '--chdir', '/tmp', '--', ...command,
  ], { encoding: 'utf8', timeout: 120000, env: {
    PATH: '/usr/bin:/bin', HOME: '/tmp', XDG_CONFIG_HOME: '/tmp/config',
    XDG_CACHE_HOME: '/tmp/cache', XDG_STATE_HOME: '/tmp/state', LANG: 'C.UTF-8',
  } });
  const probe = sandbox('/closure/runtime/bin/python3', '-I', '-S', '-B', '-c',
    `import os, sys; sys.path.insert(0, '/closure/lib/${version}/site-packages'); import pytz; ` +
    `print(pytz.__file__); print(os.path.isfile('/usr/share/zoneinfo/ACP_CANDIDATE_TIMEZONE')); ` +
    `print(pytz.OLSON_VERSION); print(pytz.timezone('America/New_York').zone)`);
  assert.equal(probe.status, 0, probe.stderr);
  const [modulePath, candidateTimezone, olsonVersion, zone] = probe.stdout.trim().split('\n');
  assert.match(modulePath, /^\/closure\/lib\/python3\.\d+\/site-packages\/pytz\//u);
  assert.equal(candidateTimezone, 'True');
  const header = (await readFile(path.join(candidate.root, 'share/zoneinfo/tzdata.zi'), 'utf8')).split('\n', 1)[0];
  assert.equal(olsonVersion, /^#\s*version\s*(\S+)/u.exec(header)?.[1]);
  assert.equal(zone, 'America/New_York');
  const entries = [
    [`/closure/runtime/lib/${version}/idlelib/pyshell.py`, '-h'],
    [`/closure/runtime/lib/${version}/encodings/rot_13.py`],
    ...['test_croniter.py', 'test_croniter_dst_repetition.py', 'test_croniter_speed.py', 'test_croniter_range.py']
      .map(name => [`/closure/lib/${version}/site-packages/croniter/tests/${name}`, '--help']),
  ];
  for (const [script, ...args] of entries) {
    const run = sandbox('/usr/bin/strace', '-f', '-qq', '-e', 'trace=execve', script, ...args);
    assert.equal(run.status, 0, `${script}: ${run.stderr}`);
    assert.match(run.stderr, /execve\("\/closure\/runtime\/bin\/python3",/u);
    if (script.includes('/croniter/tests/')) assert.match(run.stdout, /usage:/iu);
  }
  assert.equal((await verifyRetainedVibe({ home: home_, expected: built.sha256 })).sha256, built.sha256);
  t.diagnostic('test-only pytz and timezone copies supplied the entries; provenance and a production mount remain unqualified');
});
