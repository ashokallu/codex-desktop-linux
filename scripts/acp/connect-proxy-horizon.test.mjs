import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPinnedConnectProxy } from "./meta-connect-proxy.mjs";
import { startGrokAuthConnectProxy, startGrokConnectProxy } from "./grok-connect-proxy.mjs";

test('Grok OAuth authority is available only to the renewal proxy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'grok-auth-proxy-'));
  const upstream = net.createServer(socket => socket.pipe(socket));
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const dials = [];
  const options = { connectUpstream: ({ host }) => {
    dials.push(host); return net.connect({ host: '127.0.0.1', port: upstream.address().port });
  } };
  const ordinaryPath = join(root, 'ordinary.sock'), authPath = join(root, 'auth.sock');
  const ordinary = await startGrokConnectProxy(ordinaryPath, options);
  const auth = await startGrokAuthConnectProxy(authPath, options);
  const request = async (socketPath, authority) => {
    const socket = net.connect(socketPath); await once(socket, 'connect');
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    const [response] = await once(socket, 'data'); socket.destroy();
    return String(response);
  };
  try {
    assert.match(await request(ordinaryPath, 'auth.x.ai:443'), /403/);
    assert.match(await request(authPath, 'other.invalid:443'), /403/);
    assert.match(await request(authPath, 'auth.x.ai:443'), /200/);
    assert.deepEqual(dials, ['auth.x.ai']);
  } finally {
    await ordinary.close(); await auth.close();
    await new Promise(resolve => upstream.close(resolve)); rmSync(root, { recursive: true });
  }
});

for (const kind of ["pinned", "grok"]) test(`${kind}: rejection flood cannot starve provider; tunnels survive refill and close drains peers`, async () => {
  const root = mkdtempSync(join(tmpdir(), "proxy-horizon-"));
  const socketPath = join(root, "proxy.sock");
  const upstream = net.createServer((socket) => socket.pipe(socket));
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const original = net.connect;
  let now = 0, dials = 0;
  const authority = kind === "grok" ? "code.grok.com:443" : "api.deepseek.com:443";
  // No provider traffic: replace only the production dial with a local echo peer.
  net.connect = (options, ...args) => {
    if (typeof options === "object" && options.host) {
      assert.equal(`${options.host}:${options.port}`, authority);
      dials++;
      return original({ host: "127.0.0.1", port: upstream.address().port });
    }
    return original(options, ...args);
  };
  syncBuiltinESMExports();
  const policy = { connectBurst: 1, rejectBurst: 1, refillMs: 1000, now: () => now };
  const proxy = kind === "grok" ? await startGrokConnectProxy(socketPath, policy) :
    await startPinnedConnectProxy({ socketPath, connectAuthority: authority, ...policy });
  const request = async (target) => {
    const socket = original(socketPath);
    await once(socket, "connect");
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    const [bytes] = await once(socket, "data");
    return { socket, response: String(bytes) };
  };
  try {
    for (const status of [403, 503]) {
      const r = await request("blocked.invalid:443");
      assert.match(r.response, new RegExp(String(status))); r.socket.destroy();
    }
    let active;
    for (let i = 0; i < 140; i++) {
      now += 1000;
      active = await request(authority);
      assert.match(active.response, /200/);
      if (i < 139) { active.socket.destroy(); await once(active.socket, "close"); }
    }
    now += 100_000;
    active.socket.write("still-alive");
    assert.equal(String((await once(active.socket, "data"))[0]), "still-alive");
    assert.equal(dials, 140);
    assert.equal(proxy.snapshot().rateLimited, 1);
    const closed = await proxy.close();
    assert.equal(closed.closed, true); assert.equal(closed.remainingPeers, 0);
    active.socket.destroy();
  } finally {
    await proxy.close();
    net.connect = original; syncBuiltinESMExports();
    await new Promise((resolve) => upstream.close(resolve));
    rmSync(root, { recursive: true });
  }
});
