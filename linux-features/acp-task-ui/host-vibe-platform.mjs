// Provider-free Linux loader check for a digest-verified Vibe closure.
// This checks the current host's native dependencies; it does not publish a
// pin, prove every possible dynamic import, or admit a provider route.
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveSystemExecutable } from './host-system-runtime.mjs';

export const VIBE_PLATFORM_POLICY = 'linux-loader-v1';
const LOADERS = Object.freeze({ 'linux-amd64': '/lib64/ld-linux-x86-64.so.2',
  'linux-arm64': '/lib/ld-linux-aarch64.so.1' });
const PYTHON = `import json,subprocess,sys\nfiles=json.loads(sys.argv[2])\nfor name in files:\n result=subprocess.run([sys.argv[1],'--list','/opt/vibe/'+name],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=4)\n if result.returncode or b'not found' in result.stdout: sys.exit(3)\nprint(len(files))\n`;
const exec = promisify(execFile);

export async function verifyVibeNativePlatform({ root, nativeArchitecture, nativeFiles } = {}) {
  const hostTarget = process.platform === 'linux' && process.arch === 'x64' ? 'linux-amd64'
    : process.platform === 'linux' && process.arch === 'arm64' ? 'linux-arm64' : null;
  const loader = LOADERS[nativeArchitecture];
  if (!loader || nativeArchitecture !== hostTarget || typeof root !== 'string' || !path.isAbsolute(root) ||
      path.normalize(root) !== root || await realpath(root) !== root || !Array.isArray(nativeFiles) ||
      nativeFiles.length < 1 || nativeFiles.length > 4096) throw Error('VIBE_PLATFORM_UNSUPPORTED');
  const files = nativeFiles.map(row => row?.path);
  if (files.some(name => typeof name !== 'string' || !name || path.isAbsolute(name) ||
      name.includes('\0') || name.split('/').some(part => !part || part === '.' || part === '..')) ||
      new Set(files).size !== files.length || Buffer.byteLength(JSON.stringify(files)) > 64 * 1024) {
    throw Error('VIBE_PLATFORM_NATIVE_INVENTORY_INVALID');
  }
  const args = [
    '--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/opt', '--dir', '/opt/vibe', '--tmpfs', '/etc',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64', '--ro-bind', '/etc/ssl', '/etc/ssl', '--remount-ro', '/etc',
    '--ro-bind', root, '/opt/vibe', '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', '/usr/bin:/bin',
    '--setenv', 'LANG', 'C.UTF-8', '--chdir', '/', '--', '/usr/bin/python3', '-c', PYTHON, loader, JSON.stringify(files),
  ];
  try {
    const bwrap = await resolveSystemExecutable('bwrap');
    const result = await exec(bwrap, args, { timeout: 30_000, maxBuffer: 16 * 1024,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    if (result.stdout.trim() !== String(files.length)) throw Error();
  } catch { throw Error('VIBE_PLATFORM_DEPENDENCY_UNAVAILABLE'); }
  return Object.freeze({ platform: nativeArchitecture, nativeFileCount: files.length, policy: VIBE_PLATFORM_POLICY });
}
