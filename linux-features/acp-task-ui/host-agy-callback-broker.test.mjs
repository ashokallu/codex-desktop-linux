import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AgyHostCallbackBroker } from "./host-agy-callback-broker.mjs";

const STATE = "opaque-callback-fixture-1234567890";
const CODE = "synthetic-code-fixture";

function child() {
  return { closed: false, identity: { pid: 24011, processGroupId: 24011,
    startTicks: "21849251", executable: "/usr/bin/bwrap" },
  hasExactLiveIdentity() { return !this.closed; } };
}

async function fixture() {
  const bridgeRoot = await mkdtemp(path.join(os.tmpdir(), "agy-callback-bridge-test-"));
  const bridgeSocket = path.join(bridgeRoot, "agy-callback.sock");
  const seen = [];
  const sandbox = createServer((request, response) => {
    seen.push(request.url);
    response.writeHead(204);
    response.end("provider-secret-must-not-reach-browser");
  });
  await new Promise((resolve) => sandbox.listen(bridgeSocket, resolve));
  await chmod(bridgeSocket, 0o600);
  const reserve = createServer();
  await new Promise((resolve) => reserve.listen(0, "127.0.0.1", resolve));
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const owner = child();
  const binding = { callbackOrigin: `http://127.0.0.1:${port}`, callbackPath: "/", state: STATE };
  return { bridgeRoot, sandbox, seen, port, owner, binding };
}

function callback(port, route) {
  return new Promise((resolve, reject) => {
    const outgoing = request({ hostname: "127.0.0.1", port, path: route, method: "GET",
      agent: false }, (incoming) => {
      let body = "";
      incoming.on("data", (chunk) => { body += chunk; });
      incoming.once("end", () => resolve({ status: incoming.statusCode, body }));
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

async function release(fixture, broker) {
  await broker?.close();
  await new Promise((resolve) => fixture.sandbox.close(resolve));
  await rm(fixture.bridgeRoot, { recursive: true });
}

test("one matching callback crosses only the private socket and hides the sandbox response", async () => {
  const setup = await fixture();
  let broker;
  try {
    broker = new AgyHostCallbackBroker({ transport: setup.owner, binding: setup.binding,
      bridgeRoot: setup.bridgeRoot, lifetimeMs: 5_000, forwardMs: 1_000 });
    await broker.start();
    const wrong = await callback(setup.port, `/?code=${CODE}&state=substituted`);
    assert.equal(wrong.status, 400);
    assert.deepEqual(setup.seen, []);
    const right = await callback(setup.port, `/?code=${CODE}&state=${STATE}`);
    assert.equal(right.status, 200);
    assert.doesNotMatch(right.body, /provider-secret|synthetic-code|opaque-callback/);
    assert.deepEqual(setup.seen, [`/?code=${CODE}&state=${STATE}`]);
    assert.deepEqual({ used: broker.status.used, rejectedRequests: broker.status.rejectedRequests },
      { used: true, rejectedRequests: 1 });
  } finally { await release(setup, broker); }
});

test("substituted child identity blocks relay without echoing code or state", async () => {
  const setup = await fixture();
  let broker;
  try {
    broker = new AgyHostCallbackBroker({ transport: setup.owner, binding: setup.binding,
      bridgeRoot: setup.bridgeRoot, lifetimeMs: 5_000, forwardMs: 1_000 });
    await broker.start();
    setup.owner.identity = { ...setup.owner.identity, startTicks: "999" };
    const response = await callback(setup.port, `/?code=${CODE}&state=${STATE}`);
    assert.equal(response.status, 400);
    assert.deepEqual(setup.seen, []);
    assert.doesNotMatch(response.body, /synthetic-code|opaque-callback/);
  } finally { await release(setup, broker); }
});

test("bridge socket and lifetime must be private and finite before host listening", async () => {
  const setup = await fixture();
  let broker;
  try {
    await chmod(path.join(setup.bridgeRoot, "agy-callback.sock"), 0o666);
    broker = new AgyHostCallbackBroker({ transport: setup.owner, binding: setup.binding,
      bridgeRoot: setup.bridgeRoot, lifetimeMs: 5_000 });
    await assert.rejects(broker.start(), /callback relay is unavailable/);
    assert.equal(broker.status.listening, false);
    assert.throws(() => new AgyHostCallbackBroker({ transport: setup.owner,
      binding: setup.binding, bridgeRoot: setup.bridgeRoot, lifetimeMs: 1_000_000 }),
    /callback relay is unavailable/);
  } finally { await release(setup, broker); }
});

test("owner cancellation closes an unfinished callback connection", async () => {
  const setup = await fixture();
  let broker;
  let held;
  try {
    broker = new AgyHostCallbackBroker({ transport: setup.owner, binding: setup.binding,
      bridgeRoot: setup.bridgeRoot, lifetimeMs: 5_000 });
    await broker.start();
    held = connect(setup.port, "127.0.0.1");
    await new Promise((resolve, reject) => {
      held.once("connect", resolve);
      held.once("error", reject);
    });
    held.write("GET /?code=unfinished HTTP/1.1\r\n");
    const closed = await Promise.race([
      broker.close().then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 500)),
    ]);
    assert.equal(closed, true);
    assert.equal(broker.status.closed, true);
    assert.equal(broker.status.listening, false);
  } finally {
    held?.destroy();
    await release(setup, broker);
  }
});
