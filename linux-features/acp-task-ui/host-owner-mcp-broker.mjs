// Host-owned bridge for the configured MCP routes.
//
// The broker is deliberately separate from configuration validation. For stdio
// records it stages the exact executable bytes, starts each server in its own
// no-network Bubblewrap process, and exposes only a per-server, authenticated
// line transport to the already-confined agent process. For HTTP records it
// resolves host environment references and performs the MCP request from the
// host, so the agent receives only the same authenticated local line transport.
// It never mounts the owner's home, agent auth file, configuration file, or
// another server's socket into a server process.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { isTrustedSystemBubblewrap, resolveSystemExecutable } from './host-system-runtime.mjs';
import {
  readMcpServersConfig,
  readProjectMcpServersConfig,
  resolveMcpHeaderTemplate,
  selectMcpServersForRoute,
  SUPPORTED_MCP_ROUTES,
  SUPPORTED_MCP_TARGET_MODES,
  validateMcpServersDocument,
} from './host-owner-mcp-config.mjs';

export const OWNER_MCP_BROKER_VERSION = 1;
export const OWNER_MCP_CLIENT_IN_NS = '/opt/acp-owner-mcp/client';
export const OWNER_MCP_SOCKET_ENV = 'ACP_OWNER_MCP_SOCKET';
export const OWNER_MCP_TOKEN_ENV = 'ACP_OWNER_MCP_TOKEN';

