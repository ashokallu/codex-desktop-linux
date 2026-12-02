import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const stagedTransport = path.join(featureDir, 'acp/stdio-transport.mjs');
const sourceTransport = path.resolve(featureDir, '../../scripts/acp/stdio-transport.mjs');
const { bwrapDestination, parseBwrapArgv } = await import(pathToFileURL(
  existsSync(stagedTransport) ? stagedTransport : sourceTransport).href);

const storageKey = Symbol.for('codex-desktop.acp.output-folder.v1');
const storage = process[storageKey] ??= new AsyncLocalStorage();
const bindings = new WeakSet();
export const OUTPUT_MOUNT = '/agent-output';

// Options that create or change a filesystem object at a destination path, and
// the index of the value that names it. The output mount must not be shadowed,
// replaced or aliased through any of them, so each destination is checked the
// same way a bind destination is.
const DESTINATION_OPTIONS = new Map([
  ['--dir', 0], ['--tmpfs', 0], ['--proc', 0], ['--dev', 0], ['--mqueue', 0],
  ['--remount-ro', 0], ['--chmod', 1], ['--file', 1], ['--symlink', 1],
]);

function fail(code) { throw Object.assign(new Error(code), { code }); }
function identity(stat) { return `${stat.dev}:${stat.ino}`; }
function contains(root, child) { return child === root || child.startsWith(root === path.parse(root).root ? root : root + path.sep); }
function decodeMountPath(value) { return value.replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8))); }

