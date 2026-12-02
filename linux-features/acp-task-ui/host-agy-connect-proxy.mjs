// Host-side HTTPS CONNECT tunnel for the owner-triggered AGY sandbox. It
// listens on a private per-lease Unix socket that the in-sandbox supervisor
// relays TCP loopback traffic into, and it dials only exact record-declared
// authorities after the first TLS ClientHello names that same host.
//
// What this module proves and what it does not. `bridgeBindingVerified`: the
// socket path must not pre-exist, it lives in a mode-0700 bridge root, it is
// chmod'ed to 0600, and its dev/ino are re-checked before unlink.
// `connectSniConsistencyVerified`: the CONNECT authority is allowlisted and
// well formed, the single DNS SNI in the first ClientHello equals that host,
// and the upstream address is resolved and dialled by the host, never supplied
// by the child. `tunneledClientAttributed` is false by construction: every
// HTTP stack in the pinned 1.1.1 server rejects a Unix-socket proxy, so the
// supervisor's TCP-to-Unix relay is the peer `SO_PEERCRED` names, never
// `agy_acp_server.par`. The earlier `verifyPeerIdentity` and `childIdentity`
// inputs were built on the direct-dial premise and are retired; see
// agy-readonly-admission.md, 2026-09-17. The ClientHello parser is shared with
// the admitted Cursor route rather than duplicated.

import { chmod, lstat, realpath, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { lookup as dnsLookup } from "node:dns/promises";
import { connect, isIP } from "node:net";
import path from "node:path";
import { clientHelloSni } from "./host-connect-tls.mjs";

export const AGY_CONNECT_SOCKET_NAME = "agy-connect.sock";
export const AGY_CONNECT_CAPABILITIES = Object.freeze({
  bridgeBindingVerified: true,
  tunneledClientAttributed: false,
  connectSniConsistencyVerified: true,
});

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Optional bounded leases remain available to callers; a long-running session
// may instead retain its proxy until the owning runtime releases it. The
// per-tunnel byte bound must outlast a keep-alive connection that resends a
// growing context on every request.
const MAX_LIFETIME_MS = 24 * 60 * 60_000;
const MAX_TUNNEL_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_DENIED_LABELS = 32;
const MAX_CLIENT_HELLO_BYTES = 16 * 1024;
const CLIENT_HELLO_DEADLINE_MS = 5_000;

function unavailable() { throw new Error("AGY CONNECT route is unavailable"); }

export function validAgyAuthority(authority) {
  if (typeof authority !== "string" || authority.length > 253 ||
      authority !== authority.toLowerCase() || !authority.endsWith(":443")) return false;
  const host = authority.slice(0, -4);
  const labels = host.split(".");
  return host.length >= 4 && labels.length >= 2 && !host.endsWith(".") &&
    labels.every((label) => LABEL.test(label)) && isIP(host) === 0 &&
    host !== "localhost" && !host.endsWith(".local") && !host.endsWith(".internal");
}

function exactAuthorities(authorities) {
  if (!Array.isArray(authorities) || authorities.length < 1 || authorities.length > 16) unavailable();
  const validated = new Set();
  for (const authority of authorities) {
    if (!validAgyAuthority(authority) || validated.has(authority)) unavailable();
    validated.add(authority);
  }
  return validated;
}

function publicAddress(address) {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return a > 0 && a < 224 && a !== 10 && a !== 127 &&
      !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
      !(a === 192 && b === 168) && !(a === 100 && b >= 64 && b <= 127) &&
      !(a === 192 && b === 0 && c === 0) && !(a === 192 && b === 0 && c === 2) &&
      !(a === 198 && (b === 18 || b === 19)) && !(a === 198 && b === 51 && c === 100) &&
      !(a === 203 && b === 0 && c === 113);
  }
  if (isIP(address) === 6) {
    const ip = address.toLowerCase();
    return ip !== "::" && ip !== "::1" && !ip.startsWith("fe") &&
      !ip.startsWith("fc") && !ip.startsWith("fd") &&
      !ip.startsWith("::ffff:") && !ip.startsWith("2001:db8:");
  }
  return false;
}

