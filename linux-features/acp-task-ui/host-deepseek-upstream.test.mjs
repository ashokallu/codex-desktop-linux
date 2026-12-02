import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { createDeepSeekUpstream } from './host-deepseek-upstream.mjs';

const endpoint = 'https://api.deepseek.com/anthropic/v1/messages';
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw Error('local TLS fixture deadline');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
async function fixture(t, { handler = (_req, res) => res.end('local stream'),
  trust = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-tls-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const key = path.join(root, 'key.pem'), cert = path.join(root, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=api.deepseek.com',
    '-addext', 'subjectAltName=DNS:api.deepseek.com'], { stdio: 'ignore' });
  assert.equal(generated.status, 0, 'local-only ephemeral TLS fixture');
  let received = 0, dials = 0, requests = 0;
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    received++; handler(req, res);
  });
  const peers = new Set();
  server.on('connection', peer => { peers.add(peer); peer.once('close', () => peers.delete(peer)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const peer of peers) peer.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  const channel = await createDeepSeekUpstream({
    connectTcp(options) {
      assert.deepEqual(options, { host: 'api.deepseek.com', port: 443, autoSelectFamily: false });
      dials++;
      return net.connect({ host: '127.0.0.1', port: server.address().port, autoSelectFamily: false });
    },
    connectTls(options) {
      assert.equal(options.servername, 'api.deepseek.com');
      assert.equal(options.rejectUnauthorized, true);
      return tls.connect({ ...options, ...(trust ? { ca: fs.readFileSync(cert) } : {}) });
    },
    request(url, options, callback) {
      assert.equal(url, endpoint);
      assert.ok(options.agent instanceof https.Agent, 'HTTPS must use the owned Agent, never agent:false');
      assert.notEqual(options.agent, https.globalAgent);
      requests++;
      return https.request(url, options, callback);
    },
  });
  t.after(() => channel.close());
  const signal = new AbortController();
  const send = (url = endpoint) => channel.fetchUpstream(url, { method: 'POST', redirect: 'error',
    signal: signal.signal, headers: { 'content-type': 'application/json', 'x-api-key': 'unit-only-placeholder' },
    body: JSON.stringify({ message: 'unit-only-payload' }) });
  return { channel, signal, send, counts: () => ({ received, dials, requests }) };
}

test('real HTTPS uses its owned TLS socket', async t => {
  const f = await fixture(t);
  const response = await f.send();
  assert.equal(response.status, 200);
  assert.equal(await new Response(response.body).text(), 'local stream');
  await until(() => f.channel.snapshot().activeResponses === 0);
  assert.deepEqual(f.counts(), { received: 1, dials: 1, requests: 1 });
  assert.equal((await f.channel.close()).confirmedEmpty, true);
});

test('only the fixed Messages URL can acquire an HTTPS socket', async t => {
  const f = await fixture(t);
  for (const url of ['https://example.invalid/', endpoint + '?redirect=1', endpoint.replace('https:', 'http:')]) {
    await assert.rejects(f.send(url), /REQUEST_INVALID/);
  }
  assert.deepEqual(f.counts(), { received: 0, dials: 0, requests: 0 });
});

test('TLS trust remains enforced before an HTTP request reaches the server', async t => {
  const f = await fixture(t, { trust: false });
  await assert.rejects(f.send());
  assert.deepEqual(f.counts(), { received: 0, dials: 1, requests: 1 });
  assert.equal((await f.channel.close()).confirmedEmpty, true);
});

test('revocation cancels a real active provider response and forbids another dial', async t => {
  const f = await fixture(t, { handler(_req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: unit-only\n\n');
  } });
  const response = await f.send();
  assert.equal(f.channel.snapshot().activeResponses, 1);
  const consumed = new Response(response.body).text();
  const rejected = assert.rejects(consumed);
  f.signal.abort();
  await rejected;
  f.channel.revoke();
  await assert.rejects(f.send(), /REVOKED/);
  assert.equal((await f.channel.close()).confirmedEmpty, true);
  assert.equal(f.counts().dials, 1);
  assert.equal(f.channel.snapshot().activeResponses, 0);
});

test('an upstream error has one charged request and no implicit retry or redirect', async t => {
  const f = await fixture(t, { handler(_req, res) { res.writeHead(503); res.end('unit-only failure'); } });
  const response = await f.send();
  assert.equal(response.ok, false); assert.equal(response.status, 503);
  await response.body.cancel();
  assert.equal((await f.channel.close()).confirmedEmpty, true);
  assert.deepEqual(f.counts(), { received: 1, dials: 1, requests: 1 });
});
