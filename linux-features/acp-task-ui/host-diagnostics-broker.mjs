// The host end of the diagnostics transport.
//
// The MCP project-tools server runs *inside* the sandbox. The diagnostics
// service and this broker run in the host. The sandbox never connects to the
// broker: the host process makes the call on the tool's behalf, and the socket
// is deliberately not mounted into the namespace. A frame is still treated as
// untrusted, because the host process relays what the sandbox asked for.
//
// This broker is the host's gate. It:
//
//   * accepts one connection per peer, up to a fixed number;
//   * requires a per-session token as the first frame, compared in constant time;
//   * re-authorizes every request against host state rather than trusting the
//     frame, because the sandbox cannot know the owner's current selection;
//   * bounds frame size, request count and total time, so a peer cannot hold the
//     host thread or exhaust memory;
//   * requires the host to report residual collector work after a request
//     settles, so a fast timeout cannot be mistaken for confirmed cleanup;
//   * closes the socket when the caller retires it, and refuses afterwards.
//
// The socket is created 0600 and stays host-side. The token is never mounted
// into the sandbox; the host process holds it and sends it once per call.

import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const DIAGNOSTICS_BROKER_LIMITS = Object.freeze({
  maxPeers: 4,
  maxRequestsPerPeer: 32,
  maxInFlight: 128,
  maxFrameBytes: 8 * 1024,
  maxReplyBytes: 128 * 1024,
  maxPendingReplyBytes: 256 * 1024,
  handshakeTimeoutMs: 5_000,
  // Includes host authorization and storage reads as well as the collector's
  // own deadline. Leave time to return its partial result on a busy host.
  requestTimeoutMs: 5_000,
});

const OPERATIONS = new Set(['host-resource-summary', 'process-inventory', 'lifecycle-timing',
  'diagnostic-events', 'network-health']);

function tokenMatches(expected, supplied) {
  if (typeof expected !== 'string' || typeof supplied !== 'string') return false;
  // Hash both sides so the comparison is over equal-length buffers; a length
  // difference must not short-circuit into a timing signal.
  const left = createHash('sha256').update(expected).digest();
  const right = createHash('sha256').update(supplied).digest();
  return timingSafeEqual(left, right);
}

function frameOf(value) {
  try { return JSON.stringify(value) + '\n'; } catch { return null; }
}

