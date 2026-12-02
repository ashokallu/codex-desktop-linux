// Host half of a future owner-triggered AGY personal OAuth callback. The
// sandbox half must already expose a private Unix listener in this exact
// child's isolated network namespace; this module never joins namespaces,
// opens provider egress, launches a browser, or stores credentials.

import { lstat, realpath } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import path from "node:path";
import { AGY_CONNECT_DEADLINE_MS } from "./host-agy-connect-deadline.mjs";
import { validateAgyCallbackPort, validateAgyPersonalOAuthCallback } from "./host-agy-connect-guard.mjs";
import { isTrustedSystemBubblewrapSync } from "./host-system-runtime.mjs";

const MAX_CALLBACK_BYTES = 8192;
const MAX_HEADERS_BYTES = 8192;
const MAX_REJECTED_REQUESTS = 4;
// The broker may never outlive the owner's single Connect deadline, and the
// caller is expected to pass the deadline's remaining budget rather than this
// ceiling. Its own timer is only a backstop.
const MAX_LIFETIME_MS = AGY_CONNECT_DEADLINE_MS;
const DEFAULT_LIFETIME_MS = 120_000;
const DEFAULT_FORWARD_MS = 5_000;
const SOCKET_NAME = "agy-callback.sock";

function unavailable() {
  // Request paths carry an OAuth code and state. Never include them in errors.
  throw new Error("AGY personal OAuth callback relay is unavailable");
}

function exactIdentity(transport) {
  const identity = transport?.identity;
  if (!identity || transport.closed || typeof transport.hasExactLiveIdentity !== "function" ||
      !isTrustedSystemBubblewrapSync(identity.executable) ||
      !Number.isSafeInteger(identity.pid) || identity.pid <= 0 ||
      identity.processGroupId !== identity.pid ||
      !/^[0-9]+$/.test(identity.startTicks ?? "") ||
      !transport.hasExactLiveIdentity()) unavailable();
  return Object.freeze({ pid: identity.pid, processGroupId: identity.processGroupId,
    startTicks: identity.startTicks, executable: identity.executable });
}

function sameIdentity(left, right) {
  return left.pid === right.pid && left.processGroupId === right.processGroupId &&
    left.startTicks === right.startTicks && left.executable === right.executable;
}

async function privateBridge(bridgeRoot) {
  if (typeof bridgeRoot !== "string" || !path.isAbsolute(bridgeRoot)) unavailable();
  const socketPath = path.join(bridgeRoot, SOCKET_NAME);
  try {
    const [root, resolvedRoot, socket] = await Promise.all([
      lstat(bridgeRoot), realpath(bridgeRoot), lstat(socketPath),
    ]);
    if (!root.isDirectory() || root.isSymbolicLink() || resolvedRoot !== bridgeRoot ||
        root.uid !== process.getuid() || (root.mode & 0o777) !== 0o700 ||
        !socket.isSocket() || socket.isSymbolicLink() || socket.uid !== process.getuid() ||
        (socket.mode & 0o777) !== 0o600) unavailable();
  } catch { unavailable(); }
  return socketPath;
}

function fixedResponse(response, status) {
  response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  response.end(status === 200 ? "Sign-in response delivered. Return to Codex.\n" :
    "Sign-in response was not delivered. Start sign-in again.\n");
}

function forwardToSandbox(socketPath, requestPath, host, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      resolve(accepted);
    };
    const forwarded = httpRequest({ socketPath, path: requestPath, method: "GET",
      headers: { Host: host, Connection: "close" }, agent: false }, (upstream) => {
      let bytes = 0;
      upstream.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_CALLBACK_BYTES) forwarded.destroy();
      });
      upstream.once("end", () => finish(bytes <= MAX_CALLBACK_BYTES &&
        upstream.statusCode >= 200 && upstream.statusCode < 300));
      upstream.once("error", () => finish(false));
    });
    forwarded.once("error", () => finish(false));
    forwarded.setTimeout(timeoutMs, () => forwarded.destroy());
    forwarded.end();
  });
}

export class AgyHostCallbackBroker {
  #transport;
  #identity;
  #binding;
  #bridgeRoot;
  #socketPath = null;
  #server = null;
  #connections = new Set();
  #timer = null;
  #used = false;
  #closed = false;
  #rejections = 0;
  #lifetimeMs;
  #forwardMs;
  #port;
  #host;

