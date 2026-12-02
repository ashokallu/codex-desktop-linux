// Host launcher for the ACP task-assignment MCP server.
//
// Runs the progress-only handlers over a host Unix socket bound to one
// exact job. The socket path must end in `/agy-connect.sock` (the kernel
// verifier pins it) and live in a mode-0700 directory; file mode alone
// is not credential proof (same-UID outsiders are rejected by the
// verifier, not by the path).
//
// Security properties, by construction:
// - Only `task_assignment_read` / `task_assignment_report` exist. No
//   shell, filesystem-write, sibling-task, or parent-mutation surface.
// - Each accepted socket is authenticated with `authenticatePeer`
//   (see host-assignment-peer.mjs) before any `tools/call` is served.
//   Unauthenticated sockets are destroyed without a response.
// - The witness ledger (created by the caller) correlates each MCP call
//   to one permission event and one transport request, and `retire()`
//   revokes all pending calls when the job retires.
// - `close()` (called by Main after `core.release(jobId)`) retires the
//   ledger, destroys peers, and unlinks the socket. A call admitted
//   before retirement returns its actual outcome (possibly `unknown`),
//   never a fabricated `not_applied`.
//
// Seam for Main (one hook point): after `core.release(jobId)` (or
// `session/close` / shutdown), call `transport.close()`. Before that,
// `retireJob()` may be called on permission-denial or cancel paths to
// revoke witnesses while the server still cleans up. No change to
// scripts/acp/core.mjs is required; `assertJobActive` should read
// `core.observe(jobId).released === false` (or Main's own flag).
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';

const MAX_FRAME_BYTES = 128 * 1024;
export const MAX_UNIX_SOCKET_PATH_BYTES = 107;

export function validateAssignmentSocketPath(socketPath) {
  if (typeof socketPath !== 'string' || socketPath.includes('\0') || !path.isAbsolute(socketPath) ||
      path.normalize(socketPath) !== socketPath)
    throw Error('invalid assignment socket path');
  if (Buffer.byteLength(socketPath, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES)
    throw Error('assignment socket path exceeds the Unix socket limit; use a shorter private runtime directory');
}

function checkDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o077) !== 0 || !stat.isDirectory()) throw Error('invalid assignment socket directory');
}

export function startAssignmentMcpServer({ socketPath, handlers, authenticatePeer, retireJob } = {}) {
  if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath) ||
      path.normalize(socketPath) !== socketPath ||
      !socketPath.endsWith('/agy-connect.sock'))
    throw Error('invalid assignment socket path');
  if (!handlers || typeof handlers.listTools !== 'function' ||
      typeof handlers.callTool !== 'function' ||
      typeof authenticatePeer !== 'function')
    throw Error('invalid assignment server dependencies');
  if (retireJob !== undefined && typeof retireJob !== 'function')
    throw Error('invalid assignment server dependencies');
  return createMcpServerCore({ socketPath, handlers,
    resolvePeer: socket => authenticatePeer({ socket }, null), retireJob });
}

// Shared Unix-socket MCP serve loop. `resolvePeer(socket)` must return an
// authenticated lease ({ assertCurrent, release? }) or null/throw to
// destroy the connection without a response. The lease is rechecked
// synchronously before serving and remains live per call.
export function createMcpServerCore({ socketPath, handlers, resolvePeer, retireJob } = {}) {
  validateAssignmentSocketPath(socketPath);
  if (!handlers || typeof handlers.listTools !== 'function' ||
      typeof handlers.callTool !== 'function' ||
      typeof resolvePeer !== 'function')
    throw Error('invalid assignment server dependencies');
  if (retireJob !== undefined && typeof retireJob !== 'function')
    throw Error('invalid assignment server dependencies');
  const dir = path.dirname(socketPath);
  checkDirectory(dir);

  const peers = new Set();
  let closed = false;
  const server = net.createServer(socket => {
    if (closed) { socket.destroy(); return; }
    peers.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => peers.delete(socket));
    socket.pause();
    void (async () => {
      let lease = null;
      try {
        lease = await resolvePeer(socket);
        const current = lease?.assertCurrent;
        if (!lease || typeof current !== 'function') { socket.destroy(); return; }
        current(); // recheck synchronously before serving anything
        // Bytes already read past a handshake (e.g. a pipelined frame
        // after the token line) must reach the frame reader.
        if (Buffer.isBuffer(lease.rest) && lease.rest.length > 0)
          socket.unshift(lease.rest);
        else if (typeof lease.rest === 'string' && lease.rest.length > 0)
          socket.unshift(Buffer.from(lease.rest, 'utf8'));
      } catch { socket.destroy(); return; }
      // Bound the unfinished frame before readline can retain it indefinitely.
      let frameBytes = 0;
      socket.on('data', chunk => {
        for (const byte of chunk) {
          if (byte === 0x0a) frameBytes = 0;
          else if (++frameBytes > MAX_FRAME_BYTES) { socket.destroy(); return; }
        }
      });
      const lines = readline.createInterface({ input: socket, crlfDelay: Infinity });
      lines.on('line', line => {
        if (socket.destroyed) return;
        if (Buffer.byteLength(line) > MAX_FRAME_BYTES) { socket.destroy(); return; }
        let frame;
        try { frame = JSON.parse(line); } catch { socket.destroy(); return; }
        if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
          socket.destroy();
          return;
        }
        if (frame.id === undefined || frame.id === null) return;
        Promise.resolve().then(() => {
          if (frame.method === 'initialize') return { protocolVersion: frame.params.protocolVersion,
            capabilities: { tools: {} }, serverInfo: { name: 'codex-assignment', version: '1' } };
          if (frame.method === 'tools/list') return handlers.listTools();
          if (frame.method === 'tools/call') return handlers.callTool(
            frame.params.name, frame.params.arguments, { socket, lease });
          throw Error('unsupported');
        }).then(result => {
          if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }) + '\n');
        }, () => {
          if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id,
            error: { code: -32601, message: 'unsupported' } }) + '\n');
        });
      });
      socket.resume();
    })().catch(() => socket.destroy());
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => {
      server.off('error', rejectListen);
      // The socket file inherits restrictive umask expectations; mode
      // alone is not proof, but the verifier still pins the exact path.
      resolveListen(Object.freeze({
        socketPath,
        // Destroy peer connections without closing the listener. For full
        // session retirement only: the agent MCP client exits when its
        // socket closes, so per-job settlement must keep peers alive and
        // revoke reporting via the active-prompt/ledger lease instead.
        retirePeers() {
          if (closed) return;
          for (const socket of [...peers]) socket.destroy();
          peers.clear();
        },
        close() {
          if (closed) return Promise.resolve();
          closed = true;
          try { retireJob?.(); } catch {}
          for (const socket of peers) socket.destroy();
          peers.clear();
          return new Promise(done => {
            // Node removes its own Unix socket on close. Never unlink here:
            // another server may have acquired the path after ours closed.
            server.close(done);
          });
        },
      }));
    });
  });
}

