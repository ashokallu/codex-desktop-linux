import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createMuseProviderBroker } from './muse-provider-broker.mjs';

const STANDARD = 'muse-spark-1.3', OTHER_MODEL = 'muse-wonder-full-1.0';
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-broker-test-'));
  const brokers = [], calls = [];
  t.after(async () => {
    for (const broker of brokers) await broker.close();
    await rm(root, { recursive: true, force: true });
  });
  async function broker(modelId = STANDARD, { status = 200, error = null, terminal = true, wireText = null,
    requiredRequestEffort = null, allowUpstream = true, allowedEfforts = ['high'], suspendUntilAuthorized = false,
    lifetimeMs = 300000, requestTimeoutMs = 120000, maxRequests = 32 } = {}) {
    const dir = path.join(root, String(brokers.length)); await mkdir(dir, { mode: 0o700 });
    const socketPath = path.join(dir, 'broker.sock');
    const request = (url, options, callback) => {
      const upstream = new EventEmitter(); upstream.destroy = () => {};
      upstream.end = body => {
        calls.push({ path: url.pathname, value: body.length ? JSON.parse(body) : null });
        const result = new PassThrough(); result.statusCode = status;
        result.headers = { 'content-type': status === 200 ?
          (url.pathname.endsWith('/models') ? 'application/json' : 'text/event-stream') : 'application/json',
          'x-request-id': 'req_fixture_' + calls.length };
        callback(result);
        const wire = wireText ?? (status !== 200 ? JSON.stringify({ error }) : url.pathname.endsWith('/models') ? '{}':
          terminal ? 'data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', model: modelId,
            reasoning: { effort: 'high' }, output: [{ text: 'PRIVATE_OUTPUT' }] } }) + '\n\n' : 'data: {"type":"response.in_progress"}\n\n');
        // Real observer sees frames split across chunk boundaries.
        result.write(wire.slice(0, 7)); result.write(wire.slice(7, 32)); result.end(wire.slice(32));
      };
      return upstream;
    };
    const handle = await createMuseProviderBroker({ socketPath, credential: 'fixture-secret-owner-key', request,
      lookupUpstream: async () => [],
      modelId, allowedEfforts, allowDefaultEffort: true, requiredRequestEffort, allowUpstream,
      haltOnUpstreamFailure: true, suspendUntilAuthorized, lifetimeMs, requestTimeoutMs, maxRequests });
    brokers.push(handle); return { ...handle, socketPath };
  }
  return { broker, calls };
}

function call(socketPath, body = null, method = 'POST') {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: method === 'GET' ? '/v1/muse-code/models' : '/v1/responses', method }, response => {
      response.resume(); response.once('end', () => resolve(response.statusCode)); response.once('error', reject);
    });
    request.once('error', reject); request.end(body === null ? undefined : JSON.stringify(body));
  });
}
const payload = model => ({ model, stream: true, store: false, input: 'PRIVATE_INPUT', reasoning: { effort: 'high' } });

test('Muse broker binds a long host path while the client uses its short mounted path', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-long-'));
  const parent = path.join(root, 'nested-'.repeat(20));
  await mkdir(parent, { mode: 0o700 });
  const socketPath = path.join(parent, 'broker.sock');
  assert.ok(Buffer.byteLength(socketPath) > 107);
  const broker = await createMuseProviderBroker({ socketPath, credential: 'fixture',
    modelId: STANDARD, allowUpstream: false, lifetimeMs: null });
  const directory = await open(parent, 'r');
  t.after(async () => { await directory.close(); await broker.close(); await rm(root, { recursive: true }); });
  // procfd represents the short path available to the confined client.
  assert.equal(await call(`/proc/self/fd/${directory.fd}/broker.sock`, payload(STANDARD)), 403);
});

test('Muse broker pins both models separately and captures sanitized paired response facts', async t => {
  const f = await fixture(t);
  for (const modelId of [STANDARD, OTHER_MODEL]) {
    const broker = await f.broker(modelId);
    assert.equal(await call(broker.socketPath, payload(modelId)), 200);
    const e = broker.snapshot().evidence[0];
    assert.equal(e.requestedModelId, modelId); assert.equal(e.responseModelId, modelId);
    assert.equal(e.requestEffortId, 'high'); assert.equal(e.reportedEffortId, 'high');
    assert.equal(e.completed, true); assert.equal(e.parseComplete, true);
    assert.equal(e.requestId, 'req_fixture_' + f.calls.length);
    assert.equal(Object.hasOwn(e, 'effectiveEffortId'), false);
    assert.doesNotMatch(JSON.stringify(broker.snapshot()), /PRIVATE_|fixture-secret/);
    assert.deepEqual(f.calls.at(-1).value, payload(modelId));
  }
});

