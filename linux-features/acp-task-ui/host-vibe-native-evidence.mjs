// Source-only evidence for an unadmitted Vibe candidate.
//
// This module reads actual ELF bytes and reports only what those bytes declare:
// the ELF interpreter, DT_NEEDED names, and DT_RPATH/DT_RUNPATH values. It does
// not resolve those declarations, inspect symbol versions, execute a candidate,
// or establish ABI compatibility, runtime behavior, egress safety, authorization,
// admission, installed qualification, or a platform pin.
//
// The candidate root and target are comparison inputs. They are not proof of
// any of the claims above, and caller-supplied metadata cannot turn them on.

import { createHash } from 'node:crypto';
import { constants as FS, promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';

import { vibeTreeDigest } from './host-vibe-retained-cli.mjs';

const VIBE_NATIVE_PARSER_FILE = 'host-vibe-elf-runtime.cjs';
const VIBE_NATIVE_PARSER_PATH = fileURLToPath(new URL(`./${VIBE_NATIVE_PARSER_FILE}`, import.meta.url));
// Pin the checked-in parser snapshot. A stable read and a digest in the report
// do not, by themselves, make arbitrary staged JavaScript trustworthy to run.
const VIBE_NATIVE_PARSER_SHA256 = '1daa9a9ceadc614f7abad741b72d0f6a3698623b1c91575f382418554a40a704';
const VIBE_NATIVE_PARSER_REQUIRE = createRequire(import.meta.url);
const VIBE_NATIVE_PARSER_MODULES = new Set([
  'node:child_process', 'node:crypto', 'node:fs', 'node:path',
]);

export const VIBE_NATIVE_EVIDENCE_SCHEMA = 1;
export const VIBE_NATIVE_EVIDENCE_STATUS = 'candidate-elf-evidence-only';
export const VIBE_NATIVE_MAX_FILE_BYTES = 192 * 1024 * 1024;
export const VIBE_NATIVE_MAX_PARSER_BYTES = 8 * 1024 * 1024;
export const VIBE_NATIVE_MAX_NATIVE_FILES = 4096;
export const VIBE_NATIVE_MAX_REPORT_BYTES = 8 * 1024 * 1024;
export const VIBE_NATIVE_TARGETS = Object.freeze({
  'linux-amd64': Object.freeze({ machine: 62, architecture: 'amd64' }),
  'linux-arm64': Object.freeze({ machine: 183, architecture: 'arm64' }),
});

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const ELF_HEADER_SIZE = 64;
const PROGRAM_HEADER_SIZE = 56;
const MAX_PROGRAM_HEADERS = 1024;
const MAX_DYNAMIC_BYTES = 64 * 1024;
const MAX_DYNAMIC_ENTRIES = 4096;
const MAX_STRING_TABLE_BYTES = 4 * 1024 * 1024;
const MAX_STRING_WORK = 8 * 1024 * 1024;
const MAX_STRING_BYTES = 4096;
const MAX_STRING_ENTRIES = 256;
const MAX_TREE_ENTRIES = 200_000;
const MAX_TREE_DEPTH = 128;
const MAX_TREE_PATH_BYTES = 4096;
const ET_EXEC = 2;
const ET_DYN = 3;
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const DT_NULL = 0n;
const DT_NEEDED = 1n;
const DT_STRTAB = 5n;
const DT_STRSZ = 10n;
const DT_RPATH = 15n;
const DT_RUNPATH = 29n;
const STAT_FIELDS = Object.freeze([
  'dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'size', 'mtimeNs', 'ctimeNs',
]);
const LIMITATIONS = Object.freeze([
  'ELF headers and declared dependency names only.',
  'PT_INTERP paths are absolute loader declarations, not resolved or verified files; a known name does not prove its ABI.',
  'DT_NEEDED and DT_RPATH/DT_RUNPATH values are not resolved; transitive dependencies are unknown.',
  'No candidate binary was executed.',
  'No ABI, runtime, egress, authorization, admission, installed qualification, or pin claim is established.',
  'The supplied candidate digest is comparison data checked before and after inspection, not a reviewed pin.',
  'The candidate tree digest is a point-in-time comparison; it does not establish continuous immutability.',
  'Parser digests identify the verified staged parser bytes compiled for this report; they do not establish ABI compatibility.',
]);

export class VibeNativeEvidenceError extends Error {
  constructor(code, message, evidence = null) {
    super(message);
    this.name = 'VibeNativeEvidenceError';
    this.code = code;
    this.evidence = evidence;
  }
}

function fail(code, message, evidence = null) {
  throw new VibeNativeEvidenceError(code, message, evidence);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function parserRequire(specifier) {
  if (!VIBE_NATIVE_PARSER_MODULES.has(specifier)) {
    throw new Error(`staged Vibe ELF parser requested unsupported module ${specifier}`);
  }
  return VIBE_NATIVE_PARSER_REQUIRE(specifier);
}
parserRequire.main = null;

// Read the parser through a nonblocking descriptor, then compile the exact
// bytes in memory. Requiring the pathname after verification would let a path
// replacement change which parser executes.
async function readStagedParserBytes() {
  let visible;
  try { visible = await fs.lstat(VIBE_NATIVE_PARSER_PATH, { bigint: true }); }
  catch {
    fail('VIBE_NATIVE_PARSER_MISSING', 'staged Vibe ELF parser is missing', {
      file: VIBE_NATIVE_PARSER_FILE,
    });
  }
  if (!visible.isFile() || visible.isSymbolicLink() || visible.nlink !== 1n ||
      (visible.mode & 0o022n) !== 0n) {
    fail('VIBE_NATIVE_PARSER_INVALID', 'staged Vibe ELF parser is not a single-link non-group/other-writable regular file', {
      file: VIBE_NATIVE_PARSER_FILE,
    });
  }
  if (visible.size < 1n || visible.size > BigInt(VIBE_NATIVE_MAX_PARSER_BYTES)) {
    fail('VIBE_NATIVE_PARSER_INVALID', 'staged Vibe ELF parser is empty or exceeds the bounded read size', {
      file: VIBE_NATIVE_PARSER_FILE, maxBytes: VIBE_NATIVE_MAX_PARSER_BYTES,
    });
  }

  let handle;
  try {
    handle = await fs.open(VIBE_NATIVE_PARSER_PATH,
      FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (error) {
    const missing = error?.code === 'ENOENT';
    fail(missing ? 'VIBE_NATIVE_PARSER_MISSING' : 'VIBE_NATIVE_PARSER_CHANGED',
      missing ? 'staged Vibe ELF parser is missing' : 'staged Vibe ELF parser changed before it was opened',
      { file: VIBE_NATIVE_PARSER_FILE });
  }

  let bytes;
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n ||
        (before.mode & 0o022n) !== 0n || before.size < 1n ||
        before.size > BigInt(VIBE_NATIVE_MAX_PARSER_BYTES)) {
      fail('VIBE_NATIVE_PARSER_INVALID', 'staged Vibe ELF parser is not a bounded single-link regular file', {
        file: VIBE_NATIVE_PARSER_FILE, maxBytes: VIBE_NATIVE_MAX_PARSER_BYTES,
      });
    }
    if (!sameStat(visible, before)) {
      fail('VIBE_NATIVE_PARSER_CHANGED', 'staged Vibe ELF parser changed before it was read', {
        file: VIBE_NATIVE_PARSER_FILE,
      });
    }

    bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (read.bytesRead === 0) {
        fail('VIBE_NATIVE_PARSER_CHANGED', 'staged Vibe ELF parser shrank while being read', {
          file: VIBE_NATIVE_PARSER_FILE,
        });
      }
      offset += read.bytesRead;
    }

    const extra = Buffer.alloc(1);
    let after;
    let current;
    try {
      after = await handle.stat({ bigint: true });
      current = await fs.lstat(VIBE_NATIVE_PARSER_PATH, { bigint: true });
    } catch {
      fail('VIBE_NATIVE_PARSER_CHANGED', 'staged Vibe ELF parser changed while being read', {
        file: VIBE_NATIVE_PARSER_FILE,
      });
    }
    if ((await handle.read(extra, 0, 1, offset)).bytesRead !== 0 ||
        !sameStat(before, after) || !sameStat(before, current)) {
      fail('VIBE_NATIVE_PARSER_CHANGED', 'staged Vibe ELF parser changed while being read', {
        file: VIBE_NATIVE_PARSER_FILE,
      });
    }
  } finally {
    try { await handle.close(); }
    catch {
      fail('VIBE_NATIVE_PARSER_CHANGED', 'staged Vibe ELF parser could not be closed after reading', {
        file: VIBE_NATIVE_PARSER_FILE,
      });
    }
  }
  return bytes;
}

function compileStagedParser(bytes) {
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    fail('VIBE_NATIVE_PARSER_INVALID', 'staged Vibe ELF parser is not valid UTF-8', {
      file: VIBE_NATIVE_PARSER_FILE,
    });
  }

  const module = { exports: {} };
  try {
    const execute = compileFunction(source,
      ['exports', 'require', 'module', '__filename', '__dirname'], {
        filename: VIBE_NATIVE_PARSER_PATH,
      });
    execute(module.exports, parserRequire, module, VIBE_NATIVE_PARSER_PATH,
      path.dirname(VIBE_NATIVE_PARSER_PATH));
  } catch {
    fail('VIBE_NATIVE_PARSER_INVALID', 'staged Vibe ELF parser could not be compiled from verified bytes', {
      file: VIBE_NATIVE_PARSER_FILE,
    });
  }
  if (module.exports === null || typeof module.exports.parseElf !== 'function') {
    fail('VIBE_NATIVE_PARSER_INVALID', 'staged Vibe ELF parser does not export parseElf', {
      file: VIBE_NATIVE_PARSER_FILE,
    });
  }
  return module.exports.parseElf;
}

