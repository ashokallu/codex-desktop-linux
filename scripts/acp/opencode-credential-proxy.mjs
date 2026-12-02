// The sandbox sees only a placeholder. This host-owned proxy substitutes the
// selected provider credential after terminating the sandbox's TLS connection,
// then verifies TLS independently when it connects to that provider.
import { randomBytes, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import https from 'node:https';
import { TLSSocket, connect as tlsConnect, createSecureContext } from 'node:tls';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import {
  META_CONNECT_AUTHORITY, OPENROUTER_CONNECT_AUTHORITY, DEEPSEEK_CONNECT_AUTHORITY,
  ZAI_CODING_CONNECT_AUTHORITY, XAI_CONNECT_AUTHORITY, OPENCODE_GO_CONNECT_AUTHORITY,
  MINIMAX_CONNECT_AUTHORITY, XIAOMI_CONNECT_AUTHORITY, ALIBABA_TOKEN_PLAN_CONNECT_AUTHORITY,
  KIMI_GLOBAL_CONNECT_AUTHORITY, LONGCAT_CONNECT_AUTHORITY,
} from './meta-connect-proxy.mjs';
import { createConnectBudget, incrementCounter } from './connect-budget.mjs';
import { listenOnPrivateSocketAlias } from './opencode-shell-broker.mjs';

export const OPENCODE_PROXY_PLACEHOLDER = 'codex-desktop-provider-proxy-placeholder';
const AUTHORITIES = new Set([META_CONNECT_AUTHORITY, OPENROUTER_CONNECT_AUTHORITY,
  DEEPSEEK_CONNECT_AUTHORITY, ZAI_CODING_CONNECT_AUTHORITY, XAI_CONNECT_AUTHORITY,
  OPENCODE_GO_CONNECT_AUTHORITY, MINIMAX_CONNECT_AUTHORITY, XIAOMI_CONNECT_AUTHORITY,
  ALIBABA_TOKEN_PLAN_CONNECT_AUTHORITY, KIMI_GLOBAL_CONNECT_AUTHORITY, LONGCAT_CONNECT_AUTHORITY, 'chatgpt.com:443']);
const MAX_BODY = 64 * 1024 * 1024;
const MAX_PEERS = 128;
const HOP_HEADERS = new Set(['connection', 'proxy-connection', 'proxy-authorization',
  'proxy-authenticate', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade']);

function lengthBytes(value) {
  if (value < 128) return Buffer.from([value]);
  const parts = [];
  while (value > 0) { parts.unshift(value & 255); value = Math.floor(value / 256); }
  return Buffer.from([0x80 | parts.length, ...parts]);
}
function der(tag, ...parts) {
  const value = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), lengthBytes(value.length), value]);
}
const sequence = (...parts) => der(0x30, ...parts);
const oid = (...bytes) => der(0x06, Buffer.from(bytes));
function asnTime(date) {
  const year = date.getUTCFullYear(), full = year >= 2050 || year < 1950;
  const prefix = String(full ? year : year % 100).padStart(full ? 4 : 2, '0');
  const suffix = [date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(),
    date.getUTCMinutes(), date.getUTCSeconds()].map(value => String(value).padStart(2, '0')).join('');
  return der(full ? 0x18 : 0x17, Buffer.from(prefix + suffix + 'Z'));
}

// Node owns the key in memory; no CA or private key is written into the
// sandbox. The short-lived self-signed leaf is trusted only by this child.
export function createOpenCodeProxyCertificate(hostname, now = Date.now()) {
  if (typeof hostname !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/u.test(hostname) ||
      !Number.isFinite(now)) throw TypeError('invalid OpenCode proxy hostname');
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithm = sequence(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
  const name = sequence(der(0x31, sequence(oid(0x55, 0x04, 0x03), der(0x0c, Buffer.from(hostname)))));
  let serial = randomBytes(16);
  serial[serial.length - 1] |= 1;
  while (serial.length > 1 && serial[0] === 0 && serial[1] < 0x80) serial = serial.subarray(1);
  if (serial[0] & 0x80) serial = Buffer.concat([Buffer.from([0]), serial]);
  const extensions = sequence(
    sequence(oid(0x55, 0x1d, 0x13), der(0x01, Buffer.from([0xff])), der(0x04, sequence())),
    sequence(oid(0x55, 0x1d, 0x11), der(0x04, sequence(der(0x82, Buffer.from(hostname))))),
  );
  const body = sequence(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), algorithm, name,
    sequence(asnTime(new Date(now - 60_000)), asnTime(new Date(now + 366 * 24 * 60 * 60_000))),
    name, publicKey.export({ format: 'der', type: 'spki' }), der(0xa3, extensions));
  const certificate = sequence(body, algorithm, der(0x03, Buffer.from([0]), sign('sha256', body, privateKey)));
  const pem = '-----BEGIN CERTIFICATE-----\n' + certificate.toString('base64').match(/.{1,64}/gu).join('\n') +
    '\n-----END CERTIFICATE-----\n';
  return Object.freeze({ certificate: pem, key: privateKey.export({ format: 'pem', type: 'pkcs8' }) });
}

