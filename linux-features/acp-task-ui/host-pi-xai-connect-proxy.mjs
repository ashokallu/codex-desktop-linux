// An exact host-side CONNECT bridge for the isolated Pi xAI ACP candidate.
// No provider credential, request body, or response body is logged here.

import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";

export const PI_XAI_CONNECT_AUTHORITY = "api.x.ai:443";

export async function startPiXaiConnectProxy({ socketPath,
  maxPeers = 32, connectUpstream = connect } = {}) {
  if (typeof socketPath !== "string" || !socketPath.startsWith("/") || existsSync(socketPath) ||
      !Number.isInteger(maxPeers) || maxPeers < 1 || maxPeers > 128 ||
      typeof connectUpstream !== "function") {
    throw new TypeError("Pi xAI CONNECT bridge requires a new socket and finite limits");
  }
  const peers = new Set();
  const peerClosedPromises = new WeakMap();
  const counts = { total: 0, acceptedConnections: 0, rejectedAuthorities: 0,
    rejectedMethods: 0, malformed: 0, upstreamErrors: 0 };
  let overflow = false;
  let closePromise = null;
  let serverClosed = null;
  let closedResult = null;
  const track = (socket) => {
    peers.add(socket);
    peerClosedPromises.set(socket, new Promise(resolve => socket.once("close", () => { peers.delete(socket); resolve(); })));
    return socket;
  };
  // Only concurrent peers are bounded. A lifetime total (formerly 64 events,
  // refusals included) was spent by an hours-long session's reconnects and
  // then refused every new connection. A refused authority is never dialed.
  const countEvent = () => { counts.total = Math.min(Number.MAX_SAFE_INTEGER, counts.total + 1); };
  const server = createServer((_request, response) => {
    countEvent();
    counts.rejectedMethods += 1;
    response.writeHead(405, { Connection: "close" });
    response.end();
  });
  server.on("connection", (socket) => {
    socket.on("error", () => socket.destroy());
    if (peers.size >= maxPeers) { overflow = true; socket.destroy(); return; }
    track(socket);
  });
  server.on("connect", async (request, client, head) => {
    countEvent();
    if (request.url?.toLowerCase() !== PI_XAI_CONNECT_AUTHORITY) {
      counts.rejectedAuthorities += 1;
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    let upstream;
    // One address family, no AAAA-versus-IPv4 race: on a host whose IPv6
    // egress is refused the racing attempt aborts this dial and the bridge
    // answers 502. This takes the resolver's first record, so it is not an
    // "IPv4 first" guarantee. See docs/agents/acp-connect-proxy-dial-policy.md
    try { upstream = track(connectUpstream({ host: "api.x.ai", port: 443, autoSelectFamily: false })); }
    catch {
      counts.upstreamErrors += 1;
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    upstream.setTimeout(10_000, () => upstream.destroy());
    upstream.once("connect", () => {
      upstream.setTimeout(0);
      counts.acceptedConnections += 1;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head); upstream.pipe(client); client.pipe(upstream);
    });
    upstream.once("error", () => {
      counts.upstreamErrors += 1;
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    client.once("error", () => upstream.destroy());
  });
  server.on("clientError", (_error, socket) => {
    countEvent();
    counts.malformed += 1;
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.off("error", reject); resolve(); });
  });
  chmodSync(socketPath, 0o600);
  const snapshot = () => Object.freeze({ ...counts, overflow,
    connectAuthority: PI_XAI_CONNECT_AUTHORITY, remainingPeers: peers.size });
  return Object.freeze({ snapshot, close() {
    if (closedResult) return Promise.resolve(closedResult);
    if (closePromise) return closePromise;
    closePromise = (async () => {
      serverClosed ??= new Promise((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve()));
      const peerClosed = Promise.all([...peers].map(peer => peerClosedPromises.get(peer)));
      for (const peer of peers) peer.destroy();
      let timedOut = false;
      let timeoutId;
      try {
        await Promise.race([Promise.all([serverClosed, peerClosed]), new Promise((resolve) => {
          timeoutId = setTimeout(() => { timedOut = true; resolve(); }, 2_000);
          timeoutId.unref();
        })]);
      } finally { clearTimeout(timeoutId); }
      const closed = !timedOut && peers.size === 0;
      if (closed && existsSync(socketPath)) unlinkSync(socketPath);
      const result = Object.freeze({ ...snapshot(), closed,
        socketRemoved: !existsSync(socketPath) });
      if (closed && result.socketRemoved) closedResult = result;
      return result;
    })().finally(() => { closePromise = null; });
    return closePromise;
  } });
}