test('Muse broker retains malformed reported effort presence without storing the untrusted value', async t => {
  const f = await fixture(t);
  for (const reasoning of [{ effort: 'PRIVATE_UNKNOWN_EFFORT' }, { effort: null }, null, 'PRIVATE_UNKNOWN_REASONING', []]) {
    const wireText = 'data: ' + JSON.stringify({ type: 'response.completed',
      response: { status: 'completed', model: STANDARD, reasoning } }) + '\n\n';
    const b = await f.broker(STANDARD, { wireText });
    assert.equal(await call(b.socketPath, payload(STANDARD)), 200);
    const e = b.snapshot().evidence[0];
    assert.equal(e.reportedEffortId, null); assert.equal(e.reportedEffortPresent, true);
    assert.equal(e.reportedEffortMalformed, true); assert.equal(e.parseComplete, true);
    assert.doesNotMatch(JSON.stringify(e), /PRIVATE_UNKNOWN/);
  }
});

test('Muse wrong-model and effort refusals cause no upstream attempt or paid reservation', async t => {
  const f = await fixture(t), broker = await f.broker(STANDARD);
  assert.equal(await call(broker.socketPath, payload(OTHER_MODEL)), 502);
  assert.equal(await call(broker.socketPath, { ...payload(STANDARD), reasoning: { effort: 'low' } }), 502);
  assert.equal(f.calls.length, 0);
});

test('Muse broker accepts a selected new effort while rejecting a different one', async t => {
  const f = await fixture(t), broker = await f.broker(STANDARD,
    { requiredRequestEffort: 'deep-think', allowedEfforts: ['deep-think'] });
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 502);
  assert.equal(await call(broker.socketPath, { ...payload(STANDARD), reasoning: { effort: 'deep-think' } }), 200);
  assert.equal(f.calls.length, 1);
});

test('Muse forwarding remains suspended until an owned turn authorizes it and closes on revocation', async t => {
  const f = await fixture(t), broker = await f.broker(STANDARD, { suspendUntilAuthorized: true });
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 403);
  assert.equal(await call(broker.socketPath, null, 'GET'), 403);
  assert.equal(f.calls.length, 0);
  broker.authorizeTurn(); assert.equal(await call(broker.socketPath, payload(STANDARD)), 200);
  broker.revoke(); assert.equal(await call(broker.socketPath, payload(STANDARD)), 403);
  assert.equal(f.calls.length, 1);
  const providerFree = await f.broker(STANDARD, { allowUpstream: false, suspendUntilAuthorized: true });
  assert.throws(() => providerFree.authorizeTurn(), /cannot be authorized/);
  assert.equal(await call(providerFree.socketPath, payload(STANDARD)), 403);
});

test('Muse can continue beyond a fixed session request count when no cap is configured', async t => {
  const f = await fixture(t), broker = await f.broker(STANDARD, { maxRequests: null });
  for (let index = 0; index < 40; index++) assert.equal(await call(broker.socketPath, payload(STANDARD)), 200);
  assert.equal(f.calls.length, 40);
  broker.revoke();
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 403);
});

test('Muse supports a session without broker or model-response deadlines and still revokes it', async t => {
  const f = await fixture(t);
  const broker = await f.broker(STANDARD, { lifetimeMs: null, requestTimeoutMs: null, suspendUntilAuthorized: true });
  broker.authorizeTurn();
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 200);
  broker.revoke();
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 403);
  const closed = await broker.close();
  assert.equal(closed.closed, true);
  assert.equal(closed.socketRemoved, true);
});

test('Muse retains genuine upstream error fields and blocks automatic failure retries', async t => {
  for (const status of [400, 401, 429, 503]) {
    const f = await fixture(t), broker = await f.broker(STANDARD, { status,
      error: { code: 'invalid_request_error', type: 'request_error', param: 'reasoning.effort', message: 'fixture-secret-owner-key' } });
    assert.equal(await call(broker.socketPath, payload(STANDARD)), 502);
    assert.equal(await call(broker.socketPath, payload(STANDARD)), 429);
    assert.equal(f.calls.length, 1);
    const e = broker.snapshot().evidence[0];
    assert.equal(e.status, status); assert.equal(e.failure, true); assert.equal(e.error.param, 'reasoning.effort');
    assert.doesNotMatch(JSON.stringify(e), /fixture-secret|message/);
  }
});

