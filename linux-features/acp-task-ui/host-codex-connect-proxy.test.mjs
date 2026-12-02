import assert from "node:assert/strict";
import { mkdtemp, rmdir } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startCodexConnectProxy } from "./host-codex-connect-proxy.mjs";

async function connectThrough(socketPath, authority) {
  const client = connect(socketPath);
  try {
    return await new Promise((resolve, reject) => {
      client.once("error", reject);
      client.once("close", () => resolve("closed"));
      client.on("data", (chunk) => resolve(chunk.toString().split("\r\n")[0]));
      client.once("connect", () =>
        client.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    });
  } catch (error) {
    return error.code ?? "error";
  } finally {
    client.destroy();
  }
}

test("a long session keeps opening provider connections past the former lifetime total", async () => {
  const upstream = createServer((socket) => socket.end());
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const directory = await mkdtemp(path.join(tmpdir(), "codex-proxy-long-"));
  const socketPath = path.join(directory, "codex.sock");
  let dials = 0;
  const proxy = await startCodexConnectProxy({ socketPath,
    dial: () => { dials += 1; return connect(upstream.address().port, "127.0.0.1"); } });
  try {
    // The former lifetime total of 96 connections, refusals included, reset
    // every connection after it for the rest of the session.
    for (let round = 0; round < 3; round++) {
      for (let index = 0; index < 60; index++) {
        assert.match(await connectThrough(socketPath, "ab.chatgpt.com:443"), /403 Forbidden/);
      }
      for (let index = 0; index < 40; index++) {
        assert.match(await connectThrough(socketPath, "chatgpt.com:443"), /200 Connection Established/);
      }
    }
    const snapshot = proxy.snapshot();
    assert.equal(dials, 120);
    assert.equal(snapshot.accepted, 120);
    assert.equal(snapshot.denied, 180);
    assert.equal(snapshot.total, 300);
    assert.equal(snapshot.peerLimited, 0);
    assert.equal((await proxy.close()).closed, true);
  } finally {
    await proxy.close();
    await rmdir(directory);
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("refused labels stay bounded and sanitized while their sum stays exact", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-proxy-labels-"));
  const socketPath = path.join(directory, "codex.sock");
  const proxy = await startCodexConnectProxy({ socketPath,
    dial() { throw new Error("an unpinned authority must never be dialed"); } });
  try {
    for (let index = 0; index < 40; index++) {
      assert.match(await connectThrough(socketPath, `host-${index}.example:443`), /403 Forbidden/);
    }
    assert.match(await connectThrough(socketPath, `${"x".repeat(200)}:443`), /403 Forbidden/);
    const { denied, deniedByAuthority } = proxy.snapshot();
    assert.equal(denied, 41);
    assert.equal(Object.keys(deniedByAuthority).length, 33);
    assert.equal(deniedByAuthority.other, 9);
    assert.equal(Object.keys(deniedByAuthority).every((key) => key.length <= 104), true);
    assert.equal(Object.values(deniedByAuthority).reduce((sum, count) => sum + count, 0), denied);
  } finally {
    await proxy.close();
    await rmdir(directory);
  }
});