const CLIENT_NS = '/opt/acp-owner-mcp';
const SERVER_NS = '/opt/server';
const TARGET_CWD_NS = '/workspace';
const MAX_EXECUTABLE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_EXECUTABLE_BYTES = 128 * 1024 * 1024;
const MAX_CLIENT_BYTES = 256 * 1024;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_REVOKED_IDS = 512;
const MAX_HTTP_RESPONSE_BYTES = MAX_FRAME_BYTES;
const HTTP_REQUEST_TIMEOUT_MS = 120_000;
const AUTH_TIMEOUT_MS = 5_000;
const TERM_GRACE_MS = 2_000;
const KILL_GRACE_MS = 2_000;
const HASH = /^[a-f0-9]{64}$/u;
const ID = /^[a-z][a-z0-9-]{0,63}$/u;
const NAME = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/u;
const LAUNCH_ENV = Object.freeze({ PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' });

export class OwnerMcpBrokerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OwnerMcpBrokerError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new OwnerMcpBrokerError(code, message);
}

// --- Unix socket path budget -------------------------------------------------
//
// Linux stores Unix-domain socket pathnames in sockaddr_un.sun_path, which is
// 108 bytes including the terminating NUL, so the longest bindable pathname is
// 107 UTF-8 bytes. owner MCP keeps a stated 8-byte margin below that platform
// limit for transports with tighter listen budgets (dbus-daemon refuses listen
// paths over 99 bytes) and for any path indirection, leaving a 99-byte budget
// for the full production socket path. The budget is measured in UTF-8 bytes
// of the complete pathname, not in characters.
export const OWNER_MCP_SUN_PATH_BYTES = 108;
export const OWNER_MCP_SOCKET_PATH_MARGIN_BYTES = 8;
export const OWNER_MCP_SOCKET_PATH_LIMIT_BYTES = OWNER_MCP_SUN_PATH_BYTES - 1;
export const OWNER_MCP_SOCKET_PATH_BUDGET_BYTES =
  OWNER_MCP_SOCKET_PATH_LIMIT_BYTES - OWNER_MCP_SOCKET_PATH_MARGIN_BYTES;
export const OWNER_MCP_SOCKET_ROOT_PREFIX = 'acp-owner-mcp-';
export const OWNER_MCP_SOCKET_NAMESPACE = 'codex-desktop-owner-mcp';

// fs.mkdtemp appends exactly six random characters to its prefix.
const OWNER_MCP_MKDTEMP_SUFFIX_BYTES = 6;
const OWNER_MCP_HOME_NAMESPACE = Object.freeze(['.cache', 'codex-desktop', 'owner-mcp']);

// Byte length of the longest production socket path rooted at `root`, measured
// as UTF-8 over the full pathname. Exported so tests can verify the boundary.
export function ownerMcpSocketPathBytes(root, serverCount = 1) {
  return Buffer.byteLength(path.join(root,
    `${OWNER_MCP_SOCKET_ROOT_PREFIX}${'x'.repeat(OWNER_MCP_MKDTEMP_SUFFIX_BYTES)}`,
    `server-${serverCount - 1}`, 'socket'));
}

function ownerMcpSocketRootProblem(value) {
  if (typeof value !== 'string' || value.length === 0) return 'is unset';
  if (!path.isAbsolute(value)) return 'is not an absolute path';
  if (/[\u0000-\u001f\u007f]/u.test(value)) return 'contains control characters';
  return null;
}

function ownerMcpSocketRootCandidate({ source, label, value, namespace, serverCount }) {
  const problem = ownerMcpSocketRootProblem(value);
  if (problem !== null) {
    return Object.freeze({ source, label, namespace, root: typeof value === 'string' ? value : null,
      base: null, socketPath: null, socketBytes: null, fits: false, problem });
  }
  const root = path.normalize(value);
  const base = namespace === null ? root : path.join(root, ...namespace);
  const derived = ownerMcpSocketRootProblem(base);
  if (derived !== null) {
    return Object.freeze({ source, label, namespace, root, base: null, socketPath: null,
      socketBytes: null, fits: false, problem: derived });
  }
  const socketPath = path.join(base,
    `${OWNER_MCP_SOCKET_ROOT_PREFIX}${'x'.repeat(OWNER_MCP_MKDTEMP_SUFFIX_BYTES)}`,
    `server-${serverCount - 1}`, 'socket');
  const socketBytes = Buffer.byteLength(socketPath);
  return Object.freeze({ source, label, namespace, root, base, socketPath, socketBytes,
    fits: socketBytes <= OWNER_MCP_SOCKET_PATH_BUDGET_BYTES, problem: null });
}

// Pure layout of the socket-root candidates: the preferred caller root, then a
// private namespace under $XDG_RUNTIME_DIR, then a private namespace under
// $HOME/.cache. Every candidate records the computed UTF-8 byte length of its
// longest production socket path and whether that path fits the budget.
export function ownerMcpSocketLayout({
  rootDir = os.tmpdir(),
  runtimeDir = null,
  home = null,
  serverCount = 1,
} = {}) {
  if (!Number.isInteger(serverCount) || serverCount < 1 || serverCount > 32) {
    throw new TypeError('owner MCP socket layout needs between one and 32 servers');
  }
  const candidates = Object.freeze([
    ownerMcpSocketRootCandidate({ source: 'tmpdir', label: 'TMPDIR', value: rootDir,
      namespace: null, serverCount }),
    ownerMcpSocketRootCandidate({ source: 'runtime', label: 'XDG_RUNTIME_DIR', value: runtimeDir,
      namespace: [OWNER_MCP_SOCKET_NAMESPACE], serverCount }),
    ownerMcpSocketRootCandidate({ source: 'home', label: 'HOME', value: home,
      namespace: OWNER_MCP_HOME_NAMESPACE, serverCount }),
  ]);
  const selected = candidates.find((candidate) => candidate.fits) ?? null;
  return Object.freeze({
    serverCount,
    sunPathBytes: OWNER_MCP_SUN_PATH_BYTES,
    limitBytes: OWNER_MCP_SOCKET_PATH_LIMIT_BYTES,
    marginBytes: OWNER_MCP_SOCKET_PATH_MARGIN_BYTES,
    budgetBytes: OWNER_MCP_SOCKET_PATH_BUDGET_BYTES,
    candidates,
    selection: selected?.source ?? null,
    base: selected?.base ?? null,
  });
}

function ownerMcpSocketPathTooLongError(layout, notes = new Map()) {
  const tried = layout.candidates.map((candidate) => {
    const label = `${candidate.label} root`;
    if (notes.has(candidate.source)) return `${label} ${notes.get(candidate.source)}`;
    if (candidate.problem !== null) {
      return candidate.root === null ? `${label} ${candidate.problem}`
        : `${label} "${candidate.root}" ${candidate.problem}`;
    }
    return `${label} "${candidate.base}" would make the longest socket path ${candidate.socketBytes} bytes`;
  }).join('; ');
  const error = new OwnerMcpBrokerError('OWNER_MCP_SOCKET_PATH_TOO_LONG',
    `owner MCP cannot place a Unix socket within the platform sun_path budget: ${tried}. ` +
    `Linux sun_path is ${OWNER_MCP_SUN_PATH_BYTES} UTF-8 bytes including the terminating NUL, so a pathname may use at most ` +
    `${OWNER_MCP_SOCKET_PATH_LIMIT_BYTES} bytes; owner MCP keeps a ${OWNER_MCP_SOCKET_PATH_MARGIN_BYTES}-byte margin and requires at most ` +
    `${OWNER_MCP_SOCKET_PATH_BUDGET_BYTES} bytes for the full production socket path. ` +
    'Set TMPDIR to a shorter directory, or set XDG_RUNTIME_DIR to a short private (mode 0700) directory owned by the current user, such as /run/user/<uid>.');
  error.socketPathSunPathBytes = OWNER_MCP_SUN_PATH_BYTES;
  error.socketPathLimitBytes = OWNER_MCP_SOCKET_PATH_LIMIT_BYTES;
  error.socketPathMarginBytes = OWNER_MCP_SOCKET_PATH_MARGIN_BYTES;
  error.socketPathBudgetBytes = OWNER_MCP_SOCKET_PATH_BUDGET_BYTES;
  error.socketPathRoots = Object.freeze(layout.candidates.map((candidate) => Object.freeze({
    source: candidate.source,
    label: candidate.label,
    root: candidate.root,
    base: candidate.base,
    socketBytes: candidate.socketBytes,
    fits: candidate.fits,
    problem: candidate.problem,
  })));
  return error;
}

function ownerMcpSocketRootUnsafeError(candidate, detail) {
  const target = candidate.base ?? candidate.root ?? candidate.label;
  const error = new OwnerMcpBrokerError('OWNER_MCP_SOCKET_ROOT_UNSAFE',
    `owner MCP cannot use the ${candidate.label} socket fallback "${target}": ${detail}. ` +
    'owner MCP does not replace an existing socket or file unless it can prove it created it. ' +
    'Point XDG_RUNTIME_DIR at a short private (mode 0700) directory owned by the current user, for example /run/user/<uid>, or remove the conflicting path.');
  error.socketPathRoot = target;
  error.socketPathSource = candidate.source;
  return error;
}

function ownerMcpUserId() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

async function lstatOrNull(target) {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

// Returns a reason when `info` does not describe a directory this process can
// prove it owns; a null result means the path may be used.
function ownerMcpDirectoryProblem(info, uid) {
  if (info.isSymbolicLink()) return 'is a symbolic link';
  if (!info.isDirectory()) return info.isSocket() ? 'is an existing socket' : 'is not a directory';
  if (uid !== null && info.uid !== uid) return 'is owned by a different user';
  return null;
}

async function validateOwnerMcpFallbackBase(candidate, uid) {
  const rootInfo = await lstatOrNull(candidate.root);
  if (rootInfo === null) {
    return { ok: false, fatal: false, detail: `"${candidate.root}" does not exist` };
  }
  if (candidate.source === 'runtime') {
    const rootProblem = ownerMcpDirectoryProblem(rootInfo, uid);
    if (rootProblem !== null) {
      return { ok: false, fatal: true, detail: `XDG_RUNTIME_DIR "${candidate.root}" ${rootProblem}` };
    }
    if ((rootInfo.mode & 0o077) !== 0) {
      return { ok: false, fatal: true,
        detail: `XDG_RUNTIME_DIR "${candidate.root}" is not owner-private (mode 0700 required)` };
    }
    if (await fsp.realpath(candidate.root) !== candidate.root) {
      return { ok: false, fatal: true, detail: `XDG_RUNTIME_DIR "${candidate.root}" traverses a symbolic link` };
    }
  } else {
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return { ok: false, fatal: true,
        detail: `HOME "${candidate.root}" ${rootInfo.isSymbolicLink() ? 'is a symbolic link' : 'is not a directory'}` };
    }
    if (uid !== null && rootInfo.uid !== uid) {
      return { ok: false, fatal: true, detail: `HOME "${candidate.root}" is owned by a different user` };
    }
    // HOME is shared user infrastructure, not broker-owned, so it is never
    // chmodded; a group/world-writable HOME could let another user rename
    // the fallback namespace underneath the socket.
    if ((rootInfo.mode & 0o022) !== 0) {
      return { ok: false, fatal: true,
        detail: `HOME "${candidate.root}" is group/world-writable (shared write access not allowed)` };
    }
  }
  // Walk the fixed namespace components before creating anything: an existing
  // socket, file, symlink, or foreign directory is never replaced. Traversed
  // intermediates are shared infrastructure too, so like HOME they must be
  // owned by this user without group/world write access; the final segment
  // is the broker-owned base, which is owner-checked and tightened below.
  const namespace = candidate.namespace ?? [];
  let current = candidate.root;
  for (const [index, segment] of namespace.entries()) {
    current = path.join(current, segment);
    const existing = await lstatOrNull(current);
    if (existing === null) break;
    const problem = ownerMcpDirectoryProblem(existing, uid);
    if (problem !== null) {
      return { ok: false, fatal: true,
        detail: `${candidate.label} path "${current}" ${problem}; owner MCP refuses to replace it` };
    }
    if (index < namespace.length - 1 && (existing.mode & 0o022) !== 0) {
      return { ok: false, fatal: true,
        detail: `${candidate.label} path "${current}" is group/world-writable (shared write access not allowed); owner MCP refuses to use it` };
    }
  }
  const baseExisting = await lstatOrNull(candidate.base);
  if (baseExisting === null) {
    try {
      await fsp.mkdir(candidate.base, { recursive: true, mode: 0o700 });
    } catch {
      return { ok: false, fatal: true,
        detail: `the private fallback directory "${candidate.base}" could not be created` };
    }
  } else {
    const problem = ownerMcpDirectoryProblem(baseExisting, uid);
    if (problem !== null) {
      return { ok: false, fatal: true,
        detail: `the fallback namespace path "${candidate.base}" ${problem}; owner MCP refuses to replace it` };
    }
  }
  const finalInfo = await lstatOrNull(candidate.base);
  const finalProblem = finalInfo === null ? 'could not be inspected after creation'
    : ownerMcpDirectoryProblem(finalInfo, uid);
  if (finalProblem !== null) {
    return { ok: false, fatal: true, detail: `the fallback namespace path "${candidate.base}" ${finalProblem}` };
  }
  // The directory is proven to be ours; restore the private mode if it drifted.
  try {
    await fsp.chmod(candidate.base, 0o700);
  } catch {
    return { ok: false, fatal: true,
      detail: `the fallback namespace path "${candidate.base}" could not be made owner-private` };
  }
  if (await fsp.realpath(candidate.base) !== candidate.base) {
    return { ok: false, fatal: true,
      detail: `the fallback namespace path "${candidate.base}" traverses a symbolic link` };
  }
  return { ok: true, base: candidate.base };
}

async function prepareOwnerMcpSocketRoot({ rootDir, env, serverCount }) {
  const uid = ownerMcpUserId();
  const runtimeDir = typeof env?.XDG_RUNTIME_DIR === 'string' ? env.XDG_RUNTIME_DIR : null;
  const home = typeof env?.HOME === 'string' ? env.HOME : null;
  const layout = ownerMcpSocketLayout({ rootDir, runtimeDir, home, serverCount });
  const notes = new Map();
  for (const candidate of layout.candidates) {
    if (candidate.problem !== null || !candidate.fits) continue;
    if (candidate.source === 'tmpdir') {
      await fsp.mkdir(candidate.base, { recursive: true, mode: 0o700 });
      return Object.freeze({ source: candidate.source, base: candidate.base });
    }
    const validation = await validateOwnerMcpFallbackBase(candidate, uid);
    if (validation.ok) return Object.freeze({ source: candidate.source, base: validation.base });
    if (validation.fatal) throw ownerMcpSocketRootUnsafeError(candidate, validation.detail);
    notes.set(candidate.source, validation.detail);
  }
  throw ownerMcpSocketPathTooLongError(layout, notes);
}

async function verifyOwnerMcpSocketRoot(root) {
  const info = await fsp.lstat(root);
  const problem = ownerMcpDirectoryProblem(info, ownerMcpUserId()) ??
    ((info.mode & 0o077) === 0 ? null : 'is not owner-private (mode 0700 required)');
  if (problem !== null) {
    fail('OWNER_MCP_SOCKET_ROOT_UNSAFE',
      `owner MCP socket root cannot be proven owner-private: ${problem}`);
  }
}

async function canonicalRegularFile(file, { executable = false, maxBytes }) {
  let handle;
  try {
    handle = await fsp.open(file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | fs.constants.O_CLOEXEC);
    const before = await handle.stat();
    if (!before.isFile() || before.size <= 0 || before.size > maxBytes ||
        executable && (before.mode & 0o111) === 0) {
      fail('OWNER_MCP_EXECUTABLE_INVALID', 'configured executable is not a bounded executable file');
    }
    const resolved = await fsp.realpath(file);
    if (resolved !== file) fail('OWNER_MCP_EXECUTABLE_UNSAFE', 'executable path traverses a symbolic link');
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (bytes.length !== before.size || after.dev !== before.dev || after.ino !== before.ino ||
        after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      fail('OWNER_MCP_EXECUTABLE_CHANGED', 'configured executable changed while it was read');
    }
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    if (error instanceof OwnerMcpBrokerError) throw error;
    fail('OWNER_MCP_EXECUTABLE_UNAVAILABLE', 'configured executable could not be opened safely');
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function canonicalDirectory(directory) {
  try {
    const resolved = await fsp.realpath(directory);
    if (resolved !== directory) fail('OWNER_MCP_CWD_UNSAFE', 'working directory traverses a symbolic link');
    const info = await fsp.stat(resolved);
    if (!info.isDirectory()) fail('OWNER_MCP_CWD_INVALID', 'working directory is not a directory');
    return resolved;
  } catch (error) {
    if (error instanceof OwnerMcpBrokerError) throw error;
    fail('OWNER_MCP_CWD_UNAVAILABLE', 'working directory could not be inspected');
  }
}

function validateServer(server, targetMode, route) {
  if (!server || typeof server !== 'object' || Array.isArray(server) ||
      typeof server.id !== 'string' || !ID.test(server.id) ||
      typeof server.name !== 'string' || !NAME.test(server.name) ||
      !SUPPORTED_MCP_TARGET_MODES.includes(targetMode) ||
      !Array.isArray(server.routes) || !server.routes.includes(route) ||
      !Array.isArray(server.targetModes) || !server.targetModes.includes(targetMode)) {
    fail('OWNER_MCP_CONFIG_UNQUALIFIED',
      'owner MCP record includes an unsupported route or target mode');
  }
  if (server.transport === 'http') {
    if (server.network !== 'host-http' || typeof server.url !== 'string' ||
        !server.headers || typeof server.headers !== 'object' || Array.isArray(server.headers)) {
      fail('OWNER_MCP_CONFIG_UNQUALIFIED', 'owner MCP HTTP record is incomplete');
    }
    let parsed;
    try { parsed = new URL(server.url); }
    catch { fail('OWNER_MCP_CONFIG_UNQUALIFIED', 'owner MCP HTTP endpoint is not a valid URL'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
      fail('OWNER_MCP_CONFIG_UNQUALIFIED', 'owner MCP HTTP endpoint must be an HTTPS URL without userinfo');
    }
    return;
  }
  if (server.transport !== 'stdio' || server.network !== 'none' || targetMode !== 'read-only' ||
      !Array.isArray(server.args) || server.args.length !== 0 ||
      !Array.isArray(server.environment) || server.environment.length !== 0 ||
      !Array.isArray(server.credentials) || server.credentials.length !== 0 ||
      !server.executable || typeof server.executable.path !== 'string' ||
      typeof server.executable.sha256 !== 'string' || !HASH.test(server.executable.sha256) ||
      !server.cwd) {
    fail('OWNER_MCP_CONFIG_UNQUALIFIED',
      'owner MCP stdio record includes an unsupported target, argv, environment, or credential policy');
  }
  if (server.cwd.mode !== 'target') {
    fail('OWNER_MCP_CWD_UNQUALIFIED', 'fixed working directories remain held for owner MCP routes');
  }
}

function processIdentity(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(') ');
    if (close < 0) return null;
    const fields = raw.slice(close + 2).trim().split(/\s+/u);
    return { pid, processGroupId: Number(fields[2]), startTicks: fields[19] };
  } catch {
    return null;
  }
}

function signalOwnedGroup(server, signal) {
  const current = processIdentity(server.pid);
  if (!current || current.processGroupId !== server.processGroupId || current.startTicks !== server.startTicks) return false;
  try {
    process.kill(-server.processGroupId, signal);
    return true;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

async function settleExit(server, timeoutMs) {
  if (server.exit !== null) return true;
  let timer;
  await Promise.race([
    server.exitPromise,
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
  return server.exit !== null;
}

async function terminateServer(server) {
  server.available = false;
  for (const entry of server.active.values()) entry.controller?.abort();
  server.peer?.destroy();
  await closeListener(server);
  if (server.transport === 'http' || server.exit !== null) return true;
  if (!signalOwnedGroup(server, 'SIGTERM')) {
    await settleExit(server, TERM_GRACE_MS);
    return server.exit !== null;
  }
  if (await settleExit(server, TERM_GRACE_MS)) return true;
  signalOwnedGroup(server, 'SIGKILL');
  await settleExit(server, KILL_GRACE_MS);
  return server.exit !== null;
}

async function closeListener(server) {
  if (!server.listener?.listening) return;
  await new Promise((resolve) => server.listener.close(() => resolve()));
}

function sandboxArgs({ stagedExecutable, mountSource, mountTarget, cwd }) {
  return [
    '--die-with-parent', '--new-session',
    '--unshare-user', '--disable-userns',
    '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/etc',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--dir', '/opt', '--dir', '/sandbox-home', '--tmpfs', '/sandbox-home',
    '--ro-bind', mountSource, mountTarget,
    '--ro-bind', stagedExecutable, SERVER_NS,
    '--clearenv', '--setenv', 'HOME', '/sandbox-home',
    '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'TMPDIR', '/tmp', '--setenv', 'NO_COLOR', '1',
    '--chdir', cwd, '--', SERVER_NS,
  ];
}

function startServer({ bwrap, stagedExecutable, mountSource, mountTarget, cwd, serverRecord }) {
  const child = spawn(bwrap, sandboxArgs({ stagedExecutable, mountSource, mountTarget, cwd }), {
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: LAUNCH_ENV,
  });
  const server = {
    id: serverRecord.id,
    name: serverRecord.name,
    executableSha256: serverRecord.executable.sha256,
    stagedExecutable,
    child,
    stdout: child.stdout,
    stdin: child.stdin,
    listener: null,
    socketPath: null,
    socketInNs: null,
    socketIdentity: null,
    token: randomBytes(32).toString('hex'),
    config: null,
    peer: null,
    peerTimer: null,
    lease: null,
    active: new Map(),
    revokedIds: new Set(),
    available: true,
    exit: null,
    exitPromise: null,
    pid: child.pid,
    processGroupId: null,
    startTicks: null,
    stderrBytes: 0,
    stdoutBuffer: '',
    stdoutDecoder: new StringDecoder('utf8'),
  };
  server.exitPromise = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      server.exit = Object.freeze({ code, signal });
      server.available = false;
      server.peer?.destroy();
      resolve(server.exit);
    });
  });
  child.on('error', () => {
    server.available = false;
    server.peer?.destroy();
  });
  child.stdout.on('data', (chunk) => handleServerData(server, chunk));
  child.stderr.on('data', (chunk) => {
    server.stderrBytes = Math.min(Number.MAX_SAFE_INTEGER, server.stderrBytes + chunk.length);
  });
  child.stdin.on('error', () => server.peer?.destroy());
  return server;
}

function resolveHttpHeaders(serverRecord, env) {
  const headers = {};
  for (const [name, template] of Object.entries(serverRecord.headers)) {
    const value = resolveMcpHeaderTemplate(template, env);
    if (value === null) {
      fail('OWNER_MCP_CREDENTIAL_UNAVAILABLE',
        `owner MCP host credential is unavailable for server ${serverRecord.id}`);
    }
    headers[name] = value;
  }
  return Object.freeze(headers);
}

function startHttpServer({ serverRecord, env, fetchImpl }) {
  return {
    id: serverRecord.id,
    name: serverRecord.name,
    transport: 'http',
    url: serverRecord.url,
    headers: resolveHttpHeaders(serverRecord, env),
    fetchImpl,
    listener: null,
    socketPath: null,
    socketInNs: null,
    socketIdentity: null,
    token: randomBytes(32).toString('hex'),
    config: null,
    peer: null,
    peerTimer: null,
    lease: null,
    active: new Map(),
    inflight: new Set(),
    revokedIds: new Set(),
    available: true,
    exit: null,
    stderrBytes: 0,
    sessionId: null,
    protocolVersion: null,
  };
}

async function readHttpResponseBytes(response) {
  if (!response?.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_HTTP_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        fail('OWNER_MCP_HTTP_RESPONSE_TOO_LARGE', 'owner MCP HTTP response exceeded its bound');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total);
}

function parseSseFrames(text) {
  const frames = [];
  let data = [];
  const flush = () => {
    if (data.length === 0) return;
    const payload = data.join('\n');
    data = [];
    let frame;
    try { frame = JSON.parse(payload); }
    catch { fail('OWNER_MCP_HTTP_PROTOCOL', 'owner MCP HTTP server emitted malformed event data'); }
    frames.push(frame);
  };
  for (const line of text.split(/\r\n|\n|\r/u)) {
    if (line === '') { flush(); continue; }
    if (line.startsWith(':')) continue;
    if (!line.startsWith('data:')) continue;
    data.push(line.slice(5).replace(/^ /u, ''));
  }
  flush();
  return frames;
}

function validateHttpFrames(frames) {
  if (frames.some((frame) => Array.isArray(frame))) frames = frames.flat();
  if (frames.some((frame) => !frame || typeof frame !== 'object' || Array.isArray(frame) ||
      frame.jsonrpc !== '2.0')) {
    fail('OWNER_MCP_HTTP_PROTOCOL', 'owner MCP HTTP server emitted an invalid frame');
  }
  return frames;
}

function parseHttpFrames(response, bytes) {
  if (bytes.length === 0) return [];
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { fail('OWNER_MCP_HTTP_PROTOCOL', 'owner MCP HTTP response was not valid UTF-8'); }
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  let frames;
  if (contentType === 'text/event-stream') {
    frames = parseSseFrames(text);
  } else if (contentType === 'application/json') {
    try { frames = [JSON.parse(text)]; }
    catch { fail('OWNER_MCP_HTTP_PROTOCOL', 'owner MCP HTTP server emitted malformed JSON'); }
  } else {
    try { frames = [JSON.parse(text)]; }
    catch { frames = parseSseFrames(text); }
  }
  return validateHttpFrames(frames);
}

async function readSseResponseFrames(response, requestId) {
  if (!response.body) return [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buffer = '', data = [], total = 0, found = false;
  const flush = () => {
    if (data.length === 0) return;
    const payload = data.join('\n');
    data = [];
    let frame;
    try { frame = JSON.parse(payload); }
    catch { fail('OWNER_MCP_HTTP_PROTOCOL', 'owner MCP HTTP server emitted malformed event data'); }
    frames.push(frame);
    if (Object.hasOwn(frame, 'id') && !Object.hasOwn(frame, 'method') &&
        requestKey(frame.id) === requestKey(requestId)) found = true;
  };
  const processLine = (line) => {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line === '') return flush();
    if (line.startsWith(':') || !line.startsWith('data:')) return;
    data.push(line.slice(5).replace(/^ /u, ''));
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_HTTP_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        fail('OWNER_MCP_HTTP_RESPONSE_TOO_LARGE', 'owner MCP HTTP response exceeded its bound');
      }
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        processLine(line);
        if (found) break;
      }
      if (found) break;
    }
    if (found) {
      await reader.cancel().catch(() => {});
    } else {
      buffer += decoder.decode();
      if (buffer.length) processLine(buffer);
      flush();
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return validateHttpFrames(frames);
}

async function postHttpFrame(server, frame, signal = null) {
  const body = JSON.stringify(frame);
  if (Buffer.byteLength(body) > MAX_FRAME_BYTES) {
    fail('OWNER_MCP_HTTP_REQUEST_TOO_LARGE', 'owner MCP HTTP request exceeded its bound');
  }
  const headers = {
    ...server.headers,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (server.sessionId !== null) headers['mcp-session-id'] = server.sessionId;
  if (server.protocolVersion !== null) headers['mcp-protocol-version'] = server.protocolVersion;
  const timeout = AbortSignal.timeout(HTTP_REQUEST_TIMEOUT_MS);
  const requestSignal = signal === null ? timeout : AbortSignal.any([signal, timeout]);
  let response;
  try {
    response = await server.fetchImpl(server.url, {
      method: 'POST', headers, body, redirect: 'error', signal: requestSignal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    fail('OWNER_MCP_HTTP_UNAVAILABLE', 'owner MCP HTTP endpoint is unavailable');
  }
  const sessionId = response.headers.get('mcp-session-id');
  if (typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 256 &&
      !/[\u0000-\u001f\u007f]/u.test(sessionId)) server.sessionId = sessionId;
  if (response.status === 202 || response.status === 204) return [];
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    fail('OWNER_MCP_HTTP_UNAVAILABLE', `owner MCP HTTP endpoint returned status ${response.status}`);
  }
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  let frames;
  if (contentType === 'text/event-stream') {
    if (!Object.hasOwn(frame, 'id')) {
      await response.body?.cancel().catch(() => {});
      return [];
    }
    frames = await readSseResponseFrames(response, frame.id);
  } else {
    frames = parseHttpFrames(response, await readHttpResponseBytes(response));
  }
  for (const frame of frames) {
    if (frame?.result && typeof frame.result.protocolVersion === 'string' &&
        frame.result.protocolVersion.length <= 64 &&
        !/[\u0000-\u001f\u007f]/u.test(frame.result.protocolVersion) && server.protocolVersion === null) {
      server.protocolVersion = frame.result.protocolVersion;
    }
  }
  return frames;
}

function malformedPeer(server, message) {
  server.peer?.destroy(Object.assign(new Error(message), { code: 'OWNER_MCP_PEER_PROTOCOL' }));
}

function sendToAgent(server, frame) {
  const peer = server.peer;
  if (!peer || peer.destroyed || !peer.writable) return false;
  const line = JSON.stringify(frame) + '\n';
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES) return false;
  peer.write(line);
  return true;
}

function sendToServer(server, frame) {
  if (!server.available || server.stdin.destroyed || !server.stdin.writable) return false;
  const line = JSON.stringify(frame) + '\n';
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES) return false;
  server.stdin.write(line);
  return true;
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function requestKey(id) {
  return JSON.stringify(id);
}

function acceptServerFrame(server, frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.jsonrpc !== '2.0') {
    void terminateServer(server);
    return malformedPeer(server, 'owner MCP server emitted an invalid frame');
  }
  if (Object.hasOwn(frame, 'id') && typeof frame.method === 'string') {
    if (server.transport === 'stdio') {
      sendToServer(server, jsonRpcError(frame.id, -32601, 'server-initiated MCP requests are not supported'));
    }
    return;
  }
  if (Object.hasOwn(frame, 'id')) {
    const key = requestKey(frame.id);
    if (server.revokedIds.has(key)) {
      server.revokedIds.delete(key);
      return;
    }
    if (server.active.has(key)) server.active.delete(key);
  }
  sendToAgent(server, frame);
}

function handleServerLine(server, line) {
  if (!line) return;
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
    void terminateServer(server);
    return malformedPeer(server, 'owner MCP server frame exceeded its bound');
  }
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    void terminateServer(server);
    return malformedPeer(server, 'owner MCP server emitted malformed JSON');
  }
  acceptServerFrame(server, frame);
}

