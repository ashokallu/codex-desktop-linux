// Trusted-full-host assignment stack (OS-level trust, not isolation).
//
// The child runs as the desktop user, so the kernel verifier (sandbox
// ancestor) cannot apply and is not claimed. Identity is a host-owned
// 256-bit token delivered through the MCP config env. The token and the
// socket are session-scoped so the agent's MCP client (which exits when its
// socket closes) keeps working across follow-ups. Reporting authority is
// action-scoped to the current active prompt and is retired when that
// prompt settles or fails (ledger retired, active prompt cleared); the
// session socket is then refused for the old job but accepts a follow-up
// after a fresh attach. Closing the session removes the socket. The grant
// itself (trusted-full-host selection) is the OS-level trust; this
// module never claims sandbox isolation for this route.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createTaskListCoordinator } from './host-assignment-task-list-core.mjs';
import { registerHostAssignment } from './host-assignment-registration.mjs';

const { createAssignmentLane } = await import('./host-assignment-lane.mjs');
const { createAssignmentMcpHandlers } = await import('./host-assignment-mcp.mjs');
const { createAssignmentWitnessLedger } = await import('./host-assignment-witness.mjs');
const { startTrustedAssignmentMcpServer, bindAssignmentToJob, MAX_UNIX_SOCKET_PATH_BYTES } =
  await import('./host-assignment-launch.mjs');
const { attachMcpRegistration } = await import('./host-qwen-assignment.mjs');

function firstNonEmpty(...values) {
  for (const value of values) if (typeof value === 'string' && value.length > 0) return value;
  return null;
}

function privateDirectory(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() &&
      (stat.mode & 0o077) === 0;
  } catch { return false; }
}

function shortSocketDirectory(runtimeDir, socketName) {
  const candidates = runtimeDir === undefined
    ? [process.env.XDG_RUNTIME_DIR, `/run/user/${process.getuid()}`] : [runtimeDir];
  for (const runtime of candidates) {
    if (typeof runtime !== 'string' || !path.isAbsolute(runtime) || !privateDirectory(runtime)) continue;
    const dir = path.join(runtime, 'codex-acp-assignment');
    if (Buffer.byteLength(path.join(dir, socketName)) > MAX_UNIX_SOCKET_PATH_BYTES) continue;
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') continue; }
    if (privateDirectory(dir)) return dir;
  }
  return null;
}

function socketPathUnavailable() {
  process.emitWarning('ACP task list unavailable: no private Unix socket path fits the platform limit; use a shorter private XDG_RUNTIME_DIR',
    { code: 'ACP_ASSIGNMENT_SOCKET_PATH_UNAVAILABLE' });
  return null;
}

// Private state root for trusted assignment state, mirroring the ACP
// child-task root (never inside the app directory).
export function resolveAssignmentStateRoot(env = process.env, homedir = os.homedir) {
  const stateHome = firstNonEmpty(env.XDG_STATE_HOME);
  if (stateHome !== null) return path.isAbsolute(stateHome) ? path.join(stateHome, 'codex-desktop', 'acp-assignment') : null;
  const home = firstNonEmpty(env.HOME, typeof homedir === 'function' ? homedir() : null);
  if (home === null || !path.isAbsolute(home)) return null;
  return path.join(home, '.local', 'state', 'codex-desktop', 'acp-assignment');
}