// The Host header must name the CONNECT authority. RFC 7230 lets a client
// omit the port when it is the scheme default, and the pinned server's stacks
// differ here: requests/urllib3 send `host:443`, httplib2 (the CCPA discovery
// client behind loadCodeAssist and fetchAvailableModels) sends the bare host.
// Both name the same identity; anything else is denied.
function exactConnectHost(request, authority) {
  const host = request.headers.host;
  if (host !== authority && host !== authority.slice(0, -4)) return false;
  const raw = request.rawHeaders ?? [];
  let hostHeaders = 0;
  for (let index = 0; index < raw.length; index += 2) {
    if (raw[index]?.toLowerCase() === "host") hostHeaders += 1;
  }
  return hostHeaders === 1;
}

async function privateSocket(bridgeRoot, socketPath) {
  if (typeof bridgeRoot !== "string" || !path.isAbsolute(bridgeRoot) ||
      typeof socketPath !== "string" ||
      socketPath !== path.join(bridgeRoot, AGY_CONNECT_SOCKET_NAME)) unavailable();
  try {
    const [root, resolved] = await Promise.all([lstat(bridgeRoot), realpath(bridgeRoot)]);
    if (!root.isDirectory() || root.isSymbolicLink() || resolved !== bridgeRoot ||
        root.uid !== process.getuid() || (root.mode & 0o777) !== 0o700) unavailable();
  } catch { unavailable(); }
  try { await lstat(socketPath); unavailable(); }
  catch (error) { if (error?.code !== "ENOENT") unavailable(); }
}

