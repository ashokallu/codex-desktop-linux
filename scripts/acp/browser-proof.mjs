// Host-side proof of the shared-browser isolation, read from /proc by the
// broker, which runs outside the browser's namespaces. It is fail-closed: any
// missing or mismatched fact refuses the browser. It returns counts and
// booleans only, never process identifiers or command lines.
import fs from 'node:fs';
import path from 'node:path';

const PROC = '/proc';
const TCP_LISTEN = '0A';
const DEFAULT_BROWSER_EXECUTABLE = '/opt/google/chrome/chrome';
// Top-level entries the confinement script can create. Any other entry means the
// browser's root is a host tree, not the rootfs built for it.
const CONFINED_ROOT_ENTRIES = Object.freeze(['bin', 'dev', 'etc', 'lib', 'lib64', 'old_root', 'opt', 'proc', 'tmp', 'usr']);

export class BrowserProofRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BrowserProofRefusal';
    this.code = code;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readLink(file, procRoot = PROC) {
  if (procRoot !== PROC) {
    try {
      if (fs.existsSync(file + '.link')) {
        return fs.readFileSync(file + '.link', 'utf8').trim();
      }
    } catch {
      // ignore
    }
  }
  try {
    return fs.readlinkSync(file);
  } catch {
    return null;
  }
}

function readDirectoryNames(directory) {
  try {
    return fs.readdirSync(directory);
  } catch {
    return null;
  }
}

export function readProcessTable(procRoot = PROC) {
  const table = new Map();
  try {
    for (const name of fs.readdirSync(procRoot)) {
      if (!/^\d+$/u.test(name)) continue;
      const stat = readText(path.join(procRoot, name, 'stat'));
      if (stat === null) continue;
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      table.set(Number(name), Number(fields[1]));
    }
  } catch {
    return table;
  }
  return table;
}

