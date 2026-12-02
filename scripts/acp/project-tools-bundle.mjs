import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as C } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { inspectProjectClient, provisionProjectClient } from './project-tools-provision.mjs';

const run = promisify(execFile);
const BUNDLE_NAME = 'project-tools-bundle.tar';
const MAX_BUNDLE_BYTES = 128 * 1024 * 1024;
const ARCH = Object.freeze({ amd64: 'x64', x86_64: 'x64', x64: 'x64', arm64: 'arm64', aarch64: 'arm64' });

async function checkedBundle(file) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
      ![0, process.getuid()].includes(info.uid) || (info.mode & 0o022) ||
      info.size < 1 || info.size > MAX_BUNDLE_BYTES || await fs.realpath(file) !== file)
    throw Error('ACP_PROJECT_TOOLS_BUNDLE_INVALID');
  return createHash('sha256').update(await fs.readFile(file)).digest('hex');
}

async function extractBundle(bundle, destination) {
  // The package owns the archive. GNU tar rejects absolute and parent paths;
  // extract only into a new private directory, never into an existing tree.
  await run('/usr/bin/tar', ['-xf', bundle, '-C', destination, '--no-same-owner', '--no-same-permissions'],
    { timeout: 120_000, maxBuffer: 1024 * 1024 });
}

async function verifyRoot(root, expectedArch = process.arch) {
  const { inspectProjectToolsRoot } = await import('./project-tools.mjs');
  const dependencies = await inspectProjectToolsRoot(root);
  await inspectProjectClient(root, { expectedArch });
  return dependencies;
}

async function privateDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      (info.mode & 0o077) || await fs.realpath(directory) !== directory)
    throw Error('ACP_PROJECT_TOOLS_CACHE_UNSAFE');
}

// Installed builds never consult an older user-staged closure. A package-owned
// archive is unpacked once into a private, content-addressed cache.
export async function ensureBundledProjectTools({ coreDir, home = os.homedir() }) {
  if (![coreDir, home].every(value => typeof value === 'string' && path.isAbsolute(value) &&
      path.normalize(value) === value)) throw Error('ACP_PROJECT_TOOLS_BUNDLE_PATH_INVALID');
  const bundle = path.join(path.dirname(coreDir), BUNDLE_NAME);
  const digest = await checkedBundle(bundle);
  const cache = path.join(home, '.cache', 'codex-desktop', 'acp-project-tools');
  await privateDirectory(cache);
  const destination = path.join(cache, digest);
  try { return await verifyRoot(destination); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = await fs.mkdtemp(path.join(cache, '.unpack-'));
  try {
    await extractBundle(bundle, temporary);
    await verifyRoot(temporary);
    try { await fs.rename(temporary, destination); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
    return await verifyRoot(destination);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

async function makeBundle({ root, output }) {
  await run('/usr/bin/tar', ['--sort=name', '--format=gnu', '--mtime=@0', '--owner=0', '--group=0',
    '--numeric-owner', '-cf', output, '-C', root, 'package.json', 'node_modules', 'bridge'],
  { timeout: 120_000, maxBuffer: 1024 * 1024 });
  await fs.chmod(output, 0o644);
}

// The updater carries the already-built archive. A source build constructs it
// from the locked npm dependencies and the tracked static-client source.
export async function stageProjectToolsBundle({ scriptDir, installDir, architecture, env = process.env }) {
  if (![scriptDir, installDir].every(value => typeof value === 'string' && path.isAbsolute(value) &&
      path.normalize(value) === value)) throw Error('ACP_PROJECT_TOOLS_BUNDLE_PATH_INVALID');
  const expectedArch = ARCH[architecture];
  if (!expectedArch) throw Error('ACP_PROJECT_TOOLS_BUNDLE_ARCH_INVALID');
  const sourceCore = path.join(scriptDir, 'scripts', 'acp');
  const carried = env.CODEX_PROJECT_TOOLS_BUNDLE_SOURCE ||
    path.join(scriptDir, 'linux-features', 'acp-task-ui', BUNDLE_NAME);
  const output = path.join(installDir, '.codex-linux', 'features', 'acp-task-ui', BUNDLE_NAME);
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-project-bundle-'));
  try {
    let bundle = carried;
    try { await checkedBundle(bundle); }
    catch (error) {
      if (error.code !== 'ENOENT' || env.CODEX_PROJECT_TOOLS_BUNDLE_SOURCE) throw error;
      if (expectedArch !== process.arch) throw Error('ACP_PROJECT_TOOLS_BUNDLE_CROSS_ARCH_REQUIRES_SOURCE');
      const root = path.join(scratch, 'root');
      await fs.mkdir(root, { mode: 0o700 });
      await fs.copyFile(path.join(sourceCore, 'project-tools-package.json'), path.join(root, 'package.json'));
      await fs.copyFile(path.join(sourceCore, 'project-tools-package-lock.json'), path.join(root, 'package-lock.json'));
      await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
        { cwd: root, timeout: 600_000, maxBuffer: 4 * 1024 * 1024, env: { ...env, npm_config_update_notifier: 'false' } });
      const { inspectProjectToolsRoot } = await import('./project-tools.mjs');
      await inspectProjectToolsRoot(root);
      await provisionProjectClient(root);
      bundle = path.join(scratch, BUNDLE_NAME);
      await makeBundle({ root, output: bundle });
    }
    await checkedBundle(bundle);
    const verification = path.join(scratch, 'verify-' + randomUUID());
    await fs.mkdir(verification, { mode: 0o700 });
    await extractBundle(bundle, verification);
    await verifyRoot(verification, expectedArch);
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.copyFile(bundle, output, C.COPYFILE_EXCL);
    await fs.chmod(output, 0o644);
    if (await checkedBundle(output) !== await checkedBundle(bundle)) throw Error('ACP_PROJECT_TOOLS_BUNDLE_COPY_CHANGED');
  } finally { await fs.rm(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 5 || process.argv[2] !== 'stage') {
    process.stderr.write('ACP_PROJECT_TOOLS_BUNDLE_ARGUMENTS_INVALID\n');
    process.exitCode = 1;
  } else {
    void stageProjectToolsBundle({ scriptDir: process.argv[3], installDir: process.argv[4], architecture: process.env.ARCH })
      .catch(error => { process.stderr.write(`${error?.code ?? error?.message ?? 'ACP_PROJECT_TOOLS_BUNDLE_FAILED'}\n`); process.exitCode = 1; });
  }
}
