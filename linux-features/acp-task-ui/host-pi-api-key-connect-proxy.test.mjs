import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { Socket, connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PI_API_KEY_CONNECT_AUTHORITIES, startPiApiKeyConnectProxy } from "./host-pi-api-key-connect-proxy.mjs";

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

test("Pi offline discovery refuses an allowed CONNECT before DNS or dialing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-api-key-offline-"));
  const socketPath = path.join(root, "bridge.sock");
  let lookups = 0, dials = 0;
  const proxy = await startPiApiKeyConnectProxy({ socketPath, providerId: "deepseek", offline: true,
    lookupUpstream: async () => { lookups += 1; return []; },
    connectUpstream: () => { dials += 1; throw Error('unexpected dial'); },
  });
  try {
    assert.match(await request(socketPath,
      "CONNECT api.deepseek.com:443 HTTP/1.1\r\nHost: api.deepseek.com:443\r\n\r\n"), /403 Forbidden/);
    assert.equal(lookups, 0);
    assert.equal(dials, 0);
    assert.equal(proxy.snapshot().offlineRejected, 1);
    assert.equal(proxy.snapshot().acceptedConnections, 0);
  } finally {
    assert.equal((await proxy.close()).socketRemoved, true);
    await rm(root, { recursive: true });
  }
});

for (const [providerId, authority] of Object.entries(PI_API_KEY_CONNECT_AUTHORITIES)) {
  test(`Pi ${providerId} CONNECT allows only ${authority}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-api-key-proxy-test-"));
    const socketPath = path.join(root, "bridge.sock");
    const upstream = createServer((socket) => socket.on("data", () => socket.end()));
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const calls = [];
    const proxy = await startPiApiKeyConnectProxy({ socketPath, providerId,
      connectUpstream(options) {
        // Record the whole options object: a hostname dial that omits
        // autoSelectFamily would be dropped by a destructuring signature here.
        calls.push({ ...options });
        return connect({ host: "127.0.0.1", port: upstream.address().port });
      },
    });
    try {
      const other = providerId === "deepseek" ? "token-plan-sgp.xiaomimimo.com:443" : "api.deepseek.com:443";
      assert.match(await request(socketPath, `CONNECT ${other} HTTP/1.1\r\nHost: ${other}\r\n\r\n`),
        /403 Forbidden/);
      assert.deepEqual(calls, []);
      assert.match(await request(socketPath, `GET https://${authority}/v1/models HTTP/1.1\r\nHost: ${authority}\r\n\r\n`),
        /405 Method Not Allowed/);
      assert.deepEqual(calls, []);
      assert.match(await request(socketPath, `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\nx`),
        /200 Connection Established/);
      assert.deepEqual(calls, [{ host: authority.split(":")[0], port: 443, autoSelectFamily: false }]);
      assert.equal(proxy.snapshot().acceptedConnections, 1);
      assert.equal(proxy.snapshot().rejectedAuthorities, 1);
    } finally {
      const closed = await proxy.close();
      assert.equal(closed.closed, true);
      assert.equal(closed.socketRemoved, true);
      await new Promise((resolve) => upstream.close(resolve));
      await rm(root, { recursive: true });
    }
  });
}

test("Pi deepseek CONNECT falls back to the resolved IPv4 address when the default dial fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-api-key-proxy-test-"));
  const socketPath = path.join(root, "bridge.sock");
  const upstream = createServer((socket) => socket.on("data", () => socket.end()));
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const calls = [];
  const proxy = await startPiApiKeyConnectProxy({ socketPath, providerId: "deepseek",
    upstreamAttemptTimeoutMs: 1_000,
    lookupUpstream: async (host) => {
      assert.equal(host, "api.deepseek.com");
      return [{ address: "127.0.0.1", family: 4 }];
    },
    connectUpstream(options) {
      calls.push({ ...options });
      if (options.host !== "127.0.0.1") throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      return connect({ host: "127.0.0.1", port: upstream.address().port });
    },
  });
  try {
    assert.match(await request(socketPath,
      "CONNECT api.deepseek.com:443 HTTP/1.1\r\nHost: api.deepseek.com:443\r\n\r\nx"),
      /200 Connection Established/);
    assert.deepEqual(calls, [
      { host: "api.deepseek.com", port: 443, autoSelectFamily: false },
      { host: "127.0.0.1", port: 443, family: 4 },
    ]);
    assert.equal(proxy.snapshot().acceptedConnections, 1);
    assert.equal(proxy.snapshot().upstreamErrors, 0);
  } finally {
    const closed = await proxy.close();
    assert.equal(closed.closed, true);
    assert.equal(closed.socketRemoved, true);
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true });
  }
});

test("Pi deepseek CONNECT answers 502 when every dial attempt fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-api-key-proxy-test-"));
  const socketPath = path.join(root, "bridge.sock");
  const proxy = await startPiApiKeyConnectProxy({ socketPath, providerId: "deepseek",
    upstreamAttemptTimeoutMs: 200,
    lookupUpstream: async () => [{ address: "127.0.0.1", family: 4 }],
    connectUpstream() { throw Object.assign(new Error("down"), { code: "ECONNREFUSED" }); },
  });
  try {
    assert.match(await request(socketPath,
      "CONNECT api.deepseek.com:443 HTTP/1.1\r\nHost: api.deepseek.com:443\r\n\r\n"),
      /502 Bad Gateway/);
    assert.equal(proxy.snapshot().acceptedConnections, 0);
    assert.equal(proxy.snapshot().upstreamErrors, 1);
  } finally {
    const closed = await proxy.close();
    assert.equal(closed.closed, true);
    await rm(root, { recursive: true });
  }
});

test("Pi deepseek CONNECT bounds hung dials and destroys stray sockets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-api-key-proxy-test-"));
  const socketPath = path.join(root, "bridge.sock");
  const strays = [];
  const proxy = await startPiApiKeyConnectProxy({ socketPath, providerId: "deepseek",
    upstreamAttemptTimeoutMs: 50,
    lookupUpstream: async () => { throw Object.assign(new Error("no dns"), { code: "ENOTFOUND" }); },
    connectUpstream() {
      const socket = new Socket();
      strays.push(socket);
      return socket;
    },
  });
  const started = Date.now();
  try {
    assert.match(await request(socketPath,
      "CONNECT api.deepseek.com:443 HTTP/1.1\r\nHost: api.deepseek.com:443\r\n\r\n"),
      /502 Bad Gateway/);
    assert.equal(proxy.snapshot().upstreamErrors, 1);
  } finally {
    const closed = await proxy.close();
    assert.equal(closed.closed, true);
    await rm(root, { recursive: true });
  }
  assert.ok(Date.now() - started < 5_000, "hung dial must be bounded");
  assert.equal(strays.length, 1);
  assert.equal(strays[0].destroyed, true);
});
