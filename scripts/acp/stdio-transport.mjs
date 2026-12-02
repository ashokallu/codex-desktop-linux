import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// A reused writer inherits this send-scoped guard through asynchronous adapter
// preparation. The final check and spawn run synchronously in the same turn.
import { BWRAP_MOUNT_OPTIONS, BWRAP_OPTION_ARITY, bwrapBoundaryIndex, bwrapDestination,
  bwrapGrammarOrNull, parseBwrapArgv } from "./bubblewrap-argv.mjs";
export { BWRAP_MOUNT_OPTIONS, BWRAP_OPTION_ARITY, bwrapBoundaryIndex, bwrapDestination,
  bwrapGrammarOrNull, parseBwrapArgv };

const reusedMountAuthorityKey = Symbol.for('codex-desktop.acp.reused-mount-authority.v1');
if (process[reusedMountAuthorityKey] === undefined)
  Object.defineProperty(process, reusedMountAuthorityKey, { value: new AsyncLocalStorage(), writable: false, configurable: false });
const reusedMountAuthority = process[reusedMountAuthorityKey];
if (!(reusedMountAuthority instanceof AsyncLocalStorage)) throw Error('ACP_REUSED_MOUNT_AUTHORITY_INVALID');

function isSystemBubblewrap(command) {
  if (typeof command !== 'string' || !path.isAbsolute(command) || path.normalize(command) !== command) return false;
  try {
    const info = statSync(command);
    if (realpathSync(command) !== command || !info.isFile() || (info.mode & 0o111) === 0) return false;
    for (let current = command; ; current = path.dirname(current)) {
      const entry = statSync(current);
      if (entry.uid !== 0 || (entry.mode & 0o022) !== 0) return false;
      if (path.dirname(current) === current) break;
    }
    const fd = openSync(command, 'r');
    try {
      const header = Buffer.alloc(4);
      if (readSync(fd, header, 0, 4, 0) !== 4 || !header.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return false;
    } finally { closeSync(fd); }
    if (path.basename(command) === 'bwrap') return true;
    // A user-installed bwrap can be a symlink to a version-named executable.
    // Bind the resolved command to a bwrap entry on the host search path.
    const home = process.env.HOME;
    const directories = [...(process.env.PATH ?? '').split(path.delimiter),
      ...(home && path.isAbsolute(home) ? [path.join(home, '.local/bin')] : []),
      '/usr/local/bin', '/usr/bin', '/bin'];
    return directories.filter(path.isAbsolute).some(directory => {
      try { return realpathSync(path.join(directory, 'bwrap')) === command; } catch { return false; }
    });
  } catch { return false; }
}

export async function withReusedMountAuthority({ target, assertCurrent }, start) {
  if (typeof target !== 'string' || !target.startsWith('/') || typeof assertCurrent !== 'function' || typeof start !== 'function')
    throw Error('ACP_REUSED_MOUNT_AUTHORITY_INVALID');
  if (reusedMountAuthority.getStore()) throw Error('ACP_REUSED_MOUNT_AUTHORITY_NESTED');
  const state = { target, assertCurrent, active: true, observed: false, trustedHostProof: null };
  return reusedMountAuthority.run(state, async () => {
    try {
      const result = await start();
      if (state.trustedHostProof) throw Error('ACP_REUSED_TRUSTED_HOST_PROOF_UNCONSUMED');
      if (!state.observed) throw Error('ACP_REUSED_MOUNT_AUTHORITY_UNOBSERVED');
      return result;
    } finally { state.active = false; state.trustedHostProof = null; }
  });
}

// Every bind-family option. A destination that runs through an argv symlink is
// marked aliased: bubblewrap resolves it through that link, so its landing point is unproven.
function bwrapMounts(parsed) {
  const links = parsed.options.filter(option => option.flag === '--symlink')
    .map(option => bwrapDestination(option.values[1]));
  return parsed.options.filter(option => BWRAP_MOUNT_OPTIONS.has(option.flag)).map(option => {
    const destination = bwrapDestination(option.values[1]);
    const aliased = links.some(link => link === '/' || destination === link || destination.startsWith(`${link}/`));
    return { flag: option.flag, source: option.values[0], destination,
      writable: BWRAP_MOUNT_OPTIONS.get(option.flag), aliased };
  });
}

// The writable workspace, plus any destination that can contain or shadow it.
function bwrapWorkspaceScope(destination) {
  return destination === '/' || destination === '/workspace' || destination.startsWith('/workspace/');
}

// The host-owned output folder is the one writable destination a reused launch
// may carry beside the checkout. It is identified by the descriptor the host
// reserved for it, not by the path alone, so a bind that merely names the path
// cannot pass as the output folder.
function reusedOutputMount(options) {
  const binding = process[Symbol.for('codex-desktop.acp.output-folder.v1')]?.getStore?.() ?? null;
  if (!binding || binding.mountPoint !== '/agent-output' || !Number.isSafeInteger(binding.fd)) return null;
  const mountFds = Array.isArray(options?.readOnlyMountFds) ? options.readOnlyMountFds : [];
  const captureInfo = options?.captureBubblewrapInfo === true;
  return { point: binding.mountPoint, descriptor: String(3 + mountFds.length + (captureInfo ? 1 : 0)) };
}

function isReusedOutputMount(mount, output) {
  if (output === null || mount.destination !== output.point) return false;
  if (mount.flag !== '--bind-fd' && mount.flag !== '--bind-data') return false;
  return mount.source === output.descriptor;
}

// Pin each ordinary mount source before the output-folder check. Bubblewrap
// otherwise resolves the checked path again after spawn, allowing a concurrent
// rename or symlink swap to change which directory is mounted.
const OUTPUT_PATH_MOUNT_FLAGS = new Set(['--bind', '--bind-try', '--ro-bind', '--ro-bind-try',
  '--dev-bind', '--dev-bind-try']);
const LINUX_O_PATH = 0x200000;
// Bubblewrap has no --dev-bind-fd. Preserve device access only when an
// unprivileged session cannot replace any source-path component.
// A device mount carries the device node into the sandbox, so only a
// character or block device below /dev is allowed. A regular file is not a
// device: mounting one would copy a protected file into the sandbox, and a
// root-owned directory is allowed only when no path component can be replaced.
function rootControlledDeviceSource(source) {
  if (process.getuid?.() === 0) return false;
  if (source === '/proc' || source.startsWith('/proc/') ||
      source === '/dev/fd' || source.startsWith('/dev/fd/')) return false;
  if (lstatSync(source).isSymbolicLink()) return false;
  const resolved = realpathSync(source);
  const checkParents = value => {
    let current = path.dirname(value);
    for (;;) {
      const info = lstatSync(current);
      if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) return false;
      const parent = path.dirname(current);
      if (parent === current) return true;
      current = parent;
    }
  };
  const info = statSync(resolved);
  if (!checkParents(source) || !checkParents(resolved)) return false;
  if (info.isDirectory()) return info.uid === 0 && (info.mode & 0o022) === 0;
  if (!info.isCharacterDevice() && !info.isBlockDevice()) return false;
  return resolved === '/dev' || resolved.startsWith('/dev/');
}
export function pinOutputMountSources(args, mountFds, outputFolder) {
  const options = parseBwrapArgv(args).options.filter(option => OUTPUT_PATH_MOUNT_FLAGS.has(option.flag));
  const held = [], entries = [];
  const close = () => { for (const fd of held.splice(0)) { try { closeSync(fd); } catch {} } };
  try {
    for (const option of options) {
      const [source, target] = option.values;
      if (typeof source !== 'string' || !path.isAbsolute(source)) throw Error('ACP_OUTPUT_MOUNTS_INVALID');
      if (option.flag.startsWith('--dev-bind')) {
        try {
          if (!rootControlledDeviceSource(source)) throw Error('ACP_OUTPUT_DEVICE_MOUNT_UNSAFE');
          entries.push({ flag: option.flag, source, target, passthrough: true });
        } catch (error) {
          if (option.flag.endsWith('-try') && error?.code === 'ENOENT') {
            entries.push({ flag: option.flag, source, target, fdIndex: null });
          } else if (error?.message === 'ACP_OUTPUT_DEVICE_MOUNT_UNSAFE') {
            throw Error('ACP_OUTPUT_DEVICE_MOUNT_UNSAFE: device mounts must use a root-controlled, non-symlink source when an output folder is enabled');
          } else throw Error('ACP_OUTPUT_MOUNTS_INVALID');
        }
        continue;
      }
      let fd;
      try { fd = openSync(source, LINUX_O_PATH); }
      catch (error) {
        if (option.flag.endsWith('-try') && error?.code === 'ENOENT') {
          entries.push({ flag: option.flag, source, target, fdIndex: null });
          continue;
        }
        throw Error('ACP_OUTPUT_MOUNTS_INVALID');
      }
      entries.push({ flag: option.flag, source, target, fdIndex: held.length });
      held.push(fd);
    }
    const checkedArgs = [...args];
    for (let i = options.length - 1; i >= 0; i--) {
      const option = options[i], entry = entries[i];
      if (entry.passthrough) continue;
      if (entry.fdIndex === null) checkedArgs.splice(option.index, 3);
      else checkedArgs.splice(option.index, 3, '--ro-bind-fd',
        String(3 + mountFds.length + entry.fdIndex), entry.target);
    }
    outputFolder.assertMountsSafe(checkedArgs, [...mountFds, ...held]);
    return {
      fds: held,
      sources: entries,
      rewrite(currentArgs, firstFd) {
        const current = parseBwrapArgv(currentArgs).options.filter(option => OUTPUT_PATH_MOUNT_FLAGS.has(option.flag));
        if (current.length !== entries.length) throw Error('ACP_OUTPUT_MOUNTS_INVALID');
        const result = [...currentArgs];
        for (let i = current.length - 1; i >= 0; i--) {
          const option = current[i], entry = entries[i];
          if (option.flag !== entry.flag || option.values[0] !== entry.source || option.values[1] !== entry.target)
            throw Error('ACP_OUTPUT_MOUNTS_INVALID');
          if (entry.passthrough) continue;
          if (entry.fdIndex === null) result.splice(option.index, 3);
          else result.splice(option.index, 3, entry.flag.startsWith('--ro-bind') ? '--ro-bind-fd' : '--bind-fd',
            String(firstFd + entry.fdIndex), entry.target);
        }
        return result;
      },
      close,
    };
  } catch (error) { close(); throw error; }
}

export function assertReusedMountBeforeSpawn(options) {
  const authority = reusedMountAuthority.getStore();
  if (!authority) return;
  if (!Array.isArray(options?.args)) throw Error('ACP_REUSED_MOUNT_ARGUMENTS_INVALID');
  let mounts;
  try {
    const parsed = parseBwrapArgv(options.args);
    // --args reads further options from a descriptor, so the mount set is unprovable.
    if (parsed.options.some(option => option.flag === '--args')) throw Error('ACP_BWRAP_ARGV_INVALID');
    mounts = bwrapMounts(parsed);
  } catch { throw Error('ACP_REUSED_MOUNT_ARGUMENTS_INVALID'); }
  if (mounts.some(mount => mount.writable && mount.aliased)) throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED');
  // A writable mount beside the checkout is refused only when its source can
  // reach the tracked checkout: the checkout itself, an ancestor of it, or a
  // directory inside it. The runtimes bind their own helper paths beside the
  // checkout (session, config, cache, state and broker directories), and those
  // are host helper mounts, not another way into the tracked tree. A source
  // that cannot be resolved is refused, because nothing proves what it names.
  const output = reusedOutputMount(options);
  const checkout = canonicalPath(authority.target) ?? path.resolve(authority.target);
  if (!authority.identity) {
    authority.identity = checkoutIdentity(authority.target);
  }
  for (const mount of mounts) {
    if (!mount.writable) continue;
    if (bwrapWorkspaceScope(mount.destination)) continue;
    if (isReusedOutputMount(mount, output)) continue;
    const source = canonicalPath(mount.source);
    if (source === null) {
      if (mount.flag.endsWith('-try')) continue;
      throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED');
    }
    if (sourceReachesCheckout(source, checkout))
      throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED');
    try {
      const sourceStat = statSync(source, { bigint: true });
      if (authority.identity &&
          String(sourceStat.dev) === authority.identity.device &&
          String(sourceStat.ino) === authority.identity.inode) {
        throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED');
      }
      if (sourceStat.isFile() && sourceStat.nlink > 1n) {
        if (authority.identity && String(sourceStat.dev) === authority.identity.device) {
          throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED');
        }
      }
    } catch (err) {
      if (err.message === 'ACP_REUSED_MOUNT_TARGET_CHANGED') throw err;
      throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED');
    }
  }
  // Read-only discovery can happen during adapter preflight. Every writable
  // workspace launch in this scope must be the one authorized checkout.
  const scoped = mounts.filter(mount => bwrapWorkspaceScope(mount.destination));
  const writable = scoped.filter(mount => mount.writable);
  if (!writable.length) return;
  if (!authority.active) throw Error('ACP_REUSED_MOUNT_AUTHORITY_RETIRED');
  const rootMounts = scoped.filter(mount => mount.destination === '/workspace');
  if (!isSystemBubblewrap(options.command) || rootMounts.length !== 1 || writable.length !== 1 ||
      rootMounts[0].flag !== '--bind' || rootMounts[0].source !== authority.target)
    throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED');
  // Record the identity of the authorized checkout at check time. The pin that
  // follows must open exactly this inode: a checkout replaced between the
  // check and the open would otherwise be mounted without a word.
  authority.identity = checkoutIdentity(authority.target);
  authority.assertCurrent();
  authority.observed = true;
}