async function loadStagedParser() {
  const bytes = await readStagedParserBytes();
  const digest = sha256(bytes);
  if (digest !== VIBE_NATIVE_PARSER_SHA256) {
    fail('VIBE_NATIVE_PARSER_DIGEST_MISMATCH', 'staged Vibe ELF parser does not match the source snapshot', {
      file: VIBE_NATIVE_PARSER_FILE,
    });
  }
  const parseElf = compileStagedParser(bytes);
  return { parseElf, parser: { file: VIBE_NATIVE_PARSER_FILE, sha256: digest } };
}

function sameStat(left, right) {
  return STAT_FIELDS.every(field => left[field] === right[field]);
}

function inside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

function safeNumber64(bytes, offset, code, label, relativePath) {
  const value = bytes.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail(code, `${label} exceeds the supported integer range`, { path: relativePath });
  }
  return Number(value);
}

function checkedRange(offset, size, length, code, label, relativePath) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 ||
      offset > length - size) {
    fail(code, `${label} is outside the file`, { path: relativePath });
  }
}

function boundedText(value) {
  return typeof value === 'string' && value.length > 0 &&
    Buffer.byteLength(value) <= MAX_STRING_BYTES &&
    !/[\u0000-\u001f\u007f\ufffd]/u.test(value);
}

