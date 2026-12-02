// Production assignment wiring for Qwen child sessions.
import fs from 'node:fs';
import path from 'node:path';
import { createTaskListCoordinator } from './host-assignment-task-list-core.mjs';

const { createAssignmentLane } = await import('./host-assignment-lane.mjs');
const { createAssignmentMcpHandlers } = await import('./host-assignment-mcp.mjs');
const { createAssignmentWitnessLedger } = await import('./host-assignment-witness.mjs');
const { createPeerAuthenticator } = await import('./host-assignment-peer.mjs');
const { startAssignmentMcpServer, bindAssignmentToJob } = await import('./host-assignment-launch.mjs');

function readProc(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u);
    const netNamespace = fs.readlinkSync(`/proc/${pid}/ns/net`);
    const exeStat = fs.statSync(`/proc/${pid}/exe`, { bigint: true });
    return { pid, parent: Number(fields[1]), startTicks: fields[19],
      executable: fs.readlinkSync(`/proc/${pid}/exe`),
      exeKey: `${exeStat.dev}:${exeStat.ino}`, netNamespace,
      args: fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) };
  } catch { return null; }
}

function descendants(rootPid) {
  const queue = [rootPid], seen = new Set(), result = [];
  while (queue.length) {
    const pid = queue.shift();
    if (seen.has(pid) || seen.size >= 128) return null;
    seen.add(pid);
    const entry = readProc(pid);
    if (entry) result.push(entry);
    let children = '';
    try { children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim(); } catch { continue; }
    if (children && !/^\d+(?:\s+\d+)*$/u.test(children)) return null;
    queue.push(...(children ? children.split(/\s+/u).map(Number) : []));
  }
  return result;
}

function exeKeyOf(file) {
  try { const stat = fs.statSync(file, { bigint: true }); return `${stat.dev}:${stat.ino}`; } catch { return null; }
}

// Discover trusted expectations from the live sandbox. Synchronous and
// fail-closed (null on any ambiguity).
export function discoverAssignmentCandidate({ transport, files, socketPath } = {}) {
  try {
    if (!transport || typeof transport.hasExactLiveIdentity !== 'function' ||
        !transport.hasExactLiveIdentity() || !transport.identity) return null;
    if (!files || !files.node || !files.socat || !files.bwrap) return null;
    const nodeKey = exeKeyOf(files.node);
    const socatKey = exeKeyOf(files.socat);
    const bwrapKey = exeKeyOf(files.bwrap);
    if (!nodeKey || !socatKey || !bwrapKey) return null;
    const members = descendants(transport.identity.pid);
    if (!members) return null;
    const qwen = members.filter(row => row.exeKey === nodeKey &&
      row.args.some(arg => arg.startsWith('/opt/qwen/')) && row.args.includes('--acp'));
    const relays = members.filter(row => row.exeKey === socatKey &&
      row.args.includes('STDIO') && row.args.includes('UNIX-CONNECT:/sandbox-assignment/agy-connect.sock'));
    if (relays.length !== 1) return null;
    const relay = relays[0];
    const qwenAncestor = qwen.find(row => {
      if (row.netNamespace !== relay.netNamespace) return false;
      let ancestor = relay;
      let matchedQwen = false;
      while (ancestor && ancestor.pid !== transport.identity.pid) {
        if (ancestor.pid === row.pid) matchedQwen = true;
        ancestor = members.find(row2 => row2.pid === ancestor.parent);
      }
      return matchedQwen && !!ancestor && ancestor.pid === transport.identity.pid;
    });
    if (!qwenAncestor) return null;
    if (!/^net:\[\d+\]$/u.test(relay.netNamespace)) return null;
    const ancestor = readProc(transport.identity.pid);
    if (!ancestor || ancestor.exeKey !== bwrapKey) return null;
    return { socketPath, peerPid: relay.pid, peerStartTicks: relay.startTicks,
      netInode: relay.netNamespace.slice(5, -1), ancestorPid: ancestor.pid,
      ancestorStartTicks: ancestor.startTicks, peerExe: relay.executable,
      ancestorExe: ancestor.executable };
  } catch { return null; }
}

export const ASSIGNMENT_MCP_SERVER = Object.freeze({
  name: 'codex-assignment',
  command: '/opt/qwen-socat',
  args: ['STDIO', 'UNIX-CONNECT:/sandbox-assignment/agy-connect.sock'],
  env: [],
});

// Agent-facing registration via the supported send-interception pattern
// (caller MCP is denied by the core; the private service is injected
// after that validation, as the project-tools transport does). Only
// session/new|load|resume frames are rewritten, and only to append the
// assignment entry after an empty/missing list. Any pre-existing
// caller-supplied entry is refused like the project transport refuses
// untrusted servers.
export function attachMcpRegistration(transport, mcpServers) {
  if (!transport || typeof transport.send !== 'function' ||
      !Array.isArray(mcpServers) || mcpServers.length === 0)
    throw Error('invalid assignment MCP registration');
  return new Proxy(transport, { get(target, property) {
    if (property === 'send') {
      return frame => {
        if (frame && ['session/new', 'session/load', 'session/resume'].includes(frame.method)) {
          const existing = frame.params?.mcpServers;
          if (existing !== undefined && (!Array.isArray(existing) || existing.length))
            throw Error('ACP_TOOLS_UNTRUSTED_MCP');
          frame = { ...frame, params: { ...frame.params, mcpServers: [...mcpServers] } };
        }
        return target.send(frame);
      };
    }
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }});
}

