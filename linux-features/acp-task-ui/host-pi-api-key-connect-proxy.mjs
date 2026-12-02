// Exact host-side CONNECT bridge for Pi DeepSeek and Xiaomi API-key roles.
// Provider credentials and tunneled request/response data are never logged.

import { lookup as dnsLookup } from "node:dns";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";

import { PI_API_KEY_PROVIDERS, resolvePiProvider } from "./host-pi-api-key-providers.mjs";
export const PI_API_KEY_CONNECT_AUTHORITIES = Object.freeze(Object.fromEntries(
  PI_API_KEY_PROVIDERS.map(provider => [provider.id, provider.authority])));

const defaultLookupUpstream = (host) => new Promise((resolve, reject) => {
  dnsLookup(host, { all: true }, (error, addresses) =>
    error ? reject(error) : resolve(addresses));
});

export async function startPiApiKeyConnectProxy({ socketPath, providerId,
  authority: explicitAuthority = null,
  maxEvents = Number.MAX_SAFE_INTEGER, maxPeers = 32, connectUpstream = connect,
  lookupUpstream = defaultLookupUpstream, upstreamAttemptTimeoutMs = 5_000,
  offline = false } = {}) {
  const authority = explicitAuthority ?? resolvePiProvider(providerId)?.authority ?? PI_API_KEY_CONNECT_AUTHORITIES[providerId];
  if (typeof socketPath !== "string" || !socketPath.startsWith("/") || existsSync(socketPath) ||
      !authority || typeof authority !== "string" || !authority.includes(":") ||
      !Number.isInteger(maxEvents) || maxEvents < 1 ||
      !Number.isInteger(maxPeers) || maxPeers < 1 || maxPeers > 128 ||
      typeof connectUpstream !== "function" || typeof lookupUpstream !== "function" || typeof offline !== "boolean" ||
      !Number.isInteger(upstreamAttemptTimeoutMs) || upstreamAttemptTimeoutMs < 1 ||
      upstreamAttemptTimeoutMs > 60_000) {
    throw new TypeError("Pi API-key CONNECT bridge requires exact provider, socket, and finite limits");
  }
  const [host, portText] = authority.split(":");
  const peers = new Set();
  const counts = { total: 0, acceptedConnections: 0, rejectedAuthorities: 0,
    rejectedMethods: 0, malformed: 0, upstreamErrors: 0, offlineRejected: 0 };
  let overflow = false;
  let closePromise = null;
  let closedResult = null;
  const track = (socket) => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    return socket;
  };
  // Only concurrent peers are bounded. A lifetime total (formerly 64 events,
  // refusals included) cut off long sessions. Total events are still tracked
  // and capped if an explicit maxEvents bound was specified.
  const reserve = () => {
    counts.total = Math.min(Number.MAX_SAFE_INTEGER, counts.total + 1);
    if (counts.total > maxEvents) { overflow = true; return false; }
    return true;
  };
  // The default dual-stack dial can fail fast without falling back when one
  // family is broken (observed: IPv6 refused while IPv4 served). Dial the
  // authority as-is first; only on failure, resolve it and try each address
  // in turn. Every attempt is bounded; a failed attempt socket is destroyed
  // so it never lingers in the peer set. All attempts exhausted means 502.
  const attemptDial = async (options, client) => {
    if (client.destroyed || closePromise || closedResult) throw Error('PI_CONNECT_PROXY_CLOSED');
    return new Promise((resolve, reject) => {
    let socket;
    try { socket = connectUpstream(options); }
    catch (error) { reject(error); return; }
    if (!socket || typeof socket.once !== "function" || typeof socket.destroy !== "function") {
      reject(new TypeError("Pi API-key upstream dial did not return a socket"));
      return;
    }
    track(socket);
    const stop = () => socket.destroy();
    client.once('close', stop);
    socket.once('close', () => client.off('close', stop));
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error("Pi API-key upstream dial timed out"), { code: "ETIMEDOUT" }));
    }, upstreamAttemptTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    socket.once("connect", () => { clearTimeout(timer); resolve(socket); });
    socket.once("error", (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error instanceof Error ? error : new Error("Pi API-key upstream dial failed"));
    });
    });
  };
  const dialUpstream = async ({ host, port }, client) => {
    // One address family, no AAAA-versus-IPv4 race: on a host whose IPv6
    // egress is refused the racing attempt aborts this dial and the bridge
    // answers 502. This takes the resolver's first record, so it is not an
    // "IPv4 first" guarantee. See docs/agents/acp-connect-proxy-dial-policy.md
    try { return await attemptDial({ host, port, autoSelectFamily: false }, client); }
    catch (firstError) {
      let resolved;
      try { resolved = await lookupUpstream(host); }
      catch { throw firstError; }
      let lastError = firstError;
      for (const entry of resolved ?? []) {
        if (!entry || typeof entry.address !== "string" ||
            (entry.family !== 4 && entry.family !== 6)) continue;
        try { return await attemptDial({ host: entry.address, port, family: entry.family }, client); }
        catch (error) { lastError = error; }
      }
      throw lastError;
    }
  };
  const server = createServer((_request, response) => {
    reserve();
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
    if (!reserve()) { client.end("HTTP/1.1 503 Service Unavailable\r\n\r\n"); return; }
    // Discovery must not contact a provider even if the child attempts it.
    if (offline) {
      counts.offlineRejected += 1;
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    if (request.url?.toLowerCase() !== authority) {
      counts.rejectedAuthorities += 1;
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    let upstream;
    try { upstream = await dialUpstream({ host, port: Number(portText) }, client); }
    catch { counts.upstreamErrors += 1; client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); return; }
    if (client.destroyed) { upstream.destroy(); return; }
    counts.acceptedConnections += 1;
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
    upstream.once("error", () => {
      counts.upstreamErrors += 1;
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    client.once("error", () => upstream.destroy());
  });
  server.on("clientError", (_error, socket) => {
    reserve(); counts.malformed += 1;
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  try { await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.off("error", reject); resolve(); });
  });
  chmodSync(socketPath, 0o600);
  } catch (error) { if (server.listening) await new Promise(resolve => server.close(resolve)); throw error; }
  const snapshot = () => Object.freeze({ ...counts, overflow,
    connectAuthority: authority, remainingPeers: peers.size });
  return Object.freeze({ snapshot, close() {
    if (closedResult) return Promise.resolve(closedResult);
    if (closePromise) return closePromise;
    closePromise = (async () => {
      const peerClosed = Promise.all([...peers].map(peer => new Promise(resolve => peer.once("close", resolve))));
      const serverClosed = new Promise((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close((error) => error ? reject(error) : resolve());
      });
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
