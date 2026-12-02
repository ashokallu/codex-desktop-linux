// Sandbox half of a future owner-triggered AGY OAuth callback. A trusted
// in-namespace supervisor must start this alongside the exact AGY process,
// after capturing its authorization URL. Nothing here launches that process,
// joins a namespace, opens a browser, or stores a credential.

import { chmod, lstat, readFile, readdir, readlink, realpath, unlink } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import path from "node:path";
import { AGY_CONNECT_DEADLINE_MS } from "./host-agy-connect-deadline.mjs";
import { validateAgyCallbackPort, validateAgyPersonalOAuthCallback } from "./host-agy-connect-guard.mjs";

const SOCKET_NAME = "agy-callback.sock";
const MAX_BYTES = 8192;
// The relay shares the owner's single Connect deadline. The supervisor passes
// the remaining budget; this ceiling only bounds a caller that passes nothing.
const MAX_LIFETIME_MS = AGY_CONNECT_DEADLINE_MS;
const DEFAULT_LIFETIME_MS = 120_000;
const MAX_FORWARD_MS = 5000;

// Callback URLs contain an authorization code and state. Never echo them.
// `detail` is a coarse slug for the supervisor's owner-only debug log; the
// message stays constant so nothing sensitive can ride on it.
function unavailable(detail = null) {
  const error = new Error("AGY sandbox callback relay is unavailable");
  if (typeof detail === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(detail)) error.agyRelayDetail = detail;
  throw error;
}

function parseStartTicks(statLine) {
  const end = statLine.lastIndexOf(")");
  const fields = end < 0 ? [] : statLine.slice(end + 2).trim().split(/\s+/);
  if (fields.length < 20 || !/^[0-9]+$/.test(fields[19])) unavailable();
  return fields[19];
}

function callbackPort(binding) {
  if (!binding || binding.callbackPath !== "/" ||
      typeof binding.callbackOrigin !== "string" ||
      typeof binding.state !== "string" || binding.state.length < 16 ||
      binding.state.length > 256) unavailable();
  let target;
  try { target = new URL(binding.callbackOrigin); } catch { unavailable(); }
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" ||
      target.pathname !== "/" || target.search || target.hash ||
      target.origin !== binding.callbackOrigin) unavailable();
  // Previously this accepted ports 1-1023 that the host broker rejected. Both
  // halves now share one unprivileged-port rule, with this module's own text.
  try { return validateAgyCallbackPort(target.port); } catch { unavailable(); }
}

async function verifyPrivateRoot(bridgeRoot) {
  if (typeof bridgeRoot !== "string" || !path.isAbsolute(bridgeRoot)) unavailable();
  try {
    const [info, resolved] = await Promise.all([lstat(bridgeRoot), realpath(bridgeRoot)]);
    if (!info.isDirectory() || info.isSymbolicLink() || resolved !== bridgeRoot ||
        info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) unavailable();
  } catch { unavailable(); }
  return path.join(bridgeRoot, SOCKET_NAME);
}