// For project-tools running in the same host process, the broker endpoint is
// an unforgeable function reference rather than a second pathname socket. The
// confined client still authenticates to its own per-session project-tools
// socket; neither a diagnostics socket nor a diagnostics token is mounted.
// The authority binding returned by the host is never supplied by the client.
// `pendingCollections` is host state: a settled collect() promise can precede
// the worker it started, so it is required before close() may report success.
export function createLocalHostDiagnosticsBroker({ authorize, collect, pendingCollections,
  limits = {} } = {}) {
  if (typeof authorize !== 'function' || typeof collect !== 'function' ||
      typeof pendingCollections !== 'function' || !limits || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new TypeError('invalid local diagnostics broker');
  }
  const bounds = { maxInFlight: limits.maxInFlight ?? DIAGNOSTICS_BROKER_LIMITS.maxInFlight,
    maxFrameBytes: limits.maxFrameBytes ?? DIAGNOSTICS_BROKER_LIMITS.maxFrameBytes,
    maxReplyBytes: limits.maxReplyBytes ?? DIAGNOSTICS_BROKER_LIMITS.maxReplyBytes,
    requestTimeoutMs: limits.requestTimeoutMs ?? DIAGNOSTICS_BROKER_LIMITS.requestTimeoutMs,
    shutdownTimeoutMs: limits.shutdownTimeoutMs ?? DIAGNOSTICS_BROKER_LIMITS.requestTimeoutMs };
  for (const [key, maximum] of Object.entries({ maxInFlight: DIAGNOSTICS_BROKER_LIMITS.maxInFlight,
    maxFrameBytes: DIAGNOSTICS_BROKER_LIMITS.maxFrameBytes, maxReplyBytes: DIAGNOSTICS_BROKER_LIMITS.maxReplyBytes,
    requestTimeoutMs: DIAGNOSTICS_BROKER_LIMITS.requestTimeoutMs, shutdownTimeoutMs: DIAGNOSTICS_BROKER_LIMITS.requestTimeoutMs })) {
    if (!Number.isSafeInteger(bounds[key]) || bounds[key] < 1 || bounds[key] > maximum) {
      throw new TypeError('invalid local diagnostics broker limits');
    }
  }
  const inFlight = new Set(), controllers = new Set();
  let closed = false;
  const refused = reason => ({ ok: false, reason });
  const denial = decision => typeof decision?.reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(decision.reason)
    ? decision.reason : 'not-authorized';
  async function request({ operation, filters, signal } = {}) {
    if (closed) return refused('broker-closed');
    if (!OPERATIONS.has(operation)) return refused('unknown-operation');
    if (signal != null && (typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function' ||
        typeof signal.removeEventListener !== 'function')) throw new TypeError('signal must be an AbortSignal');
    if (signal?.aborted) return refused('request-revoked');
    let captured;
    try {
      const input = JSON.stringify({ operation, filters });
      if (Buffer.byteLength(input) > bounds.maxFrameBytes) return refused('input-limit');
      captured = JSON.parse(input);
    } catch { return refused('invalid-input'); }
    if (inFlight.size >= bounds.maxInFlight) return refused('broker-busy');
    const controller = new AbortController();
    controllers.add(controller);
    const forwardAbort = () => controller.abort();
    signal?.addEventListener('abort', forwardAbort, { once: true });
    const work = (async () => {
      try {
        const first = await authorize({ operation, phase: 'request', signal: controller.signal });
        if (controller.signal.aborted || closed) return refused('request-revoked');
        if (first?.ok !== true || !first.binding || typeof first.binding !== 'object') return refused(denial(first));
        const result = await collect({ operation, filters: captured.filters, binding: first.binding, signal: controller.signal });
        if (controller.signal.aborted || closed) return refused('request-revoked');
        if (result == null) return refused('result-unavailable');
        let reply;
        try {
          const encoded = JSON.stringify({ ok: true, result });
          if (Buffer.byteLength(encoded) > bounds.maxReplyBytes) return refused('output-limit');
          reply = JSON.parse(encoded);
        } catch { return refused('result-unavailable'); }
        const final = await authorize({ operation, phase: 'response', binding: first.binding, signal: controller.signal });
        if (controller.signal.aborted || closed) return refused('request-revoked');
        return final === true ? reply : refused(denial(final));
      } catch (error) { return refused(denial(error) === 'not-authorized' ? 'collection-failed' : denial(error)); }
    })();
    inFlight.add(work);
    work.then(() => { inFlight.delete(work); controllers.delete(controller); },
      () => { inFlight.delete(work); controllers.delete(controller); });
    let timer, timedOut = false, onAbort;
    const stopped = new Promise(resolve => {
      onAbort = () => resolve(refused(timedOut ? 'request-timeout' : 'request-revoked'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    });
    timer = setTimeout(() => { timedOut = true; controller.abort(); }, bounds.requestTimeoutMs);
    if (signal?.aborted) forwardAbort();
    try {
      const result = await Promise.race([work, stopped]);
      return controller.signal.aborted ? refused(timedOut ? 'request-timeout' : 'request-revoked') : result;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', forwardAbort);
    }
  }
  async function close() {
    closed = true;
    for (const controller of controllers) controller.abort();
    if (inFlight.size) {
      let timer;
      await Promise.race([Promise.allSettled([...inFlight]),
        new Promise(resolve => { timer = setTimeout(resolve, bounds.shutdownTimeoutMs); })]);
      clearTimeout(timer);
    }
    let pending;
    try { pending = pendingCollections(); } catch { pending = null; }
    if (!Number.isSafeInteger(pending) || pending < 0) pending = null;
    if (inFlight.size || pending !== 0) return { closed: false, reason: 'cleanup-unconfirmed',
      inFlight: inFlight.size, pendingCollections: pending };
    return { closed: true, inFlight: 0, pendingCollections: 0 };
  }
  return Object.freeze({ request, close });
}

function sameSocket(info, expected) {
  return info?.isSocket() === true && info.dev === expected?.dev && info.ino === expected?.ino &&
    info.uid === expected?.uid && (info.mode & 0o7777) === (expected.mode & 0o7777);
}

function unlinkOwnedSocket(file, expected) {
  // The identity check and unlink are not atomic against a same-UID actor.
  // This cleanup is not a substitute for an OS-owned broker boundary.
  try {
    if (!sameSocket(fs.lstatSync(file), expected)) return false;
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    return false;
  }
}

// Node automatically unlinks its listen path on server.close(). Bind through
// an opened private directory, link the socket to its public name, then remove
// the bind name and directory. The retained descriptor points to that deleted
// directory, so Node's later automatic unlink cannot remove a replacement at
// the public name (or at a recreated private-directory name).
async function listenOwnedSocket(server, socketPath, stopPeers) {
  const parent = path.dirname(socketPath), name = path.basename(socketPath);
  if (path.resolve(socketPath) !== socketPath || name === '.' || name === '..' || name.includes('\0')) {
    throw new TypeError('socketPath must be canonical');
  }
  const parentFd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let bindFd = null, bindDir = null, inner = null, innerIdentity = null, publicIdentity = null;
  const publicPath = `/proc/self/fd/${parentFd}/${name}`;
  try {
    const parentInfo = fs.fstatSync(parentFd);
    if (!parentInfo.isDirectory() || parentInfo.uid !== process.getuid() || (parentInfo.mode & 0o077) !== 0 ||
        fs.realpathSync(parent) !== parent) throw Error('DIAGNOSTICS_SOCKET_DIRECTORY_UNSAFE');
    bindDir = fs.mkdtempSync(`/proc/self/fd/${parentFd}/.diagnostics-bind-`);
    bindFd = fs.openSync(bindDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    inner = `/proc/self/fd/${bindFd}/socket`;
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(inner, resolve); });
    const beforeMode = fs.lstatSync(inner);
    if (!beforeMode.isSocket() || beforeMode.uid !== process.getuid()) throw Error('DIAGNOSTICS_SOCKET_INVALID');
    fs.chmodSync(inner, 0o600);
    innerIdentity = fs.lstatSync(inner);
    if (!innerIdentity.isSocket() || innerIdentity.uid !== process.getuid() ||
        innerIdentity.dev !== beforeMode.dev || innerIdentity.ino !== beforeMode.ino) throw Error('DIAGNOSTICS_SOCKET_INVALID');
    fs.linkSync(inner, publicPath);
    const published = fs.lstatSync(publicPath);
    if (!sameSocket(published, innerIdentity)) throw Error('DIAGNOSTICS_SOCKET_CHANGED');
    publicIdentity = innerIdentity;
    if (!unlinkOwnedSocket(inner, innerIdentity)) throw Error('DIAGNOSTICS_SOCKET_CHANGED');
    fs.rmdirSync(bindDir);
    bindDir = null;
    return { parent, parentFd, parentInfo, bindFd, publicPath, publicIdentity };
  } catch (error) {
    stopPeers();
    if (publicIdentity) unlinkOwnedSocket(publicPath, publicIdentity);
    if (innerIdentity && inner) unlinkOwnedSocket(inner, innerIdentity);
    if (bindDir) { try { fs.rmdirSync(bindDir); } catch { /* Keep unowned or nonempty content. */ } }
    if (server.listening) await new Promise(resolve => server.close(resolve));
    if (bindFd !== null) fs.closeSync(bindFd);
    fs.closeSync(parentFd);
    throw error;
  }
}

// `authorize`, `collect` and `pendingCollections` are host-supplied and must
// not trust the frame: authorize receives the operation only, and resolves the
// owner grant itself.
export async function startHostDiagnosticsBroker({
  socketPath,
  token,
  authorize,
  collect,
  pendingCollections,
  limits = DIAGNOSTICS_BROKER_LIMITS,
} = {}) {
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/')) throw new TypeError('socketPath must be absolute');
  if (typeof token !== 'string' || token.length < 32) throw new TypeError('a per-session token is required');
  if (typeof authorize !== 'function' || typeof collect !== 'function' ||
      typeof pendingCollections !== 'function') {
    throw new TypeError('authorize, collect and pendingCollections are required');
  }
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) throw new TypeError('invalid diagnostics broker limits');
  limits = Object.freeze({ ...DIAGNOSTICS_BROKER_LIMITS, ...limits,
    shutdownTimeoutMs: limits.shutdownTimeoutMs ?? limits.requestTimeoutMs ?? DIAGNOSTICS_BROKER_LIMITS.requestTimeoutMs });
  for (const [key, maximum] of Object.entries({ ...DIAGNOSTICS_BROKER_LIMITS,
    shutdownTimeoutMs: DIAGNOSTICS_BROKER_LIMITS.requestTimeoutMs })) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > maximum) {
      throw new TypeError('invalid diagnostics broker limits');
    }
  }
  if (limits.maxReplyBytes < 256 || limits.maxPendingReplyBytes < limits.maxReplyBytes) {
    throw new TypeError('invalid diagnostics broker limits');
  }
  const maxInFlight = limits.maxInFlight;
  const peers = new Set();
  const inFlight = new Set();
  const controllers = new Set();
  const counters = { connections: 0, rejected: 0, requests: 0, denied: 0, errors: 0, timedOut: 0 };
  let closed = false;

  const server = net.createServer((socket) => {
    if (closed || peers.size >= limits.maxPeers) { counters.rejected += 1; socket.destroy(); return; }
    counters.connections += 1;
    peers.add(socket);
    // Frames on one peer run in order, so a reply cannot overtake its request.
    let peerChain = Promise.resolve();
    // One frame is accumulated in a fixed per-peer buffer. Concatenating the
    // partial frame again for every chunk copied the whole frame each time,
    // so a fragmented frame copied O(n^2) bytes. Copying each chunk once into
    // a preallocated buffer keeps the work linear in the bytes received, and
    // the allocation stays bounded by maxFrameBytes.
    const frameBuffer = Buffer.alloc(limits.maxFrameBytes);
    let frameLength = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let authenticated = false;
    let requests = 0;
    let activeRequest = false;
    const peerControllers = new Set();
    const handshake = setTimeout(() => socket.destroy(), limits.handshakeTimeoutMs);
    const reply = (value) => {
      if (socket.destroyed) return;
      let frame = frameOf(value);
      if (frame === null) frame = frameOf({ ok: false, reason: 'result-not-serializable' });
      else if (Buffer.byteLength(frame) > limits.maxReplyBytes) frame = frameOf({ ok: false, reason: 'output-limit' });
      const size = Buffer.byteLength(frame);
      if (size > limits.maxReplyBytes || socket.writableLength + size > limits.maxPendingReplyBytes) {
        counters.rejected += 1;
        socket.destroy();
        return;
      }
      socket.write(frame);
    };

    function acceptLine(line) {
        if (!line) return true;
        let frame;
        try { frame = JSON.parse(line); } catch { counters.rejected += 1; socket.destroy(); return false; }
        if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
          counters.rejected += 1; socket.destroy(); return false;
        }
        if (!authenticated) {
          clearTimeout(handshake);
          if (!tokenMatches(token, frame.token)) { counters.rejected += 1; socket.destroy(); return false; }
          authenticated = true;
          reply({ ok: true, ready: true });
          return true;
        }
        if (requests >= limits.maxRequestsPerPeer) { counters.rejected += 1; socket.destroy(); return false; }
        requests += 1;
        counters.requests += 1;
        if (inFlight.size >= maxInFlight) {
          counters.rejected += 1;
          // Refusals have no request ID either: preserve order with earlier
          // replies instead of sending a busy response ahead of them.
          peerChain = peerChain.then(() => {
            if (!closed) reply({ ok: false, reason: 'broker-busy' });
          }).catch(() => {});
          return true;
        }
        const operation = typeof frame.operation === 'string' ? frame.operation : null;
        // Host-side authorization. The frame's own claims are ignored.
        // Every request is bounded: an authorize or collect that never settles
        // would otherwise hold a peer slot for the life of the socket.
        // One request at a time per peer. Pipelined frames used to run
        // concurrently, which tripped the collector's own concurrency limit and
        // could deliver replies out of order on a socket with no request ids.
        let advance;
        const deadline = new Promise(resolve => { advance = resolve; });
        const run = async () => {
          if (closed || socket.destroyed) { advance(); return; }
          // The previous request may have timed out without its collector
          // settling. Keep it tracked and refuse, never overlap it on a peer.
          if (activeRequest) {
            counters.rejected += 1;
            reply({ ok: false, reason: 'broker-busy' });
            advance();
            return;
          }
          if (operation === null || !OPERATIONS.has(operation)) {
            counters.denied += 1;
            reply({ ok: false, reason: 'unknown-operation' });
            advance();
            return;
          }
          activeRequest = true;
          let settled = false;
          const replyOnce = (frameReply) => { if (!settled) { settled = true; reply(frameReply); } };
          const controller = new AbortController();
          controllers.add(controller);
          peerControllers.add(controller);
          const timer = setTimeout(() => {
            counters.timedOut += 1;
            replyOnce({ ok: false, reason: 'request-timeout' });
            controller.abort();
            advance();
          }, limits.requestTimeoutMs);
          timer.unref?.();
          const deny = decision => {
            counters.denied += 1;
            const reason = typeof decision?.reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(decision.reason)
              ? decision.reason : 'not-authorized';
            replyOnce({ ok: false, reason });
          };
          try {
            const decision = await authorize({ operation, signal: controller.signal, phase: 'request' });
            if (settled || closed || controller.signal.aborted || socket.destroyed) return;
            if (decision !== true) {
              deny(decision);
              return;
            }
            const result = await collect({ operation, filters: frame.filters, signal: controller.signal });
            if (settled || closed || controller.signal.aborted || socket.destroyed) return;
            const finalDecision = await authorize({ operation, signal: controller.signal, phase: 'response' });
            if (settled || closed || controller.signal.aborted || socket.destroyed) return;
            if (finalDecision !== true) { deny(finalDecision); return; }
            if (result != null) replyOnce({ ok: true, result });
            else replyOnce({ ok: false, reason: 'result-unavailable' });
          } catch (error) {
            counters.errors += 1;
            const reason = typeof error?.reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(error.reason)
              ? error.reason : 'collection-failed';
            replyOnce({ ok: false, reason });
          } finally {
            clearTimeout(timer);
            controllers.delete(controller);
            peerControllers.delete(controller);
            activeRequest = false;
            advance();
          }
        };
        // Schedule the work itself, not an already-started promise.
        const task = peerChain.then(run);
        inFlight.add(task);
        task.then(() => inFlight.delete(task), () => inFlight.delete(task));
        peerChain = Promise.race([task, deadline]).catch(() => {});
        return true;
    }

    socket.on('data', (chunk) => {
      if (closed) { socket.destroy(); return; }
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const end = newline < 0 ? chunk.length : newline;
        const part = chunk.subarray(start, end);
        if (frameLength + part.length > limits.maxFrameBytes) {
          counters.rejected += 1; socket.destroy(); return;
        }
        part.copy(frameBuffer, frameLength);
        frameLength += part.length;
        if (newline < 0) return;
        let line;
        try { line = decoder.decode(frameBuffer.subarray(0, frameLength)); }
        catch { counters.rejected += 1; socket.destroy(); return; }
        frameLength = 0;
        if (!acceptLine(line)) return;
        start = newline + 1;
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(handshake);
      for (const controller of peerControllers) controller.abort();
      peers.delete(socket);
    });
  });

  const socketOwner = await listenOwnedSocket(server, socketPath, () => {
    closed = true;
    for (const peer of peers) peer.destroy();
    peers.clear();
  });
  let stopPromise = null, socketRemoved = false, socketChanged = false, descriptorsClosed = false;
  const closeDescriptors = () => {
    if (descriptorsClosed) return;
    descriptorsClosed = true;
    fs.closeSync(socketOwner.bindFd);
    fs.closeSync(socketOwner.parentFd);
  };
  const removePublicSocket = () => {
    if (socketRemoved || socketChanged) return;
    try {
      const parent = fs.lstatSync(socketOwner.parent);
      if (!parent.isDirectory() || parent.isSymbolicLink() || parent.dev !== socketOwner.parentInfo.dev ||
          parent.ino !== socketOwner.parentInfo.ino || parent.uid !== socketOwner.parentInfo.uid ||
          (parent.mode & 0o077) !== 0 || fs.realpathSync(socketOwner.parent) !== socketOwner.parent) {
        socketChanged = true;
      } else if (unlinkOwnedSocket(socketOwner.publicPath, socketOwner.publicIdentity)) {
        socketRemoved = true;
      } else socketChanged = true;
    } catch { socketChanged = true; }
    closeDescriptors();
  };

  return Object.freeze({
    socketPath,
    limits,
    snapshot: () => ({ ...counters, peers: peers.size, closed }),
    async close() {
      if (stopPromise === null) {
        closed = true;
        for (const controller of controllers) controller.abort();
        for (const peer of peers) peer.destroy();
        peers.clear();
        stopPromise = new Promise((resolve) => server.close(resolve));
      }
      await stopPromise;
      // An uncooperative collector must not make shutdown wait forever, and it
      // must not be reported as finished while its promise is still running.
      let timeout;
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((resolve) => { timeout = setTimeout(resolve, limits.shutdownTimeoutMs ?? limits.requestTimeoutMs); }),
      ]);
      clearTimeout(timeout);
      removePublicSocket();
      let pending;
      try { pending = pendingCollections(); } catch { pending = null; }
      if (!Number.isSafeInteger(pending) || pending < 0) pending = null;
      if (socketChanged) return { closed: false, reason: 'socket-identity-changed', peers: 0,
        inFlight: inFlight.size, pendingCollections: pending };
      if (inFlight.size > 0 || pending !== 0) return { closed: false, reason: 'cleanup-unconfirmed',
        peers: 0, inFlight: inFlight.size, pendingCollections: pending };
      return { closed: true, peers: 0, inFlight: 0, pendingCollections: 0 };
    },
  });
}
