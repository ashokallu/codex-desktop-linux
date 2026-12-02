import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { lstat, mkdir, mkdtemp, open, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import test from 'node:test';
import { createOpenCodeProxyCertificate, OPENCODE_PROXY_PLACEHOLDER, startOpenCodeCredentialProxy } from './opencode-credential-proxy.mjs';

const authority = 'api.deepseek.com:443';
const host = 'api.deepseek.com';

test('the in-memory leaf certificate is valid only for the selected provider', () => {
  const pair = createOpenCodeProxyCertificate(host);
  const certificate = new X509Certificate(pair.certificate);
  assert.equal(certificate.verify(certificate.publicKey), true);
  assert.equal(certificate.checkHost(host), host);
  assert.equal(certificate.checkHost('other.example'), undefined);
  assert.equal(certificate.ca, false);
  assert.doesNotMatch(pair.certificate, /PRIVATE KEY/);
});

test('the proxy binds through a short alias when its published socket path is long', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opencode-long-socket-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'long-'.repeat(20));
  await mkdir(directory, { mode: 0o700 });
  const socketPath = path.join(directory, 'provider.sock');
  assert.ok(Buffer.byteLength(socketPath) > 107);
  const proxy = await startOpenCodeCredentialProxy({ socketPath, connectAuthority: authority,
    credential: 'synthetic-credential' });
  const dir = await open(directory, 'r');
  t.after(async () => { await proxy.close(); await dir.close(); });
  const status = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath: `/proc/self/fd/${dir.fd}/provider.sock`, method: 'GET', path: '/' },
      response => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
    request.once('error', reject); request.end();
  });
  assert.equal(status, 405);
  assert.equal((await proxy.close()).closed, true);
  await assert.rejects(lstat(socketPath), { code: 'ENOENT' });
});

test('the proxy preserves an existing or replaced socket path', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opencode-proxy-owned-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 'provider.sock');
  await writeFile(socketPath, 'existing');
  await assert.rejects(startOpenCodeCredentialProxy({ socketPath, connectAuthority: authority,
    credential: 'synthetic-credential' }), /could not start/);
  assert.equal(await readFile(socketPath, 'utf8'), 'existing');
  await unlink(socketPath);
  const proxy = await startOpenCodeCredentialProxy({ socketPath, connectAuthority: authority,
    credential: 'synthetic-credential' });
  await unlink(socketPath);
  await writeFile(socketPath, 'replacement');
  assert.equal((await proxy.close()).closed, false);
  assert.equal(await readFile(socketPath, 'utf8'), 'replacement');
});

async function fixture(t, { status = 200, upgradeStatus = 101 } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opencode-auth-proxy-'));
  const upstreamCert = createOpenCodeProxyCertificate(host), seen = [];
  const upstream = https.createServer({ key: upstreamCert.key, cert: upstreamCert.certificate }, (request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      seen.push({ path: request.url, authorization: request.headers.authorization,
        apiKey: request.headers['x-api-key'], googleKey: request.headers['x-goog-api-key'], body });
      response.writeHead(status, { 'content-type': 'text/event-stream',
        'x-untrusted-debug': 'synthetic-owner-secret', 'x-request-id': 'fixture-request' });
      response.end(status === 200 ? 'data: fixture\n\n' : 'synthetic-owner-secret');
    });
  });
  upstream.on('upgrade', (request, socket) => {
    seen.push({ path: request.url, authorization: request.headers.authorization, upgrade: true });
    if (upgradeStatus !== 101) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\nsynthetic-owner-secret'); return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nfixture');
    socket.on('data', chunk => socket.write(chunk));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const socketPath = path.join(root, 'provider.sock');
  const proxy = await startOpenCodeCredentialProxy({ socketPath, connectAuthority: authority,
    credential: 'synthetic-owner-secret', requestUpstream: (options, callback) => {
      assert.equal(options.autoSelectFamily, false);
      return https.request({ ...options, hostname: '127.0.0.1', port: upstream.address().port,
        servername: host, ca: upstreamCert.certificate }, callback);
    }, connectUpstream: options => {
      assert.equal(options.autoSelectFamily, false);
      return tlsConnect({ ...options, host: '127.0.0.1', port: upstream.address().port,
        servername: host, ca: upstreamCert.certificate });
    } });
  t.after(async () => { await proxy.close(); await new Promise(resolve => upstream.close(resolve));
    await rm(root, { recursive: true, force: true }); });
  return { proxy, socketPath, seen };
}