function handleServerData(server, chunk) {
  if (!server.available) return;
  server.stdoutBuffer += server.stdoutDecoder.write(chunk);
  if (server.stdoutBuffer.length > MAX_FRAME_BYTES) {
    void terminateServer(server);
    return malformedPeer(server, 'owner MCP server output buffer exceeded its bound');
  }
  for (;;) {
    const newline = server.stdoutBuffer.indexOf('\n');
    if (newline < 0) break;
    const line = server.stdoutBuffer.slice(0, newline);
    server.stdoutBuffer = server.stdoutBuffer.slice(newline + 1);
    handleServerLine(server, line);
  }
}

function handleAgentLine(server, line) {
  if (!line) return;
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
    malformedPeer(server, 'owner MCP client frame exceeded its bound');
    return;
  }
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    sendToAgent(server, jsonRpcError(null, -32700, 'malformed MCP request'));
    return;
  }
  if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.jsonrpc !== '2.0' ||
      typeof frame.method !== 'string') {
    sendToAgent(server, jsonRpcError(frame?.id, -32600, 'invalid MCP request'));
    return;
  }
  if (server.transport === 'http') {
    void handleHttpAgentFrame(server, frame);
    return;
  }
  if (['initialize', 'ping', 'tools/list', 'notifications/initialized', 'notifications/cancelled']
    .includes(frame.method)) {
    if (!sendToServer(server, frame)) malformedPeer(server, 'owner MCP server is unavailable');
    return;
  }
  if (frame.method !== 'tools/call') {
    sendToAgent(server, jsonRpcError(frame.id, -32601, 'unsupported owner MCP method'));
    return;
  }
  const lease = server.lease;
  if (!lease || lease.controller.signal.aborted || !server.available) {
    sendToAgent(server, jsonRpcError(frame.id, -32001, 'owner MCP tools are unavailable outside a granted turn'));
    return;
  }
  const key = requestKey(frame.id);
  if (server.active.has(key) || server.revokedIds.has(key)) {
    sendToAgent(server, jsonRpcError(frame.id, -32600, 'duplicate owner MCP request id'));
    return;
  }
  const name = frame.params?.name;
  const args = frame.params?.arguments;
  if (typeof name !== 'string' || name.length === 0 || name.length > 128 ||
      !args || typeof args !== 'object' || Array.isArray(args)) {
    sendToAgent(server, jsonRpcError(frame.id, -32602, 'invalid owner MCP tool request'));
    return;
  }
  server.active.set(key, { id: frame.id, lease });
  if (!sendToServer(server, frame)) {
    server.active.delete(key);
    malformedPeer(server, 'owner MCP server is unavailable');
  }
}

