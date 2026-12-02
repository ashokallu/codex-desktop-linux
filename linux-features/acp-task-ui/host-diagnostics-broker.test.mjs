import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import { DIAGNOSTICS_BROKER_LIMITS, startHostDiagnosticsBroker } from './host-diagnostics-broker.mjs';

const TOKEN = 'a'.repeat(64);

async function broker(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-broker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 'socket');
  const instance = await startHostDiagnosticsBroker({
    socketPath, token: TOKEN,
    authorize: () => true,
    collect: ({ operation }) => ({ status: 'ok', operation, scope: 'host' }),
    pendingCollections: () => 0,
    ...overrides,
  });
  t.after(() => instance.close());
  return { instance, socketPath, root };
}

// A minimal client: connect, authenticate, then send frames and read replies.
function connect(socketPath) {
  const socket = net.createConnection(socketPath);
  let buffer = '';
  const queue = [];
  const waiters = [];
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let value;
      try { value = JSON.parse(line); } catch { continue; }
      const waiter = waiters.shift();
      if (waiter) waiter(value); else queue.push(value);
    }
  });
  const next = () => new Promise((resolve) => {
    if (queue.length) { resolve(queue.shift()); return; }
    waiters.push(resolve);
  });
  const send = (value) => socket.write(JSON.stringify(value) + '\n');
  return { socket, next, send, close: () => socket.destroy() };
}

test('the broker requires the session token before anything else', async (t) => {
  const { socketPath } = await broker(t);
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: 'b'.repeat(64) });
  // A wrong token closes the connection without a reply.
  await new Promise((resolve) => client.socket.on('close', resolve));
  assert.equal(client.socket.destroyed, true);
});

test('an authenticated peer gets a bounded, authorized result', async (t) => {
  const seen = [];
  const { socketPath } = await broker(t, {
    authorize: ({ operation }) => { seen.push(operation); return true; },
  });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  assert.deepEqual(await client.next(), { ok: true, ready: true });
  client.send({ operation: 'process-inventory', filters: { limit: 2 } });
  const reply = await client.next();
  assert.equal(reply.ok, true);
  assert.equal(reply.result.operation, 'process-inventory');
  // The host authorized the operation itself; the frame's claims were ignored.
  assert.deepEqual(seen, ['process-inventory', 'process-inventory']);
});

test('an unknown operation is refused without reaching the collector', async (t) => {
  let collected = 0;
  const { socketPath } = await broker(t, { collect: () => { collected += 1; return {}; } });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  for (const operation of ['read-any-file', '', null, 42]) {
    client.send({ operation });
    assert.deepEqual(await client.next(), { ok: false, reason: 'unknown-operation' });
  }
  assert.equal(collected, 0);
});

test('a host-side denial is reported as not-authorized, not as an empty result', async (t) => {
  const { socketPath } = await broker(t, { authorize: () => false });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  assert.deepEqual(await client.next(), { ok: false, reason: 'not-authorized' });
});

test('a bounded host denial reason survives the broker', async (t) => {
  const { socketPath } = await broker(t, { authorize: () => ({ reason: 'category-not-granted' }) });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  assert.deepEqual(await client.next(), { ok: false, reason: 'category-not-granted' });
});

test('a failing collector becomes a bounded error, not a crashed broker', async (t) => {
  const { socketPath, instance } = await broker(t, { collect: () => { throw new Error('boom'); } });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  assert.deepEqual(await client.next(), { ok: false, reason: 'collection-failed' });
  assert.equal(instance.snapshot().errors, 1);
  // The broker is still usable afterwards.
  client.send({ operation: 'network-health' });
  assert.deepEqual(await client.next(), { ok: false, reason: 'collection-failed' });
});

test('an oversized or malformed frame closes the peer', async (t) => {
  const { socketPath } = await broker(t);
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  // A frame beyond the bound is refused rather than buffered.
  client.socket.write('x'.repeat(DIAGNOSTICS_BROKER_LIMITS.maxFrameBytes + 64));
  await new Promise((resolve) => client.socket.on('close', resolve));
  assert.equal(client.socket.destroyed, true);
});

