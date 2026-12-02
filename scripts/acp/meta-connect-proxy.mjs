import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { createConnectBudget, incrementCounter, incrementBoundedKey } from "./connect-budget.mjs";

export const META_CONNECT_AUTHORITY = "api.meta.ai:443";
export const OPENROUTER_CONNECT_AUTHORITY = "openrouter.ai:443";
export const DEEPSEEK_CONNECT_AUTHORITY = "api.deepseek.com:443";
export const ZAI_CODING_CONNECT_AUTHORITY = "api.z.ai:443";
export const XAI_CONNECT_AUTHORITY = "api.x.ai:443";
export const OPENCODE_GO_CONNECT_AUTHORITY = "opencode.ai:443";
export const MINIMAX_CONNECT_AUTHORITY = "api.minimax.io:443";
export const XIAOMI_CONNECT_AUTHORITY = "token-plan-sgp.xiaomimimo.com:443";
export const ALIBABA_TOKEN_PLAN_CONNECT_AUTHORITY = "token-plan.ap-southeast-1.maas.aliyuncs.com:443";
export const KIMI_GLOBAL_CONNECT_AUTHORITY = "api.kimi.ai:443";
export const LONGCAT_CONNECT_AUTHORITY = "api.longcat.chat:443";
const ALLOWED_AUTHORITIES = new Set([META_CONNECT_AUTHORITY, OPENROUTER_CONNECT_AUTHORITY,
  DEEPSEEK_CONNECT_AUTHORITY, ZAI_CODING_CONNECT_AUTHORITY, XAI_CONNECT_AUTHORITY,
  OPENCODE_GO_CONNECT_AUTHORITY, XIAOMI_CONNECT_AUTHORITY, MINIMAX_CONNECT_AUTHORITY,
  ALIBABA_TOKEN_PLAN_CONNECT_AUTHORITY, KIMI_GLOBAL_CONNECT_AUTHORITY, LONGCAT_CONNECT_AUTHORITY]);

