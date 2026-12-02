import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { assertSandboxRootExcludesHome, peekSystemFileDigest, resolveSystemExecutable, systemFileDigest } from './host-system-runtime.mjs';

const ADAPTER_PACKAGE = '@agentclientprotocol/codex-acp';
export const CODEX_CODE_MODE_HOST_NAME = 'codex-code-mode-host';

// A system adapter's dependency closure is large: an npm installation commonly
// holds tens of thousands of files. Hashing that closure again on every launch
// was the longest single step between a prompt submission and the adapter's
// first byte, so the observed digest is kept and revalidated instead.
//
// The revalidation walks the same entries in the same order and compares the
// observed identity of each one. A file's identity carries its inode, its size
// and its timestamps, so an unchanged identity means unchanged bytes: a
// content change updates the modification and change times, and neither can be
// restored from user space. The kept digest is therefore the digest of the
// installation that is on disk now, exactly as a fresh walk would produce.
//
// The revalidation is stat-only, so it accepts the same limit this repository
// already accepts for a stat-only tree revalidation: a rewrite that lands
// after its own entry was observed is reported by the next observation, not by
// this one. The kept observations are process-local and bounded, and they never
// outlive the process that observed them.
const MAX_OBSERVED_ADAPTER_TREES = 8;
const observedAdapterTrees = new Map();
const adapterTreeWalks = new Map();

// Bind the observed adapter installation, including npm dependencies and
// symlink targets, to the runtime identity. This observes the user's current
// files; it does not pin them to a particular release or copy them elsewhere.
export async function systemCodexAdapterTreeDigest(root, { mountedModules = null } = {}) {
  const canonicalRoot = await realpath(root);
  const allowedModules = mountedModules === null ? null : await realpath(mountedModules);
  const key = JSON.stringify([canonicalRoot, allowedModules]);
  // Concurrent callers share one observation, so a second launch does not
  // repeat the first launch's inspection of the same installation.
  const running = adapterTreeWalks.get(key);
  if (running !== undefined) return running;
  const walk = (async () => {
    const observed = observedAdapterTrees.get(key);
    if (observed !== undefined) {
      const identity = await systemCodexAdapterTreeIdentity(root, { mountedModules });
      if (identity === observed.identity) {
        observedAdapterTrees.delete(key);
        observedAdapterTrees.set(key, observed);
        return observed.digest;
      }
      observedAdapterTrees.delete(key);
    }
    const current = await observeCodexAdapterTree(canonicalRoot, allowedModules, true);
    observedAdapterTrees.set(key, current);
    while (observedAdapterTrees.size > MAX_OBSERVED_ADAPTER_TREES) {
      observedAdapterTrees.delete(observedAdapterTrees.keys().next().value);
    }
    return current.digest;
  })();
  adapterTreeWalks.set(key, walk);
  const release = () => { if (adapterTreeWalks.get(key) === walk) adapterTreeWalks.delete(key); };
  walk.then(release, release);
  return walk;
}

// The stat-only identity of the same installation the digest binds. It reads
// no file content, so it can confirm an unchanged closure without hashing it
// again. It is the observation the kept digest is revalidated against.
export async function systemCodexAdapterTreeIdentity(root, { mountedModules = null } = {}) {
  const canonicalRoot = await realpath(root);
  const allowedModules = mountedModules === null ? null : await realpath(mountedModules);
  const observed = await observeCodexAdapterTree(canonicalRoot, allowedModules, false);
  return observed.identity;
}

