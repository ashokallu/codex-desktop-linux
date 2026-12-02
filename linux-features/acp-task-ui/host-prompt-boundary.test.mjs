// Exercise provider-free prompt-boundary handling. A broker can still be
// draining an accepted response when its prompt scope ends. The observed
// failed-after-response incidents do not by themselves prove that cause.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { request } from 'node:http';
import { startMcodeBroker } from './host-mcode-broker.mjs';
import { startDeepSeekBroker } from './host-deepseek-broker.mjs';
import { startQwenBroker } from './host-qwen-broker.mjs';

const FEATURE_DIR = path.dirname(new URL(import.meta.url).pathname);

function post(socketPath, body, { method = 'POST', url = '/v1/messages', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const req = request({ socketPath, method, path: url, agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers } }, response => {
      const chunks = []; response.on('data', c => chunks.push(c));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject); req.end(payload);
  });
}

// An upstream that never answers keeps one provider request in flight for as
// long as the test needs it there. It honours the abort signal exactly as a
// real upstream does, so an aborted request unwinds and releases its slot.
// `entered` resolves when the request has actually reached the upstream,
// which is the only deterministic point at which the request is in flight.
function stalledUpstream() {
  let release, markEntered, calls = 0;
  const entered = new Promise(resolve => { markEntered = resolve; });
  return {
    entered,
    fetchUpstream: async (_url, options) => {
      calls++;
      if (calls > 1) return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      markEntered();
      await new Promise((resolve, reject) => {
        const signal = options?.signal;
        const fail = () => reject(Error('upstream aborted'));
        if (signal?.aborted) return fail();
        signal?.addEventListener('abort', fail, { once: true });
        release = () => resolve();
      });
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
    release: () => release?.(), get calls() { return calls; } };
}

const mcodeBody = () => ({ model: 'MiniMax-M3.1-Flash', stream: true, max_tokens: 128,
  thinking: { type: 'adaptive' }, output_config: { effort: 'max' },
  messages: [{ role: 'user', content: 'unit fixture' }] });
const deepseekBody = () => ({ model: 'deepseek-flash', stream: true, max_tokens: 128,
  thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'unit fixture' }] });
const qwenBody = () => ({ model: 'qwen3.8-max', reasoning_effort: 'xhigh', stream: true,
  max_tokens: 128, messages: [{ role: 'user', content: 'unit fixture' }] });

async function settleAndProbe(broker, socketPath, body, options, upstream) {
  let entered, resume;
  const inBoundary = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const settling = broker.settleQuiescence(50, async () => { entered(); await gate; });
  try {
    await inBoundary;
    assert.equal((await post(socketPath, body(), options)).status, 403);
    assert.equal(upstream.calls, 1, 'new requests cannot contact the provider during the boundary');
  } finally { resume(); }
  const settled = await settling;
  assert.equal(settled.quiescent, true);
  assert.equal(settled.aborted, 1);
  assert.doesNotThrow(() => broker.resetPromptRequests());
  assert.equal((await post(socketPath, body(), options)).status, 200);
  assert.equal(upstream.calls, 2, 'the broker serves a new request after the boundary');
}

test('a prompt boundary that lands while a provider request is in flight leaves the mcode broker open', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mq-boundary-')), socketPath = path.join(root, 'b');
  const upstream = stalledUpstream();
  const broker = await startMcodeBroker({ socketPath, key: 'unit-key', modelId: 'minimax/MiniMax-M3.1-Flash',
    effortId: 'max', maxOutputTokens: 128, fetchUpstream: upstream.fetchUpstream });
  try {
    const inFlight = post(socketPath, mcodeBody()).catch(() => null);
    await upstream.entered;
    assert.equal(broker.snapshot().activeRequests, 1);
    // The boundary cannot open a new prompt while the request is in flight.
    assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
    // The traffic is given a bounded chance to drain, and only that traffic
    // is stopped when it does not.
    await settleAndProbe(broker, socketPath, mcodeBody, {}, upstream);
    // The broker was not closed: a closed broker refuses every request and
    // records the closing reason.
    assert.notEqual(broker.snapshot().lastRefusal, 'closing');
    assert.doesNotThrow(() => broker.resetPromptRequests());
    upstream.release();
    await inFlight;
    // And it still serves.
    assert.equal(broker.snapshot().requests, 2);
  } finally { await broker.close(); await fs.rm(root, { recursive: true }); }
});