function providerPath(value, method, upgrade = false) {
  if (typeof value !== 'string' || value.length > 8192 || !value.startsWith('/') ||
      /[\x00-\x20\x7f\\#%]/u.test(value)) return false;
  if (value.split('?')[0].split('/').some(part => part === '.' || part === '..')) return false;
  let parsed;
  try { parsed = new URL(value, 'https://provider.invalid'); } catch { return false; }
  if (parsed.origin !== 'https://provider.invalid' || parsed.pathname.split('/').includes('..')) return false;
  if (upgrade) return method === 'GET' && /\/responses$/u.test(parsed.pathname);
  return method === 'POST' && (/\/(?:chat\/completions|completions|responses|messages)$/u.test(parsed.pathname) ||
    /\/models\/[A-Za-z0-9._-]+:(?:streamGenerateContent|generateContent)$/u.test(parsed.pathname)) ||
    method === 'GET' && /\/models(?:\/[A-Za-z0-9._-]+)?$/u.test(parsed.pathname);
}

function forwardedHeaders(request, hostname, credential, upgrade = false) {
  const authorization = request.headers.authorization;
  const key = request.headers['x-api-key'];
  const googleKey = request.headers['x-goog-api-key'];
  if (authorization !== `Bearer ${OPENCODE_PROXY_PLACEHOLDER}` && key !== OPENCODE_PROXY_PLACEHOLDER &&
      googleKey !== OPENCODE_PROXY_PLACEHOLDER) return null;
  const headers = { host: hostname };
  for (const [name, value] of Object.entries(request.headers)) {
    if (name === 'host' || name === 'authorization' || name === 'x-api-key' || name === 'x-goog-api-key' || name === 'cookie' ||
        HOP_HEADERS.has(name) || value === undefined) continue;
    const text = Array.isArray(value) ? value.join(', ') : String(value);
    if (text.length > 16_384 || /[\r\n\0]/u.test(text)) return null;
    headers[name] = text;
  }
  if (authorization === `Bearer ${OPENCODE_PROXY_PLACEHOLDER}`) headers.authorization = `Bearer ${credential}`;
  if (key === OPENCODE_PROXY_PLACEHOLDER) headers['x-api-key'] = credential;
  if (googleKey === OPENCODE_PROXY_PLACEHOLDER) headers['x-goog-api-key'] = credential;
  if (upgrade) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; }
  return headers;
}

export async function startOpenCodeCredentialProxy({ socketPath, connectAuthority, credential,
  requestUpstream = https.request, connectUpstream = tlsConnect } = {}) {
  if (!path.isAbsolute(socketPath ?? '') || !AUTHORITIES.has(connectAuthority) ||
      typeof credential !== 'string' || !credential || Buffer.byteLength(credential) > 65_536 ||
      /[\r\n\0]/u.test(credential) || typeof requestUpstream !== 'function' || typeof connectUpstream !== 'function')
    throw TypeError('invalid OpenCode credential proxy');
  const directory = await lstat(path.dirname(socketPath));
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid() ||
      (directory.mode & 0o077) !== 0) throw Error('OpenCode credential proxy needs a private directory');
  const hostname = connectAuthority.slice(0, -4);
  const { certificate, key } = createOpenCodeProxyCertificate(hostname);
  const context = createSecureContext({ key, cert: certificate });
  const peers = new Set(), upstreams = new Set();
  const budget = createConnectBudget();
  let closing = false, closePromise = null, serverClosePromise = null, closedResult = null;
  let acceptedConnections = 0, rejectedAuthorities = 0, rejectedNonConnect = 0, rejectedMalformed = 0;
  let rateLimited = 0, peerLimited = 0, upstreamErrors = 0, total = 0, overflow = false;
  const track = (set, socket) => { set.add(socket); socket.once('close', () => set.delete(socket)); return socket; };
  const refuse = response => { if (!response.headersSent) { response.writeHead(403); response.end(); } else response.destroy(); };
  const inner = createServer((request, response) => {
    const headers = forwardedHeaders(request, hostname, credential);
    if (closing || !providerPath(request.url, request.method) || headers === null) return refuse(response);
    let bytes = 0, upstream;
    try {
      upstream = requestUpstream({ hostname, port: 443, servername: hostname, method: request.method,
        path: request.url, headers, agent: false, autoSelectFamily: false, timeout: 12 * 60 * 60_000 }, result => {
        if (result.statusCode < 200 || result.statusCode >= 300) {
          const status = result.statusCode >= 400 && result.statusCode <= 599 ? result.statusCode : 502;
          result.on('error', () => {});
          result.resume();
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'Provider request failed', status } }));
          return;
        }
        const safe = {};
        const allowed = new Set(['content-type', 'content-length', 'content-encoding', 'cache-control',
          'retry-after', 'x-request-id', 'openai-request-id', 'openai-processing-ms']);
        for (const [name, value] of Object.entries(result.headers)) {
          if ((allowed.has(name) || name.startsWith('x-ratelimit-')) &&
              !String(value).includes(credential)) safe[name] = value;
        }
        response.writeHead(result.statusCode, safe);
        result.on('error', () => response.destroy());
        result.pipe(response);
      });
      track(upstreams, upstream);
      upstream.on('timeout', () => upstream.destroy());
      upstream.on('error', () => { if (!closing) upstreamErrors = incrementCounter(upstreamErrors);
        if (!response.headersSent) { response.writeHead(502); response.end(); } else response.destroy(); });
      request.on('data', chunk => { bytes += chunk.length; if (bytes > MAX_BODY) { upstream.destroy(); request.destroy(); } });
      request.on('error', () => upstream.destroy());
      response.on('close', () => { if (!response.writableEnded) upstream.destroy(); });
      request.pipe(upstream);
    } catch { upstream?.destroy(); if (!response.headersSent) { response.writeHead(502); response.end(); } else response.destroy(); }
  });
  inner.headersTimeout = 10_000;
  inner.on('clientError', (_error, socket) => socket.destroy());
  inner.on('upgrade', (request, client, head) => {
    const headers = forwardedHeaders(request, hostname, credential, true);
    if (closing || !providerPath(request.url, request.method, true) || headers === null ||
        String(request.headers.upgrade).toLowerCase() !== 'websocket') return client.destroy();
    let upstream;
    try {
      upstream = track(upstreams, connectUpstream({ host: hostname, port: 443, servername: hostname, autoSelectFamily: false }));
      upstream.once('secureConnect', () => {
        const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
        upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
        if (head.length) upstream.write(head);
        let handshake = Buffer.alloc(0);
        const receive = chunk => {
          handshake = Buffer.concat([handshake, chunk]);
          const end = handshake.indexOf('\r\n\r\n');
          if (end < 0 && handshake.length <= 65_536) return;
          upstream.off('data', receive);
          if (end < 0 || !/^HTTP\/1\.[01] 101(?: |\r)/u.test(handshake.subarray(0, end).toString('latin1'))) {
            client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); upstream.destroy(); return;
          }
          const safeNames = new Set(['upgrade', 'connection', 'sec-websocket-accept',
            'sec-websocket-protocol', 'sec-websocket-extensions']);
          const safeLines = handshake.subarray(0, end).toString('latin1').split('\r\n').slice(1)
            .filter(line => safeNames.has(line.slice(0, line.indexOf(':')).trim().toLowerCase()));
          client.write(`HTTP/1.1 101 Switching Protocols\r\n${safeLines.join('\r\n')}\r\n\r\n`);
          if (handshake.length > end + 4) client.write(handshake.subarray(end + 4));
          client.pipe(upstream).pipe(client);
        };
        upstream.on('data', receive);
      });
      upstream.on('error', () => { if (!closing) upstreamErrors = incrementCounter(upstreamErrors); client.destroy(); });
      client.on('error', () => upstream.destroy());
      client.on('close', () => upstream.destroy());
    } catch { upstream?.destroy(); client.destroy(); }
  });
  const server = createServer((_request, response) => {
    total = incrementCounter(total);
    if (!budget.reject()) { overflow = true; rateLimited = incrementCounter(rateLimited); response.writeHead(503); }
    else { rejectedNonConnect = incrementCounter(rejectedNonConnect); response.writeHead(405); }
    response.end();
  });
  server.on('connection', socket => { if (closing) return socket.destroy();
    if (peers.size >= MAX_PEERS) { overflow = true; peerLimited = incrementCounter(peerLimited); return socket.destroy(); }
    track(peers, socket); socket.on('error', () => socket.destroy());
    socket.setTimeout(10_000, () => socket.destroy()); });
  server.on('connect', (request, client, head) => {
    total = incrementCounter(total);
    const allowed = !closing && typeof request.url === 'string' && request.url.toLowerCase() === connectAuthority && head.length <= 16 * 1024;
    if (!(allowed ? budget.connect() : budget.reject())) {
      overflow = true; rateLimited = incrementCounter(rateLimited); client.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return;
    }
    if (!allowed) {
      rejectedAuthorities = incrementCounter(rejectedAuthorities); client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    acceptedConnections = incrementCounter(acceptedConnections);
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) client.unshift(head);
    const secure = new TLSSocket(client, { isServer: true, secureContext: context, ALPNProtocols: ['http/1.1'] });
    secure.on('error', () => secure.destroy());
    secure.once('secure', () => { client.setTimeout(0); inner.emit('connection', secure); });
  });
  server.on('clientError', (_error, socket) => {
    total = incrementCounter(total);
    if (!budget.reject()) { overflow = true; rateLimited = incrementCounter(rateLimited); }
    else rejectedMalformed = incrementCounter(rejectedMalformed);
    socket.destroy();
  });
  let socketOwner;
  try {
    socketOwner = await listenOnPrivateSocketAlias({ server, socketPath,
      aliasPrefix: '.opencode-proxy-', socketChangedCode: 'OPENCODE_PROXY_SOCKET_CHANGED',
      cleanupCode: 'OPENCODE_PROXY_SOCKET_CLEANUP_UNCONFIRMED',
      serverCleanupCode: 'OPENCODE_PROXY_SERVER_CLEANUP_UNCONFIRMED' });
  } catch (error) {
    for (const peer of peers) peer.destroy();
    throw new Error('OpenCode credential proxy could not start', { cause: error });
  }
  const snapshot = () => Object.freeze({ type: 'isolated-netns-unix-connect-proxy', connectAuthority,
    acceptedConnections, rejectedAuthorities, rejectedNonConnect, rejectedMalformed, total,
    upstreamErrors, rateLimited, peerLimited, overflow, remainingPeers: peers.size, activeRequests: upstreams.size });
  return Object.freeze({ certificate, snapshot,
    close() {
      if (closedResult) return Promise.resolve(closedResult);
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        const closeSignals = [...peers, ...upstreams].map(resource =>
          new Promise(resolve => resource.once('close', resolve)));
        for (const socket of peers) socket.destroy();
        for (const upstream of upstreams) upstream.destroy();
        let timer;
        serverClosePromise ??= socketOwner.closeListener({ checkPublic: false }).then(() => true, () => false);
        const stopped = await Promise.race([
          Promise.all([serverClosePromise, ...closeSignals]).then(([serverStopped]) => serverStopped),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), 2_000); }),
        ]);
        clearTimeout(timer);
        let socketRemoved = false;
        if (stopped && peers.size === 0 && upstreams.size === 0) {
          try { socketOwner.removePublic(); socketRemoved = true; } catch { /* A replacement is not ours to remove. */ }
        }
        const result = Object.freeze({ ...snapshot(), closed: stopped && socketRemoved && peers.size === 0 && upstreams.size === 0,
          socketRemoved });
        if (result.closed) closedResult = result;
        return result;
      })().finally(() => { closePromise = null; });
      return closePromise;
    },
  });
}