// One traversal of the closure, in one fixed order. With `content` the
// traversal binds the bytes of every file; without it, it binds each entry's
// identity instead, which stands for the same bytes without reading them.
async function observeCodexAdapterTree(canonicalRoot, allowedModules, content) {
  const hash = createHash('sha256');
  const identity = createHash('sha256');
  // npm can place a declared dependency in an ancestor's node_modules rather
  // than below the adapter. Include those resolved package roots as well.
  const packages = [canonicalRoot], seenPackages = new Set(), externalPackages = new Set();
  const resolution = [];
  while (packages.length) {
    if (seenPackages.size >= 8192) throw Error('ACP dependency graph exceeds the inspection limit');
    const directory = packages.pop();
    if (seenPackages.has(directory)) continue;
    seenPackages.add(directory);
    const manifestPath = path.join(directory, 'package.json');
    const manifestInfo = await stat(manifestPath);
    if (!manifestInfo.isFile() || manifestInfo.size > 1024 * 1024) throw Error('Codex ACP dependency manifest is invalid');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
    for (const name of Object.keys(dependencies).sort()) {
      if (!/^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+$/.test(name)) throw Error('Codex ACP dependency name is invalid');
      let parent = directory, target = null;
      while (true) {
        try {
          const candidate = await realpath(path.join(parent, 'node_modules', name));
          if ((await stat(path.join(candidate, 'package.json'))).isFile()) { target = candidate; break; }
        } catch { /* This ancestor does not contain the package. */ }
        const next = path.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
      resolution.push([directory, name, target]);
      if (target === null) continue; // Optional or unused missing packages remain observable.
      if (allowedModules !== null && target !== allowedModules && !target.startsWith(allowedModules + path.sep))
        throw Error(`ACP dependency ${name} is outside the mounted node_modules; reinstall the adapter in one package root`);
      packages.push(target);
      if (target !== canonicalRoot && !target.startsWith(canonicalRoot + path.sep)) externalPackages.add(target);
    }
  }
  resolution.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), 'en'));
  const resolutionRecord = JSON.stringify(['package-resolution', resolution]) + '\n';
  hash.update(resolutionRecord);
  identity.update(resolutionRecord);
  let visited = 0, totalBytes = 0;
  function checkUnchanged(before, after) {
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw Error('Codex ACP dependency tree changed while being inspected');
  }
  // Drain every operation on failure so a rejected inspection does not leave
  // filesystem work racing a retry or a caller's cleanup.
  async function allChecked(promises) {
    const results = await Promise.allSettled(promises);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    return results.map(result => result.value);
  }
  // The identity of one entry stands for the bytes the digest binds to it: a
  // file's own identity, a link's text and target, a directory's name.
  const fileIdentity = (name, info) => JSON.stringify(['file', name, info.dev, info.ino,
    info.size, info.mtimeMs, info.ctimeMs]) + '\n';
  async function walk(file, name, ancestors, observed = null) {
    if (++visited > 262144 || ancestors.size > 128)
      throw Error('ACP dependency tree exceeds the inspection limit');
    const before = observed ?? await lstat(file);
    if (before.isSymbolicLink()) {
      const link = await readlink(file);
      let target;
      try { target = await realpath(file); }
      catch (error) {
        if (!['ENOENT', 'ELOOP'].includes(error.code)) throw error;
        target = null;
      }
      const record = JSON.stringify(['link', name, link, target]) + '\n';
      hash.update(record);
      identity.update(record);
      // A link to an ancestor is already covered by the enclosing walk.
      if (target !== null && !ancestors.has(target)) await walk(target, name + '/@target', ancestors);
    } else if (before.isFile()) {
      totalBytes += before.size;
      if (totalBytes > 2 * 1024 * 1024 * 1024)
        throw Error('ACP dependency tree exceeds the inspection limit');
      if (content) {
        const digest = await systemFileDigest(file, { snapshot: before });
        hash.update(JSON.stringify(['file', name, digest]) + '\n');
      }
      identity.update(fileIdentity(name, before));
    } else if (before.isDirectory()) {
      const canonical = await realpath(file);
      if (ancestors.has(canonical)) throw Error('Codex ACP dependency tree contains a symlink cycle');
      const record = JSON.stringify(['directory', name]) + '\n';
      hash.update(record);
      identity.update(record);
      const next = new Set(ancestors); next.add(canonical);
      const entries = await readdir(file);
      entries.sort();
      // Inspect adjacent files together but append their results in the same
      // sorted depth-first order as the original identity. Only one bounded
      // batch is retained; large installations never build an in-memory tree.
      for (let offset = 0; offset < entries.length; offset += 32) {
        const names = entries.slice(offset, offset + 32);
        const files = names.map(entry => path.join(file, entry));
        const snapshots = await allChecked(files.map(entry => lstat(entry)));
        for (let i = 0; i < names.length;) {
          if (!snapshots[i].isFile()) {
            await walk(files[i], name + '/' + names[i], next, snapshots[i]);
            i++;
            continue;
          }
          let end = i + 1;
          while (end < names.length && snapshots[end].isFile()) end++;
          visited += end - i;
          if (visited > 262144 || next.size > 128) throw Error('ACP dependency tree exceeds the inspection limit');
          totalBytes += snapshots.slice(i, end).reduce((sum, info) => sum + info.size, 0);
          if (totalBytes > 2 * 1024 * 1024 * 1024) throw Error('ACP dependency tree exceeds the inspection limit');
          let values = null;
          if (content) {
            values = await allChecked(files.slice(i, end).map(async (entry, index) => {
              const snapshot = snapshots[i + index];
              // A cached value is only usable after the fresh lstat below proves
              // the named file still matches the snapshot that keyed the cache.
              const digest = peekSystemFileDigest(entry, snapshot) ?? await systemFileDigest(entry, { snapshot });
              checkUnchanged(snapshot, await lstat(entry));
              return digest;
            }));
          }
          for (let j = i; j < end; j++) {
            if (content) hash.update(JSON.stringify(['file', name + '/' + names[j], values[j - i]]) + '\n');
            identity.update(fileIdentity(name + '/' + names[j], snapshots[j]));
          }
          i = end;
        }
      }
    } else {
      const record = JSON.stringify(['other', name, before.mode]) + '\n';
      hash.update(record);
      identity.update(record);
    }
    // The content walk confirms the entry it hashed did not move underneath it.
    // The identity walk reads no content, so it confirms the same entry by the
    // single observation it recorded.
    if (content) checkUnchanged(before, await lstat(file));
  }
  await walk(canonicalRoot, '.', new Set());
  for (const directory of [...externalPackages].sort()) await walk(directory, 'external:' + directory, new Set());
  return { digest: hash.digest('hex'), identity: identity.digest('hex') };
}