// The canonical path of a host path, or null when it cannot be resolved.
function canonicalPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
  try { return realpathSync(value); } catch { return null; }
}

// Whether a resolved path is the given path, inside it, or one of its
// ancestors. The root is an ancestor of every absolute path.
function isInsidePath(child, parent) {
  if (child === parent) return true;
  if (parent === path.parse(parent).root) return child.startsWith(parent);
  return child.startsWith(parent + path.sep);
}

// Whether a resolved mount source can reach the tracked checkout.
function sourceReachesCheckout(source, checkout) {
  return isInsidePath(checkout, source) || isInsidePath(source, checkout);
}

// The device and inode of the authorized checkout, or null when it cannot be
// observed. The value binds the later pin to the inode that was checked.
function checkoutIdentity(target) {
  try {
    const resolved = realpathSync(target);
    const info = statSync(resolved, { bigint: true });
    return { device: String(info.dev), inode: String(info.ino) };
  } catch { return null; }
}

function trustedHostSpawnDigest(options) {
  if (!options || typeof options.command !== 'string' || !path.isAbsolute(options.command) ||
      !Array.isArray(options.args) || options.args.some(arg => typeof arg !== 'string') ||
      typeof options.cwd !== 'string' || !path.isAbsolute(options.cwd) ||
      !options.env || typeof options.env !== 'object' || Array.isArray(options.env) ||
      Object.values(options.env).some(value => typeof value !== 'string'))
    throw Error('ACP_REUSED_TRUSTED_HOST_PROOF_INVALID');
  const env = Object.keys(options.env).sort().map(key => [key, options.env[key]]);
  return createHash('sha256').update(JSON.stringify({ command: options.command, args: options.args,
    cwd: options.cwd, env, expectedExecutables: options.expectedExecutables ?? null,
    expectedExecutable: options.expectedExecutable ?? null, readOnlyMountFds: options.readOnlyMountFds ?? [],
    readOnlyMountTargets: options.readOnlyMountTargets ?? null,
    pidfdSignalHelper: options.pidfdSignalHelper ?? null,
    captureBubblewrapInfo: options.captureBubblewrapInfo ?? false,
    observeScopeGate: options.observeScopeGate ?? false,
    observeTrustedHostGate: options.observeTrustedHostGate ?? false })).digest('hex');
}

export function assertModeledTrustedHostSpawnOptions(options) {
  const keys = options && typeof options === 'object' ? Object.keys(options).sort() : [];
  if (keys.join(',') !== 'cwd,detached,env,stdio')
    throw Error('ACP_REUSED_TRUSTED_HOST_SPAWN_OPTIONS_UNMODELED');
  // The modelled values are part of the contract too. A key set alone cannot
  // refuse a spawn option that changes how the child is executed: a relative
  // working directory would be resolved against the host process, and a
  // detached flag that is not true would not start a new process group.
  if (options.detached !== true ||
      !(options.cwd === undefined || (typeof options.cwd === 'string' && path.isAbsolute(options.cwd))) ||
      !Array.isArray(options.stdio) || !options.env || typeof options.env !== 'object' ||
      Array.isArray(options.env) || Object.values(options.env).some(value => typeof value !== 'string'))
    throw Error('ACP_REUSED_TRUSTED_HOST_SPAWN_OPTIONS_UNMODELED');
}

// The only construction site for the transport's spawn options. The guard runs
// on the object that is returned, so the validated reference and the reference
// that reaches child_process.spawn are the same object.
function modeledSpawnOptions({ cwd, env, stdio }) {
  const options = Object.freeze({ cwd, detached: true, env, stdio });
  assertModeledTrustedHostSpawnOptions(options);
  return options;
}

// The pinned descriptor for the workspace source must be the inode that the
// reused-mount authority observed. A launch without a pinned source keeps the
// residual window between the identity check and the pathname open that
// bubblewrap resolves on its own; that residual is documented, not designed
// away, for launches that do not enable an output folder.
function assertPinnedWorkspaceIdentity(pinnedSources, required) {
  const authority = reusedMountAuthority.getStore();
  if (!authority?.identity) return;
  const entry = pinnedSources === null ? null : pinnedSources.sources.find(source => {
    if (source.fdIndex === null) return false;
    if (source.source !== authority.target) return false;
    try { return bwrapDestination(source.target) === '/workspace'; } catch { return false; }
  });
  // A launch that mounts the authorized checkout must carry its pinned
  // descriptor. A launch that mounts nothing has nothing to pin: a
  // trusted-host launch runs the agent outside a sandbox.
  if (!entry) {
    if (required) throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED');
    return;
  }
  const info = fstatSync(pinnedSources.fds[entry.fdIndex], { bigint: true });
  if (String(info.dev) !== authority.identity.device || String(info.ino) !== authority.identity.inode)
    throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED');
}

// The authorized checkout's workspace bind in a launch, or null when the
// launch mounts no such bind.
function reusedWorkspaceBindOption(args, source) {
  if (typeof source !== 'string' || !path.isAbsolute(source)) return null;
  let options;
  try { options = parseBwrapArgv(args).options; } catch { return null; }
  return options.find(entry => {
    if (entry.flag !== '--bind' || entry.values[0] !== source) return false;
    try { return bwrapDestination(entry.values[1]) === '/workspace'; } catch { return false; }
  }) ?? null;
}

// The authorized checkout is pinned on its own when no output folder enables
// the ordinary mount pinning. Bubblewrap resolves a path source when it
// starts, so a checkout replaced between the authority check and that open
// would be mounted without a word. The pinned descriptor is the inode the
// authority observed, and it is the descriptor the child receives.
export function pinReusedWorkspaceSource(args, source) {
  const option = reusedWorkspaceBindOption(args, source);
  if (!option) return null;
  const target = option.values[1];
  let fd;
  try { fd = openSync(source, LINUX_O_PATH); }
  catch { throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED'); }
  return {
    fds: [fd],
    sources: [{ flag: '--bind', source, target, fdIndex: 0 }],
    rewrite(currentArgs, firstFd) {
      let current = null;
      try {
        current = parseBwrapArgv(currentArgs).options.find(entry => entry.flag === '--bind' &&
          entry.values[0] === source && entry.values[1] === target);
      } catch { throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED'); }
      if (!current) throw Error('ACP_REUSED_MOUNT_TARGET_CHANGED');
      const result = [...currentArgs];
      result.splice(current.index, 3, '--bind-fd', String(firstFd), target);
      return result;
    },
    close() { try { closeSync(fd); } catch {} },
  };
}

// The certificate is minted only inside the trusted-host launcher, after its
// branded plan and session have passed preflight. An adapter's own path or
// command claim cannot turn a sandboxed reused-writer launch into a host one.
export async function prepareReusedTrustedHostSpawn() {
  const authority = reusedMountAuthority.getStore();
  if (!authority) return;
  if (!authority.active || authority.trustedHostProof) throw Error('ACP_REUSED_TRUSTED_HOST_PROOF_INVALID');
  const transportDir = path.dirname(fileURLToPath(import.meta.url));
  const stagedLauncher = path.resolve(transportDir, '../host-trusted-host-launch.mjs');
  const sourceLauncher = path.resolve(transportDir, '../../linux-features/acp-task-ui/host-trusted-host-launch.mjs');
  const launcher = await import(pathToFileURL(existsSync(stagedLauncher) ? stagedLauncher : sourceLauncher).href);
  if (typeof launcher.consumeReusedTrustedHostCertificate !== 'function')
    throw Error('ACP_REUSED_TRUSTED_HOST_PROOF_INVALID');
  return ({ certificate, spawnTuple } = {}) => {
    if (reusedMountAuthority.getStore() !== authority || !authority.active || authority.trustedHostProof)
      throw Error('ACP_REUSED_TRUSTED_HOST_PROOF_INVALID');
    const digest = trustedHostSpawnDigest(spawnTuple);
    if (launcher.consumeReusedTrustedHostCertificate(certificate, spawnTuple) !== true)
      throw Error('ACP_REUSED_TRUSTED_HOST_PROOF_INVALID');
    authority.assertCurrent();
    const proof = Object.freeze({});
    authority.trustedHostProof = { proof, digest };
    return proof;
  };
}

function consumeTrustedHostSpawnProof(proof, options) {
  const authority = reusedMountAuthority.getStore();
  const pending = authority?.trustedHostProof;
  if (!authority?.active || !pending || pending.proof !== proof)
    throw Error('ACP_REUSED_TRUSTED_HOST_PROOF_INVALID');
  authority.trustedHostProof = null;
  if (trustedHostSpawnDigest(options) !== pending.digest)
    throw Error('ACP_REUSED_TRUSTED_HOST_PROOF_MISMATCH');
  authority.assertCurrent();
  authority.observed = true;
}

// Trusted-host sessions do not create a bubblewrap mount. Their equivalent
// boundary is the host-minted workspace claim and the actual launch cwd.
// Called by the trusted-host launcher immediately before it spawns.
export function assertReusedTrustedHostBeforeSpawn({ cwd, cwdMode, targetMode, workspaceRoot } = {}) {
  const authority = reusedMountAuthority.getStore();
  if (!authority) return;
  if (!authority.active) throw Error('ACP_REUSED_MOUNT_AUTHORITY_RETIRED');
  if (!['fixed', 'workspace', undefined].includes(cwdMode) || targetMode !== 'isolated-worktree' ||
      workspaceRoot !== authority.target || cwdMode === 'workspace' && cwd !== authority.target)
    throw Error('ACP_REUSED_HOST_TARGET_CHANGED');
  authority.assertCurrent();
  authority.observed = true;
}

const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
// A child can emit valid protocol frames before the ACP core attaches. Keep a
// bounded ordered backlog instead of silently dropping those frames.
const MAX_EARLY_FRAMES = 256;
const MIN_EARLY_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_EARLY_FRAME_BYTES = 16 * 1024 * 1024 + 1;
// Non-JSON stdout lines (logger output, warnings) are skipped rather than
// treated as a protocol fault. This budget bounds how much of that noise one
// child may emit before the transport concludes the stream is not JSON-RPC.
const DEFAULT_MAX_STDOUT_NOISE_BYTES = 64 * 1024;
// 'exit' can precede the final stdout 'data' events. A child that answers and
// exits immediately must still have that answer delivered, so the close is
// held until stdout ends, bounded for descendants that keep the pipe open.
const EXIT_DRAIN_MS = 1_000;
// Reserved for a future pre-exec gate consumer. The ordinary ACP parser must
// never discard a leaked or duplicate gate frame as generic stdout noise.
const SCOPE_GATE_FRAME_PREFIX = Buffer.from("ACP-SCOPE-GATE/");
const SCOPE_GATE_READY = Buffer.from("ACP-SCOPE-GATE/1 READY\n");
const MAX_BWRAP_INFO_BYTES = 4096;
const AGY_AUTH_STDOUT_PREFIX = Buffer.from("Open the following link to authenticate the ACP server: ");
const MAX_AGY_AUTH_STDOUT_LINE_BYTES = 8192;
export const AGY_BROWSER_AUTH_MARKER = "__CODEX_DESKTOP_AGY_BROWSER_AUTH_URL__";

// Bubblewrap currently writes a flat object of numeric observations. Parse it
// without JSON's duplicate-key ambiguity and return only the fields the host
// understands. These values are observations, not proof of a live scope.
export function parseBubblewrapInfo(bytes, { allowSharedNetworkNamespace = false } = {}) {
  const invalid = () => { throw Error('ACP_BWRAP_INFO_INVALID'); };
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_BWRAP_INFO_BYTES ||
      typeof allowSharedNetworkNamespace !== 'boolean') invalid();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { invalid(); }
  let at = 0;
  const whitespace = () => { while (at < text.length && /[ \t\r\n]/u.test(text[at])) at++; };
  const values = Object.create(null), keys = new Set();
  whitespace();
  if (text[at++] !== '{') invalid();
  whitespace();
  while (text[at] !== '}') {
    if (keys.size >= 32) invalid();
    const quoted = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/u.exec(text.slice(at))?.[0];
    if (!quoted) invalid();
    let key;
    try { key = JSON.parse(quoted); } catch { invalid(); }
    if (!key || key.length > 128 || keys.has(key)) invalid();
    keys.add(key); at += quoted.length; whitespace();
    if (text[at++] !== ':') invalid();
    whitespace();
    const number = /^(?:0|[1-9][0-9]*)/u.exec(text.slice(at))?.[0];
    if (!number || !Number.isSafeInteger(Number(number))) invalid();
    values[key] = Number(number); at += number.length; whitespace();
    if (text[at] === '}') break;
    if (text[at++] !== ',') invalid();
    whitespace();
    if (text[at] === '}') invalid();
  }
  if (text[at++] !== '}') invalid();
  whitespace();
  const networkNamespace = values['net-namespace'];
  if (at !== text.length || !Number.isSafeInteger(values['child-pid']) || values['child-pid'] < 2 ||
      ['mnt-namespace', 'pid-namespace'].some(key => !Number.isSafeInteger(values[key]) || values[key] < 1) ||
      (networkNamespace === undefined
        ? !allowSharedNetworkNamespace
        : !Number.isSafeInteger(networkNamespace) || networkNamespace < 1)) invalid();
  return Object.freeze({ childPid: values['child-pid'], mountNamespace: values['mnt-namespace'],
    networkNamespace: networkNamespace ?? null, pidNamespace: values['pid-namespace'] });
}

// A process that has already exited is not a live identity. The state field
// says so directly: Z is a zombie that still owns its /proc entry until it is
// reaped, X and x are the dead states. Relying on the /proc/<pid>/exe link
// failing instead would leave the state unobserved for a dead entry that keeps
// a resolvable executable link.
const DEAD_PROCESS_STATES = new Set(["Z", "X", "x"]);

function procIdentity(pid, processGroupFilter = null) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(") ");
    if (close < 0) return null;
    const fields = raw.slice(close + 2).trim().split(/\s+/);
    if (DEAD_PROCESS_STATES.has(fields[0])) return null;
    const processGroupId = Number(fields[2]);
    if (processGroupFilter !== null && processGroupId !== processGroupFilter) return null;
    return Object.freeze({
      pid,
      processGroupId,
      startTicks: fields[19],
      executable: readlinkSync(`/proc/${pid}/exe`),
    });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  }
}