test('a peer cannot exceed its request budget', async (t) => {
  const { socketPath, instance } = await broker(t, {
    limits: { ...DIAGNOSTICS_BROKER_LIMITS, maxRequestsPerPeer: 2 },
  });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  await client.next();
  client.send({ operation: 'network-health' });
  await client.next();
  client.send({ operation: 'network-health' });
  await new Promise((resolve) => client.socket.on('close', resolve));
  assert.equal(instance.snapshot().rejected >= 1, true);
});

test('closing the broker retires the socket and refuses new peers', async (t) => {
  const { instance, socketPath } = await broker(t);
  assert.equal(fs.existsSync(socketPath), true);
  const result = await instance.close();
  assert.deepEqual(result, { closed: true, peers: 0, inFlight: 0, pendingCollections: 0 });
  assert.equal(fs.existsSync(socketPath), false);
  assert.equal(instance.snapshot().closed, true);
});

test('the broker refuses a weak token or a relative socket at construction', async () => {
  await assert.rejects(startHostDiagnosticsBroker({ socketPath: 'rel', token: TOKEN,
    authorize: () => true, collect: () => ({}) }), /absolute/u);
  await assert.rejects(startHostDiagnosticsBroker({ socketPath: '/tmp/x', token: 'short',
    authorize: () => true, collect: () => ({}) }), /token/u);
  await assert.rejects(startHostDiagnosticsBroker({ socketPath: '/tmp/x', token: randomBytes(32).toString('hex') }),
    /authorize, collect and pendingCollections/u);
  await assert.rejects(startHostDiagnosticsBroker({ socketPath: '/tmp/x', token: randomBytes(32).toString('hex'),
    authorize: () => true, collect: () => ({}) }), /pendingCollections/u);
});

test('the socket is owner-only', async (t) => {
  const { socketPath } = await broker(t);
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
});

test('pipelined requests start and reply in order, including invalid operations', async (t) => {
  const started = [];
  let release;
  let firstStarted;
  const first = new Promise((resolve) => { firstStarted = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const { socketPath } = await broker(t, { collect: async ({ operation }) => {
    started.push(operation);
    if (operation === 'network-health') { firstStarted(); await gate; }
    return { operation };
  } });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  client.send({ operation: 'process-inventory' });
  client.send({ operation: 'invalid' });
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['network-health']);
  release();
  assert.equal((await client.next()).result.operation, 'network-health');
  assert.equal((await client.next()).result.operation, 'process-inventory');
  assert.equal((await client.next()).reason, 'unknown-operation');
});

test('timeout aborts collection and suppresses late results', async (t) => {
  let aborted = false;
  const { socketPath } = await broker(t, {
    limits: { ...DIAGNOSTICS_BROKER_LIMITS, requestTimeoutMs: 40 },
    collect: ({ operation, signal }) => operation === 'network-health'
      ? new Promise((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve({ late: true }); }))
      : { operation },
  });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  assert.equal((await client.next()).reason, 'request-timeout');
  assert.equal(aborted, true);
  client.send({ operation: 'process-inventory' });
  assert.equal((await client.next()).result.operation, 'process-inventory');
});

test('shutdown reports an uncooperative collector without waiting indefinitely', async (t) => {
  let started;
  const collecting = new Promise((resolve) => { started = resolve; });
  const { socketPath, instance } = await broker(t, {
    limits: { ...DIAGNOSTICS_BROKER_LIMITS, requestTimeoutMs: 30, shutdownTimeoutMs: 40 },
    collect: () => { started(); return new Promise(() => {}); },
  });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  await collecting;
  const result = await instance.close();
  assert.equal(result.closed, false);
  assert.equal(result.reason, 'cleanup-unconfirmed');
  assert.equal(result.inFlight, 1);
});