// Starts the assignment stack for one child session. Returns null when
// unavailable (trusted-host, missing verifier, unusable home/bindings).
// `discover` defaults to discoverAssignmentCandidate; tests inject a
// manual candidate for a real peer (the production walk needs a live
// bwrap/socat/Qwen tree and cannot be faked through /proc).
export async function startQwenAssignment({
  featureDir, childId: _childId, targetMode, usageHome, socketDir, files, transport,
  binding, assertCurrent, getVerifierPath, discover, resume = false, storageChildId,
  writableHostPaths = null, runRoot = null, workspaceHostPath = null,
} = {}) {
  if (targetMode !== 'read-only' && targetMode !== 'isolated-worktree' && targetMode !== 'current-branch')
    return null;
  if (_childId !== undefined && (typeof _childId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(_childId))) return null;
  if (typeof usageHome !== 'string' || !path.isAbsolute(usageHome)) return null;
  if (!binding || typeof binding !== 'object' || typeof assertCurrent !== 'function') return null;
  const storeChildId = storageChildId ?? _childId ?? binding.childId;
  if (typeof storeChildId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(storeChildId) || typeof resume !== 'boolean') return null;
  const verifierPath = typeof getVerifierPath === 'function'
    ? getVerifierPath() : path.join(featureDir, 'agy-peercred-verify');
  try {
    const stat = fs.statSync(verifierPath, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) return null;
  } catch { return null; }
  if (socketDir !== undefined && (typeof socketDir !== 'string' || !path.isAbsolute(socketDir))) return null;
  const socketPath = path.join(socketDir ?? usageHome, 'agy-connect.sock');
  try {
    const dirStat = fs.statSync(usageHome, { bigint: true });
    if (!dirStat.isDirectory()) return null;
  } catch { return null; }
  // The assignment store must be host-only: the guest sees /sandbox-home as
  // read-write and has write_file/edit, so a store under usageHome is
  // guest-writable. The root must be outside every writable sandbox bind
  // (actual mounted host paths from the adapter/runtime, not literal
  // /workspace guest path or guessed featureDir parents), even when TMPDIR
  // or a configured root lies under one of them. Candidate equality and
  // symlink-resolved paths are considered unsafe.
  const { homedir } = await import('node:os');
  // Resolve the nearest existing ancestor before appending the missing
  // suffix: realpathSync(candidate) fails when the candidate leaf does not
  // exist yet, and path.resolve does not resolve a symlink in an existing
  // ancestor, so a symlink alias to a writable bind would be missed.
  const resolveReal = (p) => {
    const abs = path.resolve(p);
    let cur = abs;
    const suffix = [];
    for (;;) {
      try {
        const real = fs.realpathSync(cur);
        return suffix.length ? path.join(real, ...suffix) : real;
      } catch (error) {
        // An inaccessible, looping or dangling symlink is not evidence that
        // the candidate is outside the sandbox. Only walk past missing paths.
        if (error?.code !== 'ENOENT') throw error;
        try {
          fs.lstatSync(cur);
          throw Error('assignment path cannot be resolved');
        } catch (probeError) {
          if (probeError?.code !== 'ENOENT') throw probeError;
        }
        const parent = path.dirname(cur);
        if (parent === cur) throw Error('assignment path cannot be resolved');
        suffix.unshift(path.basename(cur));
        cur = parent;
      }
    }
  };
  const isInsideOrEqual = (candidate, dir) => {
    if (!candidate || !dir) return false;
    const c = resolveReal(candidate);
    const d = resolveReal(dir);
    if (c === d) return true;
    const rel = path.relative(d, c);
    return rel !== '' && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
  };
  const isUnsafeRoot = (candidate) => {
    if (!candidate) return true;
    const explicit = Array.isArray(writableHostPaths) ? writableHostPaths : [];
    const actualBinds = [usageHome, runRoot, workspaceHostPath,
      // Fallback literal guest binds for direct/bwrap callers without host paths.
      '/sandbox-home', '/workspace'].filter(Boolean);
    const binds = [...explicit, ...actualBinds];
    // Dedupe after resolve to avoid double-checking.
    return binds.some(bind => {
      try { return isInsideOrEqual(candidate, bind); } catch { return true; }
    });
  };
  let hostAssignmentRoot = null;
  if (process.env.CODEX_QWEN_ASSIGNMENT_ROOT && path.isAbsolute(process.env.CODEX_QWEN_ASSIGNMENT_ROOT)) {
    const configured = path.join(process.env.CODEX_QWEN_ASSIGNMENT_ROOT, storeChildId);
    if (!isUnsafeRoot(configured)) hostAssignmentRoot = configured;
    else return null; // refuse unsafe configured root
  } else {
    const stateHome = process.env.XDG_STATE_HOME || path.join(process.env.HOME || homedir(), '.local', 'state');
    if (!path.isAbsolute(stateHome)) return null;
    hostAssignmentRoot = path.join(stateHome, 'codex-desktop', 'qwen-assignments', storeChildId);
    if (!hostAssignmentRoot || isUnsafeRoot(hostAssignmentRoot)) return null;
  }
  const coordinatorRoot = hostAssignmentRoot;
  try {
    if (resume && !fs.existsSync(coordinatorRoot)) {
      process.emitWarning('Qwen assignment tools unavailable: retained assignment state is missing.', { code: 'ACP_ASSIGNMENT_STATE_MISSING' });
      return null;
    }
    const parentPath = path.dirname(coordinatorRoot);
    fs.mkdirSync(parentPath, { mode: 0o700, recursive: true });
    const parent = fs.lstatSync(parentPath);
    if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() || (parent.mode & 0o077) !== 0)
      return null;
    fs.mkdirSync(coordinatorRoot, { mode: 0o700, recursive: true });
    const stat = fs.lstatSync(coordinatorRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
        (stat.mode & 0o077) !== 0 || isUnsafeRoot(coordinatorRoot)) return null;
  } catch { return null; }
  const coordinator = createTaskListCoordinator({ root: coordinatorRoot, storeKind: 'assignment' });
  const { summary: assignmentSummary = '', ...laneBinding } = binding ?? {};
  const lane = createAssignmentLane({ coordinator, binding: laneBinding, assertCurrent, scopeChildId: storeChildId });
  let initialized;
  try { initialized = await lane.initialize(assignmentSummary, () => assertCurrent(), { requireExisting: resume }); }
  catch (error) { lane.retire(); throw error; }
  if (!initialized.ok) {
    if (initialized.code === 'assignment_state_missing')
      process.emitWarning('Qwen assignment tools unavailable: retained assignment state is missing.', { code: 'ACP_ASSIGNMENT_STATE_MISSING' });
    lane.retire(); return null;
  }
  let ledger = null, attachedJob = null, boundSessionId = null;
  let jobGeneration = laneBinding.jobGeneration, hasAttachedJob = false, retired = false;
  const retireAssignment = () => {
    if (retired) return;
    retired = true;
    try { ledger?.retire(); } catch {}
    try { lane.retire(); } catch {}
  };
  const retireAttachedJob = () => {
    const previous = ledger;
    ledger = null;
    attachedJob = null;
    try { previous?.retire(); } catch {}
  };
  const authenticatePeer = createPeerAuthenticator({
    verifierPath,
    getCandidate() {
      return typeof discover === 'function'
        ? discover({ transport, files, socketPath })
        : discoverAssignmentCandidate({ transport, files, socketPath });
    },
  });
  const handlers = createAssignmentMcpHandlers({ lane,
    authenticatePeer: async (context, call) => {
      const peerLease = await authenticatePeer(context, call);
      if (!peerLease) return null;
      const witness = ledger ? ledger.consume(call.name, call.args, peerLease) : null;
      if (!witness) { peerLease.release(); return null; }
      const lease = { assertCurrent: () => witness.assertCurrent(), release() {
        try { witness.release(); } finally { peerLease.release(); }
      } };
      if (typeof witness.verifyCurrent === 'function') lease.verifyCurrent = () => witness.verifyCurrent();
      return Object.freeze(lease);
    } });
  let server, bound;
  try {
    server = await startAssignmentMcpServer({ socketPath, handlers,
      authenticatePeer: async (context) => authenticatePeer(context, null), retireJob: retireAssignment });
    bound = bindAssignmentToJob({ server, ledger: { retire: retireAssignment }, isJobReleased: () => false });
  } catch (error) {
    retireAssignment();
    try { await server?.close(); } catch {}
    throw error;
  }
  return {
    mcpServers: [ASSIGNMENT_MCP_SERVER],
    attachJob({ jobId, sessionId } = {}) {
      if (retired) throw Error('assignment retired');
      if (ledger && attachedJob.jobId === jobId && attachedJob.sessionId === sessionId) return ledger;
      if (boundSessionId !== null && boundSessionId !== sessionId) throw Error('assignment session changed');
      const generation = hasAttachedJob ? jobGeneration + 1 : jobGeneration;
      let nextLedger;
      nextLedger = createAssignmentWitnessLedger({
        binding: { ...laneBinding, jobGeneration: generation, jobId, sessionId },
        assertJobCurrent(identity) {
          if (ledger !== nextLedger || identity.jobId !== jobId || identity.sessionId !== sessionId)
            throw Error('job mismatch');
          assertCurrent();
        },
      });
      ledger?.retire();
      ledger = nextLedger;
      attachedJob = Object.freeze({ jobId, sessionId });
      boundSessionId = sessionId;
      hasAttachedJob = true;
      jobGeneration = generation;
      return ledger;
    },
    get ledger() { return ledger; },
    get lane() { return lane; },
    close: () => bound.close(),
    retire: retireAttachedJob,
  };
}
