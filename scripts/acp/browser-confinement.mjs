// Confinement for the broker-owned shared browser. Chromium runs inside it.
//
// The outer layer is a root-mapped user, mount, PID, IPC, UTS and network
// namespace. It builds a narrow root from bind mounts, pivots into it and drops
// the host root. The inner layer maps the browser to uid 1000 in a nested user
// namespace, so Chromium's renderer sandbox can create its own namespaces.
//
// When direct unshare is blocked, bubblewrap can express the same plan. That
// fallback is not admitted on the capability probe alone: its production plan
// proves the mount table, seals and nested uid, and a pre-admission Chromium
// launch proves the renderer sandbox before a broker starts.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { proveSharedBrowserIsolation } from './browser-proof.mjs';

export const SHARED_BROWSER_DIRECTORY = '/opt/google/chrome';
export const SHARED_BROWSER_EXECUTABLE = '/opt/google/chrome/chrome';
export const SHARED_BROWSER_SANDBOX_HELPER = '/opt/google/chrome/chrome-sandbox';
export const NODE_EXECUTABLE = '/usr/bin/node';
export const BWRAP = '/usr/bin/bwrap';
export const CONFINED_UID = 1000;
export const CONFINED_GID = 1000;

// The shared browser's fixed launch arguments. They live here because the
// route-b admission probe starts the same browser in the same production
// plan; the broker re-exports this function so its public shape is unchanged.
const PROFILE_DIRECTORY = '/tmp/codex-browser-profile';
const RESOLVER_RULES = '--host-resolver-rules=MAP * ~NOTFOUND';
const FIXED_BROWSER_ARGUMENTS = Object.freeze([
  '--headless=new',
  '--remote-debugging-pipe',
  `--user-data-dir=${PROFILE_DIRECTORY}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-extensions',
  '--disable-default-apps',
  '--no-proxy-server',
  '--mute-audio',
  RESOLVER_RULES,
  'about:blank',
]);

export function browserLaunchArguments({ allowLoopback = false } = {}) {
  const arguments_ = [...FIXED_BROWSER_ARGUMENTS];
  const index = arguments_.indexOf(RESOLVER_RULES);
  if (allowLoopback && index >= 0) arguments_[index] = `${RESOLVER_RULES},EXCLUDE 127.0.0.1`;
  return arguments_;
}

const UNSHARE = '/usr/bin/unshare';
const SH = '/bin/sh';
const REQUIRED_TOOLS = [UNSHARE, SH, '/usr/bin/env', '/usr/bin/mount', '/usr/bin/umount', '/usr/sbin/pivot_root'];
const READ_ONLY_BINDS = ['/usr', '/etc/fonts', '/etc/ssl', '/etc/ld.so.cache'];
const DEVICE_NODES = ['null', 'zero', 'random', 'urandom'];
const SKELETON_DIRECTORIES = ['usr', 'opt/google/chrome', 'etc/fonts', 'etc/ssl', 'dev/shm', 'tmp', 'proc', 'old_root'];
const SKELETON_FILES = ['etc/ld.so.cache', ...DEVICE_NODES.map((name) => `dev/${name}`)];
const SKELETON_CONTENT_FILES = Object.freeze({
  'etc/passwd': 'sandbox:x:1000:1000:Sandbox:/tmp:/bin/sh\n',
  'etc/group': 'sandbox:x:1000:\n',
});
// The shared browser's setuid helper cannot work inside a user namespace: the
// helper is owned by the unmapped host root there, and a setuid file is not
// privileged. Chromium then aborts rather than choosing its namespace
// sandbox. The helper is therefore absent from every bound browser tree; the
// browser's own namespace sandbox is the only sandbox it can use.
const SANDBOX_HELPER_NAME = 'chrome-sandbox';
const SANDBOX_PROBE_TIMEOUT_MS = 20_000;
const SANDBOX_PROBE_ROOT_PREFIX = 'browser-admission-';
const SANDBOX_UNPROVEN_PREFIX = 'CODEX_CONFINEMENT_UNPROVEN';
export const BROWSER_SANDBOX_UNPROVEN = 'BROWSER_SANDBOX_UNPROVEN';
export const BROWSER_DEV_ROUTE_UNAVAILABLE = 'BROWSER_DEV_ROUTE_UNAVAILABLE';
const BIND_SOURCE_PATTERN = /^\/[A-Za-z0-9._@+/-]+$/u;
const BIND_TARGET_PREFIXES = ['/opt/'];
// A scoped writable path is a workspace-relative path. The pattern keeps the
// staged mount line free of spaces, quotes and shell expansions, so the path
// reaches the kernel exactly as the session granted it.
const SCOPED_PATH_PATTERN = /^[A-Za-z0-9._@+/-]+$/u;

export class ConfinementRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ConfinementRefusal';
    this.code = code;
  }
}

// Runs as the root-mapped outer process. Paths come from constants, from the
// root passed in CODEX_BROWSER_ROOT, and from validated bind specifications.
//
// A development server the agent asked for runs beside the browser, in the
// same network namespace and in a second narrow root of its own. The second
// root holds the workspace; the browser's root does not, so the browser never
// sees the files it is asked to test. The server's root holds nothing else, so
// the server sees no host file the browser does not. Neither has a route out:
// the namespace has one loopback device and nothing else.
export const CONFINEMENT_SCRIPT = [
  'set -eu',
  'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
  'export PATH',
  'root="$CODEX_BROWSER_ROOT"',
  'mount --make-rprivate /',
  // Builds one narrow root: the host directory, the read-only system tree,
  // the device placeholders, a private /tmp and a private /proc.
  'build_root() {',
  '  target="$1"',
  '  mount --bind "$target" "$target"',
  '  mount --bind /usr "$target/usr"',
  '  mount -o remount,bind,ro "$target/usr"',
  '  ln -sfn usr/lib "$target/lib"',
  '  ln -sfn usr/lib64 "$target/lib64"',
  '  ln -sfn usr/bin "$target/bin"',
  '  for device in null zero random urandom; do',
  '    mount --bind "/dev/$device" "$target/dev/$device"',
  '  done',
  '  mount -t tmpfs -o mode=1777,noexec,nosuid,nodev tmpfs "$target/tmp"',
  '  mount -t tmpfs -o mode=1777,noexec,nosuid,nodev tmpfs "$target/dev/shm"',
  '  mount -t proc proc "$target/proc"',
  "  printf 'sandbox:x:1000:1000:Sandbox:/tmp:/bin/sh\\n' > \"$target/etc/passwd\"",
  "  printf 'sandbox:x:1000:\\n' > \"$target/etc/group\"",
  '}',
  'build_root "$root"',
  'bind_ro() {',
  '  mount --bind "$1" "$root$2"',
  '  mount -o remount,bind,ro "$root$2"',
  '}',
  ...READ_ONLY_BINDS.filter((target) => target !== '/usr').map((target) => `bind_ro ${target} ${target}`),
  // The browser directory is bound entry by entry, not wholesale, so the
  // setuid chrome-sandbox helper never reaches the sandbox. Chromium finds no
  // usable setuid helper and chooses its namespace sandbox instead. Every
  // other entry keeps the host mode; the whole tree is read-only.
  'bind_browser_tree() {',
  '  for entry in /opt/google/chrome/*; do',
  '    name=${entry##*/}',
  '    [ "$name" = chrome-sandbox ] && continue',
  '    target="$root/opt/google/chrome/$name"',
  '    if [ -d "$entry" ]; then mkdir -p "$target"; else : > "$target"; chmod 0644 "$target"; fi',
  '    mount --bind "$entry" "$target"',
  '    mount -o remount,bind,ro "$target"',
  '  done',
  // Fail closed if a helper survived in a reused root.
  '  if [ -e "$root/opt/google/chrome/chrome-sandbox" ]; then',
  '    echo "CODEX_CONFINEMENT_UNPROVEN chrome-sandbox-helper" >&2',
  '    exit 70',
  '  fi',
  '}',
  'bind_browser_tree',
  'for entry in $CODEX_BROWSER_BINDS; do',
  '  mode=${entry%%:*}',
  '  pair=${entry#*:}',
  '  source=${pair%%=*}',
  '  target=${pair#*=}',
  '  mount --bind "$source" "$root$target"',
  '  if [ "$mode" = ro ]; then mount -o remount,bind,ro,noexec,nosuid,nodev "$root$target"; fi',
  '  if [ "$mode" = rw ]; then mount -o remount,bind,noexec,nosuid,nodev "$root$target"; fi',
  'done',
  // The development server, when the agent asked for one. It runs in its own
  // mount namespace, beside the browser in the same network namespace: the
  // workspace is bound in that namespace and nowhere else, so the browser
  // cannot read the files it is asked to test. It pivots into the same narrow
  // root the browser uses and drops the host root, so it sees no host file
  // either. The browser reaches it over the namespace's own loopback.
  //
  // The staged mount fragment carries the session's own write authority: the
  // workspace with the session's mode, the Git entry read-only, and every
  // scoped writable path writable. A read-only session therefore gets a
  // read-only workspace, and a server can never write outside the grant.
  'if [ -n "${CODEX_BROWSER_COMPANION_WORKSPACE:-}" ]; then',
  '  /usr/sbin/ip link set lo up',
  '  (',
  '    exec unshare --mount /bin/sh -c \'',
  '      set -eu',
  '      . "$1/opt/companion-mounts"',
  '      mount -t tmpfs -o mode=1777,noexec,nosuid,nodev tmpfs "$1/tmp"',
  '      mount -t tmpfs -o mode=1777,noexec,nosuid,nodev tmpfs "$1/dev/shm"',
  '      cd "$1"',
  '      mkdir -p "$1/old_root"',
  '      pivot_root . old_root',
  '      cd /',
  '      umount -l /old_root',
  '      : > /opt/companion-ready',
  // The narrow root is read-only once it is entered, so the server cannot
  // write the broker's own state directory either.
  '      mount -o remount,bind,ro /',
  '      cd /opt/workspace || exit 1',
  '      exec env -i HOME=/tmp PATH=/usr/bin:/bin /usr/bin/unshare --map-user=1000 --map-group=1000 /opt/companion-start',
  // The closing quote and the arguments share one line: the shell ends a
  // command at the newline, so the arguments must not start a new one.
  `    ' codex-browser-companion "$root"`,
  '  ) &',
  // The browser waits for the companion's namespace to be settled, so the
  // host root is never dropped from under a namespace that still needs it.
  '  ticks=0',
  '  while [ ! -f "$root/opt/companion-ready" ] && [ "$ticks" -lt 200 ]; do',
  '    ticks=$((ticks + 1))',
  '    sleep 0.05',
  '  done',
  'fi',
  'mkdir -p "$root/old_root"',
  'mount -o remount,bind,ro "$root"',
  'cd "$root"',
  'pivot_root . old_root',
  'cd /',
  'umount -l /old_root',
  'exec /usr/bin/env -i HOME=/tmp PATH=/usr/bin:/bin /usr/bin/unshare --map-user=1000 --map-group=1000 "$@"',
].join('\n');

function assertAbsolutePath(value, code) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n]/u.test(value)) {
    throw new ConfinementRefusal(code, 'confinement paths must be absolute');
  }
}