function validInterpreter(value) {
  return boundedText(value) && path.isAbsolute(value) && value !== path.sep &&
    path.normalize(value) === value;
}

function validDependency(value) {
  return boundedText(value) && !value.includes('/') && !value.includes('\\');
}

// The shared parser validates ELF structure. Bound the work it can be asked to
// do before handing it a hostile dynamic table or string table.
function validateElfBounds(bytes, relativePath) {
  if (bytes.length < ELF_HEADER_SIZE || !bytes.subarray(0, 4).equals(ELF_MAGIC)) {
    fail('VIBE_NATIVE_ELF_INVALID', 'ELF header is truncated or missing its magic value', { path: relativePath });
  }
  if (bytes[4] !== 2) {
    fail('VIBE_NATIVE_ELF_UNSUPPORTED', 'only 64-bit ELF files are supported', { path: relativePath, elfClass: bytes[4] });
  }
  if (bytes[5] !== 1) {
    fail('VIBE_NATIVE_ELF_UNSUPPORTED', 'only little-endian ELF files are supported', { path: relativePath, elfData: bytes[5] });
  }
  if (bytes[6] !== 1 || bytes.readUInt32LE(20) !== 1 || bytes.readUInt16LE(52) !== ELF_HEADER_SIZE) {
    fail('VIBE_NATIVE_ELF_INVALID', 'ELF header version or size is unsupported', { path: relativePath });
  }
  const type = bytes.readUInt16LE(16);
  if (type !== ET_EXEC && type !== ET_DYN) {
    fail('VIBE_NATIVE_ELF_UNSUPPORTED', 'only executable and shared-object ELF files are supported', {
      path: relativePath, elfType: type,
    });
  }
  const programOffset = safeNumber64(bytes, 32, 'VIBE_NATIVE_ELF_INVALID', 'program-header offset', relativePath);
  const programSize = bytes.readUInt16LE(54);
  const programCount = bytes.readUInt16LE(56);
  if (programCount === 0 || programCount === 0xffff || programCount > MAX_PROGRAM_HEADERS ||
      programSize !== PROGRAM_HEADER_SIZE || programOffset < ELF_HEADER_SIZE) {
    fail('VIBE_NATIVE_ELF_INVALID', 'program-header table is missing, extended, or unsupported', {
      path: relativePath, programCount, programSize,
    });
  }
  checkedRange(programOffset, programCount * PROGRAM_HEADER_SIZE, bytes.length,
    'VIBE_NATIVE_ELF_INVALID', 'program-header table', relativePath);

  let loadCount = 0;
  let interpreterCount = 0;
  let dynamicCount = 0;
  for (let index = 0; index < programCount; index += 1) {
    const at = programOffset + index * PROGRAM_HEADER_SIZE;
    const segmentType = bytes.readUInt32LE(at);
    const offset = safeNumber64(bytes, at + 8, 'VIBE_NATIVE_ELF_INVALID', 'program-header offset', relativePath);
    const size = safeNumber64(bytes, at + 32, 'VIBE_NATIVE_ELF_INVALID', 'program-header size', relativePath);
    checkedRange(offset, size, bytes.length, 'VIBE_NATIVE_ELF_INVALID', 'program-header segment', relativePath);
    if (segmentType === PT_LOAD) loadCount += 1;
    if (segmentType === PT_INTERP) {
      interpreterCount += 1;
      if (interpreterCount > 1 || size === 0 || size > MAX_STRING_BYTES) {
        fail('VIBE_NATIVE_ELF_INVALID', 'PT_INTERP is missing, duplicated, or too large', { path: relativePath });
      }
    }
    if (segmentType !== PT_DYNAMIC) continue;
    dynamicCount += 1;
    if (dynamicCount > 1 || size === 0 || size > MAX_DYNAMIC_BYTES || size % 16 !== 0) {
      fail('VIBE_NATIVE_ELF_INVALID', 'PT_DYNAMIC is missing, duplicated, or too large', { path: relativePath });
    }
    let stringCount = 0;
    let stringTableSize = null;
    let strtabCount = 0;
    let strszCount = 0;
    let entries = 0;
    for (let position = offset; position < offset + size; position += 16) {
      entries += 1;
      if (entries > MAX_DYNAMIC_ENTRIES) {
        fail('VIBE_NATIVE_ELF_INVALID', 'PT_DYNAMIC has too many entries', { path: relativePath });
      }
      const tag = bytes.readBigInt64LE(position);
      if (tag === DT_NULL) break;
      if (tag === DT_NEEDED || tag === DT_RPATH || tag === DT_RUNPATH) stringCount += 1;
      if (tag === DT_STRTAB) strtabCount += 1;
      if (tag === DT_STRSZ) {
        strszCount += 1;
        const value = safeNumber64(bytes, position + 8, 'VIBE_NATIVE_ELF_INVALID', 'DT_STRSZ', relativePath);
        if (stringTableSize !== null && stringTableSize !== value) {
          fail('VIBE_NATIVE_ELF_INVALID', 'DT_STRSZ is inconsistent', { path: relativePath });
        }
        stringTableSize = value;
      }
    }
    if (strtabCount > 1 || strszCount > 1 || stringCount > MAX_STRING_ENTRIES ||
        stringTableSize !== null && stringTableSize > MAX_STRING_TABLE_BYTES ||
        stringCount * (stringTableSize ?? 0) > MAX_STRING_WORK) {
      fail('VIBE_NATIVE_ELF_INVALID', 'dynamic string table is duplicated or too large', { path: relativePath });
    }
  }
  if (loadCount === 0) {
    fail('VIBE_NATIVE_ELF_INVALID', 'ELF has no PT_LOAD segment', { path: relativePath });
  }
}