// A bounded point-in-time observation only. It is not a scope fence and cannot
// prove continuous membership, durable intent, grant authority or safe release.
async function readBoundedDescriptor(handle, limit) {
  const bytes = Buffer.alloc(limit + 1); let used = 0;
  while (used < bytes.length) {
    const { bytesRead } = await handle.read(bytes, used, bytes.length - used, null);
    if (bytesRead === 0) break;
    used += bytesRead;
  }
  if (used > limit) throw Error('ACP_SCOPE_GATE_OBSERVATION_LIMIT');
  return bytes.subarray(0, used);
}

async function readProcBounded(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return (await readBoundedDescriptor(handle, 16 * 1024)).toString('utf8'); }
  finally { await handle.close(); }
}

async function observedGateProcess(pid) {
  const raw = await readProcBounded(`/proc/${pid}/stat`);
  const close = raw.lastIndexOf(') ');
  if (close < 0 || Number(raw.slice(0, raw.indexOf('(')).trim()) !== pid) throw Error('ACP_SCOPE_GATE_IDENTITY_INVALID');
  const fields = raw.slice(close + 2).trim().split(/\s+/u);
  const parentPid = Number(fields[1]), groupId = Number(fields[2]), startTicks = Number(fields[19]);
  const status = await readProcBounded(`/proc/${pid}/status`);
  const pids = status.match(/^NSpid:\s*([0-9\t ]+)$/mu)?.[1].trim().split(/\s+/u).map(Number);
  const uid = Number(status.match(/^Uid:\s*(\d+)/mu)?.[1]);
  if (![parentPid, groupId, startTicks, uid].every(Number.isSafeInteger) || startTicks < 1 ||
      !pids?.length || pids.some(value => !Number.isSafeInteger(value) || value < 1))
    throw Error('ACP_SCOPE_GATE_IDENTITY_INVALID');
  const namespace = await stat(`/proc/${pid}/ns/pid`, { bigint: true });
  const executable = await stat(`/proc/${pid}/exe`, { bigint: true });
  return { pid, parentPid, groupId, startTicks, uid, namespacePid: pids.at(-1), namespaceDepth: pids.length,
    namespaceDevice: String(namespace.dev), namespaceInode: String(namespace.ino),
    executableDevice: String(executable.dev), executableInode: String(executable.ino) };
}

async function inspectStaticGate(helperPath, expectedSha256) {
  if (typeof helperPath !== 'string' || !path.isAbsolute(helperPath) || path.normalize(helperPath) !== helperPath ||
      !/^[a-f0-9]{64}$/u.test(expectedSha256 ?? '')) throw Error('ACP_SCOPE_GATE_HELPER_INVALID');
  let handle;
  try {
    if (await realpath(helperPath) !== helperPath) throw Error('ACP_SCOPE_GATE_HELPER_INVALID');
    handle = await open(helperPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size < 64n || before.size > 4n * 1024n * 1024n ||
        (before.uid !== 0n && before.uid !== BigInt(process.getuid())) ||
        (before.mode & 0o022n) !== 0n || (before.mode & 0o111n) === 0n)
      throw Error('ACP_SCOPE_GATE_HELPER_INVALID');
    const bytes = await readBoundedDescriptor(handle, 4 * 1024 * 1024);
    const after = await handle.stat({ bigint: true }), named = await lstat(helperPath, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        before.dev !== named.dev || before.ino !== named.ino || BigInt(bytes.length) !== before.size)
      throw Error('ACP_SCOPE_GATE_HELPER_CHANGED');
    const machine = { x64: 62, arm64: 183 }[process.arch];
    if (!machine || bytes.subarray(0, 6).toString('hex') !== '7f454c460201' ||
        ![2, 3].includes(bytes.readUInt16LE(16)) || bytes.readUInt16LE(18) !== machine)
      throw Error('ACP_SCOPE_GATE_HELPER_INVALID');
    const offset = Number(bytes.readBigUInt64LE(32)), size = bytes.readUInt16LE(54), count = bytes.readUInt16LE(56);
    if (!Number.isSafeInteger(offset) || size !== 56 || count < 1 || count > 64 || offset + size * count > bytes.length)
      throw Error('ACP_SCOPE_GATE_HELPER_INVALID');
    // A PT_DYNAMIC segment can describe shared dependencies even without a
    // PT_INTERP. Keep this observation aligned with the staging verifier's
    // static-only contract; static PIEs requiring PT_DYNAMIC are held too.
    for (let index = 0; index < count; index++)
      if ([2, 3].includes(bytes.readUInt32LE(offset + size * index)))
        throw Error('ACP_SCOPE_GATE_HELPER_INVALID');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== expectedSha256) throw Error('ACP_SCOPE_GATE_HELPER_CHANGED');
    return { sha256, device: String(before.dev), inode: String(before.ino) };
  } finally { await handle?.close(); }
}

function groupMembers(processGroupId) {
  const members = [];
  // withFileTypes can stat unknown entries inside readdir itself, before the
  // identity reader can handle an exited PID. Enumerate only names here.
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const identity = procIdentity(Number(name), processGroupId);
    if (identity?.processGroupId === processGroupId) members.push(identity);
  }
  return members.sort((left, right) => left.pid - right.pid);
}

function wait(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function waitForEmpty(processGroupId, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (groupMembers(processGroupId).length === 0) return true;
    await wait(20);
  }
  return groupMembers(processGroupId).length === 0;
}

function signalGroup(processGroupId, signal, identity = null, helper = null) {
  if (!identity || !Number.isSafeInteger(identity.pid) || identity.pid < 1 || !identity.startTicks) return false;
  // A pidfd is a kernel handle to one process, so a group resolved from it
  // cannot be a group that a recycled number now leads. The numeric group id
  // is never a signal target: once the kernel resolves a group from a pidfd of
  // the verified leader, the signal cannot reach another group, and after the
  // leader is gone its number no longer vouches for any group.
  const outcome = pidfdSignalGroup(identity.pid, identity.startTicks, signal, helper);
  if (outcome === 'sent') return true;
  // A leader that is gone, or that is no longer the process that was
  // verified, cannot vouch for any group. Refuse rather than guess.
  if (outcome === 'gone' || outcome === 'mismatch') return false;
  // The kernel has no process-group pidfd flag (Linux before 6.9). Signal
  // every current member through its own verified pidfd instead: every signal
  // is bound to one process whose start time was checked, so a recycled group
  // id is still never a target.
  return pidfdSignalGroupMembers(processGroupId, signal, helper) === 'sent';
}

// Linux 6.9 and later can signal a whole process group through a pidfd, which
// is a kernel handle to one process rather than to a number that can be
// recycled. Node has no pidfd API, so a short Python helper opens the pidfd,
// pins it to the verified leader and asks the kernel to signal that leader's
// group. The script is embedded here so the staged ACP core needs no extra
// file and no new import edge.
//
// A fourth argument of `process` signals only that one verified process's
// pidfd, which every kernel with pidfd_open accepts. The transport uses it to
// signal verified group members one by one when the group flag is unsupported.
//
// Exit codes: 0 sent, 10 the leader is gone, 11 unsupported, 12 the identity
// no longer matches.
const PIDFD_SIGNAL_SCRIPT = [
  'import errno, os, signal, sys',
  'def main():',
  '    pid = int(sys.argv[1])',
  '    expected = sys.argv[2]',
  '    number = int(sys.argv[3])',
  '    process_only = len(sys.argv) > 4 and sys.argv[4] == "process"',
  '    try:',
  '        pidfd = os.pidfd_open(pid)',
  '    except ProcessLookupError:',
  '        return 10',
  '    except (AttributeError, OSError):',
  '        return 11',
  '    try:',
  '        try:',
  "            with open('/proc/%d/stat' % pid, 'rb') as stat_file:",
  "                raw = stat_file.read().decode('utf-8', 'replace')",
  '        except OSError:',
  '            return 10',
  "        close = raw.rfind(') ')",
  "        fields = raw[close + 2:].split()",
  '        if len(fields) < 20 or fields[19] != expected:',
  '            return 12',
  '        try:',
  '            signal.pidfd_send_signal(pidfd, number, None, 0 if process_only else 4)',
  '        except ProcessLookupError:',
  '            return 10',
  '        except OSError as error:',
  '            if error.errno == errno.ESRCH:',
  '                return 10',
  '            return 11',
  '        return 0',
  '    finally:',
  '        os.close(pidfd)',
  'sys.exit(main())',
].join('\n');

const PIDFD_PYTHON = '/usr/bin/python3';
// A host may ship only a versioned interpreter, so the known locations are
// tried in order. Every candidate is checked the same way: a root-owned
// executable that no unprivileged user can replace.
const PIDFD_PYTHON_CANDIDATES = Object.freeze([PIDFD_PYTHON, '/usr/local/bin/python3']);
const PIDFD_PYTHON_DIRECTORIES = Object.freeze(['/usr/local/bin', '/usr/bin']);
const PIDFD_SIGNAL_NUMBERS = new Map([['SIGTERM', 15], ['SIGKILL', 9]]);
// The host's pidfd support is not cached. A refused group signal may still
// allow the per-member route, and cleanup runs a bounded number of times, so a
// second probe is cheaper than a stale "unsupported" answer. The interpreter
// itself is checked every time, because a missing interpreter is a host fact
// that can change while the host runs.

