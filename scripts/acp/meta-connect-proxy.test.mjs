import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { OPENROUTER_CONNECT_AUTHORITY, XAI_CONNECT_AUTHORITY,
  startMetaConnectProxy, startPinnedConnectProxy } from "./meta-connect-proxy.mjs";

function request(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let response = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.end(payload));
    socket.on("data", (chunk) => { response += chunk; });
    socket.once("end", () => resolve(response));
    socket.once("error", reject);
  });
}

test("the Meta CONNECT proxy rejects every non-admitted local request and removes its socket", async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-meta-proxy-test-"));
  chmodSync(root, 0o700);
  const socketPath = join(root, "proxy.sock");
  const proxy = await startMetaConnectProxy({ socketPath, rejectBurst: 8 });
  try {
    assert.match(await request(socketPath, "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"), /405/);
    assert.match(
      await request(socketPath, "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"),
      /403/,
    );
    const { remainingPeers, ...snapshot } = proxy.snapshot();
    assert.equal(remainingPeers >= 0 && remainingPeers <= 1, true);
    assert.deepEqual(snapshot, {
      type: "isolated-netns-unix-connect-proxy",
      connectAuthority: "api.meta.ai:443",
      acceptedConnections: 0,
      rejectedAuthorities: 1,
      rejectedMalformed: 0,
      rejectedNonConnect: 1,
      total: 2,
      upstreamErrors: 0,
      rateLimited: 0, peerLimited: 0, diagnosticsTruncated: false,
      rejectedAuthorityCounts: { "example.com:443": 1 },
      rejectedMethodCounts: { GET: 1 },
      overflow: false,
    });
    const closed = await proxy.close();
    assert.equal(closed.closed, true);
    assert.equal(closed.socketRemoved, true);
    assert.equal(closed.remainingPeers, 0);
    assert.equal(closed.closeError, null);
    assert.strictEqual(await proxy.close(), closed);
    assert.equal(existsSync(socketPath), false);
  } finally {
    await proxy.close();
    rmSync(root, { recursive: true });
  }
});

test("the OpenRouter CONNECT route rejects Meta and all unselected authorities", async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-openrouter-proxy-test-"));
  chmodSync(root, 0o700);
  const socketPath = join(root, "proxy.sock");
  const proxy = await startPinnedConnectProxy({ socketPath, connectAuthority: OPENROUTER_CONNECT_AUTHORITY });
  try {
    assert.match(await request(socketPath,
      "CONNECT api.meta.ai:443 HTTP/1.1\r\nHost: api.meta.ai:443\r\n\r\n"), /403/);
    assert.match(await request(socketPath,
      "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"), /403/);
    assert.equal(proxy.snapshot().connectAuthority, OPENROUTER_CONNECT_AUTHORITY);
    assert.equal(proxy.snapshot().acceptedConnections, 0);
    assert.equal(proxy.snapshot().rejectedAuthorities, 2);
    assert.equal((await proxy.close()).socketRemoved, true);
  } finally {
    await proxy.close();
    rmSync(root, { recursive: true });
  }
});

test("the xAI prompt-only CONNECT route rejects token refresh and every unselected authority", async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-xai-proxy-test-"));
  chmodSync(root, 0o700);
  const socketPath = join(root, "proxy.sock");
  const proxy = await startPinnedConnectProxy({ socketPath, connectAuthority: XAI_CONNECT_AUTHORITY });
  try {
    assert.match(await request(socketPath,
      "CONNECT auth.x.ai:443 HTTP/1.1\r\nHost: auth.x.ai:443\r\n\r\n"), /403/);
    assert.match(await request(socketPath,
      "CONNECT openrouter.ai:443 HTTP/1.1\r\nHost: openrouter.ai:443\r\n\r\n"), /403/);
    assert.equal(proxy.snapshot().connectAuthority, XAI_CONNECT_AUTHORITY);
    assert.equal(proxy.snapshot().acceptedConnections, 0);
    assert.equal(proxy.snapshot().rejectedAuthorities, 2);
    assert.equal((await proxy.close()).socketRemoved, true);
  } finally {
    await proxy.close();
    rmSync(root, { recursive: true });
  }
});

test("rejection capacity refills without a permanent lifetime latch", async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-proxy-refill-"));
  const socketPath = join(root, "proxy.sock");
  let now = 0;
  const proxy = await startMetaConnectProxy({ socketPath, rejectBurst: 1, refillMs: 1000, now: () => now });
  try {
    assert.match(await request(socketPath, "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"), /405/);
    assert.match(await request(socketPath, "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"), /503/);
    for (let i = 0; i < 140; i++) {
      now += 1000;
      assert.match(await request(socketPath, "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"), /405/);
    }
    assert.equal(proxy.snapshot().total, 142);
    assert.equal(proxy.snapshot().rateLimited, 1);
  } finally {
    assert.equal((await proxy.close()).remainingPeers, 0);
    rmSync(root, { recursive: true });
  }
});

test("the Meta CONNECT proxy fails closed before creating an upstream peer past its peer bound", async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-meta-proxy-peer-bound-test-"));
  chmodSync(root, 0o700);
  const socketPath = join(root, "proxy.sock");
  const proxy = await startMetaConnectProxy({ socketPath, maxPeers: 1 });
  try {
    assert.match(
      await request(socketPath, "CONNECT api.meta.ai:443 HTTP/1.1\r\nHost: api.meta.ai:443\r\n\r\n"),
      /503/,
    );
    const snapshot = proxy.snapshot();
    assert.equal(snapshot.acceptedConnections, 0);
    assert.equal(snapshot.upstreamErrors, 0);
    assert.equal(snapshot.overflow, true);
    assert.equal(snapshot.remainingPeers <= 1, true);
    assert.equal((await proxy.close()).remainingPeers, 0);
  } finally {
    await proxy.close();
    rmSync(root, { recursive: true });
  }
});