async function validateRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0') ||
      root === path.sep || path.normalize(root) !== root) {
    fail('VIBE_NATIVE_ROOT_INVALID', 'candidate root must be a canonical absolute directory');
  }
  let info;
  try { info = await fs.lstat(root, { bigint: true }); }
  catch { fail('VIBE_NATIVE_ROOT_INVALID', 'candidate root is unreadable', { root }); }
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== BigInt(process.getuid()) ||
      (info.mode & 0o022n) !== 0n) {
    fail('VIBE_NATIVE_ROOT_INVALID', 'candidate root is not an owner-owned, non-group/other-writable directory', { root });
  }
  let real;
  try { real = await fs.realpath(root); }
  catch { fail('VIBE_NATIVE_ROOT_INVALID', 'candidate root cannot be resolved', { root }); }
  if (real !== root) fail('VIBE_NATIVE_ROOT_INVALID', 'candidate root is not canonical', { root });
}

async function validateDirectory(directory, relativePath) {
  let info;
  try { info = await fs.lstat(directory, { bigint: true }); }
  catch { fail('VIBE_NATIVE_UNREADABLE', 'candidate directory is unreadable', { path: relativePath }); }
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== BigInt(process.getuid()) ||
      (info.mode & 0o022n) !== 0n) {
    fail('VIBE_NATIVE_DIRECTORY_UNSAFE', 'candidate directory is not owner-owned and not group/other writable', { path: relativePath });
  }
}

