// Offline evidence for an unadmitted Vibe candidate. This is not a loader,
// ABI check, dependency resolution, published pin or execution authority.
import { createHash } from 'node:crypto';
import { constants as FS, promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyVibeCandidate } from '../../linux-features/acp-task-ui/host-vibe-retained-cli.mjs';

const { parseElf } = createRequire(import.meta.url)('../../nix/elf-runtime.cjs');
export const VIBE_NATIVE_MAX_FILE_BYTES = 192 * 1024 * 1024;
const MAX_PROGRAM_HEADERS = 1024;
const MAX_DYNAMIC_BYTES = 16 * 1024;
const MAX_DYNAMIC_STRING_TABLE = 2 * 1024 * 1024;
const MAX_STRING_WORK = 8 * 1024 * 1024;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const MAX_STRING_BYTES = 4096;

const invalid = () => { throw Error('VIBE_NATIVE_METADATA_INVALID'); };
const same = (left, right) => ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'size', 'mtimeNs', 'ctimeNs']
  .every(key => left[key] === right[key]);

function number64(bytes, offset) {
  const value = bytes.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) invalid();
  return Number(value);
}

function range(offset, size, length) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 ||
      offset > length - size) invalid();
}

// The existing parser checks ELF structure. Bound its work first so a hostile
// dynamic table or string table cannot make it allocate without limit.
function boundElfParser(bytes) {
  if (bytes.length < 64 || !bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
      bytes[4] !== 2 || bytes[5] !== 1) invalid();
  const programOffset = number64(bytes, 32);
  const programSize = bytes.readUInt16LE(54), count = bytes.readUInt16LE(56);
  if (count < 1 || count > MAX_PROGRAM_HEADERS || programSize !== 56) invalid();
  range(programOffset, count * programSize, bytes.length);
  let dynamicCount = 0;
  for (let index = 0; index < count; index++) {
    const at = programOffset + index * programSize;
    const type = bytes.readUInt32LE(at);
    const offset = number64(bytes, at + 8), size = number64(bytes, at + 32);
    range(offset, size, bytes.length);
    if (type === 3 && size > MAX_STRING_BYTES) invalid();
    if (type !== 2) continue;
    if (++dynamicCount > 1 || size > MAX_DYNAMIC_BYTES || size % 16 !== 0) invalid();
    let stringCount = 0, stringTableSize = null;
    for (let position = offset; position < offset + size; position += 16) {
      const tag = bytes.readBigInt64LE(position);
      if (tag === 0n) break;
      if (tag === 1n || tag === 15n || tag === 29n) stringCount++;
      if (tag === 10n) {
        if (stringTableSize !== null) invalid();
        stringTableSize = number64(bytes, position + 8);
      }
    }
    if (stringCount > 256 || stringTableSize !== null && stringTableSize > MAX_DYNAMIC_STRING_TABLE ||
        stringCount * (stringTableSize ?? 0) > MAX_STRING_WORK) invalid();
  }
}

function boundedText(value) {
  return typeof value === 'string' && Buffer.byteLength(value) <= MAX_STRING_BYTES &&
    !/[\u0000-\u001f\u007f\ufffd]/u.test(value);
}

async function readVerifiedNative(root, entry) {
  const file = path.resolve(root, entry.path);
  if (!file.startsWith(root + path.sep)) invalid();
  let handle;
  try {
    const visible = await fs.lstat(file, { bigint: true });
    handle = await fs.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    if (before.size > BigInt(VIBE_NATIVE_MAX_FILE_BYTES)) throw Error('VIBE_NATIVE_FILE_LIMIT');
    if (!before.isFile() || !same(before, visible) || before.uid !== BigInt(process.getuid()) ||
        before.nlink !== 1n || (before.mode & 0o022n) !== 0n ||
        await fs.realpath(file) !== file) invalid();
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (read.bytesRead === 0) invalid();
      offset += read.bytesRead;
    }
    const extra = Buffer.alloc(1);
    if ((await handle.read(extra, 0, 1, offset)).bytesRead !== 0 ||
        !same(before, await handle.stat({ bigint: true })) ||
        !same(before, await fs.lstat(file, { bigint: true })) ||
        createHash('sha256').update(bytes).digest('hex') !== entry.sha256) invalid();
    boundElfParser(bytes);
    let parsed;
    try { parsed = parseElf(bytes, entry.path); } catch { invalid(); }
    if (!parsed || parsed.class !== 64 || parsed.machine !== entry.machine ||
        parsed.interpreter !== null && !boundedText(parsed.interpreter) ||
        [parsed.needed, parsed.rpath, parsed.runpath].some(list =>
          !Array.isArray(list) || list.some(value => !boundedText(value)))) invalid();
    return { path: entry.path, sha256: entry.sha256, machine: entry.machine,
      interpreter: parsed.interpreter, hasDynamic: parsed.hasDynamic,
      needed: parsed.needed, rpath: parsed.rpath, runpath: parsed.runpath };
  } finally {
    if (handle) await handle.close();
  }
}

export async function inspectVibeCandidateNative({ home = os.homedir(), expected } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || path.resolve(home) !== home) {
    throw Error('VIBE_NATIVE_HOME_INVALID');
  }
  const candidate = await verifyVibeCandidate({ home, expected });
  const nativeFiles = [];
  let reportBytes = 0;
  for (const entry of candidate.nativeFiles) {
    const metadata = await readVerifiedNative(candidate.root, entry);
    reportBytes += Buffer.byteLength(JSON.stringify(metadata));
    if (reportBytes > MAX_REPORT_BYTES) invalid();
    nativeFiles.push(metadata);
  }
  // A metadata report is point-in-time evidence, not permission to execute the
  // tree. Recheck the entire candidate after inspection to catch drift.
  const after = await verifyVibeCandidate({ home, expected });
  if (after.sha256 !== candidate.sha256 || after.root !== candidate.root ||
      after.nativeArchitecture !== candidate.nativeArchitecture) throw Error('VIBE_RETAINED_CLI_CHANGED');
  return { schema: 1, status: 'candidate-metadata-only', candidateDigest: candidate.sha256,
    platform: candidate.nativeArchitecture, nativeFiles,
    verified: { dependencyResolution: false, dynamicLoads: false, symbolVersions: false,
      abiCompatibility: false, productionPin: false } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== '--home' || args[2] !== '--expected') {
    process.stderr.write('usage: node scripts/acp/vibe-native-inventory.mjs --home ABSOLUTE_HOME --expected CANDIDATE_SHA256\n');
    process.exitCode = 2;
  } else {
    try {
      const result = await inspectVibeCandidateNative({ home: args[1], expected: args[3] });
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } catch (error) {
      process.stderr.write(`${error?.message ?? 'VIBE_NATIVE_INVENTORY_FAILED'}\n`);
      process.exitCode = 1;
    }
  }
}
