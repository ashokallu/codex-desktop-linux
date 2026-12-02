import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PI_XAI_CONNECT_AUTHORITY, startPiXaiConnectProxy } from "./host-pi-xai-connect-proxy.mjs";

async function fixture(callback) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-xai-proxy-test-"));
  try { await callback(path.join(root, "bridge.sock")); }
  finally { await rm(root, { recursive: true, force: false }); }
}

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

test("permits only exact api.x.ai:443 CONNECT and closes owned peers", async () => fixture(async (socketPath) => {
  const upstreamServer = createServer((socket) => socket.on("data", () => socket.end()));
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstreamServer.address().port;
  const calls = [];
  const proxy = await startPiXaiConnectProxy({ socketPath,
    connectUpstream({ host, port }) {
      calls.push({ host, port });
      return connect({ host: "127.0.0.1", port: upstreamPort });
    },
  });
  try {
    assert.equal(PI_XAI_CONNECT_AUTHORITY, "api.x.ai:443");
    const denied = await request(socketPath, "CONNECT auth.x.ai:443 HTTP/1.1\r\nHost: auth.x.ai\r\n\r\n");
    assert.match(denied, /403 Forbidden/);
    assert.deepEqual(calls, []);
    const accepted = await request(socketPath, "CONNECT api.x.ai:443 HTTP/1.1\r\nHost: api.x.ai\r\n\r\nx");
    assert.match(accepted, /200 Connection Established/);
    assert.deepEqual(calls, [{ host: "api.x.ai", port: 443 }]);
    assert.equal(proxy.snapshot().acceptedConnections, 1);
    assert.equal(proxy.snapshot().rejectedAuthorities, 1);
  } finally {
    const closed = await proxy.close();
    assert.equal(closed.closed, true);
    assert.equal(closed.socketRemoved, true);
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
}));

test("rejects ordinary HTTP methods without opening provider egress", async () => fixture(async (socketPath) => {
  let dialed = false;
  const proxy = await startPiXaiConnectProxy({ socketPath,
    connectUpstream() { dialed = true; throw new Error("unexpected provider dial"); },
  });
  try {
    const denied = await request(socketPath, "GET http://api.x.ai/v1/models HTTP/1.1\r\nHost: api.x.ai\r\n\r\n");
    assert.match(denied, /405 Method Not Allowed/);
    assert.equal(dialed, false);
  } finally { assert.equal((await proxy.close()).socketRemoved, true); }
}));

test("a long session keeps tunnelling past the former lifetime event total", async () => fixture(async (socketPath) => {
  const upstreamServer = createServer((socket) => socket.on("data", () => socket.end()));
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const proxy = await startPiXaiConnectProxy({ socketPath,
    connectUpstream: () => connect({ host: "127.0.0.1", port: upstreamServer.address().port }) });
  try {
    // The former lifetime total of 64 events, refusals included, answered
    // every later CONNECT of the session with 503.
    for (let round = 0; round < 3; round += 1) {
      for (let index = 0; index < 40; index += 1) {
        assert.match(await request(socketPath, "CONNECT auth.x.ai:443 HTTP/1.1\r\nHost: auth.x.ai\r\n\r\n"), /403 Forbidden/);
      }
      for (let index = 0; index < 10; index += 1) {
        assert.match(await request(socketPath, "CONNECT api.x.ai:443 HTTP/1.1\r\nHost: api.x.ai\r\n\r\nx"), /200 Connection Established/);
      }
    }
    const snapshot = proxy.snapshot();
    assert.equal(snapshot.total, 150);
    assert.equal(snapshot.acceptedConnections, 30);
    assert.equal(snapshot.rejectedAuthorities, 120);
    assert.equal(snapshot.overflow, false);
  } finally {
    assert.equal((await proxy.close()).closed, true);
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
}));