export function systemCodexIdentityDigest(system) {
  if (!system || typeof system !== 'object') throw TypeError('Codex system identity is required');
  return createHash('sha256').update(JSON.stringify(system)).digest('hex');
}

export async function assertSystemAdapterTree(system, label) {
  if (!system || typeof system.adapterPackage !== 'string' ||
      !/^[0-9a-f]{64}$/.test(system.adapterTreeSha256 ?? '') ||
      await systemCodexAdapterTreeDigest(system.adapterPackage) !== system.adapterTreeSha256)
    throw Error(`${label} ACP dependency tree changed; refresh models before starting a session`);
}

async function packageForEntry(entry, expected) {
  let directory = path.dirname(entry);
  for (let depth = 0; depth < 12 && directory !== path.dirname(directory); depth++, directory = path.dirname(directory)) {
    try {
      const file = path.join(directory, 'package.json'), info = await stat(file);
      if (!info.isFile() || info.size > 1024 * 1024) continue;
      const metadata = JSON.parse(await readFile(file, 'utf8'));
      if (metadata?.name === expected) return { directory, file, metadata };
    } catch { /* Try the next parent. */ }
  }
  return null;
}

async function isElf(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) return false;
    const header = Buffer.alloc(4), { bytesRead } = await handle.read(header, 0, 4, 0);
    return bytesRead === 4 && header.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  } finally { await handle.close(); }
}

