import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { createConnectBudget, incrementCounter, incrementBoundedKey } from "./connect-budget.mjs";

const AUTHORITIES = new Set(["cli-chat-proxy.grok.com:443", "code.grok.com:443"]);
const AUTH_AUTHORITIES = new Set([...AUTHORITIES, "auth.x.ai:443"]);

export function startGrokConnectProxy(socketPath, options = {}) {
  return startProxy(socketPath, options, AUTHORITIES);
}

// Only the isolated login-renewal process may reach the OAuth issuer.
export function startGrokAuthConnectProxy(socketPath, options = {}) {
  return startProxy(socketPath, options, AUTH_AUTHORITIES);
}

async function startProxy(socketPath, options, allowedAuthorities) {
  const budget = createConnectBudget(options);
  const maxPeers = 128;
  const dial = options.connectUpstream ?? connect;
  if (typeof dial !== "function") throw TypeError("Grok proxy connector is invalid");
  if (typeof socketPath !== "string" || !socketPath.startsWith("/") || existsSync(socketPath)) {
    throw new Error("Grok proxy needs a fresh absolute socket path");
  }
  const peers = new Set();
  const peerClosed = new WeakMap();
  const headerTimers = new WeakMap();
  const authorities = Object.create(null);
  const rejectedTargets = Object.create(null);
  let rejected = 0;
  let total = 0;
  let overflow = false;
  let rateLimited = 0, peerLimited = 0, diagnosticsTruncated = false;
  let closePromise = null;
  const track = (socket) => {
    peers.add(socket);
    peerClosed.set(socket, new Promise(resolve => socket.once("close", () => { peers.delete(socket); resolve(); })));
    return socket;
  };
  const reserve = (allowed = false) => {
    total = incrementCounter(total);
    if (!(allowed ? budget.connect() : budget.reject())) {
      overflow = true; rateLimited = incrementCounter(rateLimited); return false;
    }
    return true;
  };
  const countTarget = (target) => {
    if (incrementBoundedKey(rejectedTargets, target)) diagnosticsTruncated = true;
  };
  const server = createServer((_request, response) => {
    if (!reserve()) { response.writeHead(503, { Connection: "close" }); response.end(); return; }
    rejected = incrementCounter(rejected);
    const method = /^[A-Z]{1,16}$/.test(_request.method ?? "") ? _request.method : "MALFORMED";
    countTarget(`method:${method}`);
    response.writeHead(405, { Connection: "close" }); response.end();
  });
  server.on("connection", (socket) => {
    socket.on("error", () => socket.destroy());
    if (peers.size >= maxPeers) { overflow = true; peerLimited = incrementCounter(peerLimited); socket.destroy(); return; }
    const timer = setTimeout(() => socket.destroy(), 10_000);
    headerTimers.set(socket, timer);
    socket.once("close", () => clearTimeout(timer));
    track(socket);
  });
  server.on("connect", async (request, client, head) => {
    const authority = typeof request.url === "string" ? request.url.toLowerCase() : "";
    if (!reserve(allowedAuthorities.has(authority))) { client.end("HTTP/1.1 503 Service Unavailable\r\n\r\n"); return; }
    if (!allowedAuthorities.has(authority)) {
      rejected = incrementCounter(rejected);
      if (/^[a-z0-9.-]+:[1-9][0-9]{0,4}$/.test(authority) && authority.length <= 255) {
        countTarget(authority);
      } else countTarget("malformed");
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    if (peers.size >= maxPeers) { overflow = true; peerLimited = incrementCounter(peerLimited); client.end("HTTP/1.1 503 Service Unavailable\r\n\r\n"); return; }
    clearTimeout(headerTimers.get(client));
    const host = authority.slice(0, -4);
    let upstream;
    // One address family, no AAAA-versus-IPv4 race: on a host whose IPv6
    // egress is refused the racing attempt aborts this dial and the bridge
    // answers 502. This takes the resolver's first record, so it is not an
    // "IPv4 first" guarantee. See docs/agents/acp-connect-proxy-dial-policy.md
    try { upstream = track(dial({ host, port: 443, autoSelectFamily: false })); }
    catch { client.destroy(); return; }
    upstream.setTimeout(10_000, () => upstream.destroy(Object.assign(Error("Grok CONNECT upstream timeout"), { code: 'ETIMEDOUT' })));
    upstream.once("connect", () => {
      upstream.setTimeout(0);
      authorities[authority] = incrementCounter(authorities[authority] ?? 0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head); upstream.pipe(client); client.pipe(upstream);
    });
    upstream.once("error", () => {
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    client.once("error", () => upstream.destroy());
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
  });
  server.on("clientError", (_error, socket) => {
    if (!reserve()) { socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n"); return; }
    rejected = incrementCounter(rejected);
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.off("error", reject); resolve(); });
  });
  chmodSync(socketPath, 0o600);
  const snapshot = () => ({ authorities: { ...authorities }, rejectedTargets: { ...rejectedTargets }, rejected, total,
    overflow, rateLimited, peerLimited, diagnosticsTruncated, remainingPeers: peers.size });
  return Object.freeze({ snapshot, close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      const closed = new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(resolve);
      });
      const peerClosures = [...peers].map(peer => peerClosed.get(peer));
      for (const peer of peers) peer.destroy();
      let timeoutId;
      const timeout = new Promise((resolve) => { timeoutId = setTimeout(() => resolve(false), 2_000); });
      const settled = await Promise.race([Promise.all([closed, ...peerClosures]).then(() => true), timeout]);
      clearTimeout(timeoutId);
      if (existsSync(socketPath)) unlinkSync(socketPath);
      return { ...snapshot(), closed: settled && peers.size === 0,
        socketRemoved: !existsSync(socketPath) };
    })();
    closePromise = closePromise.then((result) => {
      if (!result.closed || !result.socketRemoved || result.remainingPeers !== 0) closePromise = null;
      return result;
    }, (error) => {
      closePromise = null;
      throw error;
    });
    return closePromise;
  } });
}