// The interpreter must be a root-owned executable that no unprivileged user
// can replace: every path component below the root is root-owned and free of
// group or other write permissions.
function rootControlledExecutable(candidate) {
  if (!path.isAbsolute(candidate) || path.normalize(candidate) !== candidate) return null;
  try {
    const info = statSync(candidate, { bigint: true });
    if (!info.isFile() || info.uid !== 0n || (info.mode & 0o022n) !== 0n || (info.mode & 0o111n) === 0n) return null;
  } catch { return null; }
  let current = path.dirname(candidate);
  for (;;) {
    let info;
    try { info = statSync(current, { bigint: true }); } catch { return null; }
    if (!info.isDirectory() || info.uid !== 0n || (info.mode & 0o022n) !== 0n) return null;
    const parent = path.dirname(current);
    if (parent === current) return candidate;
    current = parent;
  }
}

// A host may ship only a versioned interpreter, so the versioned names in the
// known directories are used when no plain name exists. The newest version
// that can use the pidfd API comes first.
function versionedPythonCandidates() {
  const candidates = [];
  for (const directory of PIDFD_PYTHON_DIRECTORIES) {
    let entries;
    try { entries = readdirSync(directory); } catch { continue; }
    const versions = [];
    for (const entry of entries) {
      const match = /^python3\.(\d+)$/u.exec(entry);
      if (!match) continue;
      const version = Number(match[1]);
      if (!Number.isSafeInteger(version) || version < 9) continue;
      versions.push({ path: path.join(directory, entry), version });
    }
    versions.sort((left, right) => right.version - left.version);
    for (const entry of versions) candidates.push(entry.path);
  }
  return candidates;
}

// An override may only name another such interpreter.
function pidfdSignalInterpreter() {
  const override = process.env.CODEX_ACP_PIDFD_PYTHON;
  const candidates = typeof override === 'string' && override.length > 0 && override.length < 4096
    ? [override] : [...PIDFD_PYTHON_CANDIDATES, ...versionedPythonCandidates()];
  for (const candidate of candidates) {
    const resolved = rootControlledExecutable(candidate);
    if (resolved !== null) return resolved;
  }
  return null;
}

// The staged native helper is the kernel handle for a host that has no Python
// interpreter: it opens a pidfd for the verified leader and lets the kernel
// resolve the process group, so a recycled group id is never a target. It is
// staged next to the feature directory, so it is resolved next to this module.
const PIDFD_HELPER_NAME = 'acp-pidfd-signal';
const PIDFD_HELPER_LIMIT = 16 * 1024 * 1024;

// The helper must be the file it was verified as. A declared helper is
// checked against its digest; the staged helper is trusted because the staged
// feature tree is root-owned and not writable by an unprivileged user.
function verifyPidfdHelper(helper) {
  try {
    const info = statSync(helper.path, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o4000n) !== 0n ||
        info.size > BigInt(PIDFD_HELPER_LIMIT)) return false;
    if (helper.sha256 !== null) {
      const bytes = readFileSync(helper.path);
      if (bytes.length > PIDFD_HELPER_LIMIT) return false;
      if (createHash('sha256').update(bytes).digest('hex') !== helper.sha256) return false;
    }
    return true;
  } catch { return false; }
}

// The helper the caller declared, or the one staged beside this module.
function resolvePidfdHelper(options) {
  const declared = options?.pidfdSignalHelper;
  if (declared !== undefined && declared !== null) {
    if (typeof declared !== 'object' || typeof declared.path !== 'string' ||
        !path.isAbsolute(declared.path) || path.normalize(declared.path) !== declared.path ||
        typeof declared.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(declared.sha256))
      throw new TypeError('pidfdSignalHelper must name an absolute helper path and its sha256');
    return { path: declared.path, sha256: declared.sha256 };
  }
  const staged = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', PIDFD_HELPER_NAME);
  if (rootControlledExecutable(staged) === null) return null;
  return { path: staged, sha256: null };
}

// Ask one helper route to signal through a pidfd: the verified leader's
// process group in 'group' mode, or that one verified process in 'process'
// mode. Returns 'sent', 'gone', 'mismatch' or 'unsupported'.
function pidfdHelperSignal(helper, pid, startTicks, number, mode) {
  if (!verifyPidfdHelper(helper)) return 'unsupported';
  const args = [String(pid), String(startTicks), String(number)];
  if (mode === 'process') args.push('process');
  let result;
  try {
    result = spawnSync(helper.path, args, { timeout: 2_000, encoding: 'utf8', env: {} });
  } catch { return 'unsupported'; }
  if (result.error || result.signal) return 'unsupported';
  if (result.status === 0) return 'sent';
  if (result.status === 10) return 'gone';
  if (result.status === 12) return 'mismatch';
  return 'unsupported';
}