// A bind is { source, target, writable }. Sources are host paths that must be
// simple and absolute. Targets are limited to /opt, and every bind is read-only.
export function normalizeBinds(binds = []) {
  if (!Array.isArray(binds)) throw new ConfinementRefusal('BROWSER_BIND_INVALID', 'binds must be a list');
  return binds.map((bind) => {
    if (bind === null || typeof bind !== 'object') throw new ConfinementRefusal('BROWSER_BIND_INVALID', 'bind must be an object');
    const { source, target, writable = false } = bind;
    if (typeof source !== 'string' || !BIND_SOURCE_PATTERN.test(source) || source.split('/').includes('..')) {
      throw new ConfinementRefusal('BROWSER_BIND_INVALID', 'bind source must be a simple absolute path');
    }
    if (typeof target !== 'string' || !BIND_TARGET_PREFIXES.some((prefix) => target.startsWith(prefix))
      || !BIND_SOURCE_PATTERN.test(target) || target.split('/').includes('..')) {
      throw new ConfinementRefusal('BROWSER_BIND_INVALID', 'bind target is outside /opt');
    }
    if (writable === true) {
      throw new ConfinementRefusal('BROWSER_BIND_INVALID', 'the shared browser has no writable binds');
    }
    return { source, target, writable: writable === true };
  });
}

export function assertRootOwnedExecutable(file, { allowSymlink = false } = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new ConfinementRefusal('BROWSER_PREREQUISITE_MISSING', `${file} is required`);
  }
  let real;
  try {
    real = fs.realpathSync(file);
  } catch {
    throw new ConfinementRefusal('BROWSER_PREREQUISITE_MISSING', `${file} could not be resolved`);
  }
  if (!allowSymlink && real !== file) {
    throw new ConfinementRefusal('BROWSER_EXECUTABLE_REFUSED', `${file} must not be a symlink`);
  }
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0 || (stat.mode & 0o111) === 0) {
    throw new ConfinementRefusal('BROWSER_EXECUTABLE_REFUSED', `${file} must be a root-owned executable`);
  }
  let realStat;
  try {
    realStat = fs.statSync(real);
  } catch {
    throw new ConfinementRefusal('BROWSER_PREREQUISITE_MISSING', `${file} target could not be stated`);
  }
  if (!realStat.isFile() || realStat.uid !== 0 || (realStat.mode & 0o022) !== 0 || (realStat.mode & 0o111) === 0) {
    throw new ConfinementRefusal('BROWSER_EXECUTABLE_REFUSED', `${file} target must be a root-owned executable`);
  }
  for (let dir = path.dirname(real); ; dir = path.dirname(dir)) {
    let dirStat;
    try { dirStat = fs.statSync(dir); }
    catch { throw new ConfinementRefusal('BROWSER_EXECUTABLE_REFUSED', `${file} directory chain could not be stated`); }
    if (dirStat.uid !== 0 || (dirStat.mode & 0o022) !== 0) {
      throw new ConfinementRefusal('BROWSER_EXECUTABLE_REFUSED', `${file} directory chain must be root-owned`);
    }
    if (dir === '/' || dir === path.dirname(dir)) break;
  }
  if (real !== file) {
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      let dirStat;
      try { dirStat = fs.statSync(dir); }
      catch { throw new ConfinementRefusal('BROWSER_EXECUTABLE_REFUSED', `${file} directory chain could not be stated`); }
      if (dirStat.uid !== 0 || (dirStat.mode & 0o022) !== 0) {
        throw new ConfinementRefusal('BROWSER_EXECUTABLE_REFUSED', `${file} directory chain must be root-owned`);
      }
      if (dir === '/' || dir === path.dirname(dir)) break;
    }
  }
}

// The shared browser must be the root-owned system install that the probe
// verified. Refuse a symlinked, user-writable, or differently placed binary.
export function assertSharedBrowserExecutable(file = SHARED_BROWSER_EXECUTABLE) {
  if (file !== SHARED_BROWSER_EXECUTABLE) {
    throw new ConfinementRefusal('BROWSER_EXECUTABLE_REFUSED', 'only the shared system browser is supported');
  }
  assertRootOwnedExecutable(file, { allowSymlink: false });
}

