// Production peer authentication for the ACP task-assignment channel.
//
// The progress-only handlers (host-assignment-mcp.mjs) require an
// `authenticatePeer` that proves the *actual* peer through the host
// transport boundary. Model-supplied jobId/sessionId, a matching
// permission event, or a same-user socket path are not proof.
//
// This module spawns the compiled kernel verifier
// (agy-peercred/verify.c compiled to a pinned executable, or the test
// driver in tests) with the accepted AF_UNIX socket duplicated as child
// fd 3. The verifier checks the kernel `SO_PEERCRED` identity, start
// ticks, network namespace, executables, and pidfd lineage to the
// expected sandbox ancestor. Any spawn failure, timeout, nonzero exit,
// malformed output, or missing fd 3 is denial.
//
// The socket must be named `*/agy-connect.sock` (the verifier pins it).
// The descriptor handoff reads `socket._handle.fd` (Node's private
// field, used by the existing feasibility probe); there is no stable
// public API for this from Node, and a TCP-to-Unix forwarder changes
// `SO_PEERCRED` to the forwarder's PID and cannot satisfy the gate.
// The returned lease checks the pinned socket and candidate synchronously.
// It re-runs the verifier asynchronously before publication and delivery, so
// a slow verifier cannot block the Desktop main event loop.
// No bytes are read from the socket by the verifier; the caller must
// keep the accepted socket closed to upstream traffic until the check
// passes.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const MAX_PENDING_VERIFIERS = 16;
let pendingVerifiers = 0;

function readProc(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u);
    const netNamespace = fs.readlinkSync(`/proc/${pid}/ns/net`);
    return { pid, parent: Number(fields[1]), startTicks: fields[19],
      executable: fs.readlinkSync(`/proc/${pid}/exe`), netNamespace };
  } catch { return null; }
}

function netInodeForNetNamespace(netNamespace) {
  const match = /^net:\[(\d+)\]$/u.exec(netNamespace ?? '');
  return match ? match[1] : null;
}

// Runs the verifier against one accepted socket. `candidate` carries the
// trusted launcher's expectations (never client-supplied):
//   { socketPath, peerPid, peerStartTicks, netInode, ancestorPid,
//     ancestorStartTicks, peerExe, ancestorExe }
// Returns true only when the verifier exits 0 with its JSON identity
// line and the caller re-confirms the candidate is still live.
function verifierArguments({ verifierPath, socket, candidate } = {}) {
  try {
    if (typeof verifierPath !== 'string' || !verifierPath.startsWith('/') ||
        !socket || !candidate) return null;
    const fd = socket._handle?.fd;
    if (!Number.isInteger(fd)) return null;
    if (typeof candidate.socketPath !== 'string' ||
        !candidate.socketPath.endsWith('/agy-connect.sock')) return null;
    if (!Number.isInteger(candidate.peerPid) || candidate.peerPid <= 0 ||
        !/^\d+$/u.test(String(candidate.peerStartTicks)) ||
        !/^\d+$/u.test(String(candidate.netInode)) ||
        !Number.isInteger(candidate.ancestorPid) || candidate.ancestorPid <= 0 ||
        candidate.peerPid === candidate.ancestorPid ||
        !/^\d+$/u.test(String(candidate.ancestorStartTicks)) ||
        typeof candidate.peerExe !== 'string' || !candidate.peerExe.startsWith('/') ||
        typeof candidate.ancestorExe !== 'string' || !candidate.ancestorExe.startsWith('/')) return null;
    return { fd, args: [
      candidate.socketPath, String(candidate.peerPid), String(candidate.peerStartTicks),
      String(candidate.netInode), String(candidate.ancestorPid),
      String(candidate.ancestorStartTicks), candidate.peerExe, candidate.ancestorExe,
    ] };
  } catch { return null; }
}

function verifiedOutput(stdout, candidate) {
  try {
    let line;
    try { line = JSON.parse(String(stdout).trim()); } catch { return false; }
    if (line.pid !== candidate.peerPid) return false;
    if (String(line.startTicks) !== String(candidate.peerStartTicks)) return false;
    if (line.netNamespace !== `net:[${candidate.netInode}]`) return false;
    const peerNow = readProc(candidate.peerPid);
    const ancestorNow = readProc(candidate.ancestorPid);
    if (!peerNow || !ancestorNow) return false;
    if (String(peerNow.startTicks) !== String(candidate.peerStartTicks) ||
        peerNow.executable !== candidate.peerExe) return false;
    if (String(ancestorNow.startTicks) !== String(candidate.ancestorStartTicks) ||
        ancestorNow.executable !== candidate.ancestorExe) return false;
    return true;
  } catch { return false; }
}