  constructor({ transport, binding, bridgeRoot, lifetimeMs = DEFAULT_LIFETIME_MS,
    forwardMs = DEFAULT_FORWARD_MS } = {}) {
    this.#identity = exactIdentity(transport);
    if (!binding || typeof binding.callbackOrigin !== "string" ||
        binding.callbackPath !== "/" || typeof binding.state !== "string" ||
        binding.state.length < 16 || binding.state.length > 256) unavailable();
    let callback;
    try { callback = new URL(binding.callbackOrigin); } catch { unavailable(); }
    if (callback.protocol !== "http:" || callback.hostname !== "127.0.0.1" ||
        callback.pathname !== "/" || callback.search || callback.hash ||
        callback.origin !== binding.callbackOrigin) unavailable();
    // One shared unprivileged-port rule across broker, relay, and supervisor.
    // Keep this module's own failure text so no guard detail leaks outward.
    try { validateAgyCallbackPort(callback.port); } catch { unavailable(); }
    if (!Number.isInteger(lifetimeMs) || lifetimeMs < 1_000 || lifetimeMs > MAX_LIFETIME_MS ||
        !Number.isInteger(forwardMs) || forwardMs < 100 || forwardMs > DEFAULT_FORWARD_MS) unavailable();
    this.#transport = transport;
    // The authorization URL is not copied into the broker. Only the exact
    // callback origin, root path, and opaque state remain until one relay.
    this.#binding = Object.freeze({ callbackOrigin: binding.callbackOrigin,
      callbackPath: binding.callbackPath, state: binding.state });
    this.#bridgeRoot = bridgeRoot;
    this.#lifetimeMs = lifetimeMs;
    this.#forwardMs = forwardMs;
    this.#port = Number(callback.port);
    this.#host = `127.0.0.1:${this.#port}`;
  }

  get status() {
    return Object.freeze({ listening: Boolean(this.#server?.listening), used: this.#used,
      closed: this.#closed, rejectedRequests: this.#rejections });
  }

  async start() {
    if (this.#closed || this.#server ||
        !sameIdentity(this.#identity, exactIdentity(this.#transport))) unavailable();
    this.#socketPath = await privateBridge(this.#bridgeRoot);
    this.#server = createServer((request, response) => { void this.#handle(request, response); });
    this.#server.on("connection", (socket) => {
      this.#connections.add(socket);
      socket.once("close", () => this.#connections.delete(socket));
    });
    this.#server.maxHeadersCount = 40;
    try {
      await new Promise((resolve, reject) => {
        this.#server.once("error", reject);
        this.#server.listen(this.#port, "127.0.0.1", () => {
          this.#server.off("error", reject);
          resolve();
        });
      });
    } catch {
      await this.close();
      unavailable();
    }
    this.#timer = setTimeout(() => { void this.close(); }, this.#lifetimeMs);
    return this;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#binding = null;
    this.#socketPath = null;
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#server) {
      const server = this.#server;
      this.#server = null;
      // An unfinished HTTP request must not pin owner cancellation until its
      // own timeout. These are only this broker's accepted sockets.
      for (const socket of this.#connections) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }

  async #handle(request, response) {
    if (this.#closed || this.#used || !this.#binding || !this.#socketPath) {
      fixedResponse(response, 410);
      return;
    }
    const headersBytes = request.rawHeaders.reduce((total, item) => total + Buffer.byteLength(item), 0);
    const hostHeaders = request.rawHeaders.filter((item, index) => index % 2 === 0 &&
      item.toLowerCase() === "host");
    const rawPath = request.url;
    let sameChild = false;
    try { sameChild = sameIdentity(this.#identity, exactIdentity(this.#transport)); }
    catch { /* A closed or substituted child cannot receive the callback. */ }
    if (request.method !== "GET" || request.socket.remoteAddress !== "127.0.0.1" ||
        hostHeaders.length !== 1 || request.headers.host !== this.#host ||
        request.headers["content-length"] !== undefined ||
        request.headers["transfer-encoding"] !== undefined ||
        headersBytes > MAX_HEADERS_BYTES || request.rawHeaders.length > 80 ||
        typeof rawPath !== "string" || !rawPath.startsWith("/") ||
        Buffer.byteLength(rawPath) > MAX_CALLBACK_BYTES ||
        !sameChild) {
      this.#reject(response);
      return;
    }
    try { validateAgyPersonalOAuthCallback(this.#binding,
      `${this.#binding.callbackOrigin}${rawPath}`); }
    catch { this.#reject(response); return; }
    this.#used = true;
    const delivered = await forwardToSandbox(this.#socketPath, rawPath, this.#host, this.#forwardMs);
    fixedResponse(response, delivered ? 200 : 502);
    void this.close();
  }

  #reject(response) {
    this.#rejections += 1;
    fixedResponse(response, 400);
    if (this.#rejections >= MAX_REJECTED_REQUESTS) void this.close();
  }
}