test('shutdown retains host worker accounting after the collector promise settles', async (t) => {
  let pendingCollections = 1, settleCollector;
  const collectorSettled = new Promise(resolve => { settleCollector = resolve; });
  const { socketPath, instance } = await broker(t, {
    limits: { ...DIAGNOSTICS_BROKER_LIMITS, requestTimeoutMs: 30, shutdownTimeoutMs: 30 },
    collect: ({ signal }) => new Promise(resolve => signal.addEventListener('abort', () => {
      resolve({ late: true });
      settleCollector();
    })),
    pendingCollections: () => pendingCollections,
  });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'host-resource-summary' });
  assert.equal((await client.next()).reason, 'request-timeout');
  await collectorSettled;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await instance.close(), { closed: false, reason: 'cleanup-unconfirmed',
    peers: 0, inFlight: 0, pendingCollections: 1 });
  pendingCollections = 0;
  assert.deepEqual(await instance.close(), { closed: true, peers: 0, inFlight: 0, pendingCollections: 0 });
});

test('a multibyte request split across socket chunks is decoded exactly', async t => {
  let observedFirstChunk;
  const firstChunk = new Promise(resolve => { observedFirstChunk = resolve; });
  const createServer = net.createServer;
  t.mock.method(net, 'createServer', handler => createServer(socket => {
    socket.on('data', chunk => { if (chunk.includes(0xc3)) observedFirstChunk(); });
    handler(socket);
  }));
  const { socketPath } = await broker(t, { collect: ({ filters }) => ({ filters }) });
  t.mock.restoreAll();
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  const frame = Buffer.from(JSON.stringify({ operation: 'network-health', filters: { label: 'café' } }) + '\n');
  const split = frame.indexOf(0xc3) + 1;
  assert.ok(split > 0);
  client.socket.write(frame.subarray(0, split));
  await firstChunk;
  client.socket.write(frame.subarray(split));
  assert.deepEqual((await client.next()).result.filters, { label: 'café' });
});

test('revocation during collection prevents the result from being returned', async t => {
  let allowed = true;
  const { socketPath } = await broker(t, {
    authorize: () => allowed,
    collect: () => { allowed = false; return { value: 'synthetic-private-result' }; },
  });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  const reply = await client.next();
  assert.deepEqual(reply, { ok: false, reason: 'not-authorized' });
  assert.doesNotMatch(JSON.stringify(reply), /synthetic-private-result/u);
});

test('broker cleanup does not remove a replacement at its socket path', async t => {
  const { instance, socketPath } = await broker(t);
  fs.unlinkSync(socketPath);
  fs.writeFileSync(socketPath, 'replacement-fixture');
  const result = await instance.close();
  assert.equal(fs.readFileSync(socketPath, 'utf8'), 'replacement-fixture');
  assert.equal(result.closed, false);
  assert.equal(result.reason, 'socket-identity-changed');
});

test('disconnected peers abort collection and cannot leave unbounded work', async t => {
  let started, aborted, release;
  const began = new Promise(resolve => { started = resolve; });
  const abortSeen = new Promise(resolve => { aborted = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const { instance, socketPath } = await broker(t, {
    limits: { ...DIAGNOSTICS_BROKER_LIMITS, maxPeers: 1, maxRequestsPerPeer: 1,
      maxInFlight: 1, requestTimeoutMs: 500, shutdownTimeoutMs: 50 },
    collect: ({ signal }) => {
      signal.addEventListener('abort', () => aborted(), { once: true });
      started();
      return gate;
    },
  });
  const first = connect(socketPath);
  t.after(() => first.close());
  first.send({ token: TOKEN });
  await first.next();
  first.send({ operation: 'network-health' });
  await began;
  first.close();
  const observed = await Promise.race([abortSeen.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 100))]);
  assert.equal(observed, true, 'disconnect did not abort the collector');
  const second = connect(socketPath);
  t.after(() => second.close());
  second.send({ token: TOKEN });
  await second.next();
  second.send({ operation: 'network-health' });
  assert.deepEqual(await second.next(), { ok: false, reason: 'broker-busy' });
  release({});
  await new Promise(resolve => setImmediate(resolve));
  const result = await instance.close();
  assert.equal(result.closed, true);
});