test('Muse HTTP success without terminal response evidence stays unverified', async t => {
  const f = await fixture(t), broker = await f.broker(STANDARD, { terminal: false });
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 200);
  const e = broker.snapshot().evidence[0];
  assert.equal(e.completed, false); assert.equal(e.parseComplete, false); assert.equal(e.responseModelId, null);
  assert.equal(e.failure, true);
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 429);
  assert.equal(f.calls.length, 1);
});

test('Muse ordinary capability rejects changed and omitted reviewed provider settings before forwarding', async t => {
  const f = await fixture(t), broker = await f.broker(STANDARD,
    { requiredRequestEffort: 'high', allowedEfforts: ['high', 'low'] });
  assert.equal(await call(broker.socketPath, { ...payload(STANDARD), reasoning: { effort: 'low' } }), 502);
  const omitted = payload(STANDARD); delete omitted.reasoning;
  assert.equal(await call(broker.socketPath, omitted), 502);
  assert.equal(f.calls.length, 0);
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 200);
  const defaults = await f.broker(STANDARD, { requiredRequestEffort: 'default' });
  assert.equal(await call(defaults.socketPath, payload(STANDARD)), 502);
  assert.equal(await call(defaults.socketPath, omitted), 200);
  assert.equal(f.calls.length, 2);
});

test('Muse provider-free capability forbids discovery and responses without reserving an upstream slot', async t => {
  const f = await fixture(t), broker = await f.broker(STANDARD, { allowUpstream: false });
  assert.equal(await call(broker.socketPath, null, 'GET'), 403);
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 403);
  assert.equal(f.calls.length, 0);
});

test('Muse malformed SSE closes qualification forwarding and retains unresolved evidence', async t => {
  const f = await fixture(t), broker = await f.broker(STANDARD, { wireText: 'data: {not-json}\n\n' });
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 200);
  assert.equal(broker.snapshot().evidence[0].parseComplete, false);
  assert.equal(broker.snapshot().evidence[0].failure, true);
  assert.equal(await call(broker.socketPath, payload(STANDARD)), 429);
  assert.equal(f.calls.length, 1);
});

test('Muse forwards a long session context past the former 1 MiB body bound', async t => {
  const { broker, calls } = await fixture(t);
  const { socketPath } = await broker();
  // `store` is refused, so an hours-long session resends its whole history.
  const history = 'x'.repeat(6 * 1024 * 1024);
  const body = JSON.stringify({ ...payload(STANDARD), input: history });
  const status = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: '/v1/responses', method: 'POST', agent: false,
      headers: { 'content-length': Buffer.byteLength(body) } }, response => {
      response.resume(); response.once('end', () => resolve(response.statusCode));
    });
    request.once('error', reject); request.end(body);
  });
  assert.equal(status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].value.input.length, history.length);
});

function dialFake(calls, { failFirst = false, failAll = false, status = 200 } = {}) {
  return (url, options, callback) => {
    const upstream = new EventEmitter();
    upstream.destroy = () => {};
    upstream.end = () => {
      const attempt = calls.length;
      calls.push({ lookup: options.lookup ?? null });
      if (failAll || (failFirst && attempt === 0)) {
        upstream.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
        return;
      }
      const result = new PassThrough();
      result.statusCode = status;
      result.headers = { 'content-type': status === 200 ? 'text/event-stream' : 'application/json',
        'x-request-id': 'req_fixture' };
      callback(result);
      result.end(status === 200
        ? 'data: ' + JSON.stringify({ type: 'response.completed',
          response: { status: 'completed', model: STANDARD, reasoning: { effort: 'high' } } }) + '\n\n'
        : JSON.stringify({ error: { code: 'boom' } }));
    };
    return upstream;
  };
}