async function call(f, { requestedAuthority = authority, method = 'POST', url = '/v1/chat/completions',
  authorization = `Bearer ${OPENCODE_PROXY_PLACEHOLDER}`, apiKey = undefined, googleKey = undefined } = {}) {
  const tunnel = http.request({ socketPath: f.socketPath, method: 'CONNECT', path: requestedAuthority });
  const { response, socket, head } = await new Promise((resolve, reject) => {
    tunnel.once('connect', (response, socket, head) => resolve({ response, socket, head }));
    tunnel.once('error', reject); tunnel.end();
  });
  if (response.statusCode !== 200) { socket.destroy(); return { status: response.statusCode, body: '' }; }
  assert.equal(head.length, 0);
  const secure = tlsConnect({ socket, servername: host, ca: f.proxy.certificate });
  await new Promise((resolve, reject) => { secure.once('secureConnect', resolve); secure.once('error', reject); });
  return await new Promise((resolve, reject) => {
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => secure;
    const request = http.request({ method, path: url, agent,
      headers: { host, ...(authorization === null ? {} : { authorization }),
        ...(apiKey === undefined ? {} : { 'x-api-key': apiKey }),
        ...(googleKey === undefined ? {} : { 'x-goog-api-key': googleKey }), 'content-type': 'application/json', connection: 'close' } }, response => {
      let body = ''; response.setEncoding('utf8'); response.on('data', chunk => { body += chunk; });
      response.once('end', () => resolve({ status: response.statusCode, body, headers: response.headers }));
      response.once('error', reject);
    });
    request.once('error', reject); request.end('{"model":"fixture"}');
  });
}

test('the host injects only its selected credential, and never exposes it in diagnostics', async t => {
  const f = await fixture(t);
  const result = await call(f);
  assert.equal(result.status, 200);
  assert.match(result.body, /fixture/);
  assert.equal(result.headers['x-request-id'], 'fixture-request');
  assert.equal(result.headers['x-untrusted-debug'], undefined);
  assert.equal(f.seen[0].authorization, 'Bearer synthetic-owner-secret');
  assert.equal(f.seen[0].path, '/v1/chat/completions');
  assert.equal(f.proxy.snapshot().overflow, false);
  assert.equal(f.proxy.snapshot().rejectedNonConnect, 0);
  assert.equal(f.proxy.snapshot().upstreamErrors, 0);
  assert.doesNotMatch(JSON.stringify(f.proxy.snapshot()), /synthetic-owner-secret/);
});

test('the proxy rejects a different authority, credential and non-inference path', async t => {
  const f = await fixture(t);
  assert.equal((await call(f, { requestedAuthority: 'evil.example:443' })).status, 403);
  assert.equal((await call(f, { authorization: 'Bearer wrong-placeholder' })).status, 403);
  assert.equal((await call(f, { url: '/v1/reflect-headers' })).status, 403);
  assert.equal((await call(f, { url: '/private/../v1/chat/completions' })).status, 403);
  assert.equal(f.seen.length, 0);
});