// Trusted-full-host channel: the child runs as the desktop user (OS-level
// trust, explicitly granted — NOT kernel isolation). Identity is a
// host-owned 256-bit token delivered via the MCP config env; the first
// line on the socket must present it. No PID/private-fd proof is claimed
// here. File mode is setup only; the token is the credential. The token
// line is read raw (not via readline) so a frame pipelined immediately
// after it is never lost to a discarded reader buffer.

function readFirstLine(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; cleanup(); reject(Error('token timeout')); } }, timeoutMs);
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      if (newline < 0 && buffer.length <= MAX_FRAME_BYTES) return;
      if (newline < 0 || newline > MAX_FRAME_BYTES) {
        settled = true;
        cleanup();
        reject(Error('token frame too large'));
        return;
      }
      settled = true;
      socket.pause();
      cleanup();
      resolve({ line: buffer.subarray(0, newline).toString('utf8'), rest: buffer.subarray(newline + 1) });
    };
    const onError = error => { if (!settled) { settled = true; cleanup(); reject(error); } };
    const onClose = () => { if (!settled) { settled = true; cleanup(); reject(Error('peer closed')); } };
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

export function startTrustedAssignmentMcpServer({ socketPath, handlers, token, retireJob } = {}) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/u.test(token))
    throw Error('invalid assignment token');
  let revoked = false;
  const expected = Buffer.from(token, 'utf8');
  const matches = candidate => {
    if (typeof candidate !== 'string' || !/^[a-f0-9]{64}$/u.test(candidate)) return false;
    const given = Buffer.from(candidate, 'utf8');
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  return createMcpServerCore({ socketPath, handlers, retireJob, resolvePeer: async socket => {
    if (socket.destroyed) throw Error('peer gone');
    // The serve core pauses the socket before authentication; a handshake
    // that reads data must resume it (kernel-verifier peers need no data).
    socket.resume();
    const { line, rest } = await readFirstLine(socket, 2000);
    let candidate = null;
    try { const parsed = JSON.parse(line); candidate = parsed?.token ?? null; } catch {}
    if (!matches(candidate)) throw Error('token mismatch');
    const holder = { released: false };
    return Object.freeze({
      rest,
      assertCurrent() {
        if (holder.released || revoked || socket.destroyed) throw Error('assignment peer retired');
      },
      release() { holder.released = true; },
    });
  } });
}

// Binds a started assignment server + witness ledger to a launched
// child job's lifecycle. The caller supplies `isJobReleased` (e.g.
// `() => core.observe(jobId).released`). `retire()` revokes witnesses
// without stopping the socket (permission-denial/cancel paths);
// `close()` (Main calls it after `core.release(jobId)`) retires the
// ledger, destroys peers, and unlinks the socket. Both are idempotent.
// A call admitted before retirement returns its actual outcome.
export function bindAssignmentToJob({ server, ledger, isJobReleased } = {}) {
  if (!server || typeof server.close !== 'function' || !ledger ||
      typeof ledger.retire !== 'function' || typeof isJobReleased !== 'function')
    throw Error('invalid assignment job binding');
  let closed = false, retired = false;
  return Object.freeze({
    isReleased: () => { try { return isJobReleased() === true; } catch { return true; } },
    retire() { if (!retired) { retired = true; try { ledger.retire(); } catch {} } },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      this.retire();
      return server.close();
    },
  });
}
