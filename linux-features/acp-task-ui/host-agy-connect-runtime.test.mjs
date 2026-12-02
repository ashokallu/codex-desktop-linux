import assert from "node:assert/strict";
import test from "node:test";
import { AgyAuthorizationUrlCapture } from "./host-agy-connect-runtime.mjs";

const REDIRECT = "http://127.0.0.1:41713/";
const STATE = "opaque-library-state-1234567890";
const URL = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=${encodeURIComponent(REDIRECT)}&state=${STATE}`;

function transport() {
  return { closed: false, identity: { pid: 24011, processGroupId: 24011,
    startTicks: "21849251", executable: "/usr/bin/bwrap" } };
}

test("AGY captures one bounded auth URL from its exact live transport without other stderr", () => {
  const owner = transport();
  const capture = new AgyAuthorizationUrlCapture(owner);
  capture.push(Buffer.from("AGY server startup\nOpen in browser: https://accounts.google.com/o/oauth2/v2/au"));
  capture.push(Buffer.from(`th?response_type=code&redirect_uri=${encodeURIComponent(REDIRECT)}&state=${STATE}\n`));
  const handoff = capture.takeForLiveTransport(owner);
  assert.equal(handoff.authorizationUrl, URL);
  assert.equal(handoff.callbackOrigin, "http://127.0.0.1:41713");
  assert.equal(handoff.callbackPath, "/");
  assert.throws(() => capture.takeForLiveTransport(owner), /authorization handoff is unavailable/);
  assert.throws(() => capture.push(Buffer.from(`${URL}\n`)), /authorization handoff is unavailable/);
  capture.close();
});

test("AGY handoff rejects substituted process, closed process, and duplicate URLs", () => {
  const owner = transport();
  const capture = new AgyAuthorizationUrlCapture(owner);
  capture.push(Buffer.from(`${URL}\n`));
  assert.throws(() => capture.takeForLiveTransport(transport()), /authorization handoff is unavailable/);
  owner.closed = true;
  assert.throws(() => capture.takeForLiveTransport(owner), /authorization handoff is unavailable/);
  const duplicateOwner = transport();
  const duplicate = new AgyAuthorizationUrlCapture(duplicateOwner);
  assert.throws(() => duplicate.push(Buffer.from(`${URL}\n${URL}\n`)),
    /authorization handoff is unavailable/);
  assert.throws(() => duplicate.takeForLiveTransport(duplicateOwner), /authorization handoff is unavailable/);
});

test("AGY handoff rejects oversized, malformed, and secret-bearing stderr without echo", () => {
  const bad = [
    Buffer.from("x".repeat(8193)),
    Buffer.from("x".repeat(65537)),
    Buffer.from(`${URL}&state=substituted\n`),
    Buffer.from(`https://attacker.invalid/?code=private-authorization-code\n${URL}&redirect_uri=http://evil.invalid\n`),
  ];
  for (const frame of bad) {
    const owner = transport();
    const capture = new AgyAuthorizationUrlCapture(owner);
    let error;
    try { capture.push(frame); } catch (caught) { error = caught; }
    assert.ok(error instanceof Error);
    assert.equal(error.message, "AGY personal OAuth authorization handoff is unavailable");
    assert.doesNotMatch(error.message, /code|state|accounts\.google\.com|private-authorization-code/);
  }
});