export function probeConfinementCapabilities({
  unshareExecutable = UNSHARE,
  bwrapExecutable = BWRAP,
  probeUnshare = null,
  probeBwrap = null,
} = {}) {
  let unshareOk = false;
  let unshareCause = null;
  if (typeof probeUnshare === 'function') {
    unshareOk = probeUnshare() === true;
  } else {
    try {
      if (fs.existsSync(unshareExecutable)) {
        assertRootOwnedExecutable(unshareExecutable, { allowSymlink: true });
        const res = spawnSync(unshareExecutable, ['--user', '--map-root-user', '--', '/usr/bin/true'], { stdio: 'ignore', timeout: 3000 });
        unshareOk = res.status === 0;
        if (!unshareOk) unshareCause = res.error?.message || `exit code ${res.status}`;
      } else {
        unshareCause = `${unshareExecutable} not found`;
      }
    } catch (err) {
      unshareCause = err?.message;
    }
  }
  if (unshareOk) {
    return Object.freeze({
      classification: 'a',
      route: 'unshare',
      directUserNs: true,
      bwrapUserNs: null,
      cause: null,
    });
  }

  let bwrapOk = false;
  let bwrapCause = null;
  if (typeof probeBwrap === 'function') {
    bwrapOk = probeBwrap() === true;
  } else {
    try {
      if (fs.existsSync(bwrapExecutable)) {
        assertRootOwnedExecutable(bwrapExecutable, { allowSymlink: true });
        const res = spawnSync(bwrapExecutable, [
          '--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-net', '--unshare-uts',
          '--ro-bind', '/usr', '/usr',
          '--symlink', 'usr/lib', '/lib',
          '--symlink', 'usr/lib64', '/lib64',
          '--symlink', 'usr/bin', '/bin',
          '--proc', '/proc',
          '--dev', '/dev',
          '--',
          '/usr/bin/true',
        ], { stdio: 'ignore', timeout: 3000 });
        bwrapOk = res.status === 0;
        if (!bwrapOk) bwrapCause = res.error?.message || `exit code ${res.status}`;
      } else {
        bwrapCause = `${bwrapExecutable} not found`;
      }
    } catch (err) {
      bwrapCause = err?.message;
    }
  }
  if (bwrapOk) {
    return Object.freeze({
      classification: 'b',
      route: 'bwrap',
      directUserNs: false,
      bwrapUserNs: true,
      cause: unshareCause ?? 'kernel.apparmor_restrict_unprivileged_userns=1',
    });
  }

  return Object.freeze({
    classification: 'c',
    route: null,
    directUserNs: false,
    bwrapUserNs: false,
    cause: unshareCause || bwrapCause || 'kernel.apparmor_restrict_unprivileged_userns=1',
  });
}

export const SANDBOX_UNPROVEN_REMEDY =
  'enable unprivileged user namespaces for the shared browser, or install a Chromium build whose namespace sandbox works inside this confinement, then retry';

export const SANDBOX_MOUNT_REMEDY =
  'use a host where direct user namespaces work, or a bubblewrap build that can apply the route mount seals, then retry';

export const SANDBOX_NESTED_REMEDY =
  'enable unprivileged user namespaces for the shared browser or use a host where direct user namespaces work, then retry';

export const NAMESPACE_UNAVAILABLE_REMEDY =
  'enable user namespaces or configure an AppArmor profile allowing bubblewrap';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Races a promise with a bounded wait without leaving a timer behind when the
// promise settles first. The timer is ref'd while the race is pending, so a
// top-level probe cannot be dropped before its cleanup proof completes.
function withTimeoutValue(promise, ms, value) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(value), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The failed property the route-b setup names before it exits. It is a
// fixed vocabulary, not arbitrary stderr: the diagnostic can therefore name
// the item without carrying a path or a session identifier.
export function confinementUnprovenItem(stderr) {
  if (typeof stderr !== 'string' || stderr === '') return null;
  const match = new RegExp(`${SANDBOX_UNPROVEN_PREFIX}\\s+([a-z0-9-]+)`, 'u').exec(stderr);
  return match?.[1] ?? null;
}

function writeMessage(type) {
  if (type === 'scratch') return 'the private scratch filesystems are not noexec, nosuid and nodev';
  if (type === 'device') return 'the private device tree is writable or publishes /dev/pts';
  if (type === 'identity') return 'the synthetic passwd/group identity is missing';
  if (type === 'network') return 'the sandbox sees a network device other than loopback';
  if (type === 'nested') return 'the browser cannot run in a nested uid 1000 user namespace';
  if (type === 'root') return 'the sandbox root is writable';
  if (type === 'session') return 'a session bind could not be sealed noexec, nosuid and nodev';
  return 'the nested Chromium sandbox could not be proven';
}

function classifyUnprovenItem(item) {
  if (item === null) return { message: writeMessage('sandbox'), remedy: SANDBOX_UNPROVEN_REMEDY };
  if (item.startsWith('scratch')) return { message: `${writeMessage('scratch')} (${item})`, remedy: SANDBOX_MOUNT_REMEDY };
  if (item.startsWith('device')) return { message: `${writeMessage('device')} (${item})`, remedy: SANDBOX_MOUNT_REMEDY };
  if (item === 'identity') return { message: `${writeMessage('identity')} (${item})`, remedy: SANDBOX_MOUNT_REMEDY };
  if (item === 'network') return { message: `${writeMessage('network')} (${item})`, remedy: SANDBOX_MOUNT_REMEDY };
  if (item === 'nested-user-namespace') return { message: `${writeMessage('nested')} (${item})`, remedy: SANDBOX_NESTED_REMEDY };
  if (item === 'root-read-only') return { message: `${writeMessage('root')} (${item})`, remedy: SANDBOX_MOUNT_REMEDY };
  if (item === 'session-bind-seals') return { message: `${writeMessage('session')} (${item})`, remedy: SANDBOX_MOUNT_REMEDY };
  if (item === 'chrome-sandbox-helper') {
    return {
      message: 'the setuid chrome-sandbox helper remained visible inside the sandbox',
      remedy: 'remove the setuid helper from the bound browser tree, then retry',
    };
  }
  if (item === 'mount-propagation') {
    return {
      message: 'the sandbox mount namespace could not be made private',
      remedy: SANDBOX_MOUNT_REMEDY,
    };
  }
  if (item === 'renderer-sandbox') {
    return {
      message: 'no renderer proved both a seccomp filter and a separate user namespace',
      remedy: SANDBOX_UNPROVEN_REMEDY,
    };
  }
  if (item === 'root-not-confined' || item === 'namespace-shared' || item === 'network-reachable'
    || item === 'listener-present' || item === 'unsafe-flag') {
    return {
      message: `the browser proof refused the route (${item})`,
      remedy: SANDBOX_UNPROVEN_REMEDY,
    };
  }
  return { message: `${writeMessage('sandbox')} (${item})`, remedy: SANDBOX_UNPROVEN_REMEDY };
}

// Removes one admission probe's confinement root and reports the result.
// The caller keeps the parent when the removal cannot be confirmed: a root
// must be proved gone, never assumed gone. The removal is awaited because a
// host-provided remover may be asynchronous.
export async function cleanupAdmissionRoot({ root, parent, removeRoot = removeConfinementRoot } = {}) {
  if (root === null || root === undefined) {
    return Object.freeze({ confirmed: true, attempted: false, root: null, code: null, message: null });
  }
  try {
    await removeRoot(root, parent);
    return Object.freeze({ confirmed: true, attempted: true, root: null, code: null, message: null });
  } catch (error) {
    return Object.freeze({
      confirmed: false,
      attempted: true,
      root,
      code: 'BROWSER_CLEANUP_UNCONFIRMED',
      causeCode: typeof error?.code === 'string' ? error.code : null,
      message: 'the admission probe could not remove its confinement root',
    });
  }
}