async function readNativeFile(realFile, sourcePath, displayPath, expectedMachine, parseElf) {
  let visible;
  try { visible = await fs.lstat(realFile, { bigint: true }); }
  catch { fail('VIBE_NATIVE_UNREADABLE', 'candidate file is unreadable', { path: displayPath }); }
  if (!visible.isFile() || visible.isSymbolicLink() || visible.uid !== BigInt(process.getuid()) ||
      visible.nlink !== 1n || (visible.mode & 0o022n) !== 0n) {
    fail('VIBE_NATIVE_FILE_UNSAFE', 'candidate file is not an owner-owned, single-link, non-group/other-writable regular file', {
      path: displayPath,
    });
  }

  let handle;
  try { handle = await fs.open(realFile, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK); }
  catch { fail('VIBE_NATIVE_UNREADABLE', 'candidate file cannot be opened', { path: displayPath }); }
  try {
    const before = await handle.stat({ bigint: true });
    if (!sameStat(visible, before)) {
      fail('VIBE_NATIVE_CHANGED', 'candidate file changed before it was read', { path: displayPath });
    }
    const prefix = Buffer.alloc(4);
    const prefixRead = await handle.read(prefix, 0, prefix.length, 0);
    if (!sameStat(before, await handle.stat({ bigint: true })) ||
        !sameStat(before, await fs.lstat(realFile, { bigint: true }))) {
      fail('VIBE_NATIVE_CHANGED', 'candidate file changed while its header was read', { path: displayPath });
    }
    if (prefixRead.bytesRead < 4 || !prefix.equals(ELF_MAGIC)) return null;
    if (before.size > BigInt(VIBE_NATIVE_MAX_FILE_BYTES)) {
      fail('VIBE_NATIVE_FILE_LIMIT', 'candidate ELF exceeds the bounded read size', {
        path: displayPath, maxBytes: VIBE_NATIVE_MAX_FILE_BYTES,
      });
    }

    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (read.bytesRead === 0) {
        fail('VIBE_NATIVE_CHANGED', 'candidate file shrank while being read', { path: displayPath });
      }
      offset += read.bytesRead;
    }
    const extra = Buffer.alloc(1);
    if ((await handle.read(extra, 0, 1, offset)).bytesRead !== 0 ||
        !sameStat(before, await handle.stat({ bigint: true })) ||
        !sameStat(before, await fs.lstat(realFile, { bigint: true }))) {
      fail('VIBE_NATIVE_CHANGED', 'candidate file changed while being read', { path: displayPath });
    }
    if (sourcePath !== realFile) {
      try {
        if (await fs.realpath(sourcePath) !== realFile) {
          fail('VIBE_NATIVE_CHANGED', 'candidate symlink changed while its target was read', { path: displayPath });
        }
      } catch {
        fail('VIBE_NATIVE_CHANGED', 'candidate symlink changed while its target was read', { path: displayPath });
      }
    }

    validateElfBounds(bytes, displayPath);
    let parsed;
    try { parsed = parseElf(bytes, displayPath); }
    catch { fail('VIBE_NATIVE_ELF_INVALID', 'ELF structure could not be parsed', { path: displayPath }); }
    if (!parsed) fail('VIBE_NATIVE_ELF_INVALID', 'ELF parser returned no metadata', { path: displayPath });
    if (parsed.class !== 64) {
      fail('VIBE_NATIVE_ELF_UNSUPPORTED', 'only 64-bit ELF files are supported', { path: displayPath });
    }
    if (parsed.machine !== expectedMachine) {
      fail('VIBE_NATIVE_ARCH_MISMATCH', 'ELF machine does not match the requested target', {
        path: displayPath, expectedMachine, actualMachine: parsed.machine,
      });
    }
    if (parsed.platform !== 'glibc') {
      fail('VIBE_NATIVE_PLATFORM_UNSUPPORTED', 'known non-glibc ELF declarations are unsupported', {
        path: displayPath, platform: parsed.platform,
      });
    }
    if (!['static', 'static-pie', 'dynamic-executable', 'dynamic-object'].includes(parsed.linkage)) {
      fail('VIBE_NATIVE_ELF_UNSUPPORTED', 'ELF linkage is unsupported', { path: displayPath, linkage: parsed.linkage });
    }
    if (parsed.linkage === 'dynamic-executable' && parsed.interpreter === null ||
        parsed.linkage !== 'dynamic-executable' && parsed.interpreter !== null) {
      fail('VIBE_NATIVE_ELF_INVALID', 'ELF interpreter and linkage disagree', { path: displayPath });
    }
    if (parsed.interpreter !== null && !validInterpreter(parsed.interpreter)) {
      fail('VIBE_NATIVE_INTERPRETER_UNSUPPORTED', 'PT_INTERP is not a canonical absolute path', {
        path: displayPath,
      });
    }
    if (!Array.isArray(parsed.needed) || parsed.needed.some(value => !validDependency(value))) {
      fail('VIBE_NATIVE_DEPENDENCY_UNSUPPORTED', 'DT_NEEDED contains an unsupported dependency name', {
        path: displayPath,
      });
    }
    if ([parsed.rpath, parsed.runpath].some(list =>
      !Array.isArray(list) || list.some(value => !boundedText(value)))) {
      fail('VIBE_NATIVE_DEPENDENCY_UNSUPPORTED', 'DT_RPATH or DT_RUNPATH contains unsupported text', {
        path: displayPath,
      });
    }

    // The shared parser defaults unknown platforms to glibc. This collector
    // reports only a recognized loader *name*, never an established ABI.
    const knownLoaderNames = expectedMachine === 62
      ? ['/lib64/ld-linux-x86-64.so.2', '/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2']
      : ['/lib/ld-linux-aarch64.so.1', '/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1'];
    const platform = parsed.interpreter && knownLoaderNames.includes(parsed.interpreter)
      ? 'declared-gnu-loader' : 'unknown';
    const interpreter = parsed.interpreter === null ? null : {
      path: parsed.interpreter,
      source: 'PT_INTERP',
      classification: 'external-path',
      resolution: 'not-established',
    };
    return {
      path: displayPath,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      elf: {
        class: parsed.class,
        type: parsed.type,
        machine: parsed.machine,
        architecture: parsed.architecture,
        platform,
        linkage: parsed.linkage,
      },
      interpreter,
      needed: parsed.needed.map(name => ({
        name, source: 'DT_NEEDED', classification: 'unknown', resolution: 'not-established',
      })),
      rpath: parsed.rpath.map(value => ({
        value, source: 'DT_RPATH', classification: 'unknown', resolution: 'not-established',
      })),
      runpath: parsed.runpath.map(value => ({
        value, source: 'DT_RUNPATH', classification: 'unknown', resolution: 'not-established',
      })),
    };
  } finally {
    await handle.close();
  }
}

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