async function handleHttpAgentFrame(server, frame) {
  const hasId = Object.hasOwn(frame, 'id');
  const key = hasId ? requestKey(frame.id) : null;
  const ordinary = ['initialize', 'ping', 'tools/list', 'notifications/initialized', 'notifications/cancelled'];
  let lease = null, controller = null, abort = null;
  if (frame.method === 'tools/call') {
    lease = server.lease;
    if (!lease || lease.controller.signal.aborted || !server.available) {
      sendToAgent(server, jsonRpcError(frame.id, -32001, 'owner MCP tools are unavailable outside a granted turn'));
      return;
    }
    const name = frame.params?.name;
    const args = frame.params?.arguments;
    if (typeof name !== 'string' || name.length === 0 || name.length > 128 ||
        !args || typeof args !== 'object' || Array.isArray(args)) {
      sendToAgent(server, jsonRpcError(frame.id, -32602, 'invalid owner MCP tool request'));
      return;
    }
    if (key === null) {
      sendToAgent(server, jsonRpcError(null, -32600, 'invalid owner MCP request id'));
      return;
    }
    controller = new AbortController();
    abort = () => controller.abort();
    lease.controller.signal.addEventListener('abort', abort, { once: true });
  } else if (!ordinary.includes(frame.method)) {
    sendToAgent(server, jsonRpcError(frame.id, -32601, 'unsupported owner MCP method'));
    return;
  }
  if (key !== null && server.inflight.has(key)) {
    lease?.controller.signal.removeEventListener('abort', abort);
    sendToAgent(server, jsonRpcError(frame.id, -32600, 'duplicate owner MCP request id'));
    return;
  }
  if (key !== null) server.inflight.add(key);
  if (controller !== null) server.active.set(key, { id: frame.id, lease, controller });
  try {
    const frames = await postHttpFrame(server, frame, controller?.signal ?? null);
    for (const responseFrame of frames) acceptServerFrame(server, responseFrame);
    if (hasId && !frames.some((responseFrame) =>
      Object.hasOwn(responseFrame, 'id') && !Object.hasOwn(responseFrame, 'method') &&
      requestKey(responseFrame.id) === key)) {
      sendToAgent(server, jsonRpcError(frame.id, -32603, 'owner MCP HTTP server returned no matching response'));
    }
  } catch (error) {
    if (key !== null && server.revokedIds.has(key)) {
      server.revokedIds.delete(key);
    } else if (server.peer && !server.peer.destroyed) {
      sendToAgent(server, jsonRpcError(frame.id ?? null, -32000,
        error?.code ?? 'owner MCP HTTP request failed'));
    }
  } finally {
    if (key !== null) {
      server.inflight.delete(key);
      server.active.delete(key);
    }
    if (abort !== null) lease?.controller.signal.removeEventListener('abort', abort);
  }
}