test('a replaced socket parent is not treated as the broker-owned directory', async t => {
  const { instance, socketPath, root } = await broker(t);
  const moved = `${root}-moved`;
  t.after(() => fs.rmSync(moved, { recursive: true, force: true }));
  fs.renameSync(root, moved);
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(socketPath, 'replacement-parent-fixture');
  const result = await instance.close();
  assert.equal(result.reason, 'socket-identity-changed');
  assert.equal(fs.readFileSync(socketPath, 'utf8'), 'replacement-parent-fixture');
});

test('recreating the private bind directory cannot redirect automatic socket cleanup', async t => {
  const mkdtemp = fs.mkdtempSync;
  let privateName = null;
  t.mock.method(fs, 'mkdtempSync', (prefix, ...args) => {
    const made = mkdtemp(prefix, ...args);
    if (String(prefix).includes('.diagnostics-bind-')) privateName = path.basename(made);
    return made;
  });
  const { instance, root } = await broker(t);
  t.mock.restoreAll();
  assert.ok(privateName);
  const replacementDir = path.join(root, privateName);
  fs.mkdirSync(replacementDir, { mode: 0o700 });
  const replacement = path.join(replacementDir, 'socket');
  fs.writeFileSync(replacement, 'private-replacement-fixture');
  assert.equal((await instance.close()).closed, true);
  assert.equal(fs.readFileSync(replacement, 'utf8'), 'private-replacement-fixture');
});

test('concurrent broker close calls share shutdown and preserve cleanup result', async t => {
  const { instance, socketPath } = await broker(t);
  const results = await Promise.all([instance.close(), instance.close()]);
  assert.deepEqual(results, [
    { closed: true, peers: 0, inFlight: 0, pendingCollections: 0 },
    { closed: true, peers: 0, inFlight: 0, pendingCollections: 0 },
  ]);
  assert.equal(fs.existsSync(socketPath), false);
});

test('invalid UTF-8 is refused and complete bounded frames may share a large chunk', async t => {
  const { socketPath } = await broker(t, { collect: ({ filters }) => ({ marker: filters.marker }) });
  const invalid = connect(socketPath);
  t.after(() => invalid.close());
  invalid.send({ token: TOKEN });
  await invalid.next();
  const closed = new Promise(resolve => invalid.socket.once('close', resolve));
  invalid.socket.write(Buffer.concat([Buffer.from('{"operation":"network-health","filters":{"label":"'),
    Buffer.from([0xc3, 0x28]), Buffer.from('"}}\n')]));
  await closed;
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  const frames = [1, 2, 3].map(marker => JSON.stringify({ operation: 'network-health',
    filters: { marker, padding: 'x'.repeat(3000) } }) + '\n');
  assert.ok(Buffer.byteLength(frames.join('')) > DIAGNOSTICS_BROKER_LIMITS.maxFrameBytes);
  client.socket.write(frames.join(''));
  for (const marker of [1, 2, 3]) assert.equal((await client.next()).result.marker, marker);
});

// Counts the bytes the framing accumulator copies while one frame is built.
// Re-concatenating the whole partial frame for every chunk copies the frame
// again each time, so a fragmented frame costs O(n^2) bytes copied. Counting
// the copies keeps the control behavioural: it measures the work the
// accumulator performs instead of how long the socket happened to take.
function countFrameCopies() {
  const originalCopy = Buffer.prototype.copy;
  const originalConcat = Buffer.concat;
  const state = { bytes: 0, joins: 0 };
  Buffer.prototype.copy = function countedCopy(target, targetStart, sourceStart, sourceEnd) {
    const result = originalCopy.call(this, target, targetStart, sourceStart, sourceEnd);
    const copied = (sourceEnd === undefined ? this.length : sourceEnd) - (sourceStart ?? 0);
    if (copied > 0) state.bytes += copied;
    return result;
  };
  Buffer.concat = function countedConcat(list, totalLength) {
    state.joins += 1;
    // Buffer.concat copies every listed byte into a fresh buffer, and that
    // internal copy does not go through Buffer.prototype.copy.
    let copied = 0;
    if (Array.isArray(list)) for (const item of list) copied += item?.length ?? 0;
    state.bytes += copied;
    return originalConcat.call(this, list, totalLength);
  };
  return {
    read: () => ({ ...state }),
    restore: () => { Buffer.prototype.copy = originalCopy; Buffer.concat = originalConcat; },
  };
}

