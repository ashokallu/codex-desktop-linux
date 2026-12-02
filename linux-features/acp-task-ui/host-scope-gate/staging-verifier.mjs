// Source-only P01 staging verifier. The caller-supplied digest and target
// architecture are comparison inputs, not admission or execution authority.
// This module does not enable a route and is not imported by production code.
// The default private mode writes 0500 into an owner-only directory. The
// explicit distribution mode writes 0555 into a staging-user directory that is
// not writable by group or other; it does not prove installed behavior.
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

export const MAX_GATE_BYTES = 4 * 1024 * 1024;
export const GATE_ARCHITECTURES = Object.freeze({ amd64: 62, arm64: 183 });
export const GATE_STAGING_MODES = Object.freeze({
  private: Object.freeze({ fileMode: 0o500, directoryPolicy: 'owner-only' }),
  distribution: Object.freeze({ fileMode: 0o555, directoryPolicy: 'not-group-other-writable' }),
});
export const DEFAULT_GATE_STAGING_MODE = 'private';

const MACHINE_ARCHITECTURES = Object.freeze({ 62: 'amd64', 183: 'arm64' });
const SHA256 = /^[a-f0-9]{64}$/u;
const ELF_HEADER_SIZE = 64;
const ELF_PROGRAM_HEADER_SIZE = 56;
const ET_EXEC = 2;
const ET_DYN = 3;
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const STAT_FIELDS = Object.freeze(['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs']);

export class GateVerificationError extends Error {
  constructor(code, message, evidence = null) {
    super(message);
    this.name = 'GateVerificationError';
    this.code = code;
    this.evidence = evidence;
  }
}

function fail(code, message, evidence = null) {
  throw new GateVerificationError(code, message, evidence);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function canonicalAbsolute(value) {
  return typeof value === 'string' && value.length > 0 && value !== path.sep &&
    !value.endsWith(path.sep) && !value.includes('\0') &&
    path.isAbsolute(value) && path.normalize(value) === value;
}

function statEvidence(st) {
  return {
    device: String(st.dev),
    inode: String(st.ino),
    mode: Number(st.mode & 0o7777n),
    uid: Number(st.uid),
    gid: Number(st.gid),
    links: Number(st.nlink),
    size: Number(st.size),
    mtimeNs: String(st.mtimeNs),
    ctimeNs: String(st.ctimeNs),
  };
}

function sameStat(left, right) {
  return STAT_FIELDS.every(field => left[field] === right[field]);
}

function sameIdentity(left, right) {
  return ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink'].every(field => left[field] === right[field]);
}

function boundedReadLength(size, changedCode) {
  if (typeof size === 'bigint') {
    if (size < 0n || size > BigInt(MAX_GATE_BYTES))
      fail(changedCode, 'gate file exceeds the bounded read limit',
        { observedBytes: String(size), maxBytes: MAX_GATE_BYTES });
    return Number(size);
  }
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_GATE_BYTES)
    fail(changedCode, 'gate file exceeds the bounded read limit',
      { observedBytes: String(size), maxBytes: MAX_GATE_BYTES });
  return size;
}