test('closing the broker drains open tunnels and is safe to retry', async t => {
  const f = await fixture(t);
  const tunnel = http.request({ socketPath: f.socketPath, method: 'CONNECT', path: authority });
  const socket = await new Promise((resolve, reject) => {
    tunnel.once('connect', (_response, connection) => resolve(connection));
    tunnel.once('error', reject); tunnel.end();
  });
  socket.on('error', () => {});
  const [first, repeated] = await Promise.all([f.proxy.close(), f.proxy.close()]);
  assert.equal(first.closed, true);
  assert.equal(first.remainingPeers, 0);
  assert.equal(first.activeRequests, 0);
  assert.deepEqual(repeated, first);
  assert.deepEqual(await f.proxy.close(), first);
});

test('WebSocket response streams use the same credential substitution', async t => {
  const f = await fixture(t);
  const tunnel = http.request({ socketPath: f.socketPath, method: 'CONNECT', path: authority });
  const socket = await new Promise((resolve, reject) => {
    tunnel.once('connect', (response, socket) => response.statusCode === 200 ? resolve(socket) : reject(Error('CONNECT failed')));
    tunnel.once('error', reject); tunnel.end();
  });
  const secure = tlsConnect({ socket, servername: host, ca: f.proxy.certificate });
  await new Promise((resolve, reject) => { secure.once('secureConnect', resolve); secure.once('error', reject); });
  const response = await new Promise((resolve, reject) => {
    let data = '';
    secure.on('data', chunk => { data += chunk; if (data.includes('fixture')) resolve(data); });
    secure.once('error', reject);
    secure.write(`GET /v1/responses HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer ${OPENCODE_PROXY_PLACEHOLDER}\r\n\r\n`);
  });
  assert.match(response, /^HTTP\/1\.1 101/u);
  assert.equal(f.seen[0].authorization, 'Bearer synthetic-owner-secret');
  secure.destroy();
});

test('a failed WebSocket handshake cannot echo the owner credential', async t => {
  const f = await fixture(t, { upgradeStatus: 401 });
  const tunnel = http.request({ socketPath: f.socketPath, method: 'CONNECT', path: authority });
  const socket = await new Promise((resolve, reject) => {
    tunnel.once('connect', (_response, socket) => resolve(socket)); tunnel.once('error', reject); tunnel.end();
  });
  const secure = tlsConnect({ socket, servername: host, ca: f.proxy.certificate });
  await new Promise((resolve, reject) => { secure.once('secureConnect', resolve); secure.once('error', reject); });
  const response = await new Promise((resolve, reject) => {
    let data = ''; secure.on('data', chunk => { data += chunk; });
    secure.once('end', () => resolve(data)); secure.once('error', reject);
    secure.write(`GET /v1/responses HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer ${OPENCODE_PROXY_PLACEHOLDER}\r\n\r\n`);
  });
  assert.match(response, /^HTTP\/1\.1 502/u);
  assert.doesNotMatch(response, /synthetic-owner-secret/);
  secure.destroy();
});

test('Anthropic-style API-key headers are substituted and upstream errors cannot echo secrets', async t => {
  const f = await fixture(t, { status: 401 });
  const result = await call(f, { url: '/v1/messages', authorization: null, apiKey: OPENCODE_PROXY_PLACEHOLDER });
  assert.equal(result.status, 401);
  assert.equal(f.seen[0].apiKey, 'synthetic-owner-secret');
  assert.doesNotMatch(result.body, /synthetic-owner-secret/);
});


test('the provider proxy handles Google model requests without exposing its credential', async t => {
  const f = await fixture(t);
  const response = await call(f, { authorization: null, googleKey: OPENCODE_PROXY_PLACEHOLDER,
    url: '/zen/v1/models/gemini-3.8-flash:streamGenerateContent?alt=sse' });
  assert.equal(response.status, 200);
  assert.equal(f.seen[0].googleKey, 'synthetic-owner-secret');
  assert.equal((await call(f, { authorization: null, googleKey: 'wrong',
    url: '/zen/v1/models/gemini-3.8-flash:streamGenerateContent' })).status, 403);
});