// Starts the trusted assignment stack. Returns null when unavailable.
// `nodePath`/`clientPath` are resolved by the caller (packaged Node +
// staged client); `socketDir` is the private state root override for tests.
export async function startTrustedAssignment({
  featureDir, coreDir, childId: _childId, targetMode, binding, assertCurrent,
  socketDir, runtimeDir, nodePath, clientPath, workspaceRefresh = null,
} = {}) {
  if (targetMode !== 'read-only' && targetMode !== 'isolated-worktree' && targetMode !== 'current-branch')
    return null;
  if (typeof featureDir !== 'string' || !path.isAbsolute(featureDir)) return null;
  if (typeof coreDir !== 'string' || !path.isAbsolute(coreDir)) return null;
  if (!binding || typeof binding !== 'object' || typeof assertCurrent !== 'function') return null;
  const dir = typeof socketDir === 'string' && path.isAbsolute(socketDir)
    ? socketDir : resolveAssignmentStateRoot();
  if (dir === null) return null;
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || stat.uid !== process.getuid() ||
        (stat.mode & 0o077) !== 0 || !stat.isDirectory()) return null;
  } catch {
    try { fs.mkdirSync(dir, { mode: 0o700, recursive: true }); } catch { return null; }
  }
  const client = typeof clientPath === 'string' && path.isAbsolute(clientPath)
    ? clientPath : path.join(featureDir, 'host-assignment-mcp-client.mjs');
  try {
    const info = fs.lstatSync(client);
    if (!info.isFile() || info.isSymbolicLink()) return null;
  } catch { return null; }
  let resolvedNode = nodePath;
  try {
    const { resolveDesktopProjectToolsNode } = await import(pathToFileURL(path.join(coreDir, 'project-tools.mjs')).href);
    resolvedNode = resolveDesktopProjectToolsNode(coreDir).path;
  } catch { /* fall back to supplied nodePath */ }
  if (typeof resolvedNode !== 'string' || !path.isAbsolute(resolvedNode)) return null;
  try {
    const stat = fs.lstatSync(resolvedNode);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
  } catch { return null; }
  // Unix socket paths are short; keep the filename bounded even for normal
  // XDG state directories and give each live session its own endpoint.
  const socketName = `a-${randomBytes(12).toString('hex')}.sock`;
  let socketPath = path.join(dir, socketName);
  if (Buffer.byteLength(socketPath) > MAX_UNIX_SOCKET_PATH_BYTES) {
    const shortDir = shortSocketDirectory(runtimeDir, socketName);
    if (shortDir === null) return socketPathUnavailable();
    socketPath = path.join(shortDir, socketName);
  }
  if (Buffer.byteLength(socketPath) > MAX_UNIX_SOCKET_PATH_BYTES) return socketPathUnavailable();
  const coordinatorRoot = dir;
  const coordinator = createTaskListCoordinator({ root: coordinatorRoot, storeKind: 'assignment' });
  const { summary: assignmentSummary = '', ...laneBinding } = binding ?? {};
  const lane = createAssignmentLane({ coordinator, binding: laneBinding, assertCurrent });
  let initialized;
  try { initialized = await lane.initialize(assignmentSummary, () => assertCurrent()); }
  catch (error) { lane.retire(); throw error; }
  if (!initialized.ok) { lane.retire(); return null; }
  const token = randomBytes(32).toString('hex');
  let ledger = null;
  let attachedJob = null;
  let boundCore = null;
  let boundSessionId = null;
  let activePrompt = null;
  let retired = false;
  let server;
  const retireAssignment = () => {
    if (retired) return;
    retired = true;
    activePrompt = null;
    try { ledger?.retire(); } catch {}
    try { lane.retire(); } catch {}
    // Full session retirement ends the channel: peer sockets are destroyed.
    // Per-job settlement must not do this (see retireJobAuthority).
    try { server?.retirePeers?.(); } catch {}
  };
  // Retiring one job revokes its authority while keeping the session socket
  // available for a later prompt in that same session.
  const retireAttachedJob = () => {
    activePrompt = null;
    const previous = ledger;
    ledger = null;
    attachedJob = null;
    try { previous?.retire(); } catch {}
  };
  const handlers = createAssignmentMcpHandlers({ lane, workspaceRefresh,
    authenticatePeer: async context => {
      // This route runs with the owner's explicit full-host trust. The
      // accepted socket's token lease and the attached job are its authority;
      // unlike the confined Qwen route, it has no permission-event witness.
      const peer = context?.lease ?? null;
      const attached = ledger;
      const prompt = activePrompt;
      if (retired || !attached || !prompt || typeof peer?.assertCurrent !== 'function') return null;
      let released = false;
      const check = () => {
        if (released || retired || ledger !== attached || activePrompt !== prompt)
          throw Error('assignment turn retired');
        const observed = boundCore?.observe(prompt.jobId);
        if (observed?.sessionId !== prompt.sessionId || observed.phase !== 'TURN_ACTIVE' ||
            observed.stopIntent !== 'NONE') throw Error('assignment turn is not active');
        for (const callback of [() => peer.assertCurrent(), assertCurrent]) {
          const value = callback();
          if (value !== undefined && value !== true) {
            if (value && typeof value.then === 'function') Promise.resolve(value).catch(() => {});
            throw Error('assignment lifetime check must be synchronous');
          }
        }
        if (retired || ledger !== attached || activePrompt !== prompt) throw Error('assignment retired');
      };
      try { check(); } catch { return null; }
      return Object.freeze({ assertCurrent: check, release() { released = true; } });
    } });
  try {
    server = await startTrustedAssignmentMcpServer({ socketPath, handlers, token,
      retireJob: retireAssignment });
  } catch (error) {
    retireAssignment();
    throw error;
  }
  let bound;
  try {
    bound = bindAssignmentToJob({ server, ledger: {
      retire: retireAssignment,
    }, isJobReleased: () => false });
  } catch (error) {
    retireAssignment();
    try { await server.close(); } catch {}
    throw error;
  }
  const config = registerHostAssignment(Object.freeze({
    name: 'codex-assignment',
    command: resolvedNode,
    args: Object.freeze([client]),
    env: Object.freeze([
      Object.freeze({ name: 'ACP_ASSIGNMENT_MCP_SOCKET', value: socketPath }),
      Object.freeze({ name: 'ACP_ASSIGNMENT_MCP_TOKEN', value: token }),
    ]),
  }));
  function attachJob({ jobId, sessionId, core } = {}) {
    if (retired) throw Error('assignment retired');
    if (boundSessionId !== null && boundSessionId !== sessionId) throw Error('assignment session changed');
    if (core !== undefined) {
      if (!core || typeof core.observe !== 'function' || typeof core.prompt !== 'function' ||
          boundCore !== null && boundCore !== core) throw Error('invalid assignment prompt owner');
      if (boundCore === null) {
        boundCore = core;
        const prompt = core.prompt.bind(core);
        core.prompt = (promptJobId, ...args) => {
          if (retired || activePrompt !== null) throw Error('assignment turn unavailable');
          const observed = core.observe(promptJobId);
          if (observed?.sessionId !== boundSessionId || observed.phase !== 'BOUND')
            throw Error('assignment prompt identity changed');
          if (ledger) ledger.retire();
          ledger = null;
          attachedJob = null;
          attachJob({ jobId: promptJobId, sessionId: observed.sessionId });
          const current = Object.freeze({ jobId: promptJobId, sessionId: observed.sessionId });
          activePrompt = current;
          // Per-job authority is the active prompt plus the witness ledger.
          // The session socket stays open (the MCP client exits when its
          // socket closes), so settlement must not destroy peer sockets.
          const retireJobAuthority = () => {
            if (activePrompt === current) {
              activePrompt = null;
              ledger?.retire();
            }
          };
          try {
            return Promise.resolve(prompt(promptJobId, ...args)).finally(retireJobAuthority);
          } catch (error) {
            retireJobAuthority();
            throw error;
          }
        };
      }
    }
    if (ledger) {
      if (attachedJob.jobId !== jobId || attachedJob.sessionId !== sessionId)
        throw Error('assignment is already bound to another job');
      return ledger;
    }
    boundSessionId = sessionId;
    ledger = createAssignmentWitnessLedger({
      binding: { ...laneBinding, jobId, sessionId },
      assertJobCurrent(identity) {
        if (identity.jobId !== jobId || identity.sessionId !== sessionId) throw Error('job mismatch');
        assertCurrent();
      },
    });
    attachedJob = Object.freeze({ jobId, sessionId });
    return ledger;
  }
  return {
    mcpServers: [config],
    attachJob,
    get ledger() { return ledger; },
    get lane() { return lane; },
    get socketPath() { return socketPath; },
    get token() { return token; },
    close: () => bound.close(),
    retire: retireAttachedJob,
  };
}

// Shared per-adapter wiring for trusted-full-host launches. Adapters call
// this right after launch and before core construction: the host starts
// the token-gated server and returns the intercepting transport, or null
// (route unavailable) leaving the transport untouched. Confined launches
// are the verifier path (host-qwen-assignment.mjs) and must not use this.
export async function startAdapterTrustedAssignment({
  featureDir, coreDir, assignment, launched, childId, targetMode, assertCurrent,
  socketDir, nodePath, clientPath,
} = {}) {
  const binding = assignment?.binding ?? null;
  if (binding === null || launched == null || launched.confined === true ||
      typeof childId !== 'string' || launched.transport == null) return null;
  return startTrustedAssignment({ featureDir, coreDir, childId, targetMode,
    binding, assertCurrent, socketDir, nodePath, clientPath,
    workspaceRefresh: assignment.workspaceRefresh ?? null });
}

export function interceptAdapterTrustedAssignment(transport, started) {
  return started === null || started === undefined ? transport : attachMcpRegistration(transport, started.mcpServers);
}