// Delivers the broker one byte per 'data' event. TCP coalesces writes, so
// without this the accumulation cost would depend on how the kernel happened
// to split the stream rather than on the number of chunks to merge.
function fragmentBrokerReads() {
  const createServer = net.createServer;
  return handler => createServer(socket => {
    const emit = socket.emit.bind(socket);
    socket.emit = (event, ...args) => {
      if (event !== 'data') return emit(event, ...args);
      for (const byte of args[0]) emit('data', Buffer.from([byte]));
      return true;
    };
    handler(socket);
  });
}

test('a fragmented near-limit frame is accumulated with bounded copy volume', async t => {
  t.mock.method(net, 'createServer', fragmentBrokerReads());
  const { socketPath } = await broker(t, { collect: ({ filters }) => ({ marker: filters.marker }) });
  t.mock.restoreAll();
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();

  // A frame that sits exactly at the bound: every payload byte has to be
  // accumulated before the terminating newline completes the frame.
  const overhead = Buffer.byteLength(JSON.stringify({ operation: 'network-health',
    filters: { marker: 'fragmented', padding: '' } }));
  const padding = 'x'.repeat(DIAGNOSTICS_BROKER_LIMITS.maxFrameBytes - 1 - overhead);
  const frame = Buffer.from(JSON.stringify({ operation: 'network-health',
    filters: { marker: 'fragmented', padding } }) + '\n');
  assert.equal(frame.length, DIAGNOSTICS_BROKER_LIMITS.maxFrameBytes);

  const counter = countFrameCopies();
  let reply;
  try {
    client.socket.write(frame);
    reply = await client.next();
  } finally {
    counter.restore();
  }
  assert.equal(reply?.ok, true, 'the fragmented frame was not answered');
  assert.equal(reply.result.marker, 'fragmented');

  const { bytes, joins } = counter.read();
  t.diagnostic(`framing copied ${bytes} bytes and joined ${joins} partial buffers for one ${frame.length}-byte frame`);
  // Linear accumulation copies each received byte once. Re-concatenating the
  // partial frame instead copied 33,558,527 bytes and joined 8192 partial
  // buffers for this 8192-byte frame.
  assert.ok(bytes <= DIAGNOSTICS_BROKER_LIMITS.maxFrameBytes * 8,
    `framing copied ${bytes} bytes for one ${frame.length}-byte frame`);
  assert.ok(joins <= 2, `framing joined ${joins} partial buffers for one frame`);
});

test('broker startup preserves an existing socket-path replacement', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-broker-start-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 'socket');
  fs.writeFileSync(socketPath, 'existing-fixture');
  await assert.rejects(startHostDiagnosticsBroker({ socketPath, token: TOKEN,
    authorize: () => true, collect: () => ({}), pendingCollections: () => 0 }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(socketPath, 'utf8'), 'existing-fixture');
  assert.deepEqual(fs.readdirSync(root), ['socket']);
});

test('broker limits cannot disable or enlarge the built-in bounds', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-broker-limits-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const invalid = [{ maxPeers: 0 }, { maxFrameBytes: DIAGNOSTICS_BROKER_LIMITS.maxFrameBytes + 1 },
    { requestTimeoutMs: NaN }, { shutdownTimeoutMs: 0 }, { maxInFlight: 129 }];
  for (const [index, overrides] of invalid.entries()) {
    await assert.rejects((async () => {
      const instance = await startHostDiagnosticsBroker({ socketPath: path.join(root, `socket-${index}`), token: TOKEN,
        limits: { ...DIAGNOSTICS_BROKER_LIMITS, ...overrides }, authorize: () => true, collect: () => ({}),
        pendingCollections: () => 0 });
      await instance.close();
    })(), /limit/u);
  }
});