function handlePeer(server, socket) {
  if (!server.available || server.peer || server.listener.closing) {
    socket.destroy();
    return;
  }
  server.peer = socket;
  let buffer = '';
  let authenticated = false;
  const decoder = new StringDecoder('utf8');
  server.peerTimer = setTimeout(() => socket.destroy(), AUTH_TIMEOUT_MS);
  socket.on('error', () => {});
  socket.once('close', () => {
    clearTimeout(server.peerTimer);
    server.peerTimer = null;
    if (server.peer === socket) server.peer = null;
  });
  socket.on('data', (chunk) => {
    if (socket.destroyed) return;
    buffer += decoder.write(chunk);
    if (buffer.length > MAX_FRAME_BYTES) return malformedPeer(server, 'owner MCP client buffer exceeded its bound');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!authenticated) {
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          return socket.destroy();
        }
        if (!frame || typeof frame !== 'object' || Array.isArray(frame) ||
            Object.keys(frame).join() !== 'token' || typeof frame.token !== 'string') {
          return socket.destroy();
        }
        const supplied = Buffer.from(frame.token);
        const expected = Buffer.from(server.token);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return socket.destroy();
        authenticated = true;
        clearTimeout(server.peerTimer);
        server.peerTimer = null;
        continue;
      }
      handleAgentLine(server, line);
    }
  });
}

