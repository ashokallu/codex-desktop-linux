import assert from "node:assert/strict";
import { mkdtemp, rmdir } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startClaudeConnectProxy } from "./host-claude-connect-proxy.mjs";

test("an unproven proxy close retries pending peers without reopening the server", async () => {
  const upstream = createServer(() => {});
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const directory = await mkdtemp(path.join(tmpdir(), "claude-proxy-retry-"));
  let holdUpstream = true;
  const proxy = await startClaudeConnectProxy({
    socketPath: path.join(directory, "claude.sock"),
    dial() {
      const socket = connect(upstream.address().port, "127.0.0.1");
      const destroy = socket.destroy.bind(socket);
      socket.destroy = (...args) => holdUpstream ? socket : destroy(...args);
      return socket;
    },
  });
  const client = connect(path.join(directory, "claude.sock"));
  try {
    const accepted = new Promise((resolve, reject) => {
      client.once("error", reject);
      client.on("data", (chunk) => {
        if (chunk.toString().includes("200 Connection Established")) resolve();
      });
    });
    await new Promise((resolve) => client.once("connect", resolve));
    client.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
    await accepted;
    const first = await proxy.close();
    assert.equal(first.closed, false);
    assert.equal(first.remainingPeers > 0, true);
    holdUpstream = false;
    const second = await proxy.close();
    assert.equal(second.closed, true);
    assert.equal(second.socketRemoved, true);
    assert.equal(second.closeAttempts, 2);
    assert.equal((await proxy.close()).closed, true);
  } finally {
    holdUpstream = false;
    client.destroy();
    await proxy.close();
    await rmdir(directory);
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("a refused authority is counted and named without ever being dialed", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "claude-proxy-denied-"));
  let dialled = 0;
  const proxy = await startClaudeConnectProxy({
    socketPath: path.join(directory, "claude.sock"),
    dial() { dialled += 1; throw new Error("an unpinned authority must never be dialed"); },
  });
  try {
    for (const authority of ["mcp-proxy.anthropic.com:443", "mcp-proxy.anthropic.com:443",
      "statsig.example:443"]) {
      const client = connect(path.join(directory, "claude.sock"));
      const refused = new Promise((resolve, reject) => {
        client.once("error", reject);
        client.on("data", (chunk) => {
          if (chunk.toString().includes("403 Forbidden")) resolve();
        });
      });
      await new Promise((resolve) => client.once("connect", resolve));
      client.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
      await refused;
      client.destroy();
    }
    const snapshot = proxy.snapshot();
    assert.equal(dialled, 0);
    assert.equal(snapshot.accepted, 0);
    assert.equal(snapshot.denied, 3);
    assert.deepEqual({ ...snapshot.deniedByAuthority },
      { "mcp-proxy.anthropic.com:443": 2, "statsig.example:443": 1 });
    assert.deepEqual({ ...snapshot.acceptedByAuthority }, {});
    const closed = await proxy.close();
    assert.equal(closed.closed, true);
    assert.deepEqual({ ...closed.deniedByAuthority },
      { "mcp-proxy.anthropic.com:443": 2, "statsig.example:443": 1 });
  } finally {
    await proxy.close();
    await rmdir(directory);
  }
});

test("every refusal path is accounted for by name, including a non-CONNECT request", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "claude-proxy-accounting-"));
  const proxy = await startClaudeConnectProxy({
    socketPath: path.join(directory, "claude.sock"),
    dial() { throw new Error("an unpinned authority must never be dialed"); },
  });
  try {
    const client = connect(path.join(directory, "claude.sock"));
    const refused = new Promise((resolve, reject) => {
      client.once("error", reject);
      client.on("data", (chunk) => {
        if (chunk.toString().includes("405")) resolve();
      });
    });
    await new Promise((resolve) => client.once("connect", resolve));
    client.write("GET /debug HTTP/1.1\r\nHost: api.anthropic.com\r\n\r\n");
    await refused;
    client.destroy();
    const snapshot = proxy.snapshot();
    // The discovery gate cross-checks these sums, so an unlabelled refusal
    // would make a real confinement failure indistinguishable from noise.
    assert.equal(snapshot.denied, 1);
    assert.deepEqual({ ...snapshot.deniedByAuthority }, { "non-connect-request": 1 });
    assert.equal(Object.values(snapshot.deniedByAuthority)
      .reduce((sum, count) => sum + count, 0), snapshot.denied);
    assert.equal(Object.values(snapshot.acceptedByAuthority)
      .reduce((sum, count) => sum + count, 0), snapshot.accepted);
  } finally {
    await proxy.close();
    await rmdir(directory);
  }
});