export async function inspectSystemCodex({ home = os.homedir(), env = process.env } = {}) {
  const [adapter, command, bwrap] = await Promise.all([
    resolveSystemExecutable('codex-acp', { home, env }),
    resolveSystemExecutable('codex', { home, env }),
    resolveSystemExecutable('bwrap', { home, env }),
  ]);
  let socat;
  try { socat = await resolveSystemExecutable('socat', { home, env }); }
  catch { socat = await resolveSystemExecutable('socat1', { home, env }); }
  const adapterPackage = await packageForEntry(adapter, ADAPTER_PACKAGE);
  if (!adapterPackage || adapter !== path.join(adapterPackage.directory, 'dist/index.js'))
    throw Error('Codex ACP system adapter layout is unsupported');
  const root = path.dirname(path.dirname(path.dirname(adapterPackage.directory)));
  if (path.join(root, 'node_modules', ADAPTER_PACKAGE, 'dist/index.js') !== adapter)
    throw Error('Codex ACP system dependency layout is unsupported');
  await assertSandboxRootExcludesHome(path.join(root, 'node_modules'), home, 'Codex ACP');
  let node;
  try {
    node = await realpath(path.join(path.dirname(root), 'bin/node'));
    const info = await stat(node);
    if (!info.isFile() || !(info.mode & 0o111)) throw Error('not executable');
  } catch { node = await resolveSystemExecutable('node', { home, env }); }
  let cli = command;
  const cliPackage = await packageForEntry(command, '@openai/codex');
  if (!await isElf(command)) {
    if (!cliPackage) throw Error('Codex system CLI wrapper layout is unsupported');
    const target = process.arch === 'x64' ? ['@openai/codex-linux-x64', 'x86_64-unknown-linux-musl']
      : process.arch === 'arm64' ? ['@openai/codex-linux-arm64', 'aarch64-unknown-linux-musl'] : null;
    if (!target) throw Error('Codex system CLI architecture is unsupported');
    let nativePackage;
    try { nativePackage = createRequire(cliPackage.file).resolve(`${target[0]}/package.json`); }
    catch { throw Error('Codex system CLI platform package is unavailable'); }
    cli = await realpath(path.join(path.dirname(nativePackage), 'vendor', target[1], 'bin/codex'));
    if (!await isElf(cli)) throw Error('Codex system CLI binary layout is unsupported');
  }
  const info = await stat(cli);
  if (!info.isFile() || !(info.mode & 0o111)) throw Error('Codex system CLI is not executable');
  const codeModeHostCandidate = path.join(path.dirname(cli), CODEX_CODE_MODE_HOST_NAME);
  const codeModeHostInfo = await lstat(codeModeHostCandidate).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (codeModeHostInfo && (!codeModeHostInfo.isFile() || !(codeModeHostInfo.mode & 0o111)))
    throw Error('Codex system Code Mode host is not a regular executable');
  const codeModeHost = codeModeHostInfo ? codeModeHostCandidate : null;
  const cliVersion = typeof cliPackage?.metadata?.version === 'string' && cliPackage.metadata.version.length <= 128
    ? cliPackage.metadata.version : 'unknown';
  const nodeVersion = await realpath(process.execPath).catch(() => null) === node ? process.versions.node : 'unknown';
  const [nodeSha256, adapterSha256, cliSha256, commandSha256,
    bwrapSha256, socatSha256, packageSha256, adapterTreeSha256, codeModeHostSha256] = await Promise.all([
    ...[node, adapter, cli, command, bwrap, socat, adapterPackage.file].map(systemFileDigest),
    systemCodexAdapterTreeDigest(adapterPackage.directory, { mountedModules: path.join(root, 'node_modules') }),
    codeModeHost === null ? null : systemFileDigest(codeModeHost),
  ]);
  return Object.freeze({ root, adapterPackage: adapterPackage.directory, adapter: adapterPackage.directory + '/dist/index.js', cli, command, node, bwrap, socat,
    cliVersion, nodeVersion, adapterVersion: typeof adapterPackage.metadata.version === 'string' &&
      adapterPackage.metadata.version.length <= 128 ? adapterPackage.metadata.version : 'unknown',
    nodeSha256, adapterSha256, cliSha256, commandSha256, bwrapSha256, socatSha256, packageSha256, adapterTreeSha256,
    ...(codeModeHost === null ? {} : { codeModeHost, codeModeHostSha256 }) });
}