async function dialBroker(t, { failFirst = false, failAll = false, status = 200, lookupAddresses = [{ address: '127.0.0.1', family: 4 }] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-broker-dial-test-'));
  const dir = path.join(root, 'broker'); await mkdir(dir, { mode: 0o700 });
  const socketPath = path.join(dir, 'broker.sock');
  const calls = [], lookups = [];
  const broker = await createMuseProviderBroker({ socketPath, credential: 'fixture-secret-owner-key',
    request: dialFake(calls, { failFirst, failAll, status }), modelId: STANDARD, allowedEfforts: ['high'],
    upstreamAttemptTimeoutMs: 500,
    lookupUpstream: async (host) => { lookups.push(host); return lookupAddresses; } });
  t.after(async () => { await broker.close(); await rm(root, { recursive: true, force: true }); });
  return { broker, socketPath, calls, lookups };
}

test('Muse broker retries a failed dial on the resolved address with the hostname pinned', async t => {
  const { broker, socketPath, calls, lookups } = await dialBroker(t, { failFirst: true });
  assert.equal(await call(socketPath, payload(STANDARD)), 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].lookup, null);
  assert.equal(typeof calls[1].lookup, 'function');
  assert.deepEqual(lookups, ['api.meta.ai']);
  const pinned = await new Promise((resolve, reject) =>
    calls[1].lookup('api.meta.ai', {}, (error, address, family) => error ? reject(error) : resolve({ address, family })));
  assert.deepEqual(pinned, { address: '127.0.0.1', family: 4 });
  const pinnedAll = await new Promise((resolve, reject) =>
    calls[1].lookup('api.meta.ai', { all: true }, (error, addresses) => error ? reject(error) : resolve(addresses)));
  assert.deepEqual(pinnedAll, [{ address: '127.0.0.1', family: 4 }]);
  const e = broker.snapshot().evidence[0];
  assert.equal(e.completed, true); assert.equal(e.failure, false);
});

test('Muse broker answers 502 when every dial attempt fails', async t => {
  const { socketPath, calls } = await dialBroker(t, { failAll: true,
    lookupAddresses: [{ address: '127.0.0.2', family: 4 }] });
  assert.equal(await call(socketPath, payload(STANDARD)), 502);
  assert.equal(calls.length, 2);
});

test('Muse broker never redials a completed upstream response', async t => {
  const { socketPath, calls, lookups } = await dialBroker(t, { status: 500 });
  assert.equal(await call(socketPath, payload(STANDARD)), 502);
  assert.equal(calls.length, 1);
  assert.deepEqual(lookups, []);
});

test('Muse broker never redials a slow response after TLS establishment', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-broker-dial-test-'));
  const dir = path.join(root, 'broker'); await mkdir(dir, { mode: 0o700 });
  const socketPath = path.join(dir, 'broker.sock');
  const calls = [], lookups = [];
  const request = (url, options, callback) => {
    const upstream = new EventEmitter();
    upstream.destroy = () => {};
    upstream.end = () => {
      calls.push(true);
      const sock = new EventEmitter();
      upstream.emit('socket', sock);
      sock.emit('secureConnect');
      setTimeout(() => {
        const result = new PassThrough();
        result.statusCode = 200;
        result.headers = { 'content-type': 'text/event-stream', 'x-request-id': 'req_slow' };
        callback(result);
        result.end('data: ' + JSON.stringify({ type: 'response.completed',
          response: { status: 'completed', model: STANDARD, reasoning: { effort: 'high' } } }) + '\n\n');
      }, 150);
    };
    return upstream;
  };
  const broker = await createMuseProviderBroker({ socketPath, credential: 'fixture-secret-owner-key',
    request, modelId: STANDARD, allowedEfforts: ['high'], upstreamAttemptTimeoutMs: 50,
    lookupUpstream: async (host) => { lookups.push(host); return [{ address: '127.0.0.1', family: 4 }]; } });
  t.after(async () => { await broker.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal(await call(socketPath, payload(STANDARD)), 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(lookups, []);
});

test('Muse broker accepts an already-connected pooled socket without listener growth', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-broker-dial-test-'));
  const dir = path.join(root, 'broker'); await mkdir(dir, { mode: 0o700 });
  const socketPath = path.join(dir, 'broker.sock');
  const pooled = new EventEmitter(); pooled.connecting = false;
  const request = (url, options, callback) => {
    const upstream = new EventEmitter();
    upstream.destroy = () => {};
    upstream.end = () => {
      upstream.emit('socket', pooled);
      setTimeout(() => {
        const result = new PassThrough();
        result.statusCode = 200;
        result.headers = { 'content-type': 'text/event-stream', 'x-request-id': 'req_pooled' };
        callback(result);
        result.end('data: ' + JSON.stringify({ type: 'response.completed',
          response: { status: 'completed', model: STANDARD, reasoning: { effort: 'high' } } }) + '\n\n');
      }, 150);
    };
    return upstream;
  };
  const broker = await createMuseProviderBroker({ socketPath, credential: 'fixture-secret-owner-key',
    request, modelId: STANDARD, allowedEfforts: ['high'], upstreamAttemptTimeoutMs: 50,
    lookupUpstream: async () => { throw new Error('must not resolve'); } });
  t.after(async () => { await broker.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal(await call(socketPath, payload(STANDARD)), 200);
  assert.equal(await call(socketPath, payload(STANDARD)), 200);
  assert.equal(pooled.listenerCount('secureConnect'), 0);
});