// Starts Chromium inside the exact route-b production plan and proves the
// renderer sandbox from /proc before the route is admitted. The route-b plan
// proves its own mount layout first; this proves the browser layer on top of
// it. A host where either proof fails is refused before the broker launches.
// Cleanup is awaited once in `finally`; an unconfirmed removal preserves the
// root and the probe's owned parent instead of deleting them recursively.
export async function probeBwrapChromiumSandbox({
  temporaryRoot = null,
  timeoutMs = SANDBOX_PROBE_TIMEOUT_MS,
  args = null,
  probe = null,
  removeRoot = removeConfinementRoot,
  // Fault-injection seam: a test can report that the bounded exit wait did
  // not confirm the child, without relying on a process that ignores SIGKILL.
  waitForExit = null,
  // Fault-injection seam: throw after the child is spawned and its exit
  // watcher is armed, to exercise the exception cleanup path.
  afterSpawn = null,
} = {}) {
  if (typeof probe === 'function') return probe();
  let parent = temporaryRoot;
  let ownedParent = false;
  if (typeof parent !== 'string' || !path.isAbsolute(parent)) {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-browser-admission-'));
    ownedParent = true;
  }
  let root = null;
  let child = null;
  let childExit = null;
  let childExitConfirmed = true;
  let outcome = null;
  let cleanup = Object.freeze({ confirmed: true, attempted: false, root: null, code: null, message: null });
  try {
    assertSharedBrowserExecutable();
    if (!fs.existsSync(BWRAP)) {
      outcome = Object.freeze({
        ok: false, route: 'bwrap', code: 'BROWSER_NAMESPACE_UNAVAILABLE', item: 'bwrap',
        message: 'bubblewrap is not installed on this host', remedy: NAMESPACE_UNAVAILABLE_REMEDY,
      });
    } else {
      root = path.join(parent, `${SANDBOX_PROBE_ROOT_PREFIX}${randomUUID()}`);
      createConfinementRoot(root);
      const plan = buildConfinedCommand({
        root, route: 'bwrap', command: SHARED_BROWSER_EXECUTABLE,
        args: args ?? browserLaunchArguments(),
      });
      child = spawn(plan.file, plan.args, {
        detached: true, env: plan.env, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], shell: false,
      });
      // Arm the exit watcher immediately: every path after spawn, including
      // an exception below, can then prove the child exited before its root
      // is removed.
      childExit = new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        // `close` follows `exit` or a spawn error; it is the proof that the
        // child handle has no live process left. A bare `error` (for example
        // a failed kill) is not proof of exit.
        child.once('exit', resolve);
        child.once('close', resolve);
      });
      let spawnError = null;
      child.once('error', (error) => { spawnError = error; });
      // Fault-injection seam for the exception-after-spawn cleanup path.
      if (typeof afterSpawn === 'function') afterSpawn({ child });
      let stderr = '';
      let stderrDone = Promise.resolve();
      if (child.stderr !== null && child.stderr !== undefined) {
        stderrDone = new Promise((resolve) => {
          child.stderr.once('end', resolve);
          child.stderr.once('close', resolve);
          child.stderr.once('error', resolve);
        });
        child.stderr.on('data', (chunk) => {
          stderr = `${stderr}${chunk.toString('utf8')}`.slice(-8192);
        });
      }
      child.stdio[3]?.on('error', () => {});
      child.stdio[4]?.on('error', () => {});
      child.stdio[4]?.on('data', () => {});
      // The broker's first launch creates a target; the probe does the same so
      // a renderer really exists while the proof reads /proc. Only the
      // broker's own fixed method is written.
      try {
        child.stdio[3]?.write(`${JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'about:blank' } })}\0`);
      } catch { /* the child may already be gone; the proof below refuses */ }
      const deadline = Date.now() + timeoutMs;
      let evidence = null;
      let refusal = null;
      let timedOut = false;
      for (;;) {
        if (spawnError !== null) break;
        if (child.exitCode !== null || child.signalCode !== null) break;
        const result = proveSharedBrowserIsolation({
          leaderPid: child.pid, requireRenderer: true, route: 'bwrap',
          browserExecutable: SHARED_BROWSER_EXECUTABLE,
        });
        if (result.ok) {
          evidence = result.evidence;
          break;
        }
        refusal = result;
        if (!['BROWSER_PROCESS_NOT_FOUND', 'BROWSER_RENDERER_NOT_FOUND'].includes(result.code)) break;
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        await sleep(100);
      }
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      const exitedInTime = typeof waitForExit === 'function'
        ? await waitForExit({ child, exited: childExit, timeoutMs: 2_000 })
        : await withTimeoutValue(childExit.then(() => true), 2_000, false);
      await withTimeoutValue(stderrDone, 250, null);
      if (!exitedInTime) {
        outcome = Object.freeze({
          ok: false, route: 'bwrap', code: 'BROWSER_CLEANUP_UNCONFIRMED', item: 'cleanup',
          message: 'the admission probe browser did not exit after it was signalled',
          remedy: 'stop the probe browser by hand, then retry; no route is admitted while it may survive',
          processExitConfirmed: false,
        });
      } else if (evidence !== null) {
        outcome = Object.freeze({ ok: true, route: 'bwrap', evidence });
      } else {
        const item = confinementUnprovenItem(stderr);
        const detail = classifyUnprovenItem(item);
        const message = spawnError !== null
          ? 'bubblewrap could not start the browser'
          : refusal !== null && refusal.code !== 'BROWSER_PROCESS_NOT_FOUND' && refusal.code !== 'BROWSER_RENDERER_NOT_FOUND'
            ? `the browser proof refused with ${refusal.code}`
            : timedOut ? 'the browser did not prove a renderer sandbox in time' : detail.message;
        const proofItems = {
          BROWSER_RENDERER_UNSANDBOXED: 'renderer-sandbox',
          BROWSER_ROOT_NOT_CONFINED: 'root-not-confined',
          BROWSER_NETWORK_REACHABLE: 'network-reachable',
          BROWSER_NAMESPACE_SHARED: 'namespace-shared',
          BROWSER_LISTENER_PRESENT: 'listener-present',
          BROWSER_UNSAFE_FLAG: 'unsafe-flag',
        };
        outcome = Object.freeze({
          ok: false,
          route: 'bwrap',
          code: BROWSER_SANDBOX_UNPROVEN,
          item: item ?? proofItems[refusal?.code] ?? 'nested-chromium-sandbox',
          message,
          remedy: detail.remedy,
        });
      }
    }
  } catch (error) {
    if (error instanceof ConfinementRefusal && error.code === 'BROWSER_PREREQUISITE_MISSING') {
      outcome = Object.freeze({
        ok: false, route: 'bwrap', code: 'BROWSER_NAMESPACE_UNAVAILABLE', item: 'bwrap',
        message: 'the bubblewrap route could not be started', remedy: NAMESPACE_UNAVAILABLE_REMEDY,
      });
    } else {
      outcome = Object.freeze({
        ok: false, route: 'bwrap', code: BROWSER_SANDBOX_UNPROVEN, item: 'nested-chromium-sandbox',
        message: 'the bubblewrap admission probe could not complete', remedy: SANDBOX_UNPROVEN_REMEDY,
      });
    }
  } finally {
    childExitConfirmed = child === null;
    if (child !== null) {
      childExitConfirmed = child.exitCode !== null || child.signalCode !== null;
      if (!childExitConfirmed) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
        if (outcome?.processExitConfirmed === false) {
          // The bounded probe wait already failed. A kill in finally is not
          // proof of exit, so preserve the root rather than remove it.
          childExitConfirmed = false;
        } else {
          childExitConfirmed = childExit !== null
            ? await withTimeoutValue(childExit.then(() => true), 2_000, false)
            : false;
        }
      }
    }
    if (outcome?.processExitConfirmed === false || !childExitConfirmed) {
      // The browser may still be alive. Do not remove the root or the parent
      // it may be using: preserve them and report that cleanup was not even
      // attempted, even if a remover would have succeeded.
      cleanup = Object.freeze({
        confirmed: false, attempted: false, root,
        code: 'BROWSER_CLEANUP_UNCONFIRMED', causeCode: null,
        message: outcome?.processExitConfirmed === false
          ? 'the probe browser exit is unconfirmed'
          : 'the probe browser exit could not be confirmed',
      });
    } else {
      try {
        cleanup = await cleanupAdmissionRoot({ root, parent, removeRoot });
      } catch {
        cleanup = Object.freeze({
          confirmed: false, attempted: true, root,
          code: 'BROWSER_CLEANUP_UNCONFIRMED', causeCode: null,
          message: 'the admission probe could not remove its confinement root',
        });
      }
    }
    if (cleanup.confirmed) {
      root = null;
      if (ownedParent) {
        try { fs.rmSync(parent, { recursive: true, force: true }); } catch { /* empty owned parent */ }
      }
    }
  }
  if (outcome === null) {
    outcome = Object.freeze({
      ok: false, route: 'bwrap', code: BROWSER_SANDBOX_UNPROVEN, item: 'nested-chromium-sandbox',
      message: 'the bubblewrap admission probe could not complete', remedy: SANDBOX_UNPROVEN_REMEDY,
    });
  }
  const processExitConfirmed = outcome.processExitConfirmed !== false && childExitConfirmed;
  if (!cleanup.confirmed || !processExitConfirmed) {
    const message = cleanup.confirmed
      ? (outcome.message ?? 'the admission probe cleanup could not be confirmed')
      : outcome.ok === true
        ? 'the admission probe could not remove its own confinement root'
        : `${outcome.message ?? 'the route was refused'}; its confinement root was preserved because cleanup is unconfirmed`;
    return Object.freeze({
      ok: false,
      route: 'bwrap',
      code: 'BROWSER_CLEANUP_UNCONFIRMED',
      item: 'cleanup',
      message,
      remedy: 'confirm the probe browser and its mounts are gone, remove the preserved admission root if it exists, then retry',
      cleanupConfirmed: false,
      cleanupAttempted: cleanup.attempted,
      cleanupRoot: cleanup.root,
      processExitConfirmed,
      admission: outcome,
    });
  }
  return Object.freeze({
    ...outcome,
    cleanupConfirmed: true,
    cleanupAttempted: cleanup.attempted,
    cleanupRoot: null,
    processExitConfirmed,
  });
}

