import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import tls from "node:tls";
import https from "node:https";
import { spawnSync } from "node:child_process";
import { createQwenUpstream } from "./host-qwen-upstream.mjs";

const endpoint = "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/chat/completions";
async function fixture(t, { hold = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mm-tls-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const key = path.join(root, "key.pem"), cert = path.join(root, "cert.pem");
  assert.equal(spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key,
    "-out", cert, "-days", "1", "-subj", "/CN=token-plan.maas.qwencloudapi.com",
    "-addext", "subjectAltName=DNS:token-plan.maas.qwencloudapi.com"], { stdio: "ignore" }).status, 0);
  let dials = 0, received = 0;
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => {
    received++; res.writeHead(200); res.write("local-only stream"); if (!hold) res.end();
  });
  const peers = new Set();
  server.on("connection", peer => { peers.add(peer); peer.once("close", () => peers.delete(peer)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { for (const peer of peers) peer.destroy(); await new Promise(resolve => server.close(resolve)); });
  const channel = await createQwenUpstream({
    connectTcp(options) {
      assert.deepEqual(options, { host: "token-plan.maas.qwencloudapi.com", port: 443, autoSelectFamily: false });
      dials++; return net.connect({ host: "127.0.0.1", port: server.address().port, autoSelectFamily: false });
    }, connectTls(options) {
      assert.equal(options.servername, "token-plan.maas.qwencloudapi.com");
      assert.equal(options.rejectUnauthorized, true); return tls.connect({ ...options, ca: fs.readFileSync(cert) });
    } });
  t.after(() => channel.close());
  const abort = new AbortController();
  return { channel, abort, counts: () => ({ dials, received }),
    send: (url = endpoint) => channel.fetchUpstream(url, { method: "POST", redirect: "error", signal: abort.signal,
      headers: { "content-type": "application/json" }, body: "unit-only" }) };
}

test("Qwen uses the owned TLS socket and exact configured authority", async t => {
  const f = await fixture(t);
  const response = await f.send();
  assert.equal(await new Response(response.body).text(), "local-only stream");
  assert.deepEqual(f.counts(), { dials: 1, received: 1 });
  assert.equal((await f.channel.close()).confirmedEmpty, true);
});

test("Qwen rejects alternate endpoints before transport", async t => {
  const f = await fixture(t);
  for (const url of ["https://api.xiaomiqwen.com/v1/chat/completions", endpoint + "?redirect=1", endpoint.replace("https:", "http:")])
    await assert.rejects(f.send(url), /REQUEST_INVALID/);
  assert.deepEqual(f.counts(), { dials: 0, received: 0 });
});

test("Qwen stream cancellation revokes real egress and leaves no active response", async t => {
  const f = await fixture(t, { hold: true });
  const response = await f.send();
  const rejected = assert.rejects(new Response(response.body).text());
  f.abort.abort(); await rejected; f.channel.revoke();
  await assert.rejects(f.send(), /REVOKED/);
  assert.equal((await f.channel.close()).confirmedEmpty, true);
  assert.equal(f.channel.snapshot().activeResponses, 0);
  assert.equal(f.counts().dials, 1);
});