test('a prompt boundary that lands while a provider request is in flight leaves the deepseek broker open', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dq-boundary-')), socketPath = path.join(root, 'b');
  const upstream = stalledUpstream();
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', modelId: 'deepseek-flash',
    effortId: 'off', maxOutputTokens: 128, fetchUpstream: upstream.fetchUpstream });
  try {
    const inFlight = post(socketPath, deepseekBody()).catch(() => null);
    await upstream.entered;
    assert.equal(broker.snapshot().activeRequests, 1);
    assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
    await settleAndProbe(broker, socketPath, deepseekBody, {}, upstream);
    assert.doesNotThrow(() => broker.resetPromptRequests());
    upstream.release();
    await inFlight;
    assert.equal(broker.snapshot().requests, 2);
  } finally { await broker.close(); await fs.rm(root, { recursive: true }); }
});

test('DeepSeek refuses a request whose body finishes after prompt settlement begins', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dq-partial-')), socketPath = path.join(root, 'b');
  let upstreamCalls = 0;
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', modelId: 'deepseek-flash',
    effortId: 'off', maxOutputTokens: 128, fetchUpstream: async () => {
      upstreamCalls++;
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
  const payload = Buffer.from(JSON.stringify(deepseekBody()));
  let req;
  const response = new Promise((resolve, reject) => {
    req = request({ socketPath, method: 'POST', path: '/v1/messages', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': payload.length } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode)); res.on('error', reject);
    });
    req.on('error', reject);
    req.write(payload.subarray(0, 1));
  });
  try {
    const deadline = Date.now() + 2000;
    while (broker.snapshot().activeRequests !== 1 && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(broker.snapshot().activeRequests, 1, 'the partial request was accepted');
    const settling = broker.settleQuiescence(500);
    req.end(payload.subarray(1));
    assert.equal(await response, 403);
    assert.equal(upstreamCalls, 0, 'a late body must not start an upstream request');
    assert.equal((await settling).quiescent, true);
  } finally { req.destroy(); await broker.close(); await fs.rm(root, { recursive: true }); }
});

test('DeepSeek refuses a reservation that finishes after prompt settlement begins', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dq-reserve-')), socketPath = path.join(root, 'b');
  let upstreamCalls = 0, enterReservation, releaseReservation;
  const entered = new Promise(resolve => { enterReservation = resolve; });
  const gate = new Promise(resolve => { releaseReservation = resolve; });
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', modelId: 'deepseek-flash',
    effortId: 'off', maxOutputTokens: 128, reserveRequest: async () => { enterReservation(); await gate; return true; },
    fetchUpstream: async () => { upstreamCalls++; return new Response('data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }); } });
  try {
    const response = post(socketPath, deepseekBody());
    await entered;
    const settling = broker.settleQuiescence(500);
    releaseReservation();
    assert.equal((await response).status, 403);
    assert.equal(upstreamCalls, 0, 'a late reservation must not start an upstream request');
    assert.equal((await settling).quiescent, true);
  } finally { releaseReservation(); await broker.close(); await fs.rm(root, { recursive: true }); }
});

for (const kind of ['mcode', 'qwen']) {
  for (const boundary of ['body', 'credential', 'reservation']) {
    test(`${kind} refuses a ${boundary} that finishes after prompt settlement begins`, async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'broker-boundary-'));
      const socketPath = path.join(root, 'b');
      let upstreamCalls = 0, credentialReads = 0, reservations = 0, enterGate, releaseGate;
      const entered = new Promise(resolve => { enterGate = resolve; });
      const gate = new Promise(resolve => { releaseGate = resolve; });
      const credential = async () => {
        credentialReads++;
        if (boundary === 'credential' && credentialReads === 1) { enterGate(); await gate; }
        return { ok: true, key: 'unit-key' };
      };
      const reserveRequest = async () => {
        reservations++;
        if (boundary === 'reservation' && reservations === 1) { enterGate(); await gate; }
        return true;
      };
      const fetchUpstream = async () => {
        upstreamCalls++;
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      };
      const options = kind === 'mcode' ? {} : { url: '/v1/chat/completions',
        headers: { authorization: 'Bearer unit-guest' } };
      const body = kind === 'mcode' ? mcodeBody : qwenBody;
      const broker = kind === 'mcode'
        ? await startMcodeBroker({ socketPath, credentialGuard: { admit: credential },
          modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'max', maxOutputTokens: 128,
          reserveRequest, fetchUpstream })
        : await startQwenBroker({ socketPath, guestToken: 'unit-guest', credentialReader: credential,
          modelId: 'qwen3.8-max', effortId: 'xhigh', maxOutputTokens: 128, reserveRequest, fetchUpstream });
      let partialRequest, settling;
      try {
        let response;
        if (boundary === 'body') {
          const payload = Buffer.from(JSON.stringify(body()));
          response = new Promise((resolve, reject) => {
            partialRequest = request({ socketPath, method: 'POST', path: options.url ?? '/v1/messages', agent: false,
              headers: { 'content-type': 'application/json', 'content-length': payload.length, ...options.headers } }, res => {
              res.resume(); res.on('end', () => resolve({ status: res.statusCode })); res.on('error', reject);
            });
            partialRequest.on('error', reject);
            partialRequest.write(payload.subarray(0, 1));
          });
          const deadline = Date.now() + 2000;
          while (broker.snapshot().activeRequests !== 1 && Date.now() < deadline)
            await new Promise(resolve => setTimeout(resolve, 5));
          assert.equal(broker.snapshot().activeRequests, 1, 'the partial request was accepted');
          settling = broker.settleQuiescence(500);
          partialRequest.end(payload.subarray(1));
        } else {
          response = post(socketPath, body(), options);
          await entered;
          settling = broker.settleQuiescence(500);
          releaseGate();
        }
        assert.equal((await response).status, 403);
        assert.equal(upstreamCalls, 0, 'late preflight must not contact the provider');
        if (boundary === 'body') assert.equal(credentialReads, 0, 'a late body must not read credentials');
        if (boundary === 'credential') assert.equal(reservations, 0, 'a late credential must not reserve a request');
        assert.equal((await settling).quiescent, true);
        assert.equal((await post(socketPath, body(), options)).status, 200);
        assert.equal(upstreamCalls, 1, 'a later prompt can still use the broker');
      } finally {
        releaseGate();
        partialRequest?.destroy();
        if (settling) await settling;
        await broker.close();
        await fs.rm(root, { recursive: true });
      }
    });
  }
}