// realpath and inode ancestry alone cannot identify a bind mount whose root is
// a sibling folder. Compare the kernel's backing paths on the same device.
function parseMountInfo(mountInfo) {
  if (typeof mountInfo !== 'string') fail('ACP_OUTPUT_MOUNTS_INVALID');
  return mountInfo.split('\n').filter(Boolean).map(line => {
    const fields = line.split(' ');
    if (fields.length < 7 || !/^\d+:\d+$/.test(fields[2])) fail('ACP_OUTPUT_MOUNTS_INVALID');
    const root = decodeMountPath(fields[3]), mount = decodeMountPath(fields[4]);
    if (!path.isAbsolute(mount) || /[\0\r\n]/.test(root + mount)) fail('ACP_OUTPUT_MOUNTS_INVALID');
    return { device: fields[2], root: path.isAbsolute(root) ? path.normalize(root) : null, mount: path.normalize(mount) };
  });
}
function mountLocationsOverlap(source, parent, mounts) {
  const resolve = value => {
    const matches = mounts.filter(entry => contains(entry.mount, value)).sort((a, b) => b.mount.length - a.mount.length);
    const selected = matches[0];
    if (!selected || !selected.root) fail('ACP_OUTPUT_MOUNTS_INVALID');
    if (matches[1]?.mount === selected.mount &&
        (matches[1].device !== selected.device || matches[1].root !== selected.root)) fail('ACP_OUTPUT_MOUNTS_INVALID');
    return { device: selected.device, backing: path.resolve(selected.root, path.relative(selected.mount, value)) };
  };
  const left = resolve(source), right = resolve(parent);
  return left.device === right.device && (contains(left.backing, right.backing) || contains(right.backing, left.backing));
}
export function mountPathsOverlap(source, parent, mountInfo) {
  return mountLocationsOverlap(source, parent, parseMountInfo(mountInfo));
}
function normalized(value) {
  return typeof value === 'string' && value.length > 1 && Buffer.byteLength(value) <= 4096 &&
    path.isAbsolute(value) && path.normalize(value) === value && !/[\0\r\n]/.test(value);
}
function pathChain(value) {
  const identities = new Set();
  let current = value;
  for (;;) {
    identities.add(identity(statSync(current, { bigint: true })));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return identities;
}

export function inspectAgentOutputParent(parentPath) {
  if (!normalized(parentPath)) fail('ACP_OUTPUT_PARENT_INVALID');
  let fd;
  try {
    if (realpathSync(parentPath) !== parentPath || !lstatSync(parentPath).isDirectory()) fail('ACP_OUTPUT_PARENT_INVALID');
    fd = openSync(parentPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_CLOEXEC);
    const info = fstatSync(fd, { bigint: true });
    if (realpathSync(`/proc/self/fd/${fd}`) !== parentPath ||
        identity(statSync(parentPath, { bigint: true })) !== identity(info)) fail('ACP_OUTPUT_PARENT_CHANGED');
    accessSync(parentPath, constants.W_OK | constants.X_OK);
    return Object.freeze({ parentPath, parentIdentity: identity(info) });
  } catch (error) {
    if (String(error?.code ?? '').startsWith('ACP_OUTPUT_')) throw error;
    fail('ACP_OUTPUT_PARENT_UNAVAILABLE');
  } finally { if (fd !== undefined) closeSync(fd); }
}

// The selected parent is pinned before creating a child. Creation through
// /proc/self/fd cannot be redirected by replacing a pathname component.
export function openAgentOutputFolder({ parentPath, parentIdentity = null, label, existing = null, assertGrant } = {}) {
  if (!normalized(parentPath) || typeof assertGrant !== 'function') fail('ACP_OUTPUT_PARENT_INVALID');
  assertGrant();
  let parentFd, childFd, created = false;
  try {
    try {
      if (realpathSync(parentPath) !== parentPath || !lstatSync(parentPath).isDirectory()) fail('ACP_OUTPUT_PARENT_INVALID');
      parentFd = openSync(parentPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_CLOEXEC);
    } catch (error) {
      if (String(error?.code ?? '').startsWith('ACP_OUTPUT_')) throw error;
      fail('ACP_OUTPUT_PARENT_UNAVAILABLE');
    }
    const parentStat = fstatSync(parentFd, { bigint: true });
    if (realpathSync(`/proc/self/fd/${parentFd}`) !== parentPath ||
        identity(statSync(parentPath, { bigint: true })) !== identity(parentStat) ||
        parentIdentity !== null && parentIdentity !== identity(parentStat)) fail('ACP_OUTPUT_PARENT_CHANGED');
    const safeLabel = typeof label === 'string' ? label.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) : '';
    const name = existing?.name ?? `${safeLabel || 'agent'}-${randomBytes(8).toString('hex')}`;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) fail('ACP_OUTPUT_NAME_INVALID');
    const relative = `/proc/self/fd/${parentFd}/${name}`;
    if (existing === null) { mkdirSync(relative, { mode: 0o700 }); created = true; }
    try {
      childFd = openSync(relative, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_CLOEXEC);
    } catch (error) {
      // A recorded folder is never recreated: a missing, symlinked or replaced
      // entry is an identity change, and the link is never followed.
      if (existing !== null && ['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error?.code)) fail('ACP_OUTPUT_IDENTITY_CHANGED');
      throw error;
    }
    const childStat = fstatSync(childFd, { bigint: true });
    const childPath = path.join(parentPath, name);
    if (typeof process.getuid === 'function' && childStat.uid !== BigInt(process.getuid()) ||
        (childStat.mode & 0o077n) !== 0n || realpathSync(`/proc/self/fd/${childFd}`) !== childPath ||
        identity(statSync(parentPath, { bigint: true })) !== identity(parentStat) ||
        existing && (existing.parentIdentity !== identity(parentStat) || existing.childIdentity !== identity(childStat)))
      fail('ACP_OUTPUT_IDENTITY_CHANGED');
    assertGrant();
    let closed = false, mounted = false;
    const binding = Object.freeze({
      parentPath, childPath, name, mountPoint: OUTPUT_MOUNT,
      get fd() { if (closed) fail('ACP_OUTPUT_BINDING_CLOSED'); return childFd; },
      get closed() { return closed; },
      record: Object.freeze({ parentPath, name, parentIdentity: identity(parentStat), childIdentity: identity(childStat) }),
      assertCurrent() {
        if (closed) fail('ACP_OUTPUT_BINDING_CLOSED');
        assertGrant();
        let stable = false;
        try {
          stable = realpathSync(`/proc/self/fd/${parentFd}`) === parentPath &&
            realpathSync(`/proc/self/fd/${childFd}`) === childPath &&
            identity(fstatSync(parentFd, { bigint: true })) === identity(parentStat) &&
            identity(fstatSync(childFd, { bigint: true })) === identity(childStat) &&
            identity(statSync(parentPath, { bigint: true })) === identity(parentStat) &&
            identity(statSync(childPath, { bigint: true })) === identity(childStat);
        } catch { stable = false; }
        if (!stable) fail('ACP_OUTPUT_IDENTITY_CHANGED');
      },
      assertMountsSafe(args, mountFds = []) {
        this.assertCurrent();
        if (!Array.isArray(args) || !Array.isArray(mountFds)) fail('ACP_OUTPUT_MOUNTS_INVALID');
        let grammar;
        try { grammar = parseBwrapArgv(args); } catch { fail('ACP_OUTPUT_MOUNTS_INVALID'); }
        if (grammar.commandStart >= args.length) fail('ACP_OUTPUT_MOUNTS_INVALID');
        let mounts;
        try { mounts = parseMountInfo(readFileSync('/proc/self/mountinfo', 'utf8')); } catch { fail('ACP_OUTPUT_MOUNTS_INVALID'); }
        const flags = new Set(['--bind', '--bind-try', '--ro-bind', '--ro-bind-try', '--dev-bind', '--dev-bind-try', '--ro-bind-fd']);
        // A mount whose destination is reached through a sandbox symlink lands
        // where the link points, so the link paths are resolved first.
        const linkPaths = [];
        for (const option of grammar.options) {
          if (option.flag !== '--symlink') continue;
          try { linkPaths.push(bwrapDestination(option.values[1])); }
          catch { fail('ACP_OUTPUT_MOUNTS_INVALID'); }
        }
        // An option that creates or changes something at a destination reached
        // through a sandbox symlink lands where the link points. The option's
        // own link path is not an alias of itself.
        const aliasPathsFor = option => {
          if (option.flag !== '--symlink') return linkPaths;
          try { return linkPaths.filter(link => link !== bwrapDestination(option.values[1])); }
          catch { return linkPaths; }
        };
        const reachedThroughAlias = (destination, option) => aliasPathsFor(option).some(link =>
          link === '/' || destination === link || destination.startsWith(`${link}/`));
        // Only options before the command are mounts. The shared grammar also
        // consumes option values that happen to be named "--" or "--bind".
        for (const option of grammar.options) {
          const flag = option.flag;
          if (flag === '--args' || flag === '--bind-fd' || flag === '--bind-data' || flag === '--ro-bind-data' ||
              flag === '--overlay-src' || flag === '--overlay' ||
              flag.startsWith('--bind=')) fail('ACP_OUTPUT_MOUNTS_INVALID');
          // An option that creates or changes something at a destination can
          // shadow the output mount, replace it, or place an alias inside it.
          const destinationIndex = DESTINATION_OPTIONS.get(flag);
          if (destinationIndex !== undefined) {
            let destination;
            try { destination = bwrapDestination(option.values[destinationIndex]); }
            catch { fail('ACP_OUTPUT_MOUNTS_INVALID'); }
            // The sandbox root is the standard read-only seal, not a shadow of
            // the output mount, so only a non-root ancestor counts.
            if (destination !== '/' &&
                (contains(OUTPUT_MOUNT, destination) || contains(destination, OUTPUT_MOUNT)))
              fail('ACP_OUTPUT_MOUNTS_INVALID');
            // The same alias containment a bind destination gets: an option that
            // creates or changes something through a sandbox symlink can place
            // it inside the output mount.
            if (reachedThroughAlias(destination, option)) fail('ACP_OUTPUT_SIBLING_EXPOSED');
          }
          if (!flags.has(flag)) continue;
          const [source, rawTarget] = option.values;
          let target;
          try { target = bwrapDestination(rawTarget); } catch { fail('ACP_OUTPUT_MOUNTS_INVALID'); }
          if (typeof source !== 'string' || contains(OUTPUT_MOUNT, target) ||
              contains(target, OUTPUT_MOUNT)) fail('ACP_OUTPUT_MOUNTS_INVALID');
          if (linkPaths.some(link => link === '/' || target === link || target.startsWith(`${link}/`)))
            fail('ACP_OUTPUT_SIBLING_EXPOSED');
          // bwrap resolves a path source from its spawn directory, not from this
          // process, so only an absolute path can be checked here.
          if (flag !== '--ro-bind-fd' && !path.isAbsolute(source)) fail('ACP_OUTPUT_MOUNTS_INVALID');
          let real;
          try {
            const hostSource = flag === '--ro-bind-fd' ? `/proc/self/fd/${mountFds[Number(source) - 3]}` : source;
            real = realpathSync(hostSource);
          } catch (error) {
            if (flag.endsWith('-try') && error?.code === 'ENOENT') continue;
            fail('ACP_OUTPUT_MOUNTS_INVALID');
          }
          if (contains(real, parentPath) || contains(parentPath, real) || mountLocationsOverlap(real, parentPath, mounts)) fail('ACP_OUTPUT_SIBLING_EXPOSED');
          const parentChain = pathChain(parentPath), sourceChain = pathChain(real);
          if (parentChain.has(identity(statSync(real, { bigint: true }))) ||
              sourceChain.has(identity(parentStat))) fail('ACP_OUTPUT_SIBLING_EXPOSED');
        }
        this.assertCurrent();
      },
      markMounted() { mounted = true; },
      get mounted() { return mounted; },
      close() { if (!closed) { closed = true; closeSync(childFd); closeSync(parentFd); } },
    });
    bindings.add(binding);
    return binding;
  } catch (error) {
    if (childFd !== undefined) closeSync(childFd);
    if (parentFd !== undefined) closeSync(parentFd);
    // Never remove a created directory after an identity race; its contents
    // may already have changed. It remains under the pinned owner-selected parent.
    if (created && !error.code) error.code = 'ACP_OUTPUT_PREPARATION_FAILED';
    throw error;
  }
}

export function currentAgentOutputFolder() {
  return storage.getStore() ?? null;
}

export function withAgentOutputFolder(binding, action) {
  if (binding !== null && !bindings.has(binding) || typeof action !== 'function') fail('ACP_OUTPUT_BINDING_INVALID');
  // A closed binding's descriptor number can be reused by an unrelated file.
  if (binding !== null && binding.closed) fail('ACP_OUTPUT_BINDING_CLOSED');
  return storage.run(binding, action);
}
