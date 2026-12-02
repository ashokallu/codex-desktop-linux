#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Keep evidence elsewhere. These roots become ancestors of provider sockets.
export const MAX_SOCKET_TMPDIR_BYTES = 50;
export const MAX_UNIX_SOCKET_PATH_BYTES = 107; // Linux sun_path, excluding NUL.
export const MAX_BACKEND_SOCKET_PATH_BYTES = 100; // The backend's stricter startup limit.
export const SOCKET_SUFFIXES = Object.freeze([
  '/codex-muse-acp-XXXXXX/home/bridge/muse-broker.sock',
  '/s/codex-desktop-acp-opencode-XXXXXX/bridge/meta.sock',
  '/codex-desktop-acp-grok-XXXXXX/bridge/grok.sock',
  '/codex-acp-claude-XXXXXX/claude.sock',
  '/codex-acp-codex-XXXXXX/codex.sock',
  '/codex-pi-acp-XXXXXX/bridge/native-tools.sock',
]);

export function checkSocketPathBudget(tmpdir) {
  if (typeof tmpdir !== 'string' || !path.isAbsolute(tmpdir) || path.normalize(tmpdir) !== tmpdir)
    throw Error('SOCKET_TMPDIR_CANONICAL_PATH_REQUIRED');
  const tmpdirBytes = Buffer.byteLength(tmpdir);
  const longestSocketPathBytes = Math.max(...SOCKET_SUFFIXES.map(suffix =>
    Buffer.byteLength(tmpdir + suffix)));
  if (tmpdirBytes > MAX_SOCKET_TMPDIR_BYTES || longestSocketPathBytes > MAX_UNIX_SOCKET_PATH_BYTES)
    throw Error(`SOCKET_TMPDIR_TOO_LONG:${tmpdirBytes}:${longestSocketPathBytes}`);
  return { tmpdirBytes, longestSocketPathBytes, maximumTmpdirBytes: MAX_SOCKET_TMPDIR_BYTES,
    maximumSocketPathBytes: MAX_UNIX_SOCKET_PATH_BYTES };
}

function directory(dir, privateMode) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || path.normalize(dir) !== dir)
    throw Error('SOCKET_TMPDIR_CANONICAL_PATH_REQUIRED');
  if (['/tmp', '/var/tmp', '/dev/shm'].some(root => dir === root || dir.startsWith(root + path.sep)))
    throw Error('SOCKET_TMPDIR_DISK_REQUIRED');
  if (fs.realpathSync(dir) !== dir) throw Error('SOCKET_TMPDIR_CANONICAL_PATH_REQUIRED');
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() ||
      (st.mode & (privateMode ? 0o077 : 0o022)))
    throw Error('SOCKET_TMPDIR_PRIVATE_DIRECTORY_REQUIRED');
  // /tmp on the maintainer host is RAM backed. Do not shorten via tmpfs/ramfs.
  if ([0x01021994, 0x858458f6].includes(fs.statfsSync(dir).type))
    throw Error('SOCKET_TMPDIR_DISK_REQUIRED');
}

export function checkSocketWorkspace(tmpdir) {
  const budget = checkSocketPathBudget(tmpdir);
  directory(tmpdir, true);
  return { schemaVersion: 1, tmpdir, privateDirectory: true, diskBacked: true, ...budget };
}

// The backend controller appends b- plus ten hexadecimal digits and then
// validates that nested directory as its own admission workspace.
export function checkBackendSocketPathBudget(tmpdir) {
  const outer = checkSocketPathBudget(tmpdir);
  const nested = checkSocketPathBudget(path.join(tmpdir, 'b-0123456789'));
  if (nested.longestSocketPathBytes > MAX_BACKEND_SOCKET_PATH_BYTES)
    throw Error(`SOCKET_BACKEND_TMPDIR_TOO_LONG:${nested.tmpdirBytes}:${nested.longestSocketPathBytes}`);
  return { ...outer, backendTmpdirBytes: nested.tmpdirBytes,
    backendLongestSocketPathBytes: nested.longestSocketPathBytes };
}

export function checkBackendSocketWorkspace(tmpdir) {
  const workspace = checkSocketWorkspace(tmpdir);
  const budget = checkBackendSocketPathBudget(tmpdir);
  return { ...workspace, backendTmpdirBytes: budget.backendTmpdirBytes,
    backendLongestSocketPathBytes: budget.backendLongestSocketPathBytes };
}

export function createSocketWorkspace(cacheRoot, { backend = false } = {}) {
  directory(cacheRoot, false);
  // Reject before creating anything; mkdtemp adds exactly six ASCII bytes.
  const predicted = path.join(cacheRoot, 'a-XXXXXX');
  if (backend) checkBackendSocketPathBudget(predicted);
  else checkSocketPathBudget(predicted);
  const tmpdir = fs.mkdtempSync(path.join(cacheRoot, 'a-'));
  try { return backend ? checkBackendSocketWorkspace(tmpdir) : checkSocketWorkspace(tmpdir); }
  catch (error) { fs.rmdirSync(tmpdir); throw error; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [flag, value, ...extra] = process.argv.slice(2);
    if (!value || extra.length || !['--root', '--check', '--root-backend', '--check-backend'].includes(flag))
      throw Error('usage: socket-workspace.mjs --root <disk-cache-root> | --check <private-tmpdir> | --root-backend <disk-cache-root> | --check-backend <private-tmpdir>');
    const result = flag === '--root' ? createSocketWorkspace(value)
      : flag === '--root-backend' ? createSocketWorkspace(value, { backend: true })
      : flag === '--check-backend' ? checkBackendSocketWorkspace(value) : checkSocketWorkspace(value);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(String(error.message) + '\n');
    process.exitCode = 1;
  }
}