async function readBounded(handle, size, changedCode = 'GATE_SOURCE_CHANGED') {
  const length = boundedReadLength(size, changedCode);
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(bytes, offset, length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  const extra = Buffer.allocUnsafe(1);
  const { bytesRead: extraBytes } = await handle.read(extra, 0, 1, offset);
  if (extraBytes !== 0) fail(changedCode, 'gate file grew while being read');
  return bytes.subarray(0, offset);
}

function parseElf(bytes, expectedArchitecture) {
  if (!Buffer.isBuffer(bytes) || bytes.length < ELF_HEADER_SIZE)
    fail('GATE_ELF_INVALID', 'gate is smaller than an ELF64 header');
  if (bytes.subarray(0, 4).toString('hex') !== '7f454c46')
    fail('GATE_ELF_INVALID', 'gate does not have an ELF magic value');
  if (bytes[4] !== 2)
    fail('GATE_ELF_CLASS_UNSUPPORTED', 'gate is not a 64-bit ELF', { elfClass: bytes[4] });
  if (bytes[5] !== 1)
    fail('GATE_ELF_DATA_UNSUPPORTED', 'gate is not a little-endian ELF', { elfData: bytes[5] });
  if (bytes[6] !== 1)
    fail('GATE_ELF_INVALID', 'gate has an unsupported ELF version', { elfVersion: bytes[6] });

  const type = bytes.readUInt16LE(16);
  if (type !== ET_EXEC && type !== ET_DYN)
    fail('GATE_ELF_INVALID', 'gate is not an executable or PIE ELF', { elfType: type });
  const machine = bytes.readUInt16LE(18);
  const architecture = MACHINE_ARCHITECTURES[machine];
  if (!architecture)
    fail('GATE_ELF_ARCHITECTURE_UNSUPPORTED', 'gate ELF machine is not amd64 or arm64', { machine });
  if (architecture !== expectedArchitecture)
    fail('GATE_ARCHITECTURE_MISMATCH', 'gate ELF machine differs from the expected architecture',
      { expected: expectedArchitecture, actual: architecture, machine });
  if (bytes.readUInt32LE(20) !== 1)
    fail('GATE_ELF_INVALID', 'gate has an unsupported ELF header version');
  if (bytes.readUInt16LE(52) !== ELF_HEADER_SIZE)
    fail('GATE_ELF_INVALID', 'gate ELF header size is not 64 bytes');
  if (bytes.readUInt16LE(54) !== ELF_PROGRAM_HEADER_SIZE)
    fail('GATE_ELF_PROGRAM_HEADERS_INVALID', 'gate program-header entry size is not 56 bytes');

  const programHeaderOffset = bytes.readBigUInt64LE(32);
  const programHeaderCount = bytes.readUInt16LE(56);
  const fileSize = BigInt(bytes.length);
  if (programHeaderCount === 0 || programHeaderCount === 0xffff || programHeaderCount > 64)
    fail('GATE_ELF_PROGRAM_HEADERS_INVALID', 'gate program-header count is unsupported',
      { programHeaderCount });
  if (programHeaderOffset < BigInt(ELF_HEADER_SIZE))
    fail('GATE_ELF_PROGRAM_HEADERS_INVALID', 'gate program-header table overlaps the ELF header',
      { programHeaderOffset: String(programHeaderOffset) });
  const tableEnd = programHeaderOffset + BigInt(programHeaderCount) * BigInt(ELF_PROGRAM_HEADER_SIZE);
  if (tableEnd > fileSize)
    fail('GATE_ELF_PROGRAM_HEADERS_INVALID', 'gate program-header table exceeds the file',
      { programHeaderOffset: String(programHeaderOffset), programHeaderCount, fileBytes: String(fileSize) });

  const tableStart = Number(programHeaderOffset);
  const entryPoint = bytes.readBigUInt64LE(24);
  let executableEntry = false;
  let dynamicSectionIndex = null;
  for (let index = 0; index < programHeaderCount; index += 1) {
    const header = tableStart + index * ELF_PROGRAM_HEADER_SIZE;
    const segmentType = bytes.readUInt32LE(header);
    const segmentFlags = bytes.readUInt32LE(header + 4);
    const fileOffset = bytes.readBigUInt64LE(header + 8);
    const virtualAddress = bytes.readBigUInt64LE(header + 16);
    const fileBytes = bytes.readBigUInt64LE(header + 32);
    const memoryBytes = bytes.readBigUInt64LE(header + 40);
    if (segmentType === PT_INTERP)
      fail('GATE_ELF_INTERPRETER_PRESENT', 'gate requests a dynamic interpreter', { programHeaderIndex: index });
    if (segmentType === PT_DYNAMIC) dynamicSectionIndex = index;
    if (fileOffset > fileSize || fileBytes > fileSize - fileOffset)
      fail('GATE_ELF_PROGRAM_HEADERS_INVALID', 'gate program segment exceeds the file',
        { programHeaderIndex: index, fileOffset: String(fileOffset), fileBytes: String(fileBytes), fileSize: String(fileSize) });
    if (segmentType === PT_LOAD && fileBytes > memoryBytes)
      fail('GATE_ELF_PROGRAM_HEADERS_INVALID', 'gate load segment file size exceeds memory size',
        { programHeaderIndex: index, fileBytes: String(fileBytes), memoryBytes: String(memoryBytes) });
    if (segmentType === PT_LOAD && (segmentFlags & 1) !== 0 && entryPoint >= virtualAddress &&
        entryPoint - virtualAddress < fileBytes) executableEntry = true;
  }
  // A PT_DYNAMIC segment can name shared-library dependencies even when the
  // kernel has no PT_INTERP to start a loader. The current helper contract
  // accepts only candidates without that segment; static PIEs which require
  // it are intentionally unsupported until separately designed and tested.
  if (dynamicSectionIndex !== null)
    fail('GATE_ELF_DYNAMIC_SECTION_PRESENT', 'gate has an unsupported dynamic section',
      { programHeaderIndex: dynamicSectionIndex });
  if (!executableEntry)
    fail('GATE_ELF_INVALID', 'gate entry point is not backed by an executable load segment');

  return {
    class: 64,
    data: 'little-endian',
    type: type === ET_EXEC ? 'executable' : 'pie',
    machine,
    architecture,
    programHeaderTable: {
      offset: String(programHeaderOffset),
      entrySize: ELF_PROGRAM_HEADER_SIZE,
      count: programHeaderCount,
    },
    interpreterPresent: false,
    dynamicSectionPresent: false,
  };
}

function sameDirectoryIdentity(left, right) {
  return ['dev', 'ino', 'mode', 'uid', 'gid'].every(field => left[field] === right[field]) &&
    left.isDirectory() && right.isDirectory() && !left.isSymbolicLink() && !right.isSymbolicLink();
}

function destinationEntryName(destinationPath) {
  const name = path.basename(destinationPath);
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\0'))
    fail('GATE_DESTINATION_UNSAFE', 'gate destination must name a single directory entry');
  return name;
}

function anchoredDestinationPath(directoryHandle, name) {
  // Linux procfs resolves this magic link to the open directory description,
  // so the final component is created and read relative to the validated
  // inode rather than the caller-supplied pathname. If procfs is unavailable,
  // the operation fails closed instead of falling back to the pathname.
  return path.join('/proc/self/fd', String(directoryHandle.fd), name);
}

async function openDestinationDirectory(dir, stagingMode) {
  if (!canonicalAbsolute(dir))
    fail('GATE_DESTINATION_UNSAFE', 'gate destination directory is not canonical and absolute');
  let resolved;
  try {
    resolved = await realpath(dir);
  } catch {
    fail('GATE_DESTINATION_UNSAFE', 'gate destination directory cannot be resolved');
  }
  if (resolved !== dir)
    fail('GATE_DESTINATION_UNSAFE', 'gate destination directory traverses a symlink');

  let handle;
  try {
    handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    fail('GATE_DESTINATION_UNSAFE',
      'gate destination directory cannot be opened without following a symlink');
  }
  try {
    const opened = await handle.stat({ bigint: true });
    const staging = GATE_STAGING_MODES[stagingMode];
    const directoryModeSafe = staging.directoryPolicy === 'owner-only'
      ? (opened.mode & 0o077n) === 0n
      : (opened.mode & 0o022n) === 0n;
    const ownerCanStage = staging.directoryPolicy === 'owner-only' ||
      (opened.mode & 0o300n) === 0o300n;
    let named;
    try {
      named = await lstat(dir, { bigint: true });
    } catch {
      fail('GATE_DESTINATION_UNSAFE', 'gate destination directory changed while opening');
    }
    if (!opened.isDirectory() || opened.isSymbolicLink() ||
        opened.uid !== BigInt(process.getuid()) ||
        !directoryModeSafe || !ownerCanStage || (opened.mode & 0o7000n) !== 0n ||
        !sameDirectoryIdentity(opened, named))
      fail('GATE_DESTINATION_UNSAFE',
        stagingMode === 'private'
          ? 'gate destination directory is not private or changed while opening'
          : 'gate destination directory is not owned by the staging user, is not owner-writable/executable, is group/other-writable, or changed while opening',
        { stagingMode, opened: statEvidence(opened), named: statEvidence(named) });
    return { handle, stat: opened };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function assertDirectoryPathIdentity(dir, expected) {
  let named;
  try {
    named = await lstat(dir, { bigint: true });
  } catch {
    fail('GATE_DESTINATION_CHANGED', 'gate destination directory pathname changed',
      { expected: statEvidence(expected) });
  }
  if (!sameDirectoryIdentity(expected, named))
    fail('GATE_DESTINATION_CHANGED', 'gate destination directory pathname changed',
      { expected: statEvidence(expected), named: statEvidence(named) });
}

export async function verifyAndStageGate({
  sourcePath,
  expectedSha256,
  expectedArchitecture,
  destinationPath,
  stagingMode = DEFAULT_GATE_STAGING_MODE,
} = {}) {
  if (!canonicalAbsolute(sourcePath) || !canonicalAbsolute(destinationPath) || sourcePath === destinationPath ||
      !SHA256.test(expectedSha256 ?? '') || !Object.hasOwn(GATE_ARCHITECTURES, expectedArchitecture) ||
      typeof stagingMode !== 'string' || !Object.hasOwn(GATE_STAGING_MODES, stagingMode))
    fail('GATE_INPUT_INVALID', 'gate verifier requires canonical paths, a lowercase SHA-256 digest, an exact architecture and a supported staging mode');

  const destinationDirectory = path.dirname(destinationPath);
  const destinationEntry = destinationEntryName(destinationPath);
  const staging = GATE_STAGING_MODES[stagingMode];
  const fileModeLabel = staging.fileMode.toString(8).padStart(4, '0');

  let sourceHandle;
  let sourceStat;
  let bytes;
  try {
    let resolved;
    try {
      resolved = await realpath(sourcePath);
    } catch {
      fail('GATE_SOURCE_UNSAFE', 'gate source cannot be resolved');
    }
    if (resolved !== sourcePath)
      fail('GATE_SOURCE_UNSAFE', 'gate source traverses a symlink');
    try {
      sourceHandle = await open(sourcePath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      fail('GATE_SOURCE_UNSAFE', 'gate source cannot be opened without following a symlink');
    }
    sourceStat = await sourceHandle.stat({ bigint: true });
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.nlink !== 1n ||
        sourceStat.size < BigInt(ELF_HEADER_SIZE) || sourceStat.size > BigInt(MAX_GATE_BYTES) ||
        (sourceStat.uid !== 0n && sourceStat.uid !== BigInt(process.getuid())) ||
        (sourceStat.mode & 0o022n) !== 0n || (sourceStat.mode & 0o7000n) !== 0n ||
        (sourceStat.mode & 0o111n) === 0n)
      fail('GATE_SOURCE_UNSAFE', 'gate source is not a private, single-link executable regular file',
        statEvidence(sourceStat));
    bytes = await readBounded(sourceHandle, sourceStat.size);
    const after = await sourceHandle.stat({ bigint: true });
    const named = await lstat(sourcePath, { bigint: true });
    if (!sameStat(sourceStat, after) || !sameStat(sourceStat, named) ||
        BigInt(bytes.length) !== sourceStat.size)
      fail('GATE_SOURCE_CHANGED', 'gate source changed while it was being read',
        { before: statEvidence(sourceStat), after: statEvidence(after), named: statEvidence(named), bytes: bytes.length });
  } finally {
    await sourceHandle?.close();
  }

  const actualSha256 = sha256(bytes);
  if (actualSha256 !== expectedSha256)
    fail('GATE_DIGEST_MISMATCH', 'gate source digest differs from the caller-supplied digest',
      { expected: expectedSha256, actual: actualSha256, bytes: bytes.length });
  const elf = parseElf(bytes, expectedArchitecture);

  let destinationDirectoryState;
  let destinationHandle;
  let destinationCreated = false;
  try {
    destinationDirectoryState = await openDestinationDirectory(destinationDirectory, stagingMode);
    const anchoredDestination = anchoredDestinationPath(destinationDirectoryState.handle, destinationEntry);
    try {
      await lstat(anchoredDestination);
      fail('GATE_DESTINATION_EXISTS', 'gate destination already exists');
    } catch (error) {
      if (error instanceof GateVerificationError) throw error;
      if (error.code !== 'ENOENT')
        fail('GATE_DESTINATION_UNSAFE', 'gate destination cannot be inspected');
    }
    await assertDirectoryPathIdentity(destinationDirectory, destinationDirectoryState.stat);

    try {
      destinationHandle = await open(anchoredDestination,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, staging.fileMode);
    } catch (error) {
      if (error.code === 'EEXIST') fail('GATE_DESTINATION_EXISTS', 'gate destination already exists');
      fail('GATE_DESTINATION_UNSAFE', 'gate destination cannot be created exclusively');
    }
    destinationCreated = true;
    await destinationHandle.chmod(staging.fileMode);
    const created = await destinationHandle.stat({ bigint: true });
    if (!created.isFile() || created.nlink !== 1n || created.uid !== BigInt(process.getuid()) ||
        (created.mode & 0o7777n) !== BigInt(staging.fileMode))
      fail('GATE_DESTINATION_UNSAFE',
        `gate destination is not a ${stagingMode} ${fileModeLabel} regular file`,
        { stagingMode, ...statEvidence(created) });
    await destinationHandle.writeFile(bytes);
    await destinationHandle.sync();
    const written = await destinationHandle.stat({ bigint: true });
    await destinationHandle.close();
    destinationHandle = null;

    await assertDirectoryPathIdentity(destinationDirectory, destinationDirectoryState.stat);

    let readbackHandle;
    try {
      try {
        readbackHandle = await open(anchoredDestination,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ELOOP')
          fail('GATE_DESTINATION_CHANGED', 'gate destination disappeared or was replaced after creation');
        fail('GATE_DESTINATION_UNSAFE', 'gate destination cannot be opened for readback');
      }
      const beforeRead = await readbackHandle.stat({ bigint: true });
      const readback = await readBounded(readbackHandle, beforeRead.size, 'GATE_DESTINATION_CHANGED');
      const afterRead = await readbackHandle.stat({ bigint: true });
      let named;
      try {
        named = await lstat(anchoredDestination, { bigint: true });
      } catch {
        fail('GATE_DESTINATION_CHANGED', 'gate destination disappeared while being read back');
      }
      if (!sameIdentity(created, written) || !sameStat(written, beforeRead) ||
          !sameStat(beforeRead, afterRead) || !sameStat(beforeRead, named) ||
          BigInt(readback.length) !== beforeRead.size)
        fail('GATE_DESTINATION_CHANGED', 'gate destination changed while it was being read back',
          { created: statEvidence(created), before: statEvidence(beforeRead), after: statEvidence(afterRead), named: statEvidence(named), bytes: readback.length });
      const readbackSha256 = sha256(readback);
      if (readbackSha256 !== actualSha256 || readback.length !== bytes.length || !readback.equals(bytes))
        fail('GATE_READBACK_MISMATCH', 'gate destination readback does not match the verified bytes',
          { expected: actualSha256, actual: readbackSha256, expectedBytes: bytes.length, actualBytes: readback.length });

      await assertDirectoryPathIdentity(destinationDirectory, destinationDirectoryState.stat);

      const result = {
        schemaVersion: 1,
        state: 'comparison-only',
        routeEnabled: false,
        trustAnchor: false,
        source: {
          path: sourcePath,
          ...statEvidence(sourceStat),
          sha256: actualSha256,
          changedContentCheck: { beforeAfterEqual: true, namedPathEqual: true },
        },
        digestComparison: { algorithm: 'sha256', expected: expectedSha256, actual: actualSha256, equal: true },
        elf,
        staging: {
          mode: stagingMode,
          fileMode: staging.fileMode,
          directoryPolicy: staging.directoryPolicy,
        },
        destination: {
          path: destinationPath,
          ...statEvidence(beforeRead),
          sha256: readbackSha256,
          readbackMatchesSource: true,
          directory: {
            path: destinationDirectory,
            ...statEvidence(destinationDirectoryState.stat),
            pathnameMatches: true,
          },
        },
        authority: {
          comparisonOnly: true,
          routeEnabled: false,
          trustAnchor: false,
          installedBehaviorObserved: false,
          note: `Caller-supplied digest and architecture are comparison inputs, not admission or execution authority. Destination file operations are anchored to the opened directory identity, but this is not same-UID adversary isolation, a trust anchor, or proof that the pathname remains unchanged after return.${stagingMode === 'distribution' ? ' Distribution staging writes a 0555 file into a directory owned by the staging user and not writable by group/other; it does not prove root-owned installation or installed-path behavior.' : ''} Post-creation cleanup is intentionally not attempted because Node has no atomic compare-and-unlink primitive; a failed stage preserves the candidate for operator inspection.`,
        },
      };
      await destinationDirectoryState.handle.close();
      destinationDirectoryState = null;
      return result;
    } finally {
      await readbackHandle?.close();
    }
  } catch (error) {
    if (destinationHandle) {
      try {
        await destinationHandle.close();
      } catch (closeError) {
        error.closeError = closeError.message;
      }
    }
    error.cleanup = destinationCreated
      ? {
          state: 'unconfirmed',
          reason: 'post-creation cleanup is intentionally not attempted; Node cannot atomically compare and unlink by identity',
        }
      : { state: 'not-needed', reason: 'destination was not created' };
    throw error;
  } finally {
    await destinationDirectoryState?.handle.close().catch(() => {});
  }
}