export async function collectVibeNativeEvidence({ root, target, candidateDigest } = {}) {
  if (typeof target !== 'string' || !Object.hasOwn(VIBE_NATIVE_TARGETS, target)) {
    fail('VIBE_NATIVE_TARGET_UNSUPPORTED', 'target must be linux-amd64 or linux-arm64', { target });
  }
  if (typeof candidateDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(candidateDigest)) {
    fail('VIBE_NATIVE_CANDIDATE_DIGEST_INVALID',
      'candidateDigest must be a lowercase sha256 comparison digest', { candidateDigest });
  }
  await validateRoot(root);
  const digestBefore = await vibeTreeDigest(root);
  if (digestBefore !== candidateDigest) {
    fail('VIBE_NATIVE_CANDIDATE_DIGEST_MISMATCH',
      'candidate tree digest does not match the supplied comparison digest', {
        candidateDigest, digestBefore,
      });
  }
  const { parseElf, parser } = await loadStagedParser();
  const expectedMachine = VIBE_NATIVE_TARGETS[target].machine;
  const nativeFiles = [];
  const seenRealFiles = new Set();
  let treeEntries = 0;

  const visit = async (relativeDirectory, depth) => {
    if (depth > MAX_TREE_DEPTH) {
      fail('VIBE_NATIVE_TREE_LIMIT', 'candidate tree exceeds the depth limit', { path: relativeDirectory });
    }
    const directory = relativeDirectory ? path.join(root, relativeDirectory) : root;
    await validateDirectory(directory, relativeDirectory);
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); }
    catch { fail('VIBE_NATIVE_UNREADABLE', 'candidate directory cannot be read', { path: relativeDirectory }); }
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      treeEntries += 1;
      if (treeEntries > MAX_TREE_ENTRIES) {
        fail('VIBE_NATIVE_TREE_LIMIT', 'candidate tree exceeds the entry limit', { path: relativeDirectory });
      }
      if (entry.name.includes('\ufffd')) {
        fail('VIBE_NATIVE_PATH_UNSUPPORTED', 'candidate path is not valid UTF-8', { path: relativeDirectory });
      }
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (Buffer.byteLength(relative) > MAX_TREE_PATH_BYTES) {
        fail('VIBE_NATIVE_TREE_LIMIT', 'candidate path exceeds the byte limit', { path: relative });
      }
      const absolute = path.join(root, relative);
      let info;
      try { info = await fs.lstat(absolute, { bigint: true }); }
      catch { fail('VIBE_NATIVE_UNREADABLE', 'candidate entry is unreadable', { path: relative }); }

      if (info.isSymbolicLink()) {
        let real;
        try { real = await fs.realpath(absolute); }
        catch { fail('VIBE_NATIVE_UNREADABLE', 'candidate symlink cannot be resolved', { path: relative }); }
        if (!inside(root, real)) {
          fail('VIBE_NATIVE_PATH_ESCAPE', 'candidate symlink escapes the root', { path: relative });
        }
        let targetInfo;
        try { targetInfo = await fs.lstat(real, { bigint: true }); }
        catch { fail('VIBE_NATIVE_UNREADABLE', 'candidate symlink target is unreadable', { path: relative }); }
        if (targetInfo.isDirectory()) continue;
        if (!targetInfo.isFile()) {
          fail('VIBE_NATIVE_FILE_UNSUPPORTED', 'candidate symlink does not target a regular file', { path: relative });
        }
        if (seenRealFiles.has(real)) continue;
        seenRealFiles.add(real);
        const native = await readNativeFile(real, absolute, relative, expectedMachine, parseElf);
        if (native !== null) {
          if (nativeFiles.length >= VIBE_NATIVE_MAX_NATIVE_FILES) {
            fail('VIBE_NATIVE_FILE_COUNT_LIMIT', 'candidate has too many native files', { path: relative });
          }
          nativeFiles.push(native);
        }
      } else if (info.isDirectory()) {
        await visit(relative, depth + 1);
      } else if (info.isFile()) {
        let real;
        try { real = await fs.realpath(absolute); }
        catch { fail('VIBE_NATIVE_UNREADABLE', 'candidate file cannot be resolved', { path: relative }); }
        if (!inside(root, real)) {
          fail('VIBE_NATIVE_PATH_ESCAPE', 'candidate file resolves outside the root', { path: relative });
        }
        if (seenRealFiles.has(real)) continue;
        seenRealFiles.add(real);
        const native = await readNativeFile(real, absolute, relative, expectedMachine, parseElf);
        if (native !== null) {
          if (nativeFiles.length >= VIBE_NATIVE_MAX_NATIVE_FILES) {
            fail('VIBE_NATIVE_FILE_COUNT_LIMIT', 'candidate has too many native files', { path: relative });
          }
          nativeFiles.push(native);
        }
      } else {
        fail('VIBE_NATIVE_FILE_UNSUPPORTED', 'candidate contains a non-regular file', { path: relative });
      }
    }
  };

  await visit('', 0);
  if (nativeFiles.length === 0) {
    fail('VIBE_NATIVE_ELF_MISSING', 'candidate contains no ELF files');
  }
  const digestAfter = await vibeTreeDigest(root);
  if (digestAfter !== digestBefore) {
    fail('VIBE_NATIVE_CANDIDATE_CHANGED', 'candidate tree digest changed during inspection', {
      candidateDigest, digestBefore, digestAfter,
    });
  }
  nativeFiles.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);

  const interpreterPaths = uniqueSorted(nativeFiles
    .map(file => file.interpreter?.path)
    .filter(value => value !== undefined));
  const sharedLibraryNames = uniqueSorted(nativeFiles
    .flatMap(file => file.needed.map(entry => entry.name)));
  const searchPathMap = new Map();
  for (const file of nativeFiles) {
    for (const entry of [...file.rpath, ...file.runpath]) {
      searchPathMap.set(`${entry.source}\0${entry.value}`, { kind: entry.source === 'DT_RPATH' ? 'rpath' : 'runpath', value: entry.value });
    }
  }
  const searchPaths = [...searchPathMap.values()].sort((left, right) =>
    left.kind < right.kind ? -1 : left.kind > right.kind ? 1 :
      left.value < right.value ? -1 : left.value > right.value ? 1 : 0);
  const executables = nativeFiles
    .filter(file => file.elf.linkage !== 'dynamic-object')
    .map(file => file.path);
  const sharedObjects = nativeFiles
    .filter(file => file.elf.linkage === 'dynamic-object')
    .map(file => file.path);

  const report = {
    schema: VIBE_NATIVE_EVIDENCE_SCHEMA,
    status: VIBE_NATIVE_EVIDENCE_STATUS,
    candidate: {
      comparisonDigest: candidateDigest,
      digestBefore,
      digestAfter,
      comparison: 'matched-before-and-after',
      status: 'comparison-only',
    },
    parsers: [parser],
    target,
    nativeFiles,
    summary: {
      nativeFileCount: nativeFiles.length,
      executables,
      sharedObjects,
      elfInterpreters: interpreterPaths,
      declaredSharedLibraries: sharedLibraryNames,
      searchPaths,
    },
    unresolved: {
      external: { interpreterPaths },
      unknown: { sharedLibraryNames, searchPaths },
    },
    observations: {
      elfHeaders: true,
      declaredInterpreters: true,
      declaredNeeded: true,
      declaredSearchPaths: true,
    },
    claims: {
      dependencyResolution: false,
      transitiveDependencyResolution: false,
      abiCompatibility: false,
      runtimeBehavior: false,
      egressSafety: false,
      authorization: false,
      admission: false,
      installedQualification: false,
      continuousImmutability: false,
      pin: false,
    },
    limitations: [...LIMITATIONS],
  };
  if (Buffer.byteLength(JSON.stringify(report)) > VIBE_NATIVE_MAX_REPORT_BYTES) {
    fail('VIBE_NATIVE_REPORT_LIMIT', 'native evidence report exceeds the bounded size');
  }
  return report;
}