export async function startAgyConnectProxy({ bridgeRoot, socketPath, authorities,
  resolveHost = dnsLookup, connectUpstream = connect, maxPeers = 64,
  maxTunnelBytes = MAX_TUNNEL_BYTES, lifetimeMs = MAX_LIFETIME_MS } = {}) {
  const allowed = exactAuthorities(authorities);
  if (typeof resolveHost !== "function" || typeof connectUpstream !== "function" ||
      !Number.isInteger(maxPeers) || maxPeers < 1 || maxPeers > 128 ||
      !Number.isInteger(maxTunnelBytes) || maxTunnelBytes < 1024 ||
      maxTunnelBytes > MAX_TUNNEL_BYTES || lifetimeMs !== null && (!Number.isInteger(lifetimeMs) ||
      lifetimeMs < 1000 || lifetimeMs > MAX_LIFETIME_MS)) unavailable();
  await privateSocket(bridgeRoot, socketPath);
  const peers = new Set();
  const acceptedByAuthority = Object.create(null);
  const deniedByAuthority = Object.create(null);
  const counts = { events: 0, accepted: 0, rejected: 0, upstreamErrors: 0, overflow: false, peerLimited: 0 };
  const bump = (value) => Math.min(Number.MAX_SAFE_INTEGER, value + 1);
  let closed = false;
  let socketIdentity = null;
  let timer = null;
  let closePromise = null;
  // Only concurrent peers are bounded. A lifetime event total (formerly 128,
  // refusals included) was spent by a long session's reconnects and then
  // refused every new tunnel. Denied labels are sanitized and bounded instead.
  const denied = (authority) => {
    counts.rejected = bump(counts.rejected);
    let key = authority || "<malformed>";
    if (key.length > 128 || !/^[<>a-z0-9.:-]+$/.test(key)) key = "<malformed>";
    if (!Object.hasOwn(deniedByAuthority, key) &&
        Object.keys(deniedByAuthority).filter((name) => name !== "other").length >= MAX_DENIED_LABELS) key = "other";
    deniedByAuthority[key] = bump(deniedByAuthority[key] ?? 0);
  };
  const server = createServer((_request, response) => {
    counts.events = bump(counts.events); denied("<non-connect>");
    response.writeHead(405, { Connection: "close" }); response.end();
  });
  server.maxHeadersCount = 40;
  server.on("connection", (peer) => {
    peer.on("error", () => peer.destroy());
    if (closed || peers.size >= maxPeers) {
      counts.overflow = true; counts.peerLimited = bump(counts.peerLimited); peer.destroy(); return;
    }
    peers.add(peer);
    peer.once("close", () => peers.delete(peer));
    peer.setTimeout(10_000, () => peer.destroy());
  });
  server.on("connect", (request, peer, head) => {
    counts.events = bump(counts.events);
    const authority = typeof request.url === "string" ? request.url : "";
    const reject = (status) => { denied(authority);
      if (!peer.destroyed) peer.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    if (closed) { reject("503 Service Unavailable"); return; }
    if (!validAgyAuthority(authority) || !allowed.has(authority) || !exactConnectHost(request, authority) ||
        head.length > MAX_CLIENT_HELLO_BYTES || request.rawHeaders.length > 80 ||
        request.rawHeaders.reduce((n, item) => n + Buffer.byteLength(item), 0) > 8192 ||
        request.headers["content-length"] !== undefined || request.headers["transfer-encoding"] !== undefined) {
      reject("403 Forbidden"); return;
    }
    const host = authority.slice(0, -4);
    // The provisional 200 grants no dial. TLS clients send their ClientHello
    // only after it, and a mismatched, malformed, or late ClientHello closes
    // the tunnel before any upstream socket exists.
    peer.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    let buffered = Buffer.from(head);
    let complete = false;
    let helloDeadline = null;
    const rejectTls = () => {
      if (complete) return;
      complete = true;
      clearTimeout(helloDeadline);
      denied(authority);
      peer.destroy();
    };
    const dial = async () => {
      let addresses;
      try { addresses = await resolveHost(host, { all: true, verbatim: true }); }
      catch { counts.upstreamErrors += 1; denied(authority); peer.destroy(); return; }
      if (closed || peer.destroyed || !Array.isArray(addresses) || addresses.length < 1 ||
          addresses.length > 16 || !addresses.every((entry) => publicAddress(entry?.address))) {
        denied(authority); peer.destroy(); return;
      }
      let upstream;
      try {
        if (closed || peer.destroyed) return;
        upstream = connectUpstream({ host: addresses[0].address, port: 443 });
      }
      catch { counts.upstreamErrors += 1; denied(authority); peer.destroy(); return; }
      peers.add(upstream);
      upstream.once("close", () => peers.delete(upstream));
      upstream.setTimeout(10_000, () => upstream.destroy());
      let established = false;
      upstream.once("connect", () => {
        if (closed || peer.destroyed) { upstream.destroy(); return; }
        established = true;
        peer.setTimeout(0);
        upstream.setTimeout(0);
        counts.accepted += 1;
        acceptedByAuthority[authority] = (acceptedByAuthority[authority] ?? 0) + 1;
        upstream.write(buffered);
        let sent = buffered.length; let received = 0;
        peer.on("data", (chunk) => { sent += chunk.length; if (sent > maxTunnelBytes) { peer.destroy(); upstream.destroy(); } });
        upstream.on("data", (chunk) => { received += chunk.length; if (received > maxTunnelBytes) { peer.destroy(); upstream.destroy(); } });
        peer.pipe(upstream); upstream.pipe(peer);
        // The peer stayed paused from SNI verification until the pipe exists,
        // so no client byte can arrive with neither an inspector nor a pipe.
        peer.resume();
      });
      upstream.once("error", () => { counts.upstreamErrors += 1; upstream.destroy();
        if (!established) denied(authority);
        peer.destroy(); });
      peer.once("error", () => upstream.destroy());
      peer.once("close", () => upstream.destroy());
    };
    const onTlsBytes = (chunk) => {
      if (complete) return;
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > MAX_CLIENT_HELLO_BYTES) { rejectTls(); return; }
      const verdict = clientHelloSni(buffered, host);
      if (verdict === "invalid") { rejectTls(); return; }
      if (verdict !== "valid") return;
      complete = true;
      clearTimeout(helloDeadline);
      peer.off("data", onTlsBytes);
      peer.pause();
      void dial().catch(() => peer.destroy());
    };
    helloDeadline = setTimeout(rejectTls, CLIENT_HELLO_DEADLINE_MS);
    helloDeadline.unref?.();
    peer.once("close", () => clearTimeout(helloDeadline));
    peer.on("data", onTlsBytes);
    if (buffered.length > 0) onTlsBytes(Buffer.alloc(0));
  });
  server.on("clientError", (_error, peer) => { counts.events = bump(counts.events); denied("<malformed>");
    peer.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => { server.off("error", reject); resolve(); });
    });
    const info = await lstat(socketPath);
    if (!info.isSocket() || info.uid !== process.getuid()) unavailable();
    socketIdentity = { dev: info.dev, ino: info.ino };
    await chmod(socketPath, 0o600);
    const privateInfo = await lstat(socketPath);
    if (!privateInfo.isSocket() || privateInfo.dev !== info.dev || privateInfo.ino !== info.ino ||
        privateInfo.uid !== process.getuid() || (privateInfo.mode & 0o777) !== 0o600) unavailable();
  } catch {
    for (const peer of peers) peer.destroy();
    if (server.listening) await new Promise((resolve) => server.close(() => resolve()));
    if (socketIdentity) {
      try { const info = await lstat(socketPath);
        if (info.isSocket() && info.dev === socketIdentity.dev && info.ino === socketIdentity.ino) await unlink(socketPath);
      } catch { /* A failed setup never claims socket cleanup. */ }
    }
    unavailable();
  }
  const removeOwnedSocket = async () => {
    try { const info = await lstat(socketPath);
      if (socketIdentity && info.isSocket() && info.dev === socketIdentity.dev && info.ino === socketIdentity.ino) await unlink(socketPath);
    } catch { /* Reported through close()'s socketRemoved readback. */ }
  };
  const snapshot = () => Object.freeze({ ...counts, remainingPeers: peers.size,
    authorityCount: allowed.size, closed, lifetimeMs,
    acceptedByAuthority: { ...acceptedByAuthority }, deniedByAuthority: { ...deniedByAuthority } });
  // Teardown must not throw: `close()` runs from the lifetime timer and the
  // server error handler as `void`. The readback reports removal instead.
  const close = () => {
    closePromise ??= (async () => {
      closed = true; clearTimeout(timer);
        // destroy() emits 'close' asynchronously, so wait for every tracked
      // peer to report closed, bounded, before judging `remainingPeers`.
      const peerClosures = [...peers].map((peer) => new Promise((resolve) => {
        if (peer.destroyed && peer.closed) resolve();
        else peer.once("close", resolve);
      }));
      for (const peer of peers) peer.destroy();
      let settleTimer;
      await Promise.race([
        Promise.all(peerClosures),
        new Promise((resolve) => { settleTimer = setTimeout(resolve, 2_000); settleTimer.unref?.(); }),
      ]);
      clearTimeout(settleTimer);
      await new Promise((resolve) => {
        if (!server.listening) resolve();
        else server.close(() => resolve());
      });
      await removeOwnedSocket();
      return Object.freeze({ ...snapshot(), closed: !server.listening && peers.size === 0,
        socketRemoved: await lstat(socketPath).then(() => false, (error) => error?.code === "ENOENT") });
    })();
    return closePromise;
  };
  if (lifetimeMs !== null) {
    timer = setTimeout(() => { void close(); }, lifetimeMs);
    timer.unref();
  }
  server.on("error", () => { void close().catch(() => {
    // The controller must verify close() readback before claiming cleanup.
  }); });
  return Object.freeze({ snapshot, close });
}
