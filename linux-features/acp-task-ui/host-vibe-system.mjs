import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertSandboxRootExcludesHome, resolveSystemExecutable, systemFileDigest } from './host-system-runtime.mjs';

async function installedVersion(root) {
  const lib = path.join(root, 'lib');
  let dirs;
  try { dirs = await readdir(lib, { withFileTypes: true }); } catch { return 'unknown'; }
  const versions = new Set();
  for (const dir of dirs.filter(item => item.isDirectory() && /^python\d+\.\d+$/u.test(item.name))) {
    for (const kind of ['site-packages', 'dist-packages']) {
      const site = path.join(lib, dir.name, kind);
      let entries;
      try { entries = await readdir(site, { withFileTypes: true }); } catch { continue; }
      for (const item of entries.filter(item => item.isDirectory() && /^mistral[_-]vibe-.+\.dist-info$/iu.test(item.name))) {
        const metadata = path.join(site, item.name, 'METADATA');
        let text;
        try {
          if ((await stat(metadata)).size > 256 * 1024) continue;
          text = await readFile(metadata, 'utf8');
        } catch { /* Missing metadata is a version warning, not a launch gate. */ }
        // A present but empty package file is an incomplete installation, not
        // an unreported version. It cannot provide a working ACP entry point.
        if (text === '') throw Error('VIBE_SYSTEM_INSTALLATION_INCOMPLETE');
        const version = /^Version:\s*([^\s]+)\s*$/mu.exec(text ?? '')?.[1];
        if (version && version.length <= 128) versions.add(version);
      }
    }
  }
  return versions.size === 1 ? [...versions][0] : 'unknown';
}

async function pythonSiteDirectories(root) {
  const lib = path.join(root, 'lib');
  let entries;
  try { entries = await readdir(lib, { withFileTypes: true }); } catch { return []; }
  const result = [];
  for (const entry of entries.filter(item => item.isDirectory() && /^python\d+\.\d+$/u.test(item.name))) {
    for (const name of ['site-packages', 'dist-packages']) {
      const directory = path.join(lib, entry.name, name);
      try { if ((await stat(directory)).isDirectory()) result.push(directory); } catch {}
    }
  }
  return result;
}

export async function validateVibeMountPaths(paths, home) {
  for (const mount of paths) {
    const canonical = await realpath(mount);
    if (canonical !== mount) throw Error('VIBE_SYSTEM_MOUNT_NOT_CANONICAL');
    if ((await stat(canonical)).isDirectory())
      await assertSandboxRootExcludesHome(canonical, home, 'Vibe dependency');
  }
}

// Inspect the actual installed Python environment; no package is copied and
// no provider request is sent. Mount the entry, Python library and package
// directories individually; a shared prefix like ~/.local must stay private.
export async function inspectSystemVibe({ home = os.homedir(), env = process.env } = {}) {
  const entry = await resolveSystemExecutable('vibe-acp', { home, env });
  const entryBytes = await readFile(entry);
  if (entryBytes.length > 64 * 1024) throw Error('VIBE_SYSTEM_ENTRY_UNSUPPORTED');
  const shebang = /^#!([^\r\n\s]+)(?:\s.*)?/u.exec(entryBytes.toString('utf8'))?.[1];
  if (!shebang || !path.isAbsolute(shebang) || path.normalize(shebang) !== shebang)
    throw Error('VIBE_SYSTEM_INTERPRETER_UNSUPPORTED');
  const interpreter = await realpath(shebang);
  const root = await realpath(path.dirname(path.dirname(entry)));
  const pythonRoot = await realpath(path.dirname(path.dirname(interpreter)));
  if (![root, pythonRoot].every(value => path.isAbsolute(value) && value !== '/') ||
      !entry.startsWith(path.join(root, 'bin') + path.sep) ||
      !(interpreter === pythonRoot || interpreter.startsWith(pythonRoot + path.sep)))
    throw Error('VIBE_SYSTEM_LAYOUT_UNSUPPORTED');
  // Never expose a complete home directory merely to start a sandboxed CLI.
  if ([root, pythonRoot].some(value => value === home ||
      (home.startsWith(value + path.sep) && value !== '/usr')))
    throw Error('VIBE_SYSTEM_PYTHON_ROOT_UNSAFE');
  const siteDirectories = await pythonSiteDirectories(root);
  for (const site of siteDirectories) {
    const entryModule = path.join(site, 'vibe', 'acp', 'entrypoint.py');
    const entryInfo = await stat(entryModule).catch(() => null);
    if (entryInfo?.isFile() && entryInfo.size === 0) throw Error('VIBE_SYSTEM_INSTALLATION_INCOMPLETE');
  }
  const config = path.join(root, 'pyvenv.cfg');
  const configExists = await stat(config).then(info => info.isFile(), () => false);
  const pythonLib = path.join(pythonRoot, 'lib');
  const pythonLibExists = await stat(pythonLib).then(info => info.isDirectory(), () => false);
  const mountPaths = [entry, interpreter, ...siteDirectories,
    ...(configExists ? [config] : []), ...(pythonLibExists ? [pythonLib] : [])];
  await validateVibeMountPaths(mountPaths, home);
  const interpreterLinks = shebang !== interpreter ? [{ path: shebang, target: interpreter }] : [];
  const version = await installedVersion(root);
  const hashes = await Promise.all([systemFileDigest(entry), systemFileDigest(interpreter)]);
  const sha256 = createHash('sha256').update(JSON.stringify([root, entry, interpreter, version, ...hashes])).digest('hex');
  return Object.freeze({ root, entry, pythonRoot, interpreter, version, sha256,
    mountPaths: Object.freeze(mountPaths), siteDirectories: Object.freeze(siteDirectories),
    interpreterLinks: Object.freeze(interpreterLinks.map(link => Object.freeze(link))),
    nativeArchitecture: process.arch === 'x64' ? 'linux-amd64' : process.arch === 'arm64' ? 'linux-arm64' : null });
}