// Retained for direct verifier fixtures; production uses the async version.
export function verifyAssignmentPeerSync({ verifierPath, socket, candidate } = {}) {
  const input = verifierArguments({ verifierPath, socket, candidate });
  if (!input) return false;
  try {
    const result = spawnSync(verifierPath, input.args,
      { stdio: ['ignore', 'pipe', 'pipe', input.fd], timeout: 2000, maxBuffer: 4096 });
    return result.status === 0 && !result.error && verifiedOutput(result.stdout, candidate);
  } catch { return false; }
}

export async function verifyAssignmentPeer({ verifierPath, socket, candidate } = {}) {
  const input = verifierArguments({ verifierPath, socket, candidate });
  if (!input || pendingVerifiers >= MAX_PENDING_VERIFIERS) return false;
  pendingVerifiers++;
  return await new Promise(resolve => {
    let child, timer, settled = false, released = false, bytes = 0;
    const chunks = [];
    const finish = value => {
      if (settled) return;
      settled = true; clearTimeout(timer); resolve(value);
    };
    const release = () => { if (!released) { released = true; pendingVerifiers--; } };
    try {
      child = spawn(verifierPath, input.args, { stdio: ['ignore', 'pipe', 'pipe', input.fd] });
      child.stderr.resume();
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 4096) { child.kill('SIGKILL'); finish(false); }
        else chunks.push(chunk);
      });
      child.once('error', () => finish(false));
      child.once('close', code => { release(); finish(code === 0 && verifiedOutput(Buffer.concat(chunks), candidate)); });
      timer = setTimeout(() => { child.kill('SIGKILL'); finish(false); }, 2000);
      timer.unref?.();
    } catch {
      if (child) child.kill('SIGKILL'); else release();
      finish(false);
    }
  });
}

// Builds an `authenticatePeer(peerContext, call)` callback compatible
// with createAssignmentMcpHandlers. `peerContext` must be the host-owned
// `{ socket }` from the transport; anything else is unverified. On
// success the lease pins the exact socket and identity for synchronous checks
// and re-verifies asynchronously at sensitive boundaries. Main supplies the
// compiled verifier
// path (production `verify.c` build) and the per-job `candidate`
// expectations from the trusted launcher, not from the peer.
export function createPeerAuthenticator({ verifierPath, getCandidate } = {}) {
  if (typeof verifierPath !== 'string' || !verifierPath.startsWith('/') ||
      typeof getCandidate !== 'function') throw Error('invalid assignment peer authenticator');
  return async (peerContext, _call) => {
    const socket = peerContext?.socket ?? null;
    let candidate;
    try { candidate = getCandidate(); } catch { return null; }
    if (!socket || !candidate) return null;
    candidate = Object.freeze({ ...candidate });
    const handle = socket._handle, fd = handle?.fd;
    let socketIdentity;
    try { socketIdentity = fs.fstatSync(fd); } catch { return null; }
    if (!await verifyAssignmentPeer({ verifierPath, socket, candidate })) return null;
    let released = false;
    const check = () => {
      if (released || socket.destroyed === true || socket._handle !== handle || socket._handle?.fd !== fd)
        throw Error('assignment peer retired');
      let currentCandidate, currentSocket;
      try { currentCandidate = getCandidate(); currentSocket = fs.fstatSync(fd); }
      catch { throw Error('assignment peer retired'); }
      const fields = ['socketPath', 'peerPid', 'peerStartTicks', 'netInode', 'ancestorPid',
        'ancestorStartTicks', 'peerExe', 'ancestorExe'];
      if (!currentCandidate || currentSocket.dev !== socketIdentity.dev || currentSocket.ino !== socketIdentity.ino ||
          fields.some(field => String(currentCandidate[field]) !== String(candidate[field])))
        throw Error('assignment peer retired');
    };
    try { check(); } catch { return null; }
    const lease = {
      assertCurrent: check,
      async verifyCurrent() {
        check();
        if (!await verifyAssignmentPeer({ verifierPath, socket, candidate })) throw Error('assignment peer retired');
        check();
      },
      release() { released = true; },
    };
    return lease;
  };
}

// Convenience candidate from a spawned peer's live identity. The
// trusted launcher must still pin the ancestor (bwrap in production)
// and the exact executables; this helper only reads current /proc
// state and never invents it.
export function candidateFromLivePeer({ socketPath, peerPid, ancestorPid, peerExe, ancestorExe } = {}) {
  const peer = readProc(peerPid);
  const ancestor = readProc(ancestorPid);
  if (!peer || !ancestor) return null;
  if (peer.executable !== peerExe || ancestor.executable !== ancestorExe) return null;
  const netInode = netInodeForNetNamespace(peer.netNamespace);
  if (!netInode) return null;
  return { socketPath, peerPid, peerStartTicks: peer.startTicks, netInode,
    ancestorPid, ancestorStartTicks: ancestor.startTicks, peerExe, ancestorExe };
}