async function connectThrough(socketPath, authority) {
  const client = connect(socketPath);
  try {
    const status = await new Promise((resolve, reject) => {
      client.once("error", reject);
      client.once("close", () => resolve("closed"));
      client.on("data", (chunk) => resolve(chunk.toString().split("\r\n")[0]));
      client.once("connect", () =>
        client.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    });
    return status;
  } catch (error) {
    return error.code ?? "error";
  } finally {
    client.destroy();
  }
}

test("refused connector retries never spend the API connections of a long session", async () => {
  const upstream = createServer((socket) => socket.end());
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const directory = await mkdtemp(path.join(tmpdir(), "claude-proxy-long-"));
  const socketPath = path.join(directory, "claude.sock");
  const proxy = await startClaudeConnectProxy({ socketPath,
    dial: () => connect(upstream.address().port, "127.0.0.1") });
  try {
    // Claude Code 2.1.285 made 122 refused CONNECTs in a 25-second session;
    // the former lifetime total of 128 then reset every new API connection.
    for (let round = 0; round < 3; round++) {
      for (let index = 0; index < 150; index++) {
        assert.match(await connectThrough(socketPath, "mcp-proxy.anthropic.com:443"), /403 Forbidden/);
      }
      assert.match(await connectThrough(socketPath, "api.anthropic.com:443"), /200 Connection Established/);
    }
    const snapshot = proxy.snapshot();
    assert.equal(snapshot.accepted, 3);
    assert.equal(snapshot.denied, 450);
    assert.equal(snapshot.peerLimited, 0);
  } finally {
    await proxy.close();
    await rmdir(directory);
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("an upstream dial never races a refused IPv6 attempt against the IPv4 handshake", async () => {
  // On a host whose IPv6 egress is refused, Node's happy-eyeballs starts the AAAA
  // attempt and its refusal aborts the in-flight IPv4 handshake, so the bridge
  // answers 502 and Claude Code reports ERR_PROXY_TUNNEL. The dial must therefore
  // pin one family. Proven here because the other bridge tests stub `dial` with a
  // zero-argument function and can never observe this options object.
  const upstream = createServer((socket) => socket.end());
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const directory = await mkdtemp(path.join(tmpdir(), "claude-proxy-family-"));
  const socketPath = path.join(directory, "claude.sock");
  const dialled = [];
  const proxy = await startClaudeConnectProxy({ socketPath,
    dial: (options) => { dialled.push(options); return connect(upstream.address().port, "127.0.0.1"); } });
  try {
    assert.match(await connectThrough(socketPath, "api.anthropic.com:443"), /200 Connection Established/);
    assert.equal(dialled.length, 1);
    assert.deepEqual(dialled[0], { host: "api.anthropic.com", port: 443, autoSelectFamily: false });
  } finally {
    await proxy.close();
    await rmdir(directory);
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("refused authority labels stay bounded while their sum stays exact", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "claude-proxy-labels-"));
  const socketPath = path.join(directory, "claude.sock");
  const proxy = await startClaudeConnectProxy({ socketPath,
    dial() { throw new Error("an unpinned authority must never be dialed"); } });
  try {
    for (let index = 0; index < 40; index++) {
      assert.match(await connectThrough(socketPath, `host-${index}.example:443`), /403 Forbidden/);
    }
    const { denied, deniedByAuthority } = proxy.snapshot();
    assert.equal(denied, 40);
    assert.equal(Object.keys(deniedByAuthority).length, 33);
    assert.equal(deniedByAuthority.other, 8);
    assert.equal(Object.values(deniedByAuthority).reduce((sum, count) => sum + count, 0), denied);
  } finally {
    await proxy.close();
    await rmdir(directory);
  }
});
