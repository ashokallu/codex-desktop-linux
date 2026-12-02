// One exact, owner-triggered AGY OAuth URL capture across the official
// server's stdout line and optional controlled-browser stderr marker. This
// does not present a URL, start a browser, forward a callback, or authenticate.

import { bindAgyPersonalOAuthUrl } from "./host-agy-connect-guard.mjs";
import { AGY_CONNECT_OWNER_ACTION, requireAgyPersonalOAuthMethod } from "./host-agy-runtime.mjs";
import { isTrustedSystemBubblewrapSync } from "./host-system-runtime.mjs";

const STDOUT_PREFIX = "Open the following link to authenticate the ACP server: ";
const MAX_LINE_BYTES = 8192;

function unavailable() {
  // The sign-in URL and callback state must never appear in failure text.
  throw new Error("AGY owner authorization URL capture is unavailable");
}

function exactIdentity(transport) {
  const identity = transport?.identity;
  if (!identity || transport.closed ||
      typeof transport.hasExactLiveIdentity !== "function" ||
      !transport.hasExactLiveIdentity() || !isTrustedSystemBubblewrapSync(identity.executable) ||
      !Number.isSafeInteger(identity.pid) || identity.pid <= 0 ||
      identity.processGroupId !== identity.pid ||
      typeof identity.startTicks !== "string" ||
      !/^[0-9]+$/.test(identity.startTicks)) unavailable();
  return Object.freeze({ executable: identity.executable, pid: identity.pid,
    processGroupId: identity.processGroupId, startTicks: identity.startTicks });
}

function sameIdentity(left, right) {
  return left.executable === right.executable && left.pid === right.pid &&
    left.processGroupId === right.processGroupId && left.startTicks === right.startTicks;
}

export class AgyOwnerConnectUrlCapture {
  #transport;
  #identity;
  #binding = null;
  #closed = false;
  #taken = false;
  #attached = false;
  #failure = null;
  #waiters = new Set();
  #boundPromise = null;

  constructor({ transport, authMethods, ownerAction } = {}) {
    if (ownerAction !== AGY_CONNECT_OWNER_ACTION) unavailable();
    requireAgyPersonalOAuthMethod(authMethods);
    this.#identity = exactIdentity(transport);
    this.#transport = transport;
  }

  attach() {
    if (this.#closed || this.#attached ||
        !sameIdentity(this.#identity, exactIdentity(this.#transport))) unavailable();
    // Both observers are opt-in on the owner Connect transport. If either
    // fails, clear both before any authorization method can be invoked.
    this.#attached = true;
    try {
      this.#transport.onAgyAuthStdout((line) => this.#observeStdout(line));
      this.#transport.onAgyBrowserStderr((url) => this.#observeUrl(url));
    } catch {
      this.close();
      unavailable();
    }
    return this;
  }

  #observeStdout(line) {
    if (!Buffer.isBuffer(line) || line.length === 0 || line.length > MAX_LINE_BYTES) this.#reject();
    const raw = line.toString("utf8");
    if (!raw.startsWith(STDOUT_PREFIX)) this.#reject();
    this.#observeUrl(raw.slice(STDOUT_PREFIX.length));
  }

  #observeUrl(rawUrl) {
    if (this.#closed || this.#taken || !this.#attached ||
        !sameIdentity(this.#identity, exactIdentity(this.#transport)) ||
        typeof rawUrl !== "string" || rawUrl.length === 0 ||
        Buffer.byteLength(rawUrl) > MAX_LINE_BYTES) this.#reject();
    let binding;
    try { binding = bindAgyPersonalOAuthUrl(rawUrl); } catch { this.#reject(); }
    if (this.#binding && this.#binding.authorizationUrl !== binding.authorizationUrl) {
      this.#reject();
    }
    this.#binding = binding;
    this.#settle();
  }

  // An observer runs inside the transport's stdout/stderr callback, so its
  // rejection cannot reach the Connect caller by throwing alone. Record the
  // failure first so `whenBound()` fails the operation instead of hanging it
  // until the owner deadline elapses.
  #reject() {
    this.#failure ??= new Error("AGY owner authorization URL capture is unavailable");
    this.close();
    unavailable();
  }

  #settle() {
    if (this.#boundPromise === null && this.#waiters.size === 0) return;
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const waiter of waiters) {
      if (this.#binding) waiter.resolve(this.#binding);
      else waiter.reject(this.#failure ?? new Error("AGY owner authorization URL capture is unavailable"));
    }
  }

  // Resolves once exactly one authorization URL is bound, and rejects on
  // observer failure, child substitution, or close. It never presents the URL:
  // the caller must still prove callback and egress readiness before showing
  // anything to the owner.
  whenBound() {
    this.#boundPromise ??= new Promise((resolve, reject) => {
      if (this.#binding) { resolve(this.#binding); return; }
      if (this.#failure || this.#closed) {
        reject(this.#failure ?? new Error("AGY owner authorization URL capture is unavailable"));
        return;
      }
      this.#waiters.add({ resolve, reject });
    });
    return this.#boundPromise;
  }

  // Only the future exact-instance callback coordinator may consume this
  // binding. A UI must not show its URL on capture alone: the sandbox relay,
  // host broker, and bounded Google egress are still separate prerequisites.
  takeForBoundLiveTransport(transport) {
    if (this.#closed || this.#taken || !this.#binding ||
        transport !== this.#transport ||
        !sameIdentity(this.#identity, exactIdentity(transport))) unavailable();
    const binding = this.#binding;
    this.#binding = null;
    this.#taken = true;
    return binding;
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#binding = null;
    this.#settle();
    this.#transport?.clearAgyAuthStdout?.();
    this.#transport?.clearAgyBrowserStderr?.();
  }
}