// Signal one verified process through the first available pidfd route. The
// kernel signals the process the pidfd pins, and the start time is checked
// after opening it, so a recycled pid cannot be signalled.
// Returns 'sent', 'gone', 'mismatch' or 'unsupported'.
function pidfdSignalProcess(pid, startTicks, signal, helper = null) {
  const number = PIDFD_SIGNAL_NUMBERS.get(signal);
  if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(number)) return 'unsupported';
  if (typeof startTicks !== 'string' && !Number.isSafeInteger(startTicks)) return 'unsupported';
  if (helper !== null) {
    const outcome = pidfdHelperSignal(helper, pid, startTicks, number, 'process');
    if (outcome !== 'unsupported') return outcome;
  }
  const interpreter = pidfdSignalInterpreter();
  if (interpreter === null) return 'unsupported';
  let result;
  try {
    result = spawnSync(interpreter, ['-I', '-c', PIDFD_SIGNAL_SCRIPT,
      String(pid), String(startTicks), String(number), 'process'],
      { timeout: 2_000, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  } catch { return 'unsupported'; }
  if (result.error || result.signal) return 'unsupported';
  if (result.status === 0) return 'sent';
  if (result.status === 10) return 'gone';
  if (result.status === 12) return 'mismatch';
  return 'unsupported';
}

// Signal the process group of the verified leader through a pidfd.
// Returns 'sent', 'gone', 'mismatch' or 'unsupported'.
export function pidfdSignalGroup(pid, startTicks, signal, helper = null) {
  const number = PIDFD_SIGNAL_NUMBERS.get(signal);
  if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(number)) return 'unsupported';
  if (typeof startTicks !== 'string' && !Number.isSafeInteger(startTicks)) return 'unsupported';
  if (helper !== null) {
    const outcome = pidfdHelperSignal(helper, pid, startTicks, number, 'group');
    // The native helper answered that this host cannot use the group route.
    // The interpreter route may still work, so it is asked next.
    if (outcome !== 'unsupported') return outcome;
  }
  const interpreter = pidfdSignalInterpreter();
  if (interpreter === null) return 'unsupported';
  let result;
  try {
    result = spawnSync(interpreter, ['-I', '-c', PIDFD_SIGNAL_SCRIPT, String(pid), String(startTicks), String(number)],
      { timeout: 2_000, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  } catch { return 'unsupported'; }
  if (result.error || result.signal) return 'unsupported';
  if (result.status === 0) return 'sent';
  if (result.status === 10) return 'gone';
  if (result.status === 12) return 'mismatch';
  return 'unsupported';
}

// Signal every current member of the verified leader's group through its own
// pidfd. This is the fallback for a kernel without the process-group pidfd
// flag (Linux before 6.9): each member is pinned and identity-checked before
// the kernel signals it, and the numeric group id is never used. A member that
// exits or is replaced while the scan runs is skipped, never guessed. A
// SIGKILLed member cannot fork after the signal, so that pass re-scans a
// bounded number of times to collect descendants that raced the scan.
// Returns 'sent', 'gone' or 'unsupported'.
const PIDFD_MEMBER_SIGNAL_ROUNDS = 8;
export function pidfdSignalGroupMembers(processGroupId, signal, helper = null) {
  if (!Number.isSafeInteger(processGroupId) || processGroupId < 1 ||
      !PIDFD_SIGNAL_NUMBERS.has(signal)) return 'unsupported';
  const rounds = signal === 'SIGKILL' ? PIDFD_MEMBER_SIGNAL_ROUNDS : 1;
  let signalled = 0;
  for (let round = 0; round < rounds; round++) {
    const members = groupMembers(processGroupId);
    if (members.length === 0) return signalled > 0 ? 'sent' : 'gone';
    let sentThisRound = 0;
    for (const member of members) {
      const outcome = pidfdSignalProcess(member.pid, member.startTicks, signal, helper);
      if (outcome === 'unsupported') return 'unsupported';
      if (outcome === 'sent') { sentThisRound++; signalled++; }
    }
    if (sentThisRound === 0) return signalled > 0 ? 'sent' : 'gone';
  }
  return signalled > 0 ? 'sent' : 'gone';
}

export class StdioJsonRpcTransport {
  #child;
  #closeDetail = null;
  #closeHandler = null;
  #closed = false;
  #expectedExecutables;
  #expectedExecutableFiles = [];
  #identity;
  #boundExecutableFile = null;
  #unboundGroupMismatch = false;
  #maxFrameBytes;
  #maxStderrBytes;
  #messageHandler = null;
  #earlyFrames = [];
  #earlyFrameBytes = 0;
  #earlyFlushScheduled = false;
  #localWriteHandler = null;
  #stderrBytes = 0;
  #stderrOverflow = false;
  #sensitiveStderrCapture = false;
  #sensitiveStderrChunks = [];
  #sensitiveStderrHandler = null;
  #captureAgyAuthStdout = false;
  #designedStopSignal = null;
  #agyAuthStdoutHandler = null;
  #agyAuthStdoutPending = null;
  #agyAuthStdoutSeen = false;
  #captureAgyBrowserStderr = false;
  #agyBrowserStderrBuffer = Buffer.alloc(0);
  #agyBrowserStderrPending = null;
  #agyBrowserStderrHandler = null;
  #agyBrowserStderrSeen = false;
  #stdoutBuffer = Buffer.alloc(0);
  #maxStdoutNoiseBytes;
  #stdoutNoiseLines = 0;
  #stdoutNoiseBytes = 0;
  #stdoutEnded = false;
  #exitDetail = null;
  #exitTimer = null;
  #bubblewrapInfo = null;
  #scopeGate = null;
  #scopeObservations = new Set();
  #pidfdHelper = null;

  constructor(options) {
    if (!options || typeof options.command !== "string" || !options.command.startsWith("/")) {
      throw new TypeError("stdio transport command must be an absolute path");
    }
    if (!Array.isArray(options.args) || options.args.some((arg) => typeof arg !== "string")) {
      throw new TypeError("stdio transport args must be an array of strings");
    }
    if (!options.env || Object.values(options.env).some((value) => typeof value !== "string")) {
      throw new TypeError("stdio transport requires an explicit string environment");
    }
    this.#maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.#maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
    this.#maxStdoutNoiseBytes = options.maxStdoutNoiseBytes ?? DEFAULT_MAX_STDOUT_NOISE_BYTES;
    if (!Number.isInteger(this.#maxStdoutNoiseBytes) || this.#maxStdoutNoiseBytes < 0) {
      throw new TypeError("maxStdoutNoiseBytes must be a non-negative integer");
    }
    if (options.captureSensitiveStderr !== undefined && typeof options.captureSensitiveStderr !== "boolean") {
      throw new TypeError("captureSensitiveStderr must be a boolean");
    }
    this.#sensitiveStderrCapture = options.captureSensitiveStderr === true;
    if (options.captureAgyBrowserStderr !== undefined && typeof options.captureAgyBrowserStderr !== "boolean") {
      throw new TypeError("captureAgyBrowserStderr must be a boolean");
    }
    this.#captureAgyBrowserStderr = options.captureAgyBrowserStderr === true;
    if (this.#sensitiveStderrCapture && this.#captureAgyBrowserStderr) {
      throw new TypeError("raw and marker-only stderr observers cannot be combined");
    }
    if (options.captureAgyAuthStdout !== undefined && typeof options.captureAgyAuthStdout !== "boolean") {
      throw new TypeError("captureAgyAuthStdout must be a boolean");
    }
    this.#captureAgyAuthStdout = options.captureAgyAuthStdout === true;
    // An agent that documents no connection-level shutdown and does not exit on
    // stdin EOF stops at SIGTERM by design. Declaring that here keeps a normal
    // stop out of the escalation count, so a lease can still prove clean
    // cleanup. Only a SIGKILL beyond the declared signal is an escalation.
    // Default null preserves the existing contract for every other agent.
    if (options.designedStopSignal !== undefined && options.designedStopSignal !== "SIGTERM") {
      throw new TypeError("designedStopSignal may only be SIGTERM");
    }
    this.#designedStopSignal = options.designedStopSignal ?? null;
    if (!Number.isInteger(this.#maxFrameBytes) || this.#maxFrameBytes < 1024) {
      throw new TypeError("maxFrameBytes must be an integer of at least 1024");
    }
    if (!Number.isInteger(this.#maxStderrBytes) || this.#maxStderrBytes < 1024) {
      throw new TypeError("maxStderrBytes must be an integer of at least 1024");
    }
    const expectedExecutables = options.expectedExecutables ?? [options.expectedExecutable ?? options.command];
    if (
      !Array.isArray(expectedExecutables)
      || expectedExecutables.length === 0
      || expectedExecutables.some((path) => typeof path !== "string" || !path.startsWith("/"))
    ) {
      throw new TypeError("expectedExecutables must contain one or more absolute paths");
    }
    this.#expectedExecutables = new Set(expectedExecutables);
    for (const executable of this.#expectedExecutables) {
      try {
        const info = statSync(executable, { bigint: true });
        if (info.isFile()) this.#expectedExecutableFiles.push({ device: info.dev, inode: info.ino });
      } catch { /* A path that exists only inside the sandbox can match a declared host source. */ }
    }
    const mountFds = options.readOnlyMountFds ?? [];
    const mountTargets = options.readOnlyMountTargets ?? null;
    if (!Array.isArray(mountFds) || mountFds.length > 4096 || new Set(mountFds).size !== mountFds.length ||
        mountFds.some(fd => !Number.isSafeInteger(fd) || fd < 3) ||
        (mountTargets !== null && (!Array.isArray(mountTargets) || mountTargets.length !== mountFds.length ||
          mountTargets.some(target => typeof target !== 'string' || !path.isAbsolute(target) ||
            path.normalize(target) !== target || target === '/'))) ||
        (mountFds.length && !isSystemBubblewrap(options.command)))
      throw new TypeError('readOnlyMountFds requires distinct host descriptors for bubblewrap');
    for (const [index, fd] of mountFds.entries()) {
      const info = fstatSync(fd);
      const flags = readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8').match(/^flags:\s+([0-7]+)$/m);
      const bindOption = bwrapGrammarOrNull(options.args)?.options.find(option =>
        option.flag === '--ro-bind-fd' && option.values[0] === String(index + 3)) ?? null;
      const bind = bindOption === null ? -1 : bindOption.index;
      const target = bindOption === null ? null : bindOption.values[1];
      // bubblewrap resolves a destination from the sandbox root, so a ".." in it
      // can land the mount outside the workspace the caller approved.
      let resolvedTarget = null;
      try { resolvedTarget = typeof target === 'string' ? bwrapDestination(target) : null; }
      catch { resolvedTarget = null; }
      const workspaceMount = typeof target === 'string' && target.startsWith('/workspace/') &&
        resolvedTarget !== null && resolvedTarget.startsWith('/workspace/');
      const exactSystemMount = mountTargets !== null && target === mountTargets[index] &&
        readlinkSync(`/proc/self/fd/${fd}`) === target;
      if ((!info.isFile() && !info.isDirectory()) || !flags || (parseInt(flags[1], 8) & 3) !== 0 ||
          bind < 0 || !(workspaceMount || exactSystemMount))
        throw new TypeError('readOnlyMountFds must be read-only, explicitly targeted mount descriptors');
    }
    if (options.captureBubblewrapInfo !== undefined && typeof options.captureBubblewrapInfo !== 'boolean') {
      throw new TypeError('captureBubblewrapInfo must be a boolean');
    }
    const captureInfo = options.captureBubblewrapInfo === true;
    const outputFolder = process[Symbol.for('codex-desktop.acp.output-folder.v1')]?.getStore?.() ?? null;
    if (options.observeScopeGate !== undefined && typeof options.observeScopeGate !== 'boolean') {
      throw new TypeError('observeScopeGate must be a boolean');
    }
    if (options.observeTrustedHostGate !== undefined && typeof options.observeTrustedHostGate !== 'boolean') {
      throw new TypeError('observeTrustedHostGate must be a boolean');
    }
    // The native pidfd helper: a kernel handle for the group signal. A
    // declared helper is verified against its digest, the staged helper
    // against the ownership of the staged feature tree.
    this.#pidfdHelper = resolvePidfdHelper(options);
    const spawnArgs = [...options.args];
    // Boundary from the bubblewrap grammar: a "--" that is an option value is not a separator.
    const separator = bwrapGrammarOrNull(spawnArgs)?.separator ?? -1;
    if (options.observeScopeGate === true && (!captureInfo || !isSystemBubblewrap(options.command) ||
        separator < 0 || !spawnArgs[separator + 1]?.startsWith('/'))) {
      throw new TypeError('observeScopeGate requires bubblewrap info and an absolute sandbox command');
    }
    if (options.observeTrustedHostGate === true && (options.observeScopeGate === true || captureInfo ||
        !spawnArgs.some(arg => new RegExp('^/proc/' + process.pid + '/fd/[0-9]+$').test(arg) &&
          expectedExecutables.includes(arg)))) {
      throw new TypeError('observeTrustedHostGate requires a pinned host gate descriptor');
    }
    if (captureInfo) {
      if (!isSystemBubblewrap(options.command) || separator < 0) {
        throw new TypeError('captureBubblewrapInfo requires an unambiguous bubblewrap command');
      }
      // Only the already-validated read-only mount FDs may precede the info
      // pipe. Other FD consumers could alias it; --args could hide one.
      const otherFdOptions = new Set(['--args', '--userns', '--userns2', '--pidns', '--file',
        '--bind-data', '--ro-bind-data', '--seccomp']);
      const mountsSeen = new Set();
      const captureGrammar = bwrapGrammarOrNull(spawnArgs);
      if (captureGrammar === null) throw new TypeError('captureBubblewrapInfo requires an unambiguous bubblewrap command');
      for (const option of captureGrammar.options) {
        const flag = option.flag;
        if (flag === '--ro-bind-fd') {
          const descriptor = option.values[0];
          if (!/^(?:[3-9]|[1-9][0-9]+)$/u.test(descriptor ?? '') ||
              Number(descriptor) >= 3 + mountFds.length || mountsSeen.has(descriptor)) {
            throw new TypeError('captureBubblewrapInfo requires distinct declared mount descriptors');
          }
          mountsSeen.add(descriptor);
        } else if (otherFdOptions.has(flag) || /^--[a-z0-9-]+-fd$/u.test(flag)) {
          throw new TypeError('captureBubblewrapInfo refuses other or hidden file descriptors');
        }
      }
      // Bubblewrap receives mount descriptors first; the info pipe follows
      // them and is never interpreted as a mount or as ACP stdin/stdout.
      spawnArgs.splice(separator, 0, '--info-fd', String(3 + mountFds.length));
    }
    let outputValidationArgs = null;
    if (outputFolder !== null) {
      const workspaceGrammar = bwrapGrammarOrNull(spawnArgs);
      let workspaceMounted = false;
      try {
        workspaceMounted = workspaceGrammar !== null && workspaceGrammar.options.some(option =>
          ['--bind', '--bind-try', '--ro-bind', '--ro-bind-try', '--ro-bind-fd'].includes(option.flag) &&
          bwrapDestination(option.values[1]) === '/workspace');
      } catch { /* an invalid destination is refused below */ }
      if (!isSystemBubblewrap(options.command) || !workspaceMounted ||
          outputFolder.mountPoint !== '/agent-output' || !Number.isSafeInteger(outputFolder.fd) ||
          outputFolder.fd < 3 || mountFds.includes(outputFolder.fd) ||
          typeof outputFolder.assertMountsSafe !== 'function' || typeof outputFolder.markMounted !== 'function')
        throw new TypeError('ACP_OUTPUT_SANDBOX_UNAVAILABLE');
      outputValidationArgs = [...spawnArgs];
      const outputIndex = 3 + mountFds.length + (captureInfo ? 1 : 0);
      const outputGrammar = bwrapGrammarOrNull(spawnArgs);
      if (outputGrammar === null) throw new TypeError('ACP_OUTPUT_SANDBOX_UNAVAILABLE');
      const seal = outputGrammar.options.find(option => option.flag === '--remount-ro')?.index ?? -1;
      const boundary = outputGrammar.separator >= 0 ? outputGrammar.separator : outputGrammar.commandStart;
      const at = seal >= 0 ? seal : boundary;
      spawnArgs.splice(at, 0, '--dir', outputFolder.mountPoint, '--bind-fd', String(outputIndex), outputFolder.mountPoint,
        '--setenv', 'ACP_OUTPUT_DIR', outputFolder.mountPoint);
    }
    if (options.observeScopeGate === true || options.observeTrustedHostGate === true) {
      let resolve, reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      promise.catch(() => {});
      this.#scopeGate = { state: 'waiting', bytes: Buffer.alloc(0), promise, resolve, reject,
        actor: null, releaseInvocation: false, releaseAttempted: false };
    }
    let spawnOptions = options;
    let spawnMountFds = mountFds;
    if (Object.hasOwn(options, 'reusedTrustedHostProof')) {
      // The authority callback runs during consumption. Spawn exactly the
      // values that were checked even if that callback mutates the caller's
      // options or environment synchronously.
      spawnMountFds = [...mountFds];
      spawnOptions = { ...options, args: spawnArgs, env: { ...options.env }, readOnlyMountFds: spawnMountFds };
      consumeTrustedHostSpawnProof(options.reusedTrustedHostProof, spawnOptions);
    } else
      assertReusedMountBeforeSpawn({ ...options, args: spawnArgs });
    const mountAuthority = reusedMountAuthority.getStore();
    const workspaceBind = mountAuthority?.identity
      ? reusedWorkspaceBindOption(spawnArgs, mountAuthority.target) : null;
    let pinnedSources = null;
    try {
      if (outputFolder !== null) pinnedSources = pinOutputMountSources(outputValidationArgs, mountFds, outputFolder);
      else if (workspaceBind !== null) {
        // Without an output folder there is no ordinary mount pinning, so the
        // authorized checkout is pinned on its own.
        pinnedSources = pinReusedWorkspaceSource(spawnArgs, mountAuthority.target);
      }
      // The pinned workspace descriptor must be the inode that the authority
      // check observed. Without the pin a reused launch keeps the residual
      // window between the identity check and the pathname open that bubblewrap
      // resolves on its own; with the pin, a checkout replaced in that window
      // is refused instead of mounted.
      assertPinnedWorkspaceIdentity(pinnedSources, workspaceBind !== null);
      const firstPinnedFd = 3 + spawnMountFds.length + (captureInfo ? 1 : 0) + (outputFolder === null ? 0 : 1);
      const launchArgs = pinnedSources ? pinnedSources.rewrite(spawnArgs, firstPinnedFd) : spawnArgs;
      const spawnConfiguration = modeledSpawnOptions({
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        stdio: ["pipe", "pipe", "pipe", ...spawnMountFds, ...(captureInfo ? ['pipe'] : []),
          ...(outputFolder === null ? [] : [outputFolder.fd]), ...(pinnedSources?.fds ?? [])],
      });
      this.#child = spawn(spawnOptions.command, launchArgs, spawnConfiguration);
    } finally { pinnedSources?.close(); }
    if (outputFolder !== null) outputFolder.markMounted();
    // Attach every error handler before reading /proc. A spawn error or a
    // short-lived process can otherwise escape as an unhandled event while the
    // constructor throws, losing the only child/process-group handle.
    this.#child.stdout.on("data", (chunk) => this.#receiveBytes(chunk));
    this.#child.stderr.on("data", (chunk) => {
      this.#stderrBytes += chunk.length;
      if (this.#stderrBytes > this.#maxStderrBytes) {
        // Overflow is fatal only while raw stderr is still being retained for
        // an observer that has not attached yet: that buffer is the only
        // unbounded state. A chatty agent on a long-lived connection must not
        // lose its session because its diagnostic log grew past the budget.
        const retaining = this.#sensitiveStderrCapture && this.#sensitiveStderrHandler === null;
        this.#stderrOverflow = true;
        this.#sensitiveStderrChunks = [];
        if (retaining && !this.#closed) {
          this.#finish({ reason: "stderr-overflow" });
          this.#child.stdin.destroy();
          return;
        }
        if (this.#captureAgyBrowserStderr && !this.#closed) this.#receiveAgyBrowserStderr(chunk);
        return;
      }
      if (this.#captureAgyBrowserStderr && !this.#closed) this.#receiveAgyBrowserStderr(chunk);
      if (!this.#sensitiveStderrCapture || this.#closed) return;
      if (!this.#sensitiveStderrHandler) {
        this.#sensitiveStderrChunks.push(Buffer.from(chunk));
        return;
      }
      this.#deliverSensitiveStderr(chunk);
    });
    this.#child.stdin.on("error", (error) => this.#finish({ reason: "stdin-error", code: error.code ?? "UNKNOWN" }));
    this.#child.stdout.on("error", (error) => this.#finish({ reason: "stdout-error", code: error.code ?? "UNKNOWN" }));
    this.#child.once("error", (error) => this.#finish({ reason: "spawn-error", code: error.code ?? "UNKNOWN" }));
    this.#child.stdout.once("end", () => {
      this.#stdoutEnded = true;
      if (this.#exitDetail) this.#finishExit();
    });
    this.#child.once("exit", (code, signal) => {
      this.#exitDetail = { reason: "process-exit", code, signal };
      if (this.#stdoutEnded) {
        this.#finishExit();
        return;
      }
      this.#exitTimer = setTimeout(() => this.#finishExit(), EXIT_DRAIN_MS);
      this.#exitTimer.unref?.();
    });
    this.#child.once("close", () => {
      if (this.#exitDetail) this.#finishExit();
    });
    if (captureInfo) {
      const stream = this.#child.stdio[3 + mountFds.length];
      this.#bubblewrapInfo = new Promise((resolve, reject) => {
        const chunks = [];
        let bytes = 0, settled = false;
        const fail = () => {
          if (settled) return;
          settled = true;
          stream.destroy();
          reject(Error('ACP_BWRAP_INFO_INVALID'));
        };
        stream.on('data', chunk => {
          if (settled) return;
          bytes += chunk.length;
          if (bytes > MAX_BWRAP_INFO_BYTES) { fail(); return; }
          chunks.push(Buffer.from(chunk));
        });
        stream.once('end', () => {
          if (settled) return;
          try { const info = parseBubblewrapInfo(Buffer.concat(chunks, bytes)); settled = true; resolve(info); }
          catch { fail(); }
        });
        stream.once('error', fail);
        stream.once('close', () => { if (!settled) fail(); });
      });
      // The caller may attach after spawn or never request this optional
      // observation. Keep an early rejection from becoming unhandled.
      this.#bubblewrapInfo.catch(() => {});
    }
    let identity = null;
    try { if (Number.isInteger(this.#child.pid)) identity = procIdentity(this.#child.pid); }
    catch { /* Keep the child handle; ready/reap will report an unproven launch. */ }
    if (identity && identity.processGroupId === this.#child.pid) {
      this.#identity = identity;
      this.#matchesBoundExecutable(identity);
    }
    else if (identity) this.#unboundGroupMismatch = true;
  }

  get identity() {
    return this.#identity;
  }

  get closed() {
    return this.#closed;
  }

  get diagnostics() {
    return Object.freeze({ stderrBytes: this.#stderrBytes, stderrOverflow: this.#stderrOverflow,
      stdoutNoiseLines: this.#stdoutNoiseLines, stdoutNoiseBytes: this.#stdoutNoiseBytes });
  }

  #matchesBoundExecutable(identity) {
    if (this.#expectedExecutables.has(identity.executable)) {
      try {
        const info = statSync(`/proc/${identity.pid}/exe`, { bigint: true });
        if (this.#boundExecutableFile?.path === identity.executable)
          return info.dev === this.#boundExecutableFile.device && info.ino === this.#boundExecutableFile.inode;
        const current = procIdentity(identity.pid);
        if (current && current.startTicks === identity.startTicks && current.processGroupId === identity.processGroupId &&
            current.executable === identity.executable && this.#expectedExecutableFiles.some(file =>
              file.device === info.dev && file.inode === info.ino)) {
          this.#boundExecutableFile = { path: identity.executable, device: info.dev, inode: info.ino };
          return true;
        }
      } catch { /* A pathname alone cannot prove the executable identity. */ }
      return false;
    }
    const bound = this.#boundExecutableFile;
    if (!bound || identity.executable !== bound.path + ' (deleted)' || !this.#expectedExecutables.has(bound.path)) return false;
    try {
      const info = statSync(`/proc/${identity.pid}/exe`, { bigint: true });
      return info.dev === bound.device && info.ino === bound.inode;
    } catch { return false; }
  }

  // Node can report the direct child's exit before its streams close. After
  // that point its numeric PID must not be used to bind or identify a group.
  #childHasNotReportedExit() {
    return !Number.isInteger(this.#child.exitCode) && typeof this.#child.signalCode !== "string";
  }

  hasExactLiveIdentity() {
    if (this.#closed || !this.#identity || !this.#childHasNotReportedExit()) return false;
    const current = procIdentity(this.#identity.pid);
    return Boolean(current && current.processGroupId === this.#identity.processGroupId &&
      current.startTicks === this.#identity.startTicks &&
      this.#matchesBoundExecutable(current));
  }

  // Opt-in raw stderr is retained only until the exact child identity is
  // bound and a single sensitive observer is installed. Never surface it in
  // diagnostics, close details, or general ACP events.
  onSensitiveStderr(handler) {
    if (!this.#sensitiveStderrCapture || typeof handler !== "function" ||
        this.#sensitiveStderrHandler || this.#closed || this.#stderrOverflow ||
        !this.hasExactLiveIdentity()) {
      throw new Error("sensitive stderr observer is unavailable");
    }
    this.#sensitiveStderrHandler = handler;
    const pending = this.#sensitiveStderrChunks;
    this.#sensitiveStderrChunks = [];
    for (const chunk of pending) {
      if (this.#closed) break;
      this.#deliverSensitiveStderr(chunk);
      chunk.fill(0);
    }
  }

  clearSensitiveStderr() {
    for (const chunk of this.#sensitiveStderrChunks) chunk.fill(0);
    this.#sensitiveStderrChunks = [];
    this.#sensitiveStderrHandler = null;
  }

  // The official AGY server prints one non-JSON OAuth line on stdout. Remove
  // only its exact prefix from the JSON-RPC stream, after binding the same
  // process identity; never expose the URL in generic diagnostics or events.
  onAgyAuthStdout(handler) {
    if (!this.#captureAgyAuthStdout || typeof handler !== "function" ||
        this.#agyAuthStdoutHandler || this.#closed || !this.hasExactLiveIdentity()) {
      throw new Error("AGY stdout authorization observer is unavailable");
    }
    this.#agyAuthStdoutHandler = handler;
    if (this.#agyAuthStdoutPending) {
      const pending = this.#agyAuthStdoutPending;
      this.#agyAuthStdoutPending = null;
      this.#deliverAgyAuthStdout(pending);
      pending.fill(0);
    }
  }

  clearAgyAuthStdout() {
    this.#agyAuthStdoutPending?.fill(0);
    this.#agyAuthStdoutPending = null;
    this.#agyAuthStdoutHandler = null;
  }

  // A controlled BROWSER helper can emit one JSON-quoted URL with this exact
  // marker. Unmarked stderr remains diagnostic byte counts only.
  onAgyBrowserStderr(handler) {
    if (!this.#captureAgyBrowserStderr || typeof handler !== "function" ||
        this.#agyBrowserStderrHandler || this.#closed || !this.hasExactLiveIdentity()) {
      throw new Error("AGY browser stderr observer is unavailable");
    }
    this.#agyBrowserStderrHandler = handler;
    if (this.#agyBrowserStderrPending !== null) {
      const pending = this.#agyBrowserStderrPending;
      this.#agyBrowserStderrPending = null;
      this.#deliverAgyBrowserStderr(pending);
    }
  }

  clearAgyBrowserStderr() {
    this.#agyBrowserStderrBuffer.fill(0);
    this.#agyBrowserStderrBuffer = Buffer.alloc(0);
    this.#agyBrowserStderrPending = null;
    this.#agyBrowserStderrHandler = null;
  }

  async ready({ timeoutMs = 1_000 } = {}) {
    if (this.#identity) {
      if (!this.#childHasNotReportedExit())
        throw new Error("stdio transport did not bind an exact process-group identity (child-reaped)");
      // A cached identity is only a claim about the process that was bound at
      // spawn. The claim is proved again here, against the live process table,
      // before this call reports readiness. A caller that asks twice must not
      // receive a second "ready" for a process that is gone or has been
      // replaced by another leader.
      const cachedDeadline = performance.now() + timeoutMs;
      while (true) {
        const current = procIdentity(this.#identity.pid);
        if (current && current.processGroupId === this.#identity.processGroupId && current.startTicks === this.#identity.startTicks)
          this.#matchesBoundExecutable(current);
        if (this.hasExactLiveIdentity()) return this;
        if (!this.#childHasNotReportedExit())
          throw new Error("stdio transport did not bind an exact process-group identity (child-reaped)");
        if (performance.now() >= cachedDeadline)
          throw new Error("stdio transport did not bind an exact process-group identity (identity-mismatch)");
        await wait(20);
      }
    }
    const deadline = performance.now() + timeoutMs;
    let reaped = false;
    while (performance.now() < deadline && !this.#closeDetail) {
      if (Number.isInteger(this.#child.pid)) {
        // A reaped child's number can already name a different leader, so a
        // process group observed from it now would not be this transport's
        // group. Stop instead of binding the group that reused the number.
        if (!this.#childHasNotReportedExit()) { reaped = true; break; }
        const identity = procIdentity(this.#child.pid);
        if (identity?.processGroupId === this.#child.pid) {
          this.#identity = identity;
          this.#matchesBoundExecutable(identity);
          this.#unboundGroupMismatch = false;
          return this;
        }
        if (identity) this.#unboundGroupMismatch = true;
      }
      await wait(20);
    }
    throw new Error(`stdio transport did not bind an exact process-group identity (${this.#closeDetail?.reason ?? (reaped ? "child-reaped" : "timeout")})`);
  }

  // This reads Bubblewrap's bounded report only. Callers must separately bind
  // the PID/namespace to verified process birth and scope observations.
  async readBubblewrapInfo({ timeoutMs = 1_000 } = {}) {
    if (!this.#bubblewrapInfo) throw Error('ACP_BWRAP_INFO_UNAVAILABLE');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
      throw new TypeError('bubblewrap info timeout must be between 1 and 30000 milliseconds');
    }
    let timer;
    try {
      return await Promise.race([this.#bubblewrapInfo,
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('ACP_BWRAP_INFO_TIMEOUT')), timeoutMs); })]);
    } finally { clearTimeout(timer); }
  }

  // A frame is not proof of helper identity, grant, durable intent or scope.
  async readScopeGateReady({ timeoutMs = 1_000 } = {}) {
    const gate = this.#scopeGate;
    if (!gate) throw Error('ACP_SCOPE_GATE_UNAVAILABLE');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
      throw new TypeError('scope gate timeout must be between 1 and 30000 milliseconds');
    }
    let timer;
    try {
      await Promise.race([gate.promise, new Promise((_, reject) => {
        timer = setTimeout(() => { reject(Error('ACP_SCOPE_GATE_TIMEOUT')); this.close(); }, timeoutMs);
      })]);
      if (gate.state !== 'ready' || this.#closed) throw Error('ACP_SCOPE_GATE_CLOSED');
      return Object.freeze({ readyFrameObserved: true });
    } finally { clearTimeout(timer); }
  }

  // Experimental host-only seam. No production route attaches an actor yet;
  // a caller-supplied factory is not grant, scope or runtime authority. The
  // raw pipe controls stay inside this closure and cannot be invoked before an
  // actor release operation. A real integration must bind the factory to the
  // host's current grant and canonical scope before enabling dispatch.
  attachScopeGateActor(factory) {
    const gate = this.#scopeGate;
    if (!gate || this.#closed || gate.actor || typeof factory !== 'function' ||
        !['waiting', 'ready'].includes(gate.state)) throw Error('ACP_SCOPE_GATE_ACTOR_UNAVAILABLE');
    const writeRelease = () => {
      if (this.#closed || !gate.actor || !gate.releaseInvocation || gate.releaseAttempted ||
          gate.state !== 'ready' || !this.hasExactLiveIdentity() ||
          this.#child.stdin.destroyed || !this.#child.stdin.writable)
        throw Error('ACP_SCOPE_GATE_WRITE_UNAVAILABLE');
      gate.releaseAttempted = true;
      gate.state = 'writing';
      return new Promise(resolve => {
        let settled = false;
        const done = error => {
          if (settled) return;
          settled = true;
          const completed = error == null && !this.#closed && gate.state === 'writing';
          if (completed) gate.state = 'written';
          else if (!this.#closed) {
            gate.state = 'failed';
            this.#finish({ reason: 'scope-gate-write-unconfirmed' });
            this.#child.stdin.destroy();
          }
          resolve(completed);
        };
        try { this.#child.stdin.write(Buffer.from([0x01]), done); }
        catch (error) { done(error); }
      });
    };
    const closeGate = async () => {
      this.close();
      // Closing this stream does not prove that duplicate gate writers or
      // descendants are gone. Leave cleanup unconfirmed for the host.
      return false;
    };
    let actor;
    try {
      actor = factory(Object.freeze({ writeRelease, closeGate }));
      if (!actor || ['prepare', 'release', 'retire'].some(name => typeof actor[name] !== 'function'))
        throw Error('ACP_SCOPE_GATE_ACTOR_INVALID');
    } catch (error) { this.close(); throw error; }
    gate.actor = actor;
    return Object.freeze({ attached: true, authoritative: false });
  }

  async prepareScopeGate() {
    const gate = this.#scopeGate;
    if (!gate?.actor || this.#closed) throw Error('ACP_SCOPE_GATE_ACTOR_UNAVAILABLE');
    return gate.actor.prepare();
  }

  async releaseScopeGate() {
    const gate = this.#scopeGate;
    if (!gate?.actor || this.#closed || gate.releaseInvocation) throw Error('ACP_SCOPE_GATE_ACTOR_UNAVAILABLE');
    gate.releaseInvocation = true;
    try {
      const result = await gate.actor.release();
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        this.close();
        return { ok: false, reason: 'actor-result-invalid', noExecutionProven: false, authoritative: false };
      }
      if (result.writeCompleted === true || result.ok === true) {
        if (result.ok !== true || result.writeCompleted !== true || result.intentRecorded !== true ||
            result.noExecutionProven !== false || result.authoritative !== false || gate.state !== 'written' || this.#closed) {
          this.close();
          return { ...result, ok: false, reason: 'transport-write-unconfirmed', noExecutionProven: false, authoritative: false };
        }
        gate.state = 'released';
      }
      return { ...result, noExecutionProven: false, authoritative: false };
    } catch (error) {
      this.close();
      throw error;
    } finally { gate.releaseInvocation = false; }
  }

  async retireScopeGate() {
    const gate = this.#scopeGate;
    if (!gate?.actor) throw Error('ACP_SCOPE_GATE_ACTOR_UNAVAILABLE');
    const result = await gate.actor.retire();
    if (!result || typeof result !== 'object' || Array.isArray(result))
      return { ok: false, reason: 'actor-result-invalid', noExecutionProven: false, authoritative: false };
    return { ...result, noExecutionProven: false, authoritative: false };
  }

  // Observe the exact held helper through the existing child handle. This is
  // deliberately not a release capability or a claim of complete membership:
  // proc ancestry is a sampled view and external same-UID actors are not fenced.
  async observeHeldScopeGate({ helperPath, helperSha256, timeoutMs = 1_000 } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
      throw new TypeError('scope gate timeout must be between 1 and 30000 milliseconds');
    if (!this.#scopeGate || !this.#bubblewrapInfo || this.#closed) throw Error('ACP_SCOPE_GATE_UNAVAILABLE');
    if (this.#scopeObservations.size) throw Error('ACP_SCOPE_GATE_OBSERVATION_BUSY');
    let timer;
    const work = this.#observeHeldScopeGate({ helperPath, helperSha256, timeoutMs });
    this.#scopeObservations.add(work);
    work.then(() => this.#scopeObservations.delete(work), () => this.#scopeObservations.delete(work));
    try {
      return await Promise.race([work,
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('ACP_SCOPE_GATE_OBSERVATION_TIMEOUT')), timeoutMs); })]);
    } finally { clearTimeout(timer); }
  }

  get pendingScopeGateObservations() { return this.#scopeObservations.size; }

  async #observeHeldScopeGate({ helperPath, helperSha256, timeoutMs }) {
    const expected = await inspectStaticGate(helperPath, helperSha256);
    const [info] = await Promise.all([this.readBubblewrapInfo({ timeoutMs }), this.readScopeGateReady({ timeoutMs })]);
    try {
      if (!this.hasExactLiveIdentity() || this.#scopeGate?.state !== 'ready') throw Error('ACP_SCOPE_GATE_CLOSED');
      const bootId = (await readProcBounded('/proc/sys/kernel/random/boot_id')).trim();
      if (!/^[a-f0-9-]{8,64}$/u.test(bootId)) throw Error('ACP_SCOPE_GATE_IDENTITY_INVALID');
      const queue = [{ pid: this.#identity.pid, parentPid: null }], seen = new Set(), rows = [];
      while (queue.length) {
        const next = queue.shift();
        if (seen.has(next.pid) || seen.size >= 128) throw Error('ACP_SCOPE_GATE_OBSERVATION_LIMIT');
        seen.add(next.pid);
        const row = await observedGateProcess(next.pid);
        if (next.parentPid !== null && row.parentPid !== next.parentPid) throw Error('ACP_SCOPE_GATE_IDENTITY_CHANGED');
        rows.push(row);
        const children = (await readProcBounded(`/proc/${next.pid}/task/${next.pid}/children`)).trim();
        if (children && !/^\d+(?:\s+\d+)*$/u.test(children)) throw Error('ACP_SCOPE_GATE_IDENTITY_INVALID');
        for (const child of children ? children.split(/\s+/u).map(Number) : []) {
          if (!Number.isSafeInteger(child) || child < 1) throw Error('ACP_SCOPE_GATE_IDENTITY_INVALID');
          queue.push({ pid: child, parentPid: next.pid });
        }
      }
      const init = rows.find(row => row.pid === info.childPid);
      const helpers = rows.filter(row => row.executableDevice === expected.device && row.executableInode === expected.inode);
      if (!init || init.namespacePid !== 1 || init.namespaceDepth < 2 ||
          init.namespaceInode !== String(info.pidNamespace) || helpers.length !== 1)
        throw Error('ACP_SCOPE_GATE_IDENTITY_INVALID');
      const helper = helpers[0];
      if (helper.uid !== process.getuid() || helper.namespaceDepth !== init.namespaceDepth || helper.namespacePid <= 1 ||
          helper.namespaceDevice !== init.namespaceDevice || helper.namespaceInode !== init.namespaceInode ||
          helper.groupId !== this.#identity.processGroupId)
        throw Error('ACP_SCOPE_GATE_IDENTITY_INVALID');
      let ancestor = helper;
      while (ancestor && ancestor.pid !== init.pid) ancestor = rows.find(row => row.pid === ancestor.parentPid);
      if (!ancestor) throw Error('ACP_SCOPE_GATE_IDENTITY_INVALID');
      // Re-read the identities after the scan; a vanished or reused process,
      // changed executable/namespace, or changed file holds the observation.
      for (const original of [init, helper]) {
        if (JSON.stringify(await observedGateProcess(original.pid)) !== JSON.stringify(original))
          throw Error('ACP_SCOPE_GATE_IDENTITY_CHANGED');
      }
      const after = await inspectStaticGate(helperPath, helperSha256);
      if (JSON.stringify(after) !== JSON.stringify(expected) ||
          (await readProcBounded('/proc/sys/kernel/random/boot_id')).trim() !== bootId ||
          !this.hasExactLiveIdentity() || this.#scopeGate?.state !== 'ready')
        throw Error('ACP_SCOPE_GATE_IDENTITY_CHANGED');
      return Object.freeze({ authoritative: false, completeScope: false, bootId,
        namespace: Object.freeze({ device: init.namespaceDevice, inode: init.namespaceInode }),
        namespaceInit: Object.freeze({ pid: init.pid, startTicks: init.startTicks, namespacePid: init.namespacePid }),
        helper: Object.freeze({ pid: helper.pid, startTicks: helper.startTicks, namespacePid: helper.namespacePid,
          sha256: expected.sha256, device: expected.device, inode: expected.inode }) });
    } catch (error) {
      if (/^ACP_SCOPE_GATE_/u.test(error?.message ?? '')) throw error;
      throw Error('ACP_SCOPE_GATE_OBSERVATION_UNAVAILABLE', { cause: error });
    }
  }

  onMessage(handler) {
    if (typeof handler !== "function") throw new TypeError("message handler must be a function");
    this.#messageHandler = handler;
    if (this.#earlyFrames.length && !this.#earlyFlushScheduled) {
      this.#earlyFlushScheduled = true;
      // Keep delivery asynchronous and ahead of subsequent I/O, so the core
      // can finish attaching its close handler without reordering frames.
      queueMicrotask(() => {
        try {
          while (this.#earlyFrames.length) {
            const { frame, bytes } = this.#earlyFrames.shift();
            this.#earlyFrameBytes -= bytes;
            try { this.#messageHandler(frame); }
            catch {
              this.#clearEarlyFrames();
              this.#finish({ reason: "message-handler-error" });
              this.#child.stdin.destroy();
              return;
            }
          }
        } finally { this.#earlyFlushScheduled = false; }
      });
    }
  }

  onClose(handler) {
    if (typeof handler !== "function") throw new TypeError("close handler must be a function");
    this.#closeHandler = handler;
    if (this.#closeDetail) queueMicrotask(() => handler(this.#closeDetail));
  }

  // Reports only a completed local stdin write for an ACP prompt request.
  // This is not evidence that the agent received or accepted the frame.
  onLocalWrite(handler) {
    if (handler !== null && typeof handler !== "function") {
      throw new TypeError("local write handler must be a function or null");
    }
    this.#localWriteHandler = handler;
  }

  assertSendReady() {
    if (this.#scopeGate && this.#scopeGate.state !== 'released') throw new Error('ACP_SCOPE_GATE_HELD');
    if (!this.#identity || this.#closed || this.#child.stdin.destroyed || !this.#child.stdin.writable) {
      throw new Error("stdio transport is closed");
    }
  }

  send(frame) {
    this.assertSendReady();
    const serialized = `${JSON.stringify(frame)}\n`;
    if (Buffer.byteLength(serialized) > this.#maxFrameBytes) {
      // Nothing was written. The caller can fail this one request without
      // treating the connection as lost.
      const error = new Error("outbound ACP frame exceeds the configured byte limit");
      error.code = "FRAME_TOO_LARGE";
      throw error;
    }
    const observer = frame?.method === "session/prompt" ? this.#localWriteHandler : null;
    if (observer === null) {
      this.#child.stdin.write(serialized);
      return;
    }
    const requestId = frame.id;
    this.#child.stdin.write(serialized, (error) => {
      observer(Object.freeze({ method: "session/prompt", requestId,
        observedAt: new Date().toISOString(), completed: error == null }));
    });
  }

  close() {
    this.#clearEarlyFrames();
    if (this.#closed) return;
    if (this.#scopeGate?.state === 'waiting') this.#scopeGate.reject(Error('ACP_SCOPE_GATE_CLOSED'));
    if (this.#scopeGate && this.#scopeGate.state !== 'failed') this.#scopeGate.state = 'closed';
    this.#closed = true;
    this.clearSensitiveStderr();
    this.clearAgyAuthStdout();
    this.clearAgyBrowserStderr();
    this.#child.stdin?.end();
  }

  async reap(options = {}) {
    if (!this.#identity) {
      const pid = this.#child.pid;
      if (!Number.isInteger(pid)) return Object.freeze({
        status: this.#closeDetail?.reason === "spawn-error" ? "CONFIRMED_EMPTY" : "UNPROVEN",
        remainingMembers: 0, escalated: false, terminationSignal: null,
        designedStopSignal: this.#designedStopSignal,
      });
      // Once Node has reaped the direct child, its numeric PID can name a
      // different process. That number is also the process group id the
      // child led, so a group observed under it now may belong to another
      // leader. Never late-bind or signal that number again.
      if (!this.#childHasNotReportedExit()) {
        const remainingMembers = groupMembers(pid).length;
        return Object.freeze({ status: !this.#unboundGroupMismatch && remainingMembers === 0 ? 'CONFIRMED_EMPTY' : 'UNPROVEN',
          remainingMembers, escalated: false, terminationSignal: null, designedStopSignal: this.#designedStopSignal });
      }
      const late = procIdentity(pid);
      if (late?.processGroupId === pid) {
        this.#identity = late;
        this.#matchesBoundExecutable(late);
        this.#unboundGroupMismatch = false;
        return this.reap(options);
      }
      try { this.#child.kill("SIGTERM"); } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      await wait(options.exitGraceMs ?? 2_000);
      const current = procIdentity(pid);
      const remainingMembers = groupMembers(pid).length;
      // A group observed with a different PGID was never ours to signal.
      // Keep ownership and report unproven rather than killing another group.
      return Object.freeze({ status: !this.#unboundGroupMismatch && !current &&
        remainingMembers === 0 ? "CONFIRMED_EMPTY" : "UNPROVEN",
      remainingMembers, escalated: false, terminationSignal: null,
      designedStopSignal: this.#designedStopSignal });
    }
    let escalated = false;
    let terminationSignal = null;
    const leaderStillBound = () => {
      if (!this.#childHasNotReportedExit()) return false;
      const identity = procIdentity(this.#identity.pid);
      if (!identity) return false;
      if (identity.processGroupId !== this.#identity.processGroupId ||
          identity.startTicks !== this.#identity.startTicks) {
        const error = new Error("stdio transport process identity changed before cleanup");
        error.code = "IDENTITY_MISMATCH";
        throw error;
      }
      if (!this.#matchesBoundExecutable(identity)) {
        if (!procIdentity(this.#identity.pid)) return false;
        const error = new Error("stdio transport process identity changed before cleanup");
        error.code = "IDENTITY_MISMATCH";
        throw error;
      }
      return true;
    };
    const resultWithoutLeader = () => {
      // The leader is gone, so the group id may already name a reused group.
      // The count below is the number of processes holding that id, and the
      // result stays unproven whenever it is not empty.
      const remainingMembers = groupMembers(this.#identity.processGroupId).length;
      return Object.freeze({ status: remainingMembers === 0 ? "CONFIRMED_EMPTY" : "UNPROVEN",
        remainingMembers, escalated, terminationSignal, designedStopSignal: this.#designedStopSignal });
    };
    // A vanished leader cannot authorize a later signal to the group it led:
    // its number may already name another group. Every route below binds its
    // signal to a verified pidfd, so a gone leader is reported, never guessed
    // at. Group emptiness also does not prove a complete descendant scope.
    if (!leaderStillBound()) return resultWithoutLeader();
    if (!await waitForEmpty(this.#identity.processGroupId, options.exitGraceMs ?? 2_000)) {
      if (!leaderStillBound()) return resultWithoutLeader();
      signalGroup(this.#identity.processGroupId, "SIGTERM", this.#identity, this.#pidfdHelper);
      terminationSignal = "SIGTERM";
      if (this.#designedStopSignal !== "SIGTERM") escalated = true;
    }
    if (!await waitForEmpty(this.#identity.processGroupId, options.termGraceMs ?? 2_000)) {
      if (!leaderStillBound()) return resultWithoutLeader();
      signalGroup(this.#identity.processGroupId, "SIGKILL", this.#identity, this.#pidfdHelper);
      terminationSignal = "SIGKILL";
      escalated = true;
    }
    const confirmedEmpty = await waitForEmpty(this.#identity.processGroupId, options.killGraceMs ?? 2_000);
    return Object.freeze({
      status: confirmedEmpty ? "CONFIRMED_EMPTY" : "UNPROVEN",
      remainingMembers: groupMembers(this.#identity.processGroupId).length,
      escalated,
      terminationSignal,
      designedStopSignal: this.#designedStopSignal,
    });
  }

  #finishExit() {
    if (this.#exitTimer !== null) {
      clearTimeout(this.#exitTimer);
      this.#exitTimer = null;
    }
    this.#finish(this.#exitDetail);
  }

  #finish(detail) {
    if (this.#closeDetail) return;
    if (this.#scopeGate?.state === 'waiting') this.#scopeGate.reject(Error('ACP_SCOPE_GATE_CLOSED'));
    if (this.#scopeGate && this.#scopeGate.state !== 'failed') this.#scopeGate.state = 'closed';
    if (this.#exitTimer !== null) {
      clearTimeout(this.#exitTimer);
      this.#exitTimer = null;
    }
    this.#closed = true;
    if (detail?.reason !== "process-exit") this.#clearEarlyFrames();
    this.clearSensitiveStderr();
    this.clearAgyAuthStdout();
    this.clearAgyBrowserStderr();
    this.#closeDetail = Object.freeze(detail);
    this.#closeHandler?.(this.#closeDetail);
  }

  #clearEarlyFrames() {
    this.#earlyFrames = [];
    this.#earlyFrameBytes = 0;
  }

  #deliverSensitiveStderr(chunk) {
    if (!this.hasExactLiveIdentity()) {
      this.#finish({ reason: "stderr-identity-mismatch" });
      this.#child.stdin.destroy();
      return;
    }
    try { this.#sensitiveStderrHandler(Buffer.from(chunk)); }
    catch {
      this.#finish({ reason: "stderr-observer-error" });
      this.#child.stdin.destroy();
    }
  }

  #deliverAgyAuthStdout(line) {
    if (!this.hasExactLiveIdentity()) {
      this.#finish({ reason: "stdout-auth-identity-mismatch" });
      this.#child.stdin.destroy();
      return;
    }
    try { this.#agyAuthStdoutHandler(Buffer.from(line)); }
    catch {
      this.#finish({ reason: "stdout-auth-observer-error" });
      this.#child.stdin.destroy();
    }
  }

  #receiveAgyBrowserStderr(chunk) {
    this.#agyBrowserStderrBuffer = Buffer.concat([this.#agyBrowserStderrBuffer, chunk]);
    if (this.#agyBrowserStderrBuffer.length > MAX_AGY_AUTH_STDOUT_LINE_BYTES &&
        this.#agyBrowserStderrBuffer.indexOf(0x0a) < 0) {
      this.#finish({ reason: "stderr-auth-invalid" });
      this.#child.stdin.destroy();
      return;
    }
    while (!this.#closed) {
      const newline = this.#agyBrowserStderrBuffer.indexOf(0x0a);
      if (newline < 0) return;
      const line = this.#agyBrowserStderrBuffer.subarray(0, newline);
      this.#agyBrowserStderrBuffer = this.#agyBrowserStderrBuffer.subarray(newline + 1);
      if (line.length > MAX_AGY_AUTH_STDOUT_LINE_BYTES) {
        this.#finish({ reason: "stderr-auth-invalid" });
        this.#child.stdin.destroy();
        return;
      }
      const marker = Buffer.from(AGY_BROWSER_AUTH_MARKER);
      if (!line.subarray(0, marker.length).equals(marker)) continue;
      if (this.#agyBrowserStderrSeen) {
        this.#finish({ reason: "stderr-auth-invalid" });
        this.#child.stdin.destroy();
        return;
      }
      let url;
      try { url = JSON.parse(line.subarray(marker.length).toString("utf8")); }
      catch { /* Invalid marker must not reach a generic stderr callback. */ }
      if (typeof url !== "string" || url.length === 0 || url.length > 8192 || /[\r\n\0]/.test(url)) {
        this.#finish({ reason: "stderr-auth-invalid" });
        this.#child.stdin.destroy();
        return;
      }
      this.#agyBrowserStderrSeen = true;
      if (this.#agyBrowserStderrHandler) this.#deliverAgyBrowserStderr(url);
      else this.#agyBrowserStderrPending = url;
    }
  }

  #deliverAgyBrowserStderr(url) {
    if (!this.hasExactLiveIdentity()) {
      this.#finish({ reason: "stderr-auth-identity-mismatch" });
      this.#child.stdin.destroy();
      return;
    }
    try { this.#agyBrowserStderrHandler(url); }
    catch {
      this.#finish({ reason: "stderr-auth-observer-error" });
      this.#child.stdin.destroy();
    }
  }

  #receiveBytes(chunk) {
    // A normal process exit can race the final stdout events; a protocol or
    // transport fault cannot. Never deliver later frames after a fatal close.
    if (this.#closeDetail && this.#closeDetail.reason !== "process-exit") return;
    if (this.#closed && !this.#messageHandler) return;
    // The optional pre-exec gate owns stdout until its single bounded ready
    // frame completes. Consume exactly that frame and nothing more. Once the
    // frame is ready, stdout stays closed until the actor-authorized control
    // write begins; any byte before then is premature output and fails closed.
    // After the control write begins, the ordinary parser receives every byte
    // exactly once, including output that races the release transaction.
    if (this.#scopeGate) {
      const gate = this.#scopeGate;
      if (gate.state === 'waiting') {
        const remaining = SCOPE_GATE_READY.length - gate.bytes.length;
        if (chunk.length > remaining) {
          gate.state = 'failed';
          gate.reject(Error('ACP_SCOPE_GATE_INVALID'));
          this.#finish({ reason: 'scope-gate-unexpected-output' });
          this.#child.stdin.destroy();
          return;
        }
        const candidate = Buffer.concat([gate.bytes, chunk]);
        if (!SCOPE_GATE_READY.subarray(0, candidate.length).equals(candidate)) {
          gate.state = 'failed';
          gate.reject(Error('ACP_SCOPE_GATE_INVALID'));
          this.#finish({ reason: 'scope-gate-invalid' });
          this.#child.stdin.destroy();
          return;
        }
        gate.bytes = candidate;
        if (gate.bytes.length === SCOPE_GATE_READY.length) {
          gate.state = 'ready';
          gate.resolve();
        }
        return;
      }
      if (gate.state === 'ready') {
        gate.state = 'failed';
        this.#finish({ reason: 'scope-gate-unexpected-output' });
        this.#child.stdin.destroy();
        return;
      }
      if (!['writing', 'written', 'released'].includes(gate.state)) return;
    }
    this.#stdoutBuffer = Buffer.concat([this.#stdoutBuffer, chunk]);
    if (this.#stdoutBuffer.length > this.#maxFrameBytes && this.#stdoutBuffer.indexOf(0x0a) < 0) {
      this.#finish({ reason: "frame-overflow" });
      this.#child.stdin.destroy();
      return;
    }
    while (true) {
      const newline = this.#stdoutBuffer.indexOf(0x0a);
      if (newline < 0) return;
      const line = this.#stdoutBuffer.subarray(0, newline);
      this.#stdoutBuffer = this.#stdoutBuffer.subarray(newline + 1);
      if (line.length === 0) continue;
      if (line.length > this.#maxFrameBytes) {
        this.#finish({ reason: "frame-overflow" });
        this.#child.stdin.destroy();
        return;
      }
      if (line.subarray(0, SCOPE_GATE_FRAME_PREFIX.length).equals(SCOPE_GATE_FRAME_PREFIX)) {
        this.#finish({ reason: "unexpected-scope-gate-frame" });
        this.#child.stdin.destroy();
        return;
      }
      if (this.#captureAgyAuthStdout && line.subarray(0, AGY_AUTH_STDOUT_PREFIX.length)
        .equals(AGY_AUTH_STDOUT_PREFIX)) {
        if (line.length > MAX_AGY_AUTH_STDOUT_LINE_BYTES || this.#agyAuthStdoutSeen) {
          this.#finish({ reason: "stdout-auth-invalid" });
          this.#child.stdin.destroy();
          return;
        }
        this.#agyAuthStdoutSeen = true;
        const authLine = Buffer.from(line);
        if (this.#agyAuthStdoutHandler) {
          this.#deliverAgyAuthStdout(authLine);
          authLine.fill(0);
        } else this.#agyAuthStdoutPending = authLine;
        if (this.#closed) return;
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(line.toString("utf8"));
      } catch {
        // A stray non-JSON line on stdout (logger output, a deprecation
        // warning) is skipped and counted. Only sustained noise beyond the
        // budget concludes that this stream is not JSON-RPC at all.
        this.#stdoutNoiseLines += 1;
        this.#stdoutNoiseBytes += line.length;
        if (this.#stdoutNoiseBytes > this.#maxStdoutNoiseBytes) {
          this.#finish({ reason: "stdout-noise-overflow" });
          this.#child.stdin.destroy();
          return;
        }
        continue;
      }
      if (!this.#messageHandler || this.#earlyFrames.length || this.#earlyFlushScheduled) {
        const bytes = line.length + 1;
        if (this.#earlyFrames.length >= MAX_EARLY_FRAMES ||
            this.#earlyFrameBytes + bytes > Math.min(MAX_EARLY_FRAME_BYTES,
              Math.max(MIN_EARLY_FRAME_BYTES, this.#maxFrameBytes + 1))) {
          this.#clearEarlyFrames();
          this.#finish({ reason: "early-frame-overflow" });
          this.#child.stdin.destroy();
          return;
        }
        this.#earlyFrames.push({ frame: parsed, bytes });
        this.#earlyFrameBytes += bytes;
        continue;
      }
      try {
        this.#messageHandler(parsed);
      } catch {
        this.#finish({ reason: "message-handler-error" });
        this.#child.stdin.destroy();
        return;
      }
    }
  }
}