async function verifyServerIdentity(agentPid, agentStartTicks, port) {
  if (!Number.isSafeInteger(agentPid) || agentPid <= 0 || agentPid === process.pid ||
      typeof agentStartTicks !== "string" || !/^[0-9]+$/.test(agentStartTicks)) unavailable("agent-identity-malformed");
  let detail = "procfs-unreadable";
  try {
    const [selfNet, agentNet, selfPid, agentPidNs, agentStat, tcp] = await Promise.all([
      readlink("/proc/self/ns/net"), readlink(`/proc/${agentPid}/ns/net`),
      readlink("/proc/self/ns/pid"), readlink(`/proc/${agentPid}/ns/pid`),
      readFile(`/proc/${agentPid}/stat`, "utf8"), readFile("/proc/net/tcp", "utf8"),
    ]);
    detail = "agent-namespace-or-ticks-changed";
    if (selfNet !== agentNet || selfPid !== agentPidNs ||
        parseStartTicks(agentStat) !== agentStartTicks) unavailable(detail);
    const portHex = port.toString(16).toUpperCase().padStart(4, "0");
    const listeners = tcp.split("\n").slice(1).map((line) => line.trim().split(/\s+/))
      .filter((fields) => fields[1] === `0100007F:${portHex}` && fields[3] === "0A");
    detail = listeners.length === 0 ? "callback-listener-absent" : "callback-listener-ambiguous";
    if (listeners.length !== 1 || !/^[0-9]+$/.test(listeners[0][9])) unavailable(detail);
    const inode = listeners[0][9];
    const fds = await readdir(`/proc/${agentPid}/fd`);
    let owner = false;
    for (const fd of fds) {
      try {
        if (await readlink(`/proc/${agentPid}/fd/${fd}`) === `socket:[${inode}]`) {
          owner = true;
          break;
        }
      } catch { /* FD may close between inventory and readback. */ }
    }
    detail = "callback-listener-not-owned-by-agent";
    if (!owner) unavailable(detail);
    return Object.freeze({ netNamespace: selfNet, pidNamespace: selfPid, listenerInode: inode });
  } catch (error) { unavailable(error?.agyRelayDetail ?? detail); }
}

function fixedResponse(response, status) {
  response.writeHead(status, { "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8" });
  response.end(status === 204 ? "" : "AGY callback was not delivered.\n");
}

export class AgyNamespaceCallbackRelay {
  #bridgeRoot;
  #binding;
  #agentPid;
  #agentStartTicks;
  #port;
  #host;
  #server = null;
  #socketPath = null;
  #socketIdentity = null;
  #lifetimeTimer = null;
  #clients = new Set();
  #outgoing = null;
  #used = false;
  #closed = false;
  #socketRemoved = true;
  #forwardMs;
  #lifetimeMs;