// The admission decision for one selected route. Route a is admitted on the
// capability probe and proves the renderer sandbox at launch; route b is
// admitted only on the pre-admission plan and sandbox proof.
export async function admitConfinementRoute({ route, temporaryRoot = null, sandboxProbe = null } = {}) {
  if (route !== 'bwrap') {
    return Object.freeze({ route, admitted: true, sandboxProven: false, evidence: null });
  }
  const result = await (typeof sandboxProbe === 'function' ? sandboxProbe : probeBwrapChromiumSandbox)({ temporaryRoot });
  if (result?.ok === true) {
    return Object.freeze({ route: 'bwrap', admitted: true, sandboxProven: true, evidence: result.evidence ?? null });
  }
  const detail = classifyUnprovenItem(result?.item ?? null);
  return Object.freeze({
    route: 'bwrap',
    admitted: false,
    sandboxProven: false,
    code: result?.code ?? BROWSER_SANDBOX_UNPROVEN,
    item: result?.item ?? 'nested-chromium-sandbox',
    message: result?.message ?? detail.message,
    remedy: result?.remedy ?? detail.remedy,
  });
}

// The synchronous prerequisite report: tools and binaries exist, and a
// namespace route was classified. Route b still has to pass the asynchronous
// admission proof below before any browser starts.
export function assertConfinementPrerequisites() {
  for (const tool of REQUIRED_TOOLS) {
    assertRootOwnedExecutable(tool, { allowSymlink: true });
  }
  assertRootOwnedExecutable(NODE_EXECUTABLE, { allowSymlink: true });
  assertSharedBrowserExecutable();
  const probe = probeConfinementCapabilities();
  if (probe.classification === 'c') {
    throw new ConfinementRefusal('BROWSER_NAMESPACE_UNAVAILABLE',
      `unprivileged user namespaces are unavailable (${probe.cause}); tried unshare and bwrap; ${NAMESPACE_UNAVAILABLE_REMEDY}`);
  }
  return probe;
}

// The capability report used by a broker before it launches: prerequisites,
// plus the route-b admission proof. Route a proves the renderer sandbox at
// launch; route b must prove the exact production plan and an active renderer
// sandbox first.
export async function assertBrowserConfinementAdmission({ temporaryRoot = null, route = null, sandboxProbe = null } = {}) {
  const probe = assertConfinementPrerequisites();
  const selected = route ?? probe.route;
  if (selected === null) {
    throw new ConfinementRefusal('BROWSER_NAMESPACE_UNAVAILABLE',
      `no browser namespace route is available; ${NAMESPACE_UNAVAILABLE_REMEDY}`);
  }
  const admission = await admitConfinementRoute({ route: selected, temporaryRoot, sandboxProbe });
  if (!admission.admitted) {
    throw new ConfinementRefusal(admission.code, `${admission.message} (${admission.item}); ${admission.remedy}`);
  }
  return Object.freeze({
    ...probe,
    route: selected,
    admitted: true,
    sandboxProven: admission.sandboxProven,
    sandboxEvidence: admission.evidence,
  });
}

// The skip predicate shared by the live browser suites. It reports the route
// that was demonstrated, or a typed reason naming the route that could not
// be. A route-b host must prove the same plan and renderer sandbox before its
// suites run; otherwise they skip with BROWSER_SANDBOX_UNPROVEN rather than
// failing with a generic launch error.
export async function browserRouteAvailability({ temporaryRoot = null } = {}) {
  if (!fs.existsSync(SHARED_BROWSER_EXECUTABLE)) {
    return Object.freeze({
      classification: 'none', route: null, available: false, sandboxProven: false,
      skipReason: 'the shared system browser is not installed at its verified path',
    });
  }
  const probe = probeConfinementCapabilities();
  if (probe.classification === 'c') {
    return Object.freeze({
      ...probe, available: false, sandboxProven: false,
      skipReason: `BROWSER_NAMESPACE_UNAVAILABLE: no unshare or bubblewrap route (${probe.cause}); ${NAMESPACE_UNAVAILABLE_REMEDY}`,
    });
  }
  if (probe.route === 'bwrap') {
    const admission = await admitConfinementRoute({ route: 'bwrap', temporaryRoot });
    if (!admission.admitted) {
      return Object.freeze({
        ...probe, available: false, sandboxProven: false,
        skipReason: `${admission.code}: bubblewrap route refused at ${admission.item}; ${admission.remedy}`,
      });
    }
    return Object.freeze({ ...probe, available: true, sandboxProven: true });
  }
  return Object.freeze({ ...probe, available: true, sandboxProven: false });
}

// A development server needs a second mount namespace the route can settle
// before the browser starts. Route b has no such namespace, so the operation
// is refused at route selection rather than after a launch.
export function assertDevelopmentServerRoute(route) {
  if (route === 'bwrap') {
    throw new ConfinementRefusal(BROWSER_DEV_ROUTE_UNAVAILABLE,
      'the development server is unavailable on the bubblewrap route; use a host where direct user namespaces work');
  }
  return route;
}