test('a saturation refusal cannot overtake an earlier request on the same peer', async t => {
  let start, release;
  const started = new Promise(resolve => { start = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const { socketPath, instance } = await broker(t, {
    limits: { ...DIAGNOSTICS_BROKER_LIMITS, maxInFlight: 1 },
    collect: async () => { start(); await gate; return { first: true }; },
  });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  await started;
  client.send({ operation: 'process-inventory' });
  const deadline = Date.now() + 500;
  while (instance.snapshot().requests < 2 && Date.now() < deadline) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(instance.snapshot().requests, 2, 'second request did not reach the broker');
  release();
  assert.deepEqual(await client.next(), { ok: true, result: { first: true } });
  assert.deepEqual(await client.next(), { ok: false, reason: 'broker-busy' });
});

test('a timed-out collector cannot start another request on that peer or block its refusal', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  let started = 0;
  const { socketPath } = await broker(t, {
    limits: { ...DIAGNOSTICS_BROKER_LIMITS, requestTimeoutMs: 40 },
    collect: async () => { started += 1; await gate; return { late: true }; },
  });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  client.send({ operation: 'process-inventory' });
  assert.deepEqual(await client.next(), { ok: false, reason: 'request-timeout' });
  const next = await Promise.race([client.next(), new Promise(resolve => setTimeout(() => resolve('no-reply'), 200))]);
  assert.deepEqual(next, { ok: false, reason: 'broker-busy' });
  assert.equal(started, 1);
  release();
});

test('an oversized or unserializable collector result produces a bounded refusal', async t => {
  let calls = 0;
  const circular = {}; circular.self = circular;
  const { socketPath } = await broker(t, { collect: () => {
    calls += 1;
    return calls === 1 ? { data: 'x'.repeat(140 * 1024) } : circular;
  } });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  for (const reason of ['output-limit', 'result-not-serializable']) {
    client.send({ operation: 'network-health' });
    const reply = await Promise.race([client.next(), new Promise(resolve => setTimeout(() => resolve('no-reply'), 200))]);
    assert.equal(reply?.ok, false);
    assert.equal(reply?.reason, reason);
  }
});

test('startup does not unlink a different socket substituted after publication', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-broker-substitution-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 'socket');
  const replacementPath = path.join(root, 'replacement');
  const replacement = net.createServer();
  await new Promise((resolve, reject) => { replacement.once('error', reject); replacement.listen(replacementPath, resolve); });
  t.after(() => new Promise(resolve => replacement.close(resolve)));
  const originalLink = fs.linkSync;
  t.mock.method(fs, 'linkSync', (source, destination) => {
    originalLink(source, destination);
    fs.unlinkSync(destination);
    originalLink(replacementPath, destination);
  });
  await assert.rejects(startHostDiagnosticsBroker({ socketPath, token: TOKEN,
    authorize: () => true, collect: () => ({}), pendingCollections: () => 0 }), /DIAGNOSTICS_SOCKET_CHANGED/u);
  t.mock.restoreAll();
  assert.equal(fs.lstatSync(socketPath).ino, fs.lstatSync(replacementPath).ino);
});

test('a collector with no result returns an explicit refusal', async t => {
  const { socketPath } = await broker(t, { collect: () => null });
  const client = connect(socketPath);
  t.after(() => client.close());
  client.send({ token: TOKEN });
  await client.next();
  client.send({ operation: 'network-health' });
  const reply = await Promise.race([client.next(), new Promise(resolve => setTimeout(() => resolve('no-reply'), 200))]);
  assert.deepEqual(reply, { ok: false, reason: 'result-unavailable' });
});