  constructor({ bridgeRoot, binding, agentPid, agentStartTicks,
    lifetimeMs = DEFAULT_LIFETIME_MS, forwardMs = MAX_FORWARD_MS } = {}) {
    this.#port = callbackPort(binding);
    if (!Number.isInteger(lifetimeMs) || lifetimeMs < 1000 ||
        lifetimeMs > MAX_LIFETIME_MS || !Number.isInteger(forwardMs) ||
        forwardMs < 100 || forwardMs > MAX_FORWARD_MS) unavailable();
    this.#bridgeRoot = bridgeRoot;
    this.#binding = Object.freeze({ callbackOrigin: binding.callbackOrigin,
      callbackPath: binding.callbackPath, state: binding.state });
    this.#agentPid = agentPid;
    this.#agentStartTicks = agentStartTicks;
    this.#host = `127.0.0.1:${this.#port}`;
    this.#lifetimeMs = lifetimeMs;
    this.#forwardMs = forwardMs;
  }

  get status() {
    return Object.freeze({ listening: Boolean(this.#server?.listening),
      used: this.#used, closed: this.#closed, socketRemoved: this.#socketRemoved });
  }

  async start() {
    if (this.#closed || this.#server) unavailable();
    this.#socketPath = await verifyPrivateRoot(this.#bridgeRoot);
    try { await lstat(this.#socketPath); unavailable(); }
    catch (error) { if (error?.code !== "ENOENT") unavailable(); }
    await verifyServerIdentity(this.#agentPid, this.#agentStartTicks, this.#port);
    const server = createServer((request, response) => { void this.#handle(request, response); });
    server.maxHeadersCount = 40;
    server.on("connection", (socket) => {
      this.#clients.add(socket);
      socket.once("close", () => this.#clients.delete(socket));
    });
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.#socketPath, () => { server.off("error", reject); resolve(); });
      });
      const info = await lstat(this.#socketPath);
      if (!info.isSocket() || info.uid !== process.getuid()) unavailable();
      this.#socketIdentity = Object.freeze({ dev: info.dev, ino: info.ino });
      await chmod(this.#socketPath, 0o600);
      const privateSocket = await lstat(this.#socketPath);
      if (!privateSocket.isSocket() || privateSocket.dev !== info.dev ||
          privateSocket.ino !== info.ino || privateSocket.uid !== process.getuid() ||
          (privateSocket.mode & 0o777) !== 0o600) unavailable();
      this.#server = server;
      this.#lifetimeTimer = setTimeout(() => { void this.close(); }, this.#lifetimeMs);
      return this;
    } catch {
      if (server.listening) await new Promise((resolve) => server.close(() => resolve()));
      await this.#unlinkOwnedSocket();
      unavailable();
    }
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#binding = null;
    if (this.#lifetimeTimer) clearTimeout(this.#lifetimeTimer);
    this.#outgoing?.destroy();
    for (const client of this.#clients) client.destroy();
    const server = this.#server;
    this.#server = null;
    if (server) await new Promise((resolve) => server.close(() => resolve()));
    await this.#unlinkOwnedSocket();
  }

  // Cleanup must never throw. This runs from `close()`, which callers invoke
  // as `void this.close()`; raising here produced an unhandled rejection and
  // skipped the rest of teardown. Unproven removal is reported, not thrown.
  async #unlinkOwnedSocket() {
    if (!this.#socketPath) return true;
    const socketPath = this.#socketPath;
    this.#socketPath = null;
    try {
      const info = await lstat(socketPath);
      if (info.isSocket() && this.#socketIdentity &&
          info.dev === this.#socketIdentity.dev && info.ino === this.#socketIdentity.ino) {
        await unlink(socketPath);
        return true;
      }
      this.#socketRemoved = false;
      return false;
    } catch (error) {
      if (error?.code === "ENOENT") return true;
      this.#socketRemoved = false;
      return false;
    }
  }

  async #handle(request, response) {
    if (this.#closed || this.#used || !this.#binding) {
      fixedResponse(response, 410);
      return;
    }
    const hostCount = request.rawHeaders.filter((item, index) =>
      index % 2 === 0 && item.toLowerCase() === "host").length;
    const headersBytes = request.rawHeaders.reduce((sum, item) => sum + Buffer.byteLength(item), 0);
    const rawPath = request.url;
    if (request.method !== "GET" || hostCount !== 1 ||
        request.headers.host !== this.#host || request.headers["content-length"] !== undefined ||
        request.headers["transfer-encoding"] !== undefined ||
        headersBytes > MAX_BYTES || request.rawHeaders.length > 80 ||
        typeof rawPath !== "string" || Buffer.byteLength(rawPath) > MAX_BYTES) {
      fixedResponse(response, 400);
      return;
    }
    try {
      validateAgyPersonalOAuthCallback(this.#binding,
        `${this.#binding.callbackOrigin}${rawPath}`);
      // Reserve the sole callback before the asynchronous identity lookup.
      // Two requests can otherwise both pass the initial #used check and
      // forward the same OAuth code while that lookup is in flight.
      this.#used = true;
      await verifyServerIdentity(this.#agentPid, this.#agentStartTicks, this.#port);
    } catch { fixedResponse(response, 400); return; }
    const delivered = await this.#forward(rawPath);
    if (this.#closed) return;
    fixedResponse(response, delivered ? 204 : 502);
    void this.close();
  }

  #forward(rawPath) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (delivered) => {
        if (settled) return;
        settled = true;
        this.#outgoing = null;
        resolve(delivered);
      };
      const outgoing = httpRequest({ hostname: "127.0.0.1", port: this.#port,
        method: "GET", path: rawPath, agent: false,
        headers: { Host: this.#host, Connection: "close" } }, (upstream) => {
        let bytes = 0;
        upstream.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_BYTES) outgoing.destroy();
        });
        upstream.once("end", () => finish(bytes <= MAX_BYTES &&
          upstream.statusCode >= 200 && upstream.statusCode < 400));
        upstream.once("error", () => finish(false));
      });
      this.#outgoing = outgoing;
      outgoing.once("error", () => finish(false));
      outgoing.setTimeout(this.#forwardMs, () => outgoing.destroy());
      outgoing.end();
    });
  }
}