// Quotes one argument for the shell. The development server's command is
// written into the confinement as a script, so every argument is quoted
// rather than pasted.
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

// The session's write authority over its own workspace: the workspace mount
// and every mount the session puts over it, in the order the session applies
// them. A browser grant must never widen it: the development server runs
// with the authority the session already has, so a read-only session cannot
// write through its own server and a restricted session cannot write
// outside the paths it was granted.
//
// The order is part of the authority. A read-only overlay the table forgets
// would become a writable directory, and an overlay the table moves would
// change what the session can write where.
export const READ_ONLY_AUTHORITY = Object.freeze({
  workspace: null,
  mode: 'ro',
  overlays: Object.freeze([]),
});

// Reads the authority the session was launched with. A missing authority is
// read-only, so an unknown caller can never gain a write grant by accident.
export function normalizeWriteAuthority(authority) {
  if (authority === null || authority === undefined) return READ_ONLY_AUTHORITY;
  if (typeof authority !== 'object' || Array.isArray(authority)) {
    throw new ConfinementRefusal('BROWSER_WRITE_AUTHORITY_INVALID', 'the session write authority must be an object');
  }
  const { workspace = null, mode = 'ro', overlays = [] } = authority;
  if (workspace !== null && (typeof workspace !== 'string' || !path.isAbsolute(workspace) ||
      /[\0\r\n]/u.test(workspace))) {
    throw new ConfinementRefusal('BROWSER_WRITE_AUTHORITY_INVALID', 'the session workspace must be an absolute path');
  }
  if (!['ro', 'rw'].includes(mode)) {
    throw new ConfinementRefusal('BROWSER_WRITE_AUTHORITY_INVALID', 'the session write authority must name a mode');
  }
  if (!Array.isArray(overlays)) {
    throw new ConfinementRefusal('BROWSER_WRITE_AUTHORITY_INVALID', 'the session write authority must name its mounts');
  }
  const mounts = overlays.map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ConfinementRefusal('BROWSER_WRITE_AUTHORITY_INVALID', 'a session mount must be an object');
    }
    const { source, relative } = entry;
    if (typeof source !== 'string' || !path.isAbsolute(source) || /[\0\r\n]/u.test(source)) {
      throw new ConfinementRefusal('BROWSER_WRITE_AUTHORITY_INVALID', 'a session mount must name an absolute source');
    }
    if (typeof relative !== 'string' || relative === '' || path.isAbsolute(relative) ||
        relative.split('/').some((part) => part === '' || part === '.' || part === '..') ||
        !SCOPED_PATH_PATTERN.test(relative)) {
      throw new ConfinementRefusal('BROWSER_WRITE_AUTHORITY_INVALID', 'a session mount must be a bounded relative path');
    }
    if (!['ro', 'rw'].includes(entry.mode)) {
      throw new ConfinementRefusal('BROWSER_WRITE_AUTHORITY_INVALID', 'a session mount must name a mode');
    }
    return { source, relative, mode: entry.mode, optional: entry.optional === true };
  });
  return Object.freeze({ workspace, mode, overlays: Object.freeze(mounts) });
}

// The mount point of an overlay, resolved in the tree the session's earlier
// mounts leave behind: an overlay at an ancestor replaces the tree below it,
// so the mount point is looked up in that source.
//
// Every component has to exist and none of them may be a symbolic link: the
// kernel resolves the destination through the mounted tree, so a symbolic
// link in the path would put the mount somewhere the session never granted.
// Bubblewrap refuses such a destination outright; this refuses it too.
function resolveMountPoint(workspace, relative, applied) {
  const parts = relative.split('/');
  // The deepest mount that covers the destination strictly is the tree the
  // destination is looked up in.
  let covering = null;
  for (const entry of applied) {
    if (entry.relative === relative) continue;
    if (!relative.startsWith(`${entry.relative}/`)) continue;
    if (covering === null || entry.relative.length > covering.relative.length) covering = entry;
  }
  const rest = covering === null ? parts : parts.slice(covering.relative.split('/').length);
  let current = covering === null ? workspace : covering.source;
  for (const [index, part] of rest.entries()) {
    const target = path.join(current, part);
    let info;
    try {
      info = fs.lstatSync(target);
    } catch {
      throw new ConfinementRefusal('BROWSER_DEV_SCOPE_REFUSED',
        'a session mount point is missing from the workspace');
    }
    if (info.isSymbolicLink()) {
      throw new ConfinementRefusal('BROWSER_DEV_SCOPE_REFUSED',
        'a session mount point has a symbolic link in its path');
    }
    const last = index === rest.length - 1;
    if (!last && !info.isDirectory()) {
      throw new ConfinementRefusal('BROWSER_DEV_SCOPE_REFUSED',
        'a session mount point has a file in its path');
    }
    current = target;
  }
  return current;
}

// The development server's mount table. It is the session's own table and
// nothing more: the workspace with the session's mode, and every mount the
// session puts over it, in the session's order. A grant that cannot be
// expressed this way refuses the development server instead of widening it.
//
// The table is mirrored, not synthesized. A linked worktree's common Git
// directory appears only when the session's own table mounts it; the broker
// never invents a .git-common overlay, because that would grant the server
// more than the session's own sandbox grants (WP3-22).
//
// The mode is the enforcement, and the kernel holds it: a read-only bind is
// locked read-only when it is copied into a namespace, so a server that
// makes a user and mount namespace of its own cannot remount the workspace
// or a read-only overlay writable. A server that could undo the mount would
// widen the session, so the mode is set before the server drops to its own
// user.
export function buildCompanionPlan({ authority }) {
  const granted = normalizeWriteAuthority(authority);
  if (granted.workspace === null) {
    throw new ConfinementRefusal('BROWSER_DEV_SCOPE_REFUSED',
      'the development server needs a workspace to run in');
  }
  const applied = [];
  const validOverlays = [];
  for (const entry of granted.overlays) {
    if (entry.optional && !fs.existsSync(entry.source)) {
      continue;
    }
    resolveMountPoint(granted.workspace, entry.relative, applied);
    applied.push(entry);
    validOverlays.push(entry);
  }
  return Object.freeze({
    workspace: granted.workspace,
    mode: granted.mode,
    overlays: Object.freeze(validOverlays.map((entry) => Object.freeze({ ...entry }))),
  });
}

