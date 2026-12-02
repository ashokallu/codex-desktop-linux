// Build-time comparison and staging only. The expected digest is a supplied
// build input, not a signature, admission, execution grant or trust anchor.
import { constants as C, closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyAndStageGate } from './staging-verifier.mjs';

const HASH = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const MAX_METADATA_BYTES = 64 * 1024;
const architectures = Object.freeze({ x86_64: 'amd64', amd64: 'amd64', aarch64: 'arm64', arm64: 'arm64' });

function metadataError() { return Error('ACP_SCOPE_GATE_METADATA_INVALID'); }
function parseMetadata(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_METADATA_BYTES) throw metadataError();
  let value;
  try { value = JSON.parse(text); } catch { throw metadataError(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw metadataError();
  return value;
}

function recordedHelper(rows) {
  if (rows == null) return null;
  if (typeof rows !== 'object' || Array.isArray(rows)) throw metadataError();
  if (!Object.hasOwn(rows, 'acp-scope-gate')) return null;
  const value = rows?.['acp-scope-gate'];
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'sha256,sourceCommit' ||
      !HASH.test(value.sha256 ?? '') || !COMMIT.test(value.sourceCommit ?? '')) throw metadataError();
  return value;
}

function sourceInfo(file) {
  let fd;
  try { fd = openSync(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return null; throw metadataError(); }
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || (before.uid !== 0n && before.uid !== BigInt(process.getuid())) ||
        (before.mode & 0o022n) !== 0n || before.size > BigInt(MAX_METADATA_BYTES)) throw metadataError();
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    let named;
    try { named = lstatSync(file, { bigint: true }); } catch { throw metadataError(); }
    const fields = ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
    if (BigInt(offset) !== before.size || !named.isFile() ||
        fields.some(field => before[field] !== after[field] || before[field] !== named[field])) throw metadataError();
    return parseMetadata(buffer.subarray(0, offset).toString('utf8'));
  } finally { closeSync(fd); }
}

export async function stageScopeGate(env = process.env) {
  const scriptDir = env.SCRIPT_DIR, installDir = env.INSTALL_DIR;
  if (![scriptDir, installDir].every(value => typeof value === 'string' && path.isAbsolute(value) &&
      path.normalize(value) === value && !value.includes('\0'))) throw Error('ACP_SCOPE_GATE_PATH_INVALID');
  const architecture = architectures[env.ARCH];
  if (!architecture) throw Error('ACP_SCOPE_GATE_ARCH_INVALID');
  const sourcePath = env.CODEX_HOST_SCOPE_GATE_SOURCE || path.join(scriptDir,
    'linux-features/acp-task-ui/host-scope-gate/target/release/codex-acp-scope-gate');
  const candidates = [];
  if (env.CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256 !== undefined) {
    if (!HASH.test(env.CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256)) throw metadataError();
    candidates.push(env.CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256);
  }
  const envRow = env.CODEX_NATIVE_HELPER_SOURCES === undefined ? null :
    recordedHelper(parseMetadata(env.CODEX_NATIVE_HELPER_SOURCES));
  const info = sourceInfo(path.join(scriptDir, '.codex-linux/source-info.json'));
  const retainedRow = info === null ? null : recordedHelper(info.helperSources);
  if (envRow && retainedRow && (envRow.sha256 !== retainedRow.sha256 ||
      envRow.sourceCommit !== retainedRow.sourceCommit)) throw Error('ACP_SCOPE_GATE_EXPECTED_DIGEST_CONFLICT');
  if (envRow) candidates.push(envRow.sha256);
  if (retainedRow) candidates.push(retainedRow.sha256);
  if (!candidates.length) throw Error('ACP_SCOPE_GATE_EXPECTED_DIGEST_MISSING');
  if (candidates.some(value => value !== candidates[0])) throw Error('ACP_SCOPE_GATE_EXPECTED_DIGEST_CONFLICT');
  return verifyAndStageGate({ sourcePath, expectedSha256: candidates[0], expectedArchitecture: architecture,
    destinationPath: path.join(installDir, '.codex-linux/features/acp-task-ui/host-scope-gate'),
    stagingMode: 'distribution' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await stageScopeGate();
  } catch (error) {
    process.stderr.write(`${error?.code ?? error?.message ?? 'ACP_SCOPE_GATE_STAGE_FAILED'}\n`);
    process.exitCode = 1;
  }
}