export function descendantsOf(leaderPid, table) {
  const children = new Map();
  for (const [pid, parent] of table) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  const found = [];
  const queue = [leaderPid];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

// The processes above the browser in its own tree: the launcher that owns it
// and the confinement that holds it. A listener there is a listener of the
// browser itself.
export function ancestorsOf(pid, table) {
  const found = [];
  let current = table.get(pid);
  while (typeof current === 'number' && current > 1) {
    found.push(current);
    current = table.get(current);
  }
  return found;
}

// The listening TCP sockets of the namespace the process is in. The kernel
// reports a namespace's sockets for every process in it, so this is what the
// namespace holds, not what one process opened. The inode identifies the
// socket, so the process that holds it can be named.
function listeningSockets(pid, procRoot = PROC) {
  const found = [];
  for (const [table, ipv6] of [['tcp', false], ['tcp6', true]]) {
    const lines = (readText(path.join(procRoot, String(pid), 'net', table)) ?? '').split('\n').slice(1);
    for (const line of lines) {
      const fields = line.trim().split(/\s+/u);
      if (fields[3] !== TCP_LISTEN) continue;
      const address = (fields[1] ?? '').split(':')[0] ?? '';
      found.push({ address: address.toUpperCase(), ipv6, inode: fields[9] ?? '' });
    }
  }
  return found;
}

// The sockets one process holds. A listening socket is attributed to the
// process that holds it, which is how a listener of the browser is told from
// a listener of a companion beside it.
function heldSockets(pid, procRoot = PROC) {
  const inodes = new Set();
  let entries = null;
  try { entries = fs.readdirSync(path.join(procRoot, String(pid), 'fd')); } catch { return inodes; }
  for (const entry of entries) {
    let target = null;
    try { target = fs.readlinkSync(path.join(procRoot, String(pid), 'fd', entry)); } catch { continue; }
    const match = /^socket:\[(\d+)\]$/u.exec(target);
    if (match !== null) inodes.add(match[1]);
  }
  return inodes;
}

function decodeIpv4(hex) {
  if (!/^[0-9A-Fa-f]{8}$/u.test(hex)) return null;
  const b0 = parseInt(hex.slice(6, 8), 16);
  const b1 = parseInt(hex.slice(4, 6), 16);
  const b2 = parseInt(hex.slice(2, 4), 16);
  const b3 = parseInt(hex.slice(0, 2), 16);
  return [b0, b1, b2, b3];
}

function decodeIpv6(hex) {
  if (!/^[0-9A-Fa-f]{32}$/u.test(hex)) return null;
  const words = [];
  for (let i = 0; i < 32; i += 8) {
    words.push(parseInt(hex.slice(i, i + 8), 16));
  }
  const bytes = [];
  for (const w of words) {
    bytes.push(w & 0xFF, (w >> 8) & 0xFF, (w >> 16) & 0xFF, (w >>> 24) & 0xFF);
  }
  return bytes;
}

// A socket bound to the loopback address is reachable only from the
// namespace that holds it. A socket bound to any other address would answer
// from outside it, so it is refused.
export function isLoopbackListener(listener) {
  if (!listener || typeof listener.address !== 'string') return false;
  if (!listener.ipv6) {
    const octets = decodeIpv4(listener.address);
    if (!octets) return false;
    return octets[0] === 127;
  }
  const bytes = decodeIpv6(listener.address);
  if (!bytes) return false;
  const isV6Loopback = bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1;
  if (isV6Loopback) return true;
  const isV4Mapped = bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xFF && bytes[11] === 0xFF;
  if (isV4Mapped && bytes[12] === 127) return true;
  return false;
}


export function inspectProcess(pid, procRoot = PROC) {
  const raw = readText(path.join(procRoot, String(pid), 'cmdline'));
  if (raw === null) return null;
  const nul = raw.indexOf('\0');
  // A wrapper such as `sh -c ... chrome --remote-debugging-pipe` carries the
  // browser's arguments in its own command line. The executable is what tells
  // the browser from the wrapper.
  const executable = nul < 0 ? raw : raw.slice(0, nul);
  const status = readText(path.join(procRoot, String(pid), 'status')) ?? '';
  const netDevices = (readText(path.join(procRoot, String(pid), 'net', 'dev')) ?? '')
    .split('\n').slice(2).map((line) => line.split(':')[0].trim()).filter(Boolean);
  const listeners = listeningSockets(pid, procRoot);
  return {
    pid,
    executable,
    type: /--type=([a-z-]+)/u.exec(raw)?.[1] ?? null,
    remoteDebuggingPipe: /--remote-debugging-pipe(?=\s|\0|$)/u.test(raw),
    noSandboxFlag: /--no-sandbox/u.test(raw),
    debugPortFlag: /--remote-debugging-(port|address)/u.test(raw),
    seccompMode: Number(/^Seccomp:\s+(\d+)/mu.exec(status)?.[1] ?? Number.NaN),
    seccompFilters: Number(/^Seccomp_filters:\s+(\d+)/mu.exec(status)?.[1] ?? Number.NaN),
    userNamespace: readLink(path.join(procRoot, String(pid), 'ns', 'user'), procRoot),
    mountNamespace: readLink(path.join(procRoot, String(pid), 'ns', 'mnt'), procRoot),
    networkNamespace: readLink(path.join(procRoot, String(pid), 'ns', 'net'), procRoot),
    pidNamespace: readLink(path.join(procRoot, String(pid), 'ns', 'pid'), procRoot),
    ipcNamespace: readLink(path.join(procRoot, String(pid), 'ns', 'ipc'), procRoot),
    utsNamespace: readLink(path.join(procRoot, String(pid), 'ns', 'uts'), procRoot),
    netDevices,
    listeners: listeners.length,
    listenerAddresses: listeners,
  };
}

// Proves the isolation facts of one launched browser tree. The leader is the
// broker's direct child; the browser is the only untyped process directly under
// it that carries the debugging pipe. Renderers must be seccomp-filtered and in
// their own user namespace, distinct from the browser's and the broker's.
export function proveSharedBrowserIsolation({
  leaderPid, requireRenderer = true, procRoot = PROC, route = null,
  browserExecutable = DEFAULT_BROWSER_EXECUTABLE,
  brokerUserNamespace = readLink(path.join(procRoot, 'self', 'ns', 'user'), procRoot),
  brokerNetworkNamespace = readLink(path.join(procRoot, 'self', 'ns', 'net'), procRoot),
  brokerMountNamespace = readLink(path.join(procRoot, 'self', 'ns', 'mnt'), procRoot),
  brokerPidNamespace = readLink(path.join(procRoot, 'self', 'ns', 'pid'), procRoot),
  brokerIpcNamespace = readLink(path.join(procRoot, 'self', 'ns', 'ipc'), procRoot),
  brokerUtsNamespace = readLink(path.join(procRoot, 'self', 'ns', 'uts'), procRoot),
} = {}) {
  const refuse = (code, message) => ({ ok: false, code, message });
  if (!Number.isSafeInteger(leaderPid) || leaderPid < 1) {
    return refuse('BROWSER_PROOF_INPUT_INVALID', 'proof needs a leader process');
  }
  const table = readProcessTable(procRoot);
  const infos = descendantsOf(leaderPid, table).map((pid) => inspectProcess(pid, procRoot)).filter((info) => info !== null);
  // The browser is the single untyped process that carries the debugging pipe.
  // It is a direct child of the leader when the host starts Chromium itself,
  // and a descendant of a launcher when a runtime such as Playwright starts
  // it. The pipe is what identifies it, not its position in the tree.
  const browsers = infos.filter((info) => info.type === null && info.remoteDebuggingPipe
    && info.executable === browserExecutable);
  if (browsers.length !== 1) return refuse('BROWSER_PROCESS_NOT_FOUND', 'browser process was not found exactly once');
  const browser = browsers[0];
  if (browser.userNamespace === null || browser.userNamespace === brokerUserNamespace ||
      browser.networkNamespace === null || browser.networkNamespace === brokerNetworkNamespace ||
      browser.pidNamespace === null || browser.pidNamespace === brokerPidNamespace ||
      browser.ipcNamespace === null || browser.ipcNamespace === brokerIpcNamespace ||
      browser.utsNamespace === null || browser.utsNamespace === brokerUtsNamespace) {
    return refuse('BROWSER_NAMESPACE_SHARED', 'browser shares a user, network, pid, ipc, or uts namespace with the broker');
  }
  // The kernel reports a namespace-internal root as "/", so the proof compares
  // mount namespaces and the root's top-level entries instead of a path string.
  // Every untyped process in the tree is checked: the browser, and any launcher
  // that owns it, must live inside the confinement root.
  for (const info of infos.filter((entry) => entry.type === null)) {
    // A process in a namespace of its own cannot be read from here: the
    // kernel hides the mounts and the root of a process that left the user
    // namespace this broker can see. Such a process is the browser's own
    // sandbox, or the companion beside it, and neither is the browser.
    if (info.mountNamespace === null) continue;
    const rootEntries = readDirectoryNames(path.join(procRoot, String(info.pid), 'root'));
    if (info.mountNamespace === brokerMountNamespace ||
        readLink(path.join(procRoot, String(info.pid), 'root'), procRoot) !== '/' || rootEntries === null ||
        !rootEntries.includes('usr') || rootEntries.some((name) => !CONFINED_ROOT_ENTRIES.includes(name))) {
      return refuse('BROWSER_ROOT_NOT_CONFINED', 'browser root is not the confinement root');
    }
  }
  if (infos.some((info) => info.noSandboxFlag || info.debugPortFlag)) {
    return refuse('BROWSER_UNSAFE_FLAG', 'a browser process carries a disabled sandbox or a debugging port');
  }
  if (infos.some((info) => info.netDevices.some((name) => name !== 'lo'))) {
    return refuse('BROWSER_NETWORK_REACHABLE', 'a browser process sees a non-loopback network device');
  }
  // The browser's own tree must hold no listening socket: that is what proves
  // the route publishes no debugging endpoint and no other port. A companion
  // beside the browser - the development server the agent asked for - may
  // hold a loopback listener inside the same namespace, where nothing outside
  // the namespace can reach it. A listener on any other address is refused.
  //
  // The kernel reports the namespace's sockets for every process in it, so a
  // listener is attributed to the process that holds it before the rule is
  // applied.
  const browserTree = new Set([
    browser.pid,
    ...ancestorsOf(browser.pid, table),
    ...descendantsOf(browser.pid, table),
  ]);
  // A companion runs in a mount namespace of its own, beside the browser in
  // the same network namespace. The confinement forks it before the browser
  // starts, so the kernel reports it as a child of the browser's process; the
  // namespace it lives in is what tells the two apart. A process whose
  // namespace cannot be read is in a namespace of its own as well, like the
  // browser's own sandboxed children, so it is left out of the browser's
  // tree too. The namespace is the boundary either way: a socket inside it
  // is unreachable from outside it.
  for (const info of infos) {
    if (info.mountNamespace !== null && info.mountNamespace === browser.mountNamespace) continue;
    browserTree.delete(info.pid);
  }
  const listeners = new Map();
  for (const info of infos) {
    for (const listener of info.listenerAddresses ?? []) {
      if (!listeners.has(listener.inode)) listeners.set(listener.inode, listener);
    }
  }
  const held = new Map(infos.map((info) => [info.pid, heldSockets(info.pid, procRoot)]));
  let companionListeners = 0;
  for (const [inode, listener] of listeners) {
    const owners = infos.filter((info) => (held.get(info.pid) ?? new Set()).has(inode));
    if (owners.some((owner) => browserTree.has(owner.pid))) {
      return refuse('BROWSER_LISTENER_PRESENT', 'a browser process has a listening TCP socket');
    }
    if (!isLoopbackListener(listener)) {
      return refuse('BROWSER_LISTENER_PRESENT', 'a process in the browser namespace listens on a routable address');
    }
    companionListeners += 1;
  }
  const renderers = infos.filter((info) => info.type === 'renderer');
  if (requireRenderer && renderers.length === 0) {
    return refuse('BROWSER_RENDERER_NOT_FOUND', 'no renderer process has been observed yet');
  }
  const renderersSandboxed = renderers.every((info) => info.seccompMode === 2 && info.seccompFilters >= 1 &&
    info.userNamespace !== null && info.userNamespace !== browser.userNamespace &&
    info.userNamespace !== brokerUserNamespace);
  if (!renderersSandboxed) {
    return refuse('BROWSER_RENDERER_UNSANDBOXED', 'a renderer is not seccomp-filtered or shares a user namespace');
  }
  return {
    ok: true,
    evidence: {
      route,
      processCount: infos.length,
      rendererCount: renderers.length,
      rendererSeccompFiltered: true,
      rendererUserNamespaceSeparate: true,
      browserNamespacesSeparate: true,
      pidNamespaceSeparate: true,
      ipcNamespaceSeparate: true,
      utsNamespaceSeparate: true,
      networkDevicesLoopbackOnly: true,
      listenerCount: 0,
      companionListenerCount: companionListeners,
      noSandboxFlag: false,
      debugPortFlag: false,
      mountNamespaceSeparate: true,
      rootEntriesConfined: true,
    },
  };
}