export async function startPinnedConnectProxy(options) {
  if (!options || typeof options.socketPath !== "string" || !options.socketPath.startsWith("/")) {
    throw new TypeError("Pinned CONNECT proxy requires an absolute socketPath");
  }
  const connectAuthority = options.connectAuthority;
  if (!ALLOWED_AUTHORITIES.has(connectAuthority)) {
    throw new TypeError("Pinned CONNECT proxy requires a configured provider authority");
  }
  const upstreamHost = connectAuthority.slice(0, -4);
  if (existsSync(options.socketPath)) throw new Error("Pinned CONNECT proxy socket path already exists");
  const budget = createConnectBudget(options);
  const dial = options.connectUpstream ?? connect;
  if (typeof dial !== "function") throw TypeError("Pinned CONNECT connector is invalid");
  const maxPeers = options.maxPeers ?? 128;
  if (!Number.isInteger(maxPeers) || maxPeers < 1 || maxPeers > 512) {
    throw new TypeError("Meta CONNECT proxy maxPeers must be an integer in 1..512");
  }

  const counters = {
    acceptedConnections: 0,
    rejectedAuthorities: 0,
    rejectedMalformed: 0,
    rejectedNonConnect: 0,
    total: 0,
    upstreamErrors: 0,
    rateLimited: 0,
    peerLimited: 0,
    diagnosticsTruncated: false,
  };
  const rejectedAuthorityCounts = Object.create(null);
  const rejectedMethodCounts = Object.create(null);
  const peers = new Set();
  const peerClosed = new WeakMap();
  const headerTimers = new WeakMap();
  let closePromise = null;
  let overflow = false;
  const reserve = (allowed = false) => {
    counters.total = incrementCounter(counters.total);
    if (!(allowed ? budget.connect() : budget.reject())) {
      overflow = true;
      counters.rateLimited = incrementCounter(counters.rateLimited);
      return false;
    }
    return true;
  };
  const incrementKey = (map, key) => {
    if (incrementBoundedKey(map, key)) counters.diagnosticsTruncated = true;
  };
  const track = (socket) => {
    peers.add(socket);
    peerClosed.set(socket, new Promise(resolve => socket.once("close", () => { peers.delete(socket); resolve(); })));
    return socket;
  };

  const server = createServer((request, response) => {
    if (!reserve()) {
      response.writeHead(503, { Connection: "close" });
      response.end();
      return;
    }
    counters.rejectedNonConnect = incrementCounter(counters.rejectedNonConnect);
    const method = typeof request.method === "string" && /^[A-Z]{1,16}$/.test(request.method)
      ? request.method
      : "MALFORMED";
    incrementKey(rejectedMethodCounts, method);
    response.writeHead(405, { Connection: "close" });
    response.end();
  });
  server.on("connection", (socket) => {
    socket.on("error", () => socket.destroy());
    if (peers.size >= maxPeers) {
      overflow = true;
      counters.peerLimited = incrementCounter(counters.peerLimited);
      socket.destroy();
      return;
    }
    const timer = setTimeout(() => socket.destroy(), 10_000);
    headerTimers.set(socket, timer);
    socket.once("close", () => clearTimeout(timer));
    track(socket);
  });
  server.on("connect", async (request, client, head) => {
    const authority = typeof request.url === "string" ? request.url.toLowerCase() : "";
    if (!reserve(authority === connectAuthority)) {
      client.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    if (authority !== connectAuthority) {
      if (/^[a-z0-9.-]+:[1-9][0-9]{0,4}$/.test(authority) && authority.length <= 255) {
        counters.rejectedAuthorities = incrementCounter(counters.rejectedAuthorities);
        incrementKey(rejectedAuthorityCounts, authority);
      } else {
        counters.rejectedMalformed = incrementCounter(counters.rejectedMalformed);
      }
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (peers.size >= maxPeers) {
      overflow = true;
      counters.peerLimited = incrementCounter(counters.peerLimited);
      client.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    clearTimeout(headerTimers.get(client));
    let upstream;
    // One address family, no AAAA-versus-IPv4 race: on a host whose IPv6
    // egress is refused the racing attempt aborts this dial and the bridge
    // answers 502. This takes the resolver's first record, so it is not an
    // "IPv4 first" guarantee. See docs/agents/acp-connect-proxy-dial-policy.md
    try { upstream = track(dial({ host: upstreamHost, port: 443, autoSelectFamily: false })); }
    catch { client.destroy(); return; }
    upstream.setTimeout(10_000, () => upstream.destroy(Object.assign(Error("Pinned CONNECT upstream timeout"), { code: 'ETIMEDOUT' })));
    upstream.once("connect", () => {
      counters.acceptedConnections = incrementCounter(counters.acceptedConnections);
      upstream.setTimeout(0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    upstream.once("error", () => {
      counters.upstreamErrors = incrementCounter(counters.upstreamErrors);
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    client.once("error", () => upstream.destroy());
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
  });
  server.on("clientError", (_error, socket) => {
    if (!reserve()) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    } else {
      counters.rejectedMalformed = incrementCounter(counters.rejectedMalformed);
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(options.socketPath, 0o600);

  const snapshot = () => Object.freeze({
    type: "isolated-netns-unix-connect-proxy",
    connectAuthority,
    ...counters,
    rejectedAuthorityCounts: { ...rejectedAuthorityCounts },
    rejectedMethodCounts: { ...rejectedMethodCounts },
    remainingPeers: peers.size,
    overflow,
  });
  return Object.freeze({
    snapshot,
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        let closeError = null;
        const peerClosures = [...peers].map(peer => peerClosed.get(peer));
        const serverClosed = new Promise((resolve, reject) => {
          if (!server.listening) return resolve();
          server.close((error) => error ? reject(error) : resolve());
        });
        for (const peer of peers) peer.destroy();
        let timeoutId;
        const timeout = new Promise((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error("Pinned CONNECT proxy peers did not close within the bound")),
            2_000,
          );
        });
        try {
          await Promise.race([Promise.all([serverClosed, ...peerClosures]), timeout]);
        } catch {
          closeError = "PROXY_CLOSE_UNPROVEN";
        } finally {
          clearTimeout(timeoutId);
        }
        try {
          if (existsSync(options.socketPath)) unlinkSync(options.socketPath);
        } catch {
          closeError = "PROXY_SOCKET_REMOVE_FAILED";
        }
        const socketRemoved = !existsSync(options.socketPath);
        return Object.freeze({
          ...snapshot(),
          closed: closeError === null && peers.size === 0,
          socketRemoved,
          closeError,
        });
      })();
      closePromise = closePromise.then((result) => {
        if (!result.closed || !result.socketRemoved || result.remainingPeers !== 0) closePromise = null;
        return result;
      }, (error) => {
        closePromise = null;
        throw error;
      });
      return closePromise;
    },
  });
}

export function startMetaConnectProxy(options) {
  return startPinnedConnectProxy({ ...options, connectAuthority: META_CONNECT_AUTHORITY });
}
