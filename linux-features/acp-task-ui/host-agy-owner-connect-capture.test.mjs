import assert from "node:assert/strict";
import { test } from "node:test";
import { AgyOwnerConnectUrlCapture } from "./host-agy-owner-connect-capture.mjs";
import { AGY_CONNECT_OWNER_ACTION } from "./host-agy-runtime.mjs";

const AUTH_METHODS = [{ id: "oauth-personal", type: "agent", name: "Personal OAuth" }];
const STATE = "owner-state-0123456789";
const CALLBACK = "http://127.0.0.1:51234/";
const AUTH_URL = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=${STATE}&redirect_uri=${encodeURIComponent(CALLBACK)}`;
const STDOUT_PREFIX = "Open the following link to authenticate the ACP server: ";

class FakeOwnerTransport {
  identity = { executable: "/usr/bin/bwrap", pid: 81234,
    processGroupId: 81234, startTicks: "12345678" };
  closed = false;
  #stdout = null;
  #browser = null;
  #pending = null;
  clearCount = 0;

  constructor(pending = null) { this.#pending = pending; }
  hasExactLiveIdentity() { return !this.closed; }
  onAgyAuthStdout(handler) {
    this.#stdout = handler;
    if (this.#pending) handler(this.#pending);
  }
  onAgyBrowserStderr(handler) { this.#browser = handler; }
  clearAgyAuthStdout() { this.#stdout = null; this.clearCount += 1; }
  clearAgyBrowserStderr() { this.#browser = null; this.clearCount += 1; }
  sendStdout(line) { this.#stdout?.(Buffer.from(line)); }
  sendBrowser(url) { this.#browser?.(url); }
}

function capture(transport, methods = AUTH_METHODS) {
  return new AgyOwnerConnectUrlCapture({ transport, authMethods: methods,
    ownerAction: AGY_CONNECT_OWNER_ACTION }).attach();
}

test("AGY owner Connect captures one exact stdout URL after method and child identity binding", () => {
  const transport = new FakeOwnerTransport();
  const pending = capture(transport);
  transport.sendStdout(`${STDOUT_PREFIX}${AUTH_URL}`);
  const binding = pending.takeForBoundLiveTransport(transport);
  assert.equal(binding.authorizationUrl, AUTH_URL);
  assert.equal(binding.callbackOrigin, "http://127.0.0.1:51234");
  assert.equal(binding.state, STATE);
  assert.throws(() => pending.takeForBoundLiveTransport(transport), /unavailable/);
  pending.close();
  assert.equal(transport.clearCount, 2);
});

test("AGY owner Connect handles a URL emitted before observers finish attaching", () => {
  const transport = new FakeOwnerTransport(Buffer.from(`${STDOUT_PREFIX}${AUTH_URL}`));
  const pending = capture(transport);
  assert.equal(pending.takeForBoundLiveTransport(transport).authorizationUrl, AUTH_URL);
  pending.close();
});

test("AGY owner Connect deduplicates identical stdout and browser markers but rejects a second URL", () => {
  const transport = new FakeOwnerTransport();
  const pending = capture(transport);
  transport.sendStdout(`${STDOUT_PREFIX}${AUTH_URL}`);
  transport.sendBrowser(AUTH_URL);
  assert.equal(pending.takeForBoundLiveTransport(transport).state, STATE);
  pending.close();

  const secondTransport = new FakeOwnerTransport();
  const second = capture(secondTransport);
  secondTransport.sendBrowser(AUTH_URL);
  assert.throws(() => secondTransport.sendStdout(`${STDOUT_PREFIX}${AUTH_URL.replace(STATE, "different-state-0123456789")}`),
    /unavailable/);
  assert.throws(() => second.takeForBoundLiveTransport(secondTransport), /unavailable/);
  assert.equal(secondTransport.clearCount, 2);
});

test("AGY owner Connect rejects implicit actions, unadvertised auth, and child substitution", () => {
  const transport = new FakeOwnerTransport();
  assert.throws(() => new AgyOwnerConnectUrlCapture({ transport, authMethods: AUTH_METHODS,
    ownerAction: "refresh-models" }), /unavailable/);
  assert.throws(() => capture(transport, [{ id: "oauth-enterprise", type: "agent", name: "Enterprise" }]),
    /did not advertise/);
  const pending = capture(transport);
  transport.sendStdout(`${STDOUT_PREFIX}${AUTH_URL}`);
  transport.identity = { ...transport.identity, startTicks: "87654321" };
  assert.throws(() => pending.takeForBoundLiveTransport(transport), /unavailable/);
  pending.close();
});

test("AGY owner Connect does not retain a URL after close or malformed callback binding", () => {
  const transport = new FakeOwnerTransport();
  const pending = capture(transport);
  assert.throws(() => transport.sendBrowser("https://accounts.google.com/o/oauth2/v2/auth?state=bad"),
    /unavailable/);
  pending.close();
  assert.throws(() => pending.takeForBoundLiveTransport(transport), /unavailable/);
});