async function listen(server) {
  // The broker root is freshly created and owner-private, so a pre-existing
  // entry at the socket path can only be foreign: never bind over or replace it.
  if (await lstatOrNull(server.socketPath) !== null) {
    fail('OWNER_MCP_SOCKET_PATH_OCCUPIED',
      'owner MCP will not replace an existing socket path that it cannot prove it created');
  }
  server.listener = net.createServer((socket) => handlePeer(server, socket));
  server.listener.closing = false;
  await new Promise((resolve, reject) => {
    server.listener.once('error', reject);
    server.listener.listen(server.socketPath, () => {
      server.listener.removeListener('error', reject);
      server.listener.on('error', () => {});
      resolve();
    });
  });
  await fsp.chmod(server.socketPath, 0o600);
  const bound = await fsp.lstat(server.socketPath);
  const uid = ownerMcpUserId();
  if (!bound.isSocket() || (uid !== null && bound.uid !== uid)) {
    await closeListener(server);
    fail('OWNER_MCP_SOCKET_PATH_UNSAFE', 'owner MCP could not prove ownership of its bound socket');
  }
  server.socketIdentity = Object.freeze({ dev: bound.dev, ino: bound.ino, uid: bound.uid });
  server.listener.once('close', () => { server.listener.closing = true; });
}

function configFor(server) {
  return Object.freeze({
    name: server.name,
    command: OWNER_MCP_CLIENT_IN_NS,
    args: Object.freeze([]),
    env: Object.freeze([
      Object.freeze({ name: OWNER_MCP_SOCKET_ENV, value: server.socketInNs }),
      Object.freeze({ name: OWNER_MCP_TOKEN_ENV, value: server.token }),
    ]),
  });
}

// The host launcher has no /opt mounts. Reuse the same staged, private client
// and broker socket with the Desktop-owned Node supplied by that launcher.
function hostConfigFor(server, node, stagedClient) {
  return Object.freeze({
    name: server.name,
    command: node,
    args: Object.freeze([stagedClient]),
    env: Object.freeze([
      Object.freeze({ name: OWNER_MCP_SOCKET_ENV, value: server.socketPath }),
      Object.freeze({ name: OWNER_MCP_TOKEN_ENV, value: server.token }),
    ]),
  });
}

function mountsFor(servers, stagedClient) {
  return [
    '--dir', CLIENT_NS,
    '--ro-bind', stagedClient, OWNER_MCP_CLIENT_IN_NS,
    ...servers.flatMap((server) => [
      '--dir', path.posix.dirname(server.socketInNs),
      '--ro-bind', server.socketPath, server.socketInNs,
    ]),
  ];
}

