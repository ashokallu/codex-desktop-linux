// Source-only handoff boundary for the pinned AGY 1.1.1 server's stderr URL.
// A future owner-triggered transport must feed only that server's stderr here;
// this module never starts OAuth, a browser, a listener, or a provider call.

import { bindAgyPersonalOAuthUrl } from "./host-agy-connect-guard.mjs";
import { isTrustedSystemBubblewrapSync } from "./host-system-runtime.mjs";

const AUTH_URL_PREFIX = "https://accounts.google.com/o/oauth2/v2/auth?";
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 8192;

function invalid() {
  // stderr may contain the full authorization URL, code, or future tokens.
  // Error text must never include any content from that channel.
  throw new Error("AGY personal OAuth authorization handoff is unavailable");
}

function exactIdentity(identity) {
  if (!identity || !isTrustedSystemBubblewrapSync(identity.executable) ||
      !Number.isSafeInteger(identity.pid) || identity.pid <= 0 ||
      identity.processGroupId !== identity.pid ||
      typeof identity.startTicks !== "string" ||
      !/^[0-9]+$/.test(identity.startTicks)) invalid();
  return Object.freeze({ pid: identity.pid, processGroupId: identity.processGroupId,
    startTicks: identity.startTicks, executable: identity.executable });
}

function sameIdentity(left, right) {
  return left.pid === right.pid && left.processGroupId === right.processGroupId &&
    left.startTicks === right.startTicks && left.executable === right.executable;
}

export class AgyAuthorizationUrlCapture {
  #transport;
  #identity;
  #pending = Buffer.alloc(0);
  #stderrBytes = 0;
  #binding = null;
  #failed = false;
  #taken = false;

  constructor(transport) {
    if (!transport || transport.closed) invalid();
    this.#transport = transport;
    this.#identity = exactIdentity(transport.identity);
  }

  push(chunk) {
    if (this.#failed || this.#taken || this.#transport.closed ||
        !sameIdentity(this.#identity, exactIdentity(this.#transport.identity))) invalid();
    if (!Buffer.isBuffer(chunk) || chunk.length === 0) invalid();
    this.#stderrBytes += chunk.length;
    if (this.#stderrBytes > MAX_STDERR_BYTES) {
      this.#failed = true;
      this.#pending = Buffer.alloc(0);
      this.#binding = null;
      invalid();
    }
    this.#pending = Buffer.concat([this.#pending, chunk]);
    while (true) {
      const newline = this.#pending.indexOf(0x0a);
      if (newline < 0) break;
      if (newline > MAX_LINE_BYTES) this.#reject();
      const line = this.#pending.subarray(0, newline).toString("utf8").trim();
      this.#pending = this.#pending.subarray(newline + 1);
      this.#consumeLine(line);
    }
    if (this.#pending.length > MAX_LINE_BYTES) this.#reject();
  }

  #consumeLine(line) {
    const start = line.indexOf(AUTH_URL_PREFIX);
    if (start < 0) return;
    const tail = line.slice(start);
    const end = tail.search(/\s/);
    const rawUrl = end < 0 ? tail : tail.slice(0, end);
    if (this.#binding || rawUrl.length > MAX_LINE_BYTES) this.#reject();
    try { this.#binding = bindAgyPersonalOAuthUrl(rawUrl); }
    catch { this.#reject(); }
  }

  #reject() {
    this.#failed = true;
    this.#pending = Buffer.alloc(0);
    this.#binding = null;
    invalid();
  }

  takeForLiveTransport(transport) {
    if (this.#failed || this.#taken || !this.#binding || transport !== this.#transport ||
        transport.closed ||
        !sameIdentity(this.#identity, exactIdentity(transport.identity))) invalid();
    const binding = this.#binding;
    this.#binding = null;
    this.#pending = Buffer.alloc(0);
    this.#taken = true;
    return binding;
  }

  close() {
    this.#failed = true;
    this.#pending = Buffer.alloc(0);
    this.#binding = null;
  }
}