// Writes the development server's start script and its mount table into the
// companion root, and creates the directory the workspace is bound at. The
// start script is the only agent-authored text that reaches the confinement,
// and it is quoted here. The mount table is host-owned: it names the
// session's own paths and the mode each one is mounted with.
export function stageCompanion(root, { command, cwd, plan }) {
  const lines = [
    '#!/bin/sh',
    `cd ${shellQuote(`/opt/workspace/${cwd}`)} || exit 1`,
    `exec ${command.map((argument) => shellQuote(argument)).join(' ')}`,
    '',
  ];
  fs.writeFileSync(path.join(root, 'opt', 'companion-start'), lines.join('\n'), { mode: 0o755 });
  const base = `$1/opt/workspace`;
  const mounts = [
    '# The mount table of the session, in the session order.',
    'codex_mount_point() {',
    '  target="$1"',
    '  base="$2"',
    '  while [ "$target" != "$base" ]; do',
    '    if [ -L "$target" ]; then return 1; fi',
    '    target="${target%/*}"',
    '  done',
    '  if [ -L "$base" ]; then return 1; fi',
    '  return 0',
    '}',
    `mount --bind ${shellQuote(plan.workspace)} "${base}"`,
    ...(plan.mode === 'ro' ? [`mount -o remount,bind,ro "${base}"`] : []),
  ];
  for (const entry of plan.overlays) {
    const target = `"${base}/${entry.relative}"`;
    const mount = [
      `codex_mount_point ${target} "${base}" || exit 1`,
      `mount --bind ${shellQuote(entry.source)} ${target}`,
      ...(entry.mode === 'ro' ? [`mount -o remount,bind,ro ${target}`] : []),
    ];
    // A mount the session asked for optionally is skipped when its source is
    // missing, exactly as the session skips it.
    mounts.push(...(entry.optional
      ? [`if [ -e ${shellQuote(entry.source)} ]; then`, ...mount.map((line) => `  ${line}`), 'fi']
      : mount));
  }
  fs.writeFileSync(path.join(root, 'opt', 'companion-mounts'), `${mounts.join('\n')}\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(root, 'opt', 'workspace'), { recursive: true, mode: 0o755 });
}

// The browser entries that may be bound into the sandbox: everything the
// system install publishes except the setuid helper. A whole-directory bind
// cannot express "absent", so the plan names each entry explicitly.
function ensureBindTarget(root, bind) {
  const target = path.join(root, bind.target);
  if (fs.existsSync(target)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
  let sourceIsDirectory = false;
  try { sourceIsDirectory = fs.statSync(bind.source).isDirectory(); } catch { /* the bind fails at launch */ }
  if (sourceIsDirectory) fs.mkdirSync(target, { recursive: true, mode: 0o755 });
  else fs.writeFileSync(target, '', { flag: 'wx', mode: 0o644 });
}

export function browserTreeBinds(directory = SHARED_BROWSER_DIRECTORY) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    throw new ConfinementRefusal('BROWSER_PREREQUISITE_MISSING', `${directory} could not be read`);
  }
  return entries
    .map((entry) => entry.name)
    .filter((name) => name !== SANDBOX_HELPER_NAME)
    .sort()
    .map((name) => ({ source: `${directory}/${name}`, target: `${directory}/${name}` }));
}

// The route-b setup script. Bubblewrap cannot set every mount flag the
// direct route sets, so the script proves the resulting layout before the
// browser starts: a read-only root, noexec scratch filesystems, the synthetic
// identity, a private device tree without /dev/pts, sealed session binds,
// loopback-only networking and a nested uid 1000. A missing property refuses
// the route instead of admitting a weaker one. The setup runs as root in the
// sandbox's user namespace and drops to uid 1000 with `unshare` for the
// browser, so Chromium's own renderer sandbox can create its namespaces.
export function bwrapConfinementScript(sessionBinds = []) {
  const lines = [
    'set -eu',
    'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
    'export PATH',
    `fail() { printf '%s %s\\n' '${SANDBOX_UNPROVEN_PREFIX}' "$1" >&2; exit 70; }`,
    'mount --make-rprivate / 2>/dev/null || fail mount-propagation',
    // The root is sealed by bubblewrap. Prove it rather than trusting it.
    'if ( : > /codex-root-probe ) 2>/dev/null; then fail root-read-only; fi',
    // /tmp and /dev/shm are writable private tmpfs filesystems, mode 1777,
    // with execution, setuid and devices refused.
    'if ( : > /tmp/.codex-write-probe ) 2>/dev/null; then rm -f /tmp/.codex-write-probe 2>/dev/null || true; else fail scratch-writable; fi',
    '[ "$(stat -c %a /tmp)" = 1777 ] || fail scratch-permissions',
    'mount -o remount,noexec,nosuid,nodev /tmp 2>/dev/null || fail scratch-seals',
    'if ( printf \'#!/bin/sh\\nexit 0\\n\' > /tmp/.codex-exec-probe && chmod 0755 /tmp/.codex-exec-probe && /tmp/.codex-exec-probe ) 2>/dev/null; then fail scratch-executable; fi',
    'if ( : > /dev/shm/.codex-write-probe ) 2>/dev/null; then rm -f /dev/shm/.codex-write-probe 2>/dev/null || true; else fail scratch-writable; fi',
    '[ "$(stat -c %a /dev/shm)" = 1777 ] || fail scratch-permissions',
    'mount -o remount,noexec,nosuid,nodev /dev/shm 2>/dev/null || fail scratch-seals',
    'if ( printf \'#!/bin/sh\\nexit 0\\n\' > /dev/shm/.codex-exec-probe && chmod 0755 /dev/shm/.codex-exec-probe && /dev/shm/.codex-exec-probe ) 2>/dev/null; then fail scratch-executable; fi',
    // /dev is a private, read-only tree with only the device nodes the route
    // names. There is no /dev/pts and no path to create a device node.
    'mount -o remount,ro,noexec,nosuid,nodev /dev 2>/dev/null || fail device-seals',
    'grep " /dev " /proc/self/mountinfo | grep -q noexec || fail device-seals',
    'if ( : > /dev/.codex-write-probe ) 2>/dev/null; then fail device-writable; fi',
    'if [ -e /dev/pts ]; then fail device-pts; fi',
    // The synthetic identity the direct route writes into its root.
    'grep -q \'^sandbox:x:1000:1000:\' /etc/passwd || fail identity',
    'grep -q \'^sandbox:x:1000:\' /etc/group || fail identity',
    // No network device except the private loopback.
    '[ "$(sed -n \'3,$p\' /proc/net/dev | cut -d: -f1 | tr -d \' \')" = lo ] || fail network',
  ];
  for (const bind of sessionBinds) {
    const quoted = shellQuote(bind.target);
    const needle = shellQuote(` ${bind.target} `);
    // Every shared-browser bind is read-only. The remount keeps it read-only
    // and adds the flags bubblewrap cannot express itself.
    lines.push(`mount -o remount,bind,ro,noexec,nosuid,nodev ${quoted} 2>/dev/null || fail session-bind-seals`);
    lines.push(`grep -F ${needle} /proc/self/mountinfo | grep -q noexec || fail session-bind-seals`);
  }
  // The browser must run as uid 1000 in a nested user namespace: that is the
  // layer Chromium's own sandbox builds on. Prove it before the browser starts.
  lines.push(
    'uid=$(/usr/bin/unshare --map-user=1000 --map-group=1000 /usr/bin/id -u 2>/dev/null) || fail nested-user-namespace',
    '[ "$uid" = 1000 ] || fail nested-user-namespace',
    'exec /usr/bin/unshare --map-user=1000 --map-group=1000 "$@"',
  );
  return lines.join('\n');
}

export function buildConfinedCommand({ root, command, args = [], binds = [], companion = null, route = null }) {
  assertAbsolutePath(root, 'BROWSER_CONFINEMENT_ROOT_INVALID');
  assertAbsolutePath(command, 'BROWSER_COMMAND_INVALID');
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new ConfinementRefusal('BROWSER_COMMAND_INVALID', 'confined arguments must be strings');
  }
  const normalized = normalizeBinds(binds);
  const selectedRoute = route ?? (probeConfinementCapabilities().route ?? 'unshare');
  if (selectedRoute === 'bwrap') {
    // The companion needs a private mount namespace of its own and a
    // reachable loopback. Bubblewrap cannot create either here; refusing the
    // operation at plan time is what keeps the route honest, and it happens
    // before any browser process starts.
    if (companion !== null) {
      throw new ConfinementRefusal(BROWSER_DEV_ROUTE_UNAVAILABLE,
        'the development server is unavailable on the bubblewrap route; use a host where direct user namespaces work');
    }
    const browserBinds = browserTreeBinds();
    const bwrapArgs = [
      '--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-net', '--unshare-uts',
      '--die-with-parent',
      // The setup runs as root in the sandbox user namespace; only this
      // uid/gid can remount the mount table. It drops to uid 1000 before the
      // browser starts.
      '--uid', '0', '--gid', '0',
      '--cap-add', 'CAP_SYS_ADMIN', '--cap-add', 'CAP_SETUID', '--cap-add', 'CAP_SETGID',
      '--ro-bind', '/usr', '/usr',
      '--symlink', 'usr/lib', '/lib',
      '--symlink', 'usr/lib64', '/lib64',
      '--symlink', 'usr/bin', '/bin',
      '--proc', '/proc',
      // A private device tree, not --dev: --dev publishes /dev/pts and a
      // writable /dev, neither of which the direct route has. Device access
      // needs --dev-bind; the /dev directory itself is sealed read-only below.
      '--perms', '0755', '--tmpfs', '/dev',
      '--dev-bind', '/dev/null', '/dev/null',
      '--dev-bind', '/dev/zero', '/dev/zero',
      '--dev-bind', '/dev/random', '/dev/random',
      '--dev-bind', '/dev/urandom', '/dev/urandom',
      '--perms', '1777', '--tmpfs', '/dev/shm',
      '--perms', '1777', '--tmpfs', '/tmp',
      // The staged root: synthetic passwd/group, the Playwright executor and
      // configuration, and the empty chrome mount point. It is read-only.
      '--ro-bind', path.join(root, 'etc'), '/etc',
      '--ro-bind', path.join(root, 'opt'), '/opt',
    ];
    for (const bind of browserBinds) {
      bwrapArgs.push('--ro-bind', bind.source, bind.target);
    }
    for (const ro of ['/etc/fonts', '/etc/ssl', '/etc/ld.so.cache']) {
      if (fs.existsSync(ro)) bwrapArgs.push('--ro-bind', ro, ro);
    }
    for (const b of normalized) {
      ensureBindTarget(root, b);
      bwrapArgs.push(b.writable ? '--bind' : '--ro-bind', b.source, b.target);
    }
    bwrapArgs.push(
      // Seal the device tree and the namespace root after every bind. The
      // tmpfs mounts below them stay writable; the setup proves their flags.
      '--remount-ro', '/dev',
      '--remount-ro', '/',
      '--chdir', '/tmp',
      '--setenv', 'HOME', '/tmp',
      '--setenv', 'PATH', '/usr/bin:/bin',
      '--',
      SH, '-c', bwrapConfinementScript(normalized), 'codex-bwrap-confine', command, ...args,
    );
    return {
      file: BWRAP,
      args: bwrapArgs,
      env: { PATH: '/usr/bin:/bin' },
      binds: normalized,
      route: 'bwrap',
      sandboxHelperHidden: true,
      nestedUid: CONFINED_UID,
      rootEtcBound: true,
      rootOptBound: true,
    };
  }
  const bindText = normalized.map((bind) => `${bind.writable ? 'rw' : 'ro'}:${bind.source}=${bind.target}`).join(' ');
  const env = { CODEX_BROWSER_ROOT: root, CODEX_BROWSER_BINDS: bindText, PATH: '/usr/bin:/bin' };
  if (companion !== null) {
    // The workspace the development server holds is named here. It is an
    // absolute host path the host owns; the agent never names one. The mode
    // and the scoped paths travel in the staged mount table, not here.
    assertAbsolutePath(companion.workspace, 'BROWSER_CONFINEMENT_ROOT_INVALID');
    if (!['ro', 'rw'].includes(companion.mode)) {
      throw new ConfinementRefusal('BROWSER_DEV_SCOPE_REFUSED', 'the development server needs a mounted mode');
    }
    env.CODEX_BROWSER_COMPANION_WORKSPACE = companion.workspace;
  }
  return {
    file: UNSHARE,
    args: ['--user', '--map-root-user', '--mount', '--pid', '--ipc', '--uts', '--net', '--fork', '--kill-child', '--',
      SH, '-c', CONFINEMENT_SCRIPT, 'codex-browser-confine', command, ...args],
    env,
    binds: normalized,
    route: 'unshare',
    sandboxHelperHidden: true,
    nestedUid: CONFINED_UID,
  };
}

export function spawnConfinedCommand({ root, command, args = [], binds = [], companion = null, route = null, stdio = ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] }) {
  const plan = buildConfinedCommand({ root, command, args, binds, companion, route });
  return spawn(plan.file, plan.args, { detached: true, env: plan.env, stdio, shell: false });
}

// Creates only mount points and device placeholders. Every file the browser reads
// is bound from the host by the outer layer.
export function createConfinementRoot(root) {
  assertAbsolutePath(root, 'BROWSER_CONFINEMENT_ROOT_INVALID');
  fs.mkdirSync(root, { mode: 0o700 });
  for (const directory of SKELETON_DIRECTORIES) {
    fs.mkdirSync(path.join(root, directory), { recursive: true, mode: 0o755 });
  }
  for (const file of SKELETON_FILES) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(root, file), '', { flag: 'wx', mode: 0o644 });
  }
  // The synthetic identity the confined browser sees. Route a writes the same
  // bytes into its root; route b binds these files read-only at /etc/passwd
  // and /etc/group, so both routes present one root-owned synthetic user.
  for (const [file, content] of Object.entries(SKELETON_CONTENT_FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(root, file), content, { flag: 'wx', mode: 0o644 });
  }
  // Bubblewrap cannot create a mount point inside the read-only staged root
  // when it applies a later bind, so every browser entry has an empty mount
  // point. The entries are exactly the ones the plan binds; the setuid helper
  // is absent by construction.
  try {
    for (const bind of browserTreeBinds()) {
      const target = path.join(root, bind.target);
      if (fs.statSync(bind.source).isDirectory()) {
        fs.mkdirSync(target, { recursive: true, mode: 0o755 });
      } else if (!fs.existsSync(target)) {
        fs.writeFileSync(target, '', { flag: 'wx', mode: 0o644 });
      }
    }
  } catch {
    // The shared browser may not be installed. Route building refuses with
    // its own prerequisite error; the root still exists for the tests that
    // only exercise the cleanup or companion paths.
  }
}

// Creates a mount point for a bind inside an existing root. Directories only.
export function createBindTarget(root, target) {
  assertAbsolutePath(root, 'BROWSER_CONFINEMENT_ROOT_INVALID');
  fs.mkdirSync(path.join(root, target), { recursive: true, mode: 0o755 });
}

export function mountPointsBelow(directory) {
  const prefix = path.resolve(directory);
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean);
  return mounts
    .map((line) => line.split(' ')[4]?.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8))))
    .filter((mount) => mount === prefix || (typeof mount === 'string' && mount.startsWith(`${prefix}/`)));
}

// Removes a confinement root only inside the broker state directory and only
// when no mount is attached below it in this namespace.
export function removeConfinementRoot(root, stateDirectory) {
  assertAbsolutePath(root, 'BROWSER_CONFINEMENT_ROOT_INVALID');
  const resolved = path.resolve(root);
  const state = path.resolve(stateDirectory);
  if (!resolved.startsWith(`${state}${path.sep}`)) {
    throw new ConfinementRefusal('BROWSER_CLEANUP_REFUSED', 'confinement root is outside the browser state directory');
  }
  if (mountPointsBelow(resolved).length > 0) {
    throw new ConfinementRefusal('BROWSER_CLEANUP_UNCONFIRMED', 'a mount is still attached below the confinement root');
  }
  try {
    const makeWritable = (dir) => {
      try { fs.chmodSync(dir, 0o700); } catch {}
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.isDirectory()) makeWritable(path.join(dir, entry.name));
      }
    };
    makeWritable(resolved);
  } catch {}
  fs.rmSync(resolved, { recursive: true, force: true });
}
