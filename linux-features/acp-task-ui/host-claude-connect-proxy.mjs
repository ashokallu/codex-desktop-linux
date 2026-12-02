// A bounded CONNECT-only bridge for a Claude process in a network namespace.
// This is not a general HTTP proxy: every authority is an exact, reviewed pin.
import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";

export const CLAUDE_CONNECT_AUTHORITIES = Object.freeze([
  "api.anthropic.com:443", "claude.ai:443", "platform.claude.com:443",
]);
const allowed = new Set(CLAUDE_CONNECT_AUTHORITIES);

export async function startClaudeConnectProxy({ socketPath, dial = connect } = {}) {
  if (typeof socketPath !== "string" || !socketPath.startsWith("/")) {
    throw new TypeError("Claude CONNECT proxy needs an absolute Unix socket path");
  }
  try {
    await lstat(socketPath);
    throw new Error("Claude CONNECT proxy socket already exists");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const maxPeers = 32;
  const peers = new Set();
  const counts = { accepted: 0, denied: 0, malformed: 0, total: 0, peerLimited: 0 };
  const acceptedByAuthority = Object.create(null);
  // Denied authorities are recorded so an operator can see exactly what the
  // confined CLI attempted. Distinct labels are bounded; the rest are "other".
  const deniedByAuthority = Object.create(null);
  const deny = (label) => {
    counts.denied = Math.min(Number.MAX_SAFE_INTEGER, counts.denied + 1);
    const key = Object.hasOwn(deniedByAuthority, label) ||
      Object.keys(deniedByAuthority).filter((name) => name !== "other").length < 32 ? label : "other";
    deniedByAuthority[key] = Math.min(Number.MAX_SAFE_INTEGER, (deniedByAuthority[key] ?? 0) + 1);
  };
  let closeInFlight = null;
  let closeResult = null;
  let serverClose = null;
  let closeAttempts = 0;
  let stopping = false;
  const track = (socket) => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    return socket;
  };
  const server = createServer((_request, response) => {
    deny("non-connect-request");
    response.writeHead(405, { Connection: "close" });
    response.end();
  });
  // Only concurrent peers are bounded. Claude Code retries unreachable MCP
  // connectors through this bridge, so a lifetime total (formerly 128,
  // denials included) was spent within a minute and then reset every new API
  // connection of a long session. A refused authority is never dialed and its
  // socket closes at once, so it holds a peer slot only briefly.
  server.on("connection", (socket) => {
    socket.on("error", () => socket.destroy());
    counts.total = Math.min(Number.MAX_SAFE_INTEGER, counts.total + 1);
    if (peers.size >= maxPeers) {
      counts.peerLimited = Math.min(Number.MAX_SAFE_INTEGER, counts.peerLimited + 1);
      socket.destroy();
      return;
    }
    track(socket);
  });
  server.on("connect", async (request, client, head) => {
    if (stopping) {
      deny("proxy-stopping");
      client.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    const authority = typeof request.url === "string" ? request.url.toLowerCase() : "";
    if (!allowed.has(authority) || head.length > 16 * 1024) {
      deny(authority.length <= 128 && /^[a-z0-9.:-]+$/.test(authority) ? authority : "unparsed");
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const [host] = authority.split(":");
    let upstream;
    try {
      if (stopping || client.destroyed) return;
      // One address family, no AAAA-versus-IPv4 race: on a host whose IPv6
      // egress is refused the racing attempt aborts this dial and the bridge
      // answers 502. This takes the resolver's first record, so it is not an
      // "IPv4 first" guarantee. See docs/agents/acp-connect-proxy-dial-policy.md
      upstream = track(dial({ host, port: 443, autoSelectFamily: false }));
    } catch { client.destroy(); return; }
    upstream.setTimeout(10_000, () => upstream.destroy());
    upstream.once("connect", () => {
      if (stopping || client.destroyed) { upstream.destroy(); return; }
      counts.accepted += 1;
      acceptedByAuthority[authority] = (acceptedByAuthority[authority] ?? 0) + 1;
      upstream.setTimeout(0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.once("error", () => {
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    client.once("error", () => upstream.destroy());
    client.once("close", () => upstream.destroy());
  });
  try { await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.off("error", reject); resolve(); });
  }); } catch (error) { throw error; }
  let socketIdentity;
  try {
    await chmod(socketPath, 0o600);
    socketIdentity = await lstat(socketPath);
  } catch (error) {
    await new Promise((resolve) => server.close(resolve));
    try { await unlink(socketPath); } catch (cleanupError) {
      if (cleanupError?.code !== "ENOENT") throw cleanupError;
    }
    throw error;
  }
  return Object.freeze({
    snapshot: () => Object.freeze({ ...counts, acceptedByAuthority: { ...acceptedByAuthority },
      deniedByAuthority: { ...deniedByAuthority }, remainingPeers: peers.size }),
    close() {
      if (closeInFlight) return closeInFlight;
      if (closeResult?.closed || closeAttempts >= 3) return Promise.resolve(closeResult);
      stopping = true;
        closeAttempts += 1;
      closeInFlight = (async () => {
        const peerClosures = [...peers].map((peer) => new Promise((resolve) => peer.once("close", resolve)));
        if (!serverClose) {
          serverClose = new Promise((resolve) => {
            try { server.close((error) => resolve(error ?? null)); }
            catch (error) { resolve(error); }
          });
        }
        for (const peer of peers) peer.destroy();
        let timer;
        const settled = await Promise.race([
          Promise.all([serverClose, ...peerClosures]).then(([error]) => error === null),
          new Promise((resolve) => { timer = setTimeout(() => resolve(false), 2_000); }),
        ]);
        clearTimeout(timer);
        let socketRemoved = false;
        if (settled && peers.size === 0) {
          try {
            const current = await lstat(socketPath);
            if (current.dev === socketIdentity.dev && current.ino === socketIdentity.ino) {
              await unlink(socketPath);
              socketRemoved = true;
            }
          } catch (error) {
            if (error?.code === "ENOENT") socketRemoved = true;
          }
        }
        closeResult = Object.freeze({ closed: settled && peers.size === 0 && socketRemoved,
          socketRemoved, closeAttempts,
          ...counts, acceptedByAuthority: { ...acceptedByAuthority },
          deniedByAuthority: { ...deniedByAuthority }, remainingPeers: peers.size });
        return closeResult;
      })().finally(() => { closeInFlight = null; });
      return closeInFlight;
    },
  });
}
