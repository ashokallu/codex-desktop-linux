import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { Socket, connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PI_META_CONNECT_AUTHORITY, startPiMetaConnectProxy } from "./host-pi-meta-connect-proxy.mjs";

async function request(socketPath, payload) {
  const socket = connect(socketPath);
  return new Promise((resolve, reject) => {
    let output = "";
    socket.once("error", reject);
    socket.on("data", (part) => { output += part.toString("utf8"); });
    socket.once("close", () => resolve(output));
    socket.once("connect", () => socket.write(payload));
  });
}

async function withProxy(options, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-meta-proxy-test-"));
  const socketPath = path.join(root, "bridge.sock");
  const upstream = createServer((socket) => socket.on("data", () => socket.end()));
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = await startPiMetaConnectProxy({ socketPath, ...options });
  try {
    await run({ proxy, socketPath, upstreamPort: upstream.address().port });
  } finally {
    const closed = await proxy.close();
    assert.equal(closed.closed, true);
    assert.equal(closed.socketRemoved, true);
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true });
  }
}

test(`Pi meta CONNECT allows only ${PI_META_CONNECT_AUTHORITY}`, async () => {
  const calls = [];
  await withProxy({
    connectUpstream({ host, port }) {
      calls.push({ host, port });
      throw new Error("rejected authority must never dial");
    },
  }, async ({ socketPath }) => {
    assert.match(await request(socketPath,
      `CONNECT api.x.ai:443 HTTP/1.1\r\nHost: api.x.ai:443\r\n\r\n`), /403 Forbidden/);
    assert.deepEqual(calls, []);
    assert.match(await request(socketPath,
      `GET https://${PI_META_CONNECT_AUTHORITY}/v1/models HTTP/1.1\r\nHost: ${PI_META_CONNECT_AUTHORITY}\r\n\r\n`),
      /405 Method Not Allowed/);
    assert.deepEqual(calls, []);
  });
});

test("Pi meta CONNECT dials the authority as-is on the healthy path", async () => {
  const calls = [];
  let upstreamPort = 0;
  await withProxy({
    // Record the whole options object. A destructuring signature here drops the
    // family flag, which is how a wrapper that discarded `autoSelectFamily` at an
    // intermediate hop shipped looking guarded.
    connectUpstream(options) {
      calls.push({ ...options });
      return connect({ host: "127.0.0.1", port: upstreamPort });
    },
  }, async ({ proxy, socketPath, upstreamPort: port }) => {
    upstreamPort = port;
    assert.match(await request(socketPath,
      `CONNECT ${PI_META_CONNECT_AUTHORITY} HTTP/1.1\r\nHost: ${PI_META_CONNECT_AUTHORITY}\r\n\r\nx`),
      /200 Connection Established/);
    // The terminal dial must carry the family pin, not merely the authority.
    assert.deepEqual(calls, [{ host: "api.meta.ai", port: 443, autoSelectFamily: false }]);
    assert.equal(proxy.snapshot().acceptedConnections, 1);
    assert.equal(proxy.snapshot().rejectedAuthorities, 0);
  });
});

test("Pi meta CONNECT falls back to the resolved IPv4 address when the default dial fails", async () => {
  const calls = [];
  let upstreamPort = 0;
  await withProxy({
    upstreamAttemptTimeoutMs: 1_000,
    lookupUpstream: async (host) => {
      assert.equal(host, "api.meta.ai");
      return [{ address: "127.0.0.1", family: 4 }];
    },
    connectUpstream(options) {
      calls.push({ ...options });
      if (options.host !== "127.0.0.1") throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      return connect({ host: "127.0.0.1", port: upstreamPort });
    },
  }, async ({ proxy, socketPath, upstreamPort: port }) => {
    upstreamPort = port;
    assert.match(await request(socketPath,
      `CONNECT ${PI_META_CONNECT_AUTHORITY} HTTP/1.1\r\nHost: ${PI_META_CONNECT_AUTHORITY}\r\n\r\nx`),
      /200 Connection Established/);
    assert.deepEqual(calls, [
      { host: "api.meta.ai", port: 443, autoSelectFamily: false },
      { host: "127.0.0.1", port: 443, family: 4 },
    ]);
    assert.equal(proxy.snapshot().acceptedConnections, 1);
    assert.equal(proxy.snapshot().upstreamErrors, 0);
  });
});

test("Pi meta CONNECT answers 502 when every dial attempt fails", async () => {
  await withProxy({
    upstreamAttemptTimeoutMs: 200,
    lookupUpstream: async () => [{ address: "127.0.0.1", family: 4 }],
    connectUpstream() { throw Object.assign(new Error("down"), { code: "ECONNREFUSED" }); },
  }, async ({ proxy, socketPath }) => {
    assert.match(await request(socketPath,
      `CONNECT ${PI_META_CONNECT_AUTHORITY} HTTP/1.1\r\nHost: ${PI_META_CONNECT_AUTHORITY}\r\n\r\n`),
      /502 Bad Gateway/);
    assert.equal(proxy.snapshot().acceptedConnections, 0);
    assert.equal(proxy.snapshot().upstreamErrors, 1);
  });
});

test("Pi meta CONNECT answers 502 when dials hang and DNS is down", async () => {
  const strays = [];
  const started = Date.now();
  await withProxy({
    upstreamAttemptTimeoutMs: 50,
    lookupUpstream: async () => { throw Object.assign(new Error("no dns"), { code: "ENOTFOUND" }); },
    connectUpstream() {
      const socket = new Socket();
      strays.push(socket);
      return socket;
    },
  }, async ({ proxy, socketPath }) => {
    assert.match(await request(socketPath,
      `CONNECT ${PI_META_CONNECT_AUTHORITY} HTTP/1.1\r\nHost: ${PI_META_CONNECT_AUTHORITY}\r\n\r\n`),
      /502 Bad Gateway/);
    assert.equal(proxy.snapshot().upstreamErrors, 1);
  });
  assert.ok(Date.now() - started < 5_000, "hung dial must be bounded");
  assert.equal(strays.length, 1);
  assert.equal(strays[0].destroyed, true);
});