export async function createOwnerMcpBroker({
  route = 'codex-acp',
  servers,
  targetMode = 'read-only',
  target = null,
  configRevision = null,
  bwrap = null,
  rootDir = os.tmpdir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!SUPPORTED_MCP_ROUTES.includes(route)) {
    fail('OWNER_MCP_ROUTE_UNQUALIFIED', 'owner MCP route is not supported');
  }
  if (!SUPPORTED_MCP_TARGET_MODES.includes(targetMode)) {
    fail('OWNER_MCP_TARGET_UNQUALIFIED', 'owner MCP target mode is not supported');
  }
  if (!Array.isArray(servers) || servers.length === 0 || servers.length > 32) {
    fail('OWNER_MCP_CONFIG_INVALID', 'owner MCP route needs between one and 32 servers');
  }
  if (targetMode !== 'read-only' && servers.some((server) => server.transport === 'stdio')) {
    fail('OWNER_MCP_TARGET_UNQUALIFIED', 'stdio owner MCP write target modes remain held');
  }
  if (configRevision !== null && (typeof configRevision !== 'string' || !HASH.test(configRevision))) {
    fail('OWNER_MCP_CONFIG_INVALID', 'owner MCP configuration revision must be a sha256');
  }
  const ids = new Set(), names = new Set();
  let hasStdio = false, hasHttp = false;
  for (const server of servers) {
    validateServer(server, targetMode, route);
    if (server.transport === 'stdio') hasStdio = true;
    if (server.transport === 'http') hasHttp = true;
    if (ids.has(server.id)) fail('OWNER_MCP_CONFIG_DUPLICATE_ID', 'owner MCP server ids are not unique');
    if (names.has(server.name) || server.name === 'codex-project-tools') {
      fail('OWNER_MCP_CONFIG_DUPLICATE_NAME', 'owner MCP server names collide');
    }
    ids.add(server.id);
    names.add(server.name);
  }
  if (hasHttp && typeof fetchImpl !== 'function') {
    fail('OWNER_MCP_FETCH_UNAVAILABLE', 'host HTTP fetch is unavailable');
  }
  try {
    if (hasStdio) {
      bwrap ??= await resolveSystemExecutable('bwrap', { env });
      const resolvedBwrap = await fsp.realpath(bwrap);
      if (resolvedBwrap !== bwrap) fail('OWNER_MCP_BWRAP_UNSAFE', 'Bubblewrap path traverses a symbolic link');
      if (!await isTrustedSystemBubblewrap(bwrap)) fail('OWNER_MCP_BWRAP_UNSAFE', 'Bubblewrap is not a trusted system executable');
      const bwrapInfo = await fsp.stat(bwrap);
      if (!bwrapInfo.isFile() || (bwrapInfo.mode & 0o111) === 0) {
        fail('OWNER_MCP_BWRAP_UNAVAILABLE', 'Bubblewrap is not an executable file');
      }
    }
    const socketRoot = await prepareOwnerMcpSocketRoot({ rootDir, env, serverCount: servers.length });
    const root = await fsp.mkdtemp(path.join(socketRoot.base, OWNER_MCP_SOCKET_ROOT_PREFIX));
    await fsp.chmod(root, 0o700);
    await verifyOwnerMcpSocketRoot(root);
    const clientSource = fileURLToPath(new URL('./host-owner-mcp-client.mjs', import.meta.url));
    const stagedClient = path.join(root, 'client');
    const started = [];
    let stagedExecutableBytes = 0;
    let lease = null;
    let closing = null;
    let revokedIds = 0;

    try {
      const client = await canonicalRegularFile(clientSource, { maxBytes: MAX_CLIENT_BYTES });
      await fsp.writeFile(stagedClient, client.bytes, { mode: 0o500, flag: 'wx' });
      await fsp.chmod(stagedClient, 0o500);
      for (const [index, serverRecord] of servers.entries()) {
        const serverRoot = path.join(root, `server-${index}`);
        await fsp.mkdir(serverRoot, { mode: 0o700 });
        let server;
        if (serverRecord.transport === 'stdio') {
          const stagedExecutable = path.join(serverRoot, 'executable');
          const source = await canonicalRegularFile(serverRecord.executable.path,
            { executable: true, maxBytes: MAX_EXECUTABLE_BYTES });
          if (source.sha256 !== serverRecord.executable.sha256) {
            fail('OWNER_MCP_EXECUTABLE_DIGEST_MISMATCH',
              `owner MCP executable digest differs for server ${serverRecord.id}`);
          }
          stagedExecutableBytes += source.bytes.length;
          if (stagedExecutableBytes > MAX_TOTAL_EXECUTABLE_BYTES) {
            fail('OWNER_MCP_EXECUTABLE_BUDGET_EXCEEDED',
              'owner MCP executable staging exceeds its bounded aggregate');
          }
          await fsp.writeFile(stagedExecutable, source.bytes, { mode: 0o500, flag: 'wx' });
          await fsp.chmod(stagedExecutable, 0o500);

          let mountSource;
          if (target === null) {
            mountSource = path.join(serverRoot, 'empty-workspace');
            await fsp.mkdir(mountSource, { mode: 0o700 });
          } else {
            mountSource = await canonicalDirectory(target);
          }

          server = startServer({
            bwrap,
            stagedExecutable,
            mountSource,
            mountTarget: TARGET_CWD_NS,
            cwd: TARGET_CWD_NS,
            serverRecord,
          });
          // Keep the process handle even if its spawn or identity check fails.
          started.push(server);
          await new Promise((resolve, reject) => {
            server.child.once('spawn', resolve);
            server.child.once('error', reject);
          });
          const identity = processIdentity(server.pid);
          if (!identity || identity.processGroupId !== server.pid) {
            await terminateServer(server);
            fail('OWNER_MCP_PROCESS_IDENTITY_UNAVAILABLE', 'owner MCP server did not retain a process-group identity');
          }
          server.processGroupId = identity.processGroupId;
          server.startTicks = identity.startTicks;
        } else {
          server = startHttpServer({ serverRecord, env, fetchImpl });
          started.push(server);
        }
        server.socketPath = path.join(serverRoot, 'socket');
        const socketBytes = Buffer.byteLength(server.socketPath);
        if (socketBytes > OWNER_MCP_SOCKET_PATH_BUDGET_BYTES) {
          await terminateServer(server);
          const error = new OwnerMcpBrokerError('OWNER_MCP_SOCKET_PATH_TOO_LONG',
            `owner MCP socket path "${server.socketPath}" is ${socketBytes} UTF-8 bytes, over the ` +
            `${OWNER_MCP_SOCKET_PATH_BUDGET_BYTES}-byte owner MCP budget (Linux sun_path holds ` +
            `${OWNER_MCP_SUN_PATH_BYTES} bytes including the terminating NUL, and owner MCP reserves a ` +
            `${OWNER_MCP_SOCKET_PATH_MARGIN_BYTES}-byte margin), for socket root "${socketRoot.base}" ` +
            `(from ${socketRoot.source}). Set TMPDIR to a shorter directory, or set XDG_RUNTIME_DIR to a ` +
            'short private (mode 0700) directory owned by the current user, such as /run/user/<uid>.');
          error.socketPathBytes = socketBytes;
          error.socketPathBudgetBytes = OWNER_MCP_SOCKET_PATH_BUDGET_BYTES;
          error.socketPathRoot = socketRoot.base;
          throw error;
        }
        server.socketInNs = `${CLIENT_NS}/${server.id}/socket`;
        server.config = configFor(server);
        await listen(server);
      }

      const configs = Object.freeze(started.map((server) => server.config));
      const mounts = Object.freeze(mountsFor(started, stagedClient));
      const metadata = Object.freeze(started.map((server) => Object.freeze({
        id: server.id,
        name: server.name,
        transport: server.transport,
        executableSha256: server.executableSha256 ?? null,
        socketInNs: server.socketInNs,
      })));

      async function revoke({ terminate = false } = {}) {
        const active = started.reduce((count, server) => count + server.active.size, 0);
        const mustTerminate = terminate === true || active > 0;
        const previous = lease;
        lease = null;
        previous?.controller.abort();
        for (const server of started) {
          server.lease = null;
          for (const { id, lease: requestLease, controller } of server.active.values()) {
            const key = requestKey(id);
            controller?.abort();
            if (server.revokedIds.size >= MAX_REVOKED_IDS) {
              void terminateServer(server);
              break;
            }
            server.revokedIds.add(key);
            revokedIds += 1;
            sendToAgent(server, jsonRpcError(id, -32001, 'owner MCP tool call was revoked'));
            if (server.transport === 'stdio') {
              sendToServer(server, {
                jsonrpc: '2.0',
                method: 'notifications/cancelled',
                params: { requestId: id, reason: requestLease.controller.signal.aborted ? 'turn revoked' : 'turn ended' },
              });
            }
          }
          server.active.clear();
        }
        let terminated = false;
        if (mustTerminate) {
          await new Promise((resolve) => setImmediate(resolve));
          const results = await Promise.all(started.map(terminateServer));
          if (!results.every(Boolean)) {
            fail('OWNER_MCP_CLEANUP_UNCONFIRMED', 'owner MCP cancellation cleanup is unconfirmed');
          }
          terminated = true;
        }
        return Object.freeze({ revoked: previous !== null, active, terminated });
      }

      async function close() {
        if (closing) return closing;
        closing = (async () => {
          await revoke({ terminate: true });
          await Promise.all(started.map(closeListener));
          const terminated = await Promise.all(started.map(terminateServer));
          await Promise.all(started.map(async (server) => {
            const peer = server.peer;
            if (!peer) return;
            await new Promise((resolve) => {
              peer.once('close', resolve);
              peer.destroy();
            });
          }));
          for (const server of started) {
            if (server.transport !== 'stdio') continue;
            server.stdoutBuffer += server.stdoutDecoder.end();
            if (server.stdoutBuffer.length) handleServerLine(server, server.stdoutBuffer);
          }
          const socketRemoved = (await Promise.all(started.map(async (server) => {
            const identity = server.socketIdentity;
            if (identity === null) return true;
            const current = await lstatOrNull(server.socketPath);
            if (current === null) return true;
            // Remove only the exact socket inode this broker bound. Node's
            // listener close normally unlinks the bound path; this keeps the
            // same ownership proof for any path that outlives the listener.
            if (!current.isSocket() || current.dev !== identity.dev || current.ino !== identity.ino) return false;
            try { await fsp.unlink(server.socketPath); return true; }
            catch (error) { return error?.code === 'ENOENT'; }
          }))).every(Boolean);
          if (!terminated.every(Boolean) || !socketRemoved) {
            fail('OWNER_MCP_CLEANUP_UNCONFIRMED', 'owner MCP server or socket cleanup is unconfirmed');
          }
          await fsp.rm(root, { recursive: true, force: true });
          return Object.freeze({ closed: true, workers: 0, peers: started.filter((server) => server.peer).length,
            socketRemoved, servers: started.length, revokedIds });
        })().catch((error) => { closing = null; throw error; });
        return closing;
      }

      const capability = Object.freeze({
        version: OWNER_MCP_BROKER_VERSION,
        route,
        targetMode,
        configRevision,
        configs,
        mounts,
        socketRoot,
        servers: metadata,
        hostConfigs(node) {
          if (typeof node !== 'string' || !path.isAbsolute(node) || path.normalize(node) !== node ||
              /[\u0000-\u001f\u007f]/u.test(node)) {
            fail('OWNER_MCP_NODE_INVALID', 'owner MCP host client needs an absolute Node path');
          }
          return Object.freeze(started.map((server) => hostConfigFor(server, node, stagedClient)));
        },
        activate(sessionId) {
          if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) {
            fail('OWNER_MCP_SESSION_INVALID', 'owner MCP turn needs an exact session id');
          }
          if (lease) fail('OWNER_MCP_PROMPT_OVERLAP', 'owner MCP tools are already leased to another turn');
          if (!started.every((server) => server.available && server.exit === null)) {
            fail('OWNER_MCP_SERVER_UNAVAILABLE', 'owner MCP server is unavailable');
          }
          const requestLease = { sessionId, controller: new AbortController(), generation: randomBytes(8).toString('hex') };
          lease = requestLease;
          for (const server of started) server.lease = requestLease;
          return Object.freeze({ sessionId, servers: metadata.map((server) => server.name) });
        },
        revoke,
        close,
        snapshot() {
          return Object.freeze({
            version: OWNER_MCP_BROKER_VERSION,
            route,
            targetMode,
            configRevision,
            leased: lease !== null,
            closing: closing !== null,
            servers: started.map((server) => Object.freeze({
              id: server.id,
              name: server.name,
              transport: server.transport,
              pid: server.pid ?? null,
              executableSha256: server.executableSha256 ?? null,
              available: server.available,
              activeCalls: server.active.size,
              stderrBytes: server.stderrBytes,
            })),
          });
        },
      });
      return capability;
    } catch (error) {
      // A partially constructed broker must keep its actual handles until
      // every server has stopped. A rejected cleanup is not a clean startup.
      let pending = null, cleaned = false;
      const retryCleanup = () => {
        if (cleaned) return Promise.resolve(true);
        if (pending) return pending;
        pending = (async () => {
          const results = await Promise.allSettled(started.map(terminateServer));
          if (!results.every(result => result.status === 'fulfilled' && result.value === true)) return false;
          try { await fsp.rm(root, { recursive: true, force: true }); }
          catch { return false; }
          cleaned = true;
          return true;
        })().finally(() => { pending = null; });
        return pending;
      };
      if (!await retryCleanup()) {
        const held = new OwnerMcpBrokerError('OWNER_MCP_STARTUP_CLEANUP_UNCONFIRMED',
          'OWNER_MCP_STARTUP_CLEANUP_UNCONFIRMED');
        held.retryCleanup = retryCleanup;
        throw held;
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof OwnerMcpBrokerError) throw error;
    fail('OWNER_MCP_STARTUP_FAILED', 'owner MCP broker could not be started');
  }
}