test('a prompt boundary that lands while a provider request is in flight leaves the qwen broker open', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-boundary-')), socketPath = path.join(root, 'b');
  const upstream = stalledUpstream();
  const broker = await startQwenBroker({ socketPath, guestToken: 'unit-guest', credentialReader: async () => ({
    key: 'unit-key' }), modelId: 'qwen3.8-max', effortId: 'xhigh',
    maxOutputTokens: 128, fetchUpstream: upstream.fetchUpstream });
  try {
    const inFlight = post(socketPath, qwenBody(), { url: '/v1/chat/completions',
      headers: { authorization: 'Bearer unit-guest' } }).catch(() => null);
    await upstream.entered;
    assert.equal(broker.snapshot().activeRequests, 1);
    assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
    await settleAndProbe(broker, socketPath, qwenBody, { url: '/v1/chat/completions',
      headers: { authorization: 'Bearer unit-guest' } }, upstream);
    assert.doesNotThrow(() => broker.resetPromptRequests());
    upstream.release();
    await inFlight;
    assert.equal(broker.snapshot().requests, 2);
  } finally { await broker.close(); await fs.rm(root, { recursive: true }); }
});

// The runtime's scope path cannot be exercised provider-free: `launch()` needs
// the signed admission and the installed CLI. The contract it depends on is
// pinned here instead, and it is an ordering: the traffic is settled before
// the scope is checked. The broker tests above prove that a settled broker
// passes the check, so the scope boundary no longer closes the broker on a
// race. The catch still closes it when the check fails for a real reason -
// a revoked credential, a cancelled session, a request that will not unwind -
// and that fail-closed behaviour is unchanged.
for (const runtime of ['host-mcode-runtime.mjs', 'host-deepseek-runtime.mjs', 'host-qwen-runtime.mjs']) {
  test(`${runtime} settles a prompt scope before it checks it`, async () => {
    const source = await fs.readFile(path.join(FEATURE_DIR, runtime), 'utf8');
    for (const [scope, check] of [['beginPrompt', 'resetPromptRequests'], ['endPrompt', 'promptBudget.end']]) {
      const start = source.indexOf(`${scope}(`);
      assert.notEqual(start, -1, `${runtime} has no ${scope}`);
      const body = source.slice(start, source.indexOf('\n        },', start) + 11);
      const settle = body.indexOf('settleQuiescence');
      const checked = body.indexOf(check);
      assert.notEqual(settle, -1, `${runtime} ${scope} does not settle the traffic`);
      assert.notEqual(checked, -1, `${runtime} ${scope} does not check the scope`);
      assert.ok(settle < checked,
        `${runtime} ${scope} checks the scope before settling the traffic`);
    }
    // The wait is bounded, and the scope is opened asynchronously, so the
    // adapter has to await it.
    assert.ok(source.includes('settleQuiescence(PROMPT_QUIESCENCE_MS,'),
      `${runtime} does not bound the quiescence wait`);
  });
}
