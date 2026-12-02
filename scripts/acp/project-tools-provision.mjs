import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const source = new URL('./project-tools-client.c', import.meta.url);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export function assertStaticProjectClient(bytes, expectedArch = process.arch) {
  if (bytes.length < 64 || bytes.toString('hex', 0, 6) !== '7f454c460201' ||
      ![2, 3].includes(bytes.readUInt16LE(16)) || bytes.readUInt16LE(18) !== ({ x64: 62, arm64: 183 })[expectedArch])
    throw Error('ACP_TOOL_CLIENT_ELF_INVALID');
  const offset = Number(bytes.readBigUInt64LE(32)), size = bytes.readUInt16LE(54), count = bytes.readUInt16LE(56);
  if (size !== 56 || count < 1 || count > 64 || !Number.isSafeInteger(offset) || offset + size * count > bytes.length)
    throw Error('ACP_TOOL_CLIENT_ELF_INVALID');
  for (let index = 0; index < count; index++) if (bytes.readUInt32LE(offset + size * index) === 3)
    throw Error('ACP_TOOL_CLIENT_DYNAMIC_LOADER_FORBIDDEN');
}
export async function inspectProjectClient(root, { expectedArch = process.arch } = {}) {
  const dir = path.join(root, 'bridge'), file = path.join(dir, 'client');
  const [receipt, bytes, sourceBytes, info] = await Promise.all([
    fs.readFile(path.join(dir, 'receipt.json'), 'utf8').then(JSON.parse), fs.readFile(file), fs.readFile(source), fs.lstat(file) ]);
  assertStaticProjectClient(bytes, expectedArch);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid() || info.mode & 0o022 ||
      await fs.realpath(file) !== file || receipt.kind !== 'static-stdio-forwarder-v1' || receipt.arch !== expectedArch ||
      receipt.sourceSha256 !== hash(sourceBytes) || receipt.executableSha256 !== hash(bytes)) throw Error('ACP_TOOL_CLIENT_RECEIPT_INVALID');
  return { file, sourceSha256: receipt.sourceSha256, executableSha256: receipt.executableSha256 };
}
export async function provisionProjectClient(root) {
  try { await fs.lstat(path.join(root, 'bridge')); return { ...await inspectProjectClient(root), status: 'retained' }; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const scratch = await fs.mkdtemp(path.join(root, '.bridge-')); let published = false;
  try {
    const output = path.join(scratch, 'client');
    await run('/usr/bin/cc', ['-static', '-Os', '-Wall', '-Wextra', '-Werror', '-fno-ident', '-Wl,--build-id=none',
      new URL(source).pathname, '-o', output], { timeout: 60000, maxBuffer: 16384,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TMPDIR: process.env.TMPDIR ?? root } });
    const bytes = await fs.readFile(output); assertStaticProjectClient(bytes); await fs.chmod(output, 0o500);
    await fs.writeFile(path.join(scratch, 'receipt.json'), JSON.stringify({ kind: 'static-stdio-forwarder-v1', arch: process.arch,
      sourceSha256: hash(await fs.readFile(source)), executableSha256: hash(bytes) }) + '\n', { mode: 0o400, flag: 'wx' });
    await fs.rename(scratch, path.join(root, 'bridge')); published = true;
    return { ...await inspectProjectClient(root), status: 'published' };
  } finally { if (!published) await fs.rm(scratch, { recursive: true, force: true }); }
}