export async function createOwnerMcpRouteFromConfig({
  document,
  configRevision,
  route = 'codex-acp',
  targetMode,
  target,
  bwrap,
  rootDir,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const servers = selectMcpServersForRoute(document, { route, targetMode });
  if (servers.length === 0) return null;
  return createOwnerMcpBroker({
    route,
    servers,
    targetMode,
    target,
    configRevision,
    ...(bwrap === undefined ? {} : { bwrap }),
    ...(rootDir === undefined ? {} : { rootDir }),
    ...(env === undefined ? {} : { env }),
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
}

function mergeOwnerAndProjectDocuments(owner, project) {
  if (project === null) return owner;
  if (owner === null) return project;
  const names = new Set(owner.servers.map((server) => server.name));
  const servers = [
    ...owner.servers,
    ...project.servers.filter((server) => !names.has(server.name)),
  ];
  return validateMcpServersDocument({
    schemaVersion: owner.schemaVersion,
    servers,
  });
}

export async function prepareOwnerMcpFromConfig({
  env = process.env,
  home = os.homedir(),
  childId = null,
  route = 'codex-acp',
  targetMode,
  target = null,
  bwrap,
  rootDir,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (childId === null) return null;
  const config = readMcpServersConfig({ env, home });
  if (!config.ok) {
    const error = new OwnerMcpBrokerError(config.error?.code ?? 'MCP_CONFIG_UNREADABLE',
      'owner MCP configuration is invalid');
    error.configPath = config.error?.path ?? '$';
    throw error;
  }
  const project = readProjectMcpServersConfig({ root: target });
  if (!project.ok) {
    const error = new OwnerMcpBrokerError(project.error?.code ?? 'MCP_CONFIG_UNREADABLE',
      'project MCP configuration is invalid');
    error.configPath = project.error?.path ?? '$';
    throw error;
  }
  const ownerDocument = config.status === 'valid' ? config.document : null;
  const projectDocument = project.status === 'valid' ? project.document : null;
  const document = mergeOwnerAndProjectDocuments(ownerDocument, projectDocument);
  if (document === null || document.servers.length === 0) return null;
  const revisions = [config.revision, project.revision].filter((value) => typeof value === 'string');
  const configRevision = revisions.length === 0 ? null : revisions.length === 1 ? revisions[0]
    : createHash('sha256').update(revisions.join('\0')).digest('hex');
  return createOwnerMcpRouteFromConfig({
    document,
    configRevision,
    route,
    targetMode,
    target,
    bwrap,
    rootDir,
    env,
    fetchImpl,
  });
}
