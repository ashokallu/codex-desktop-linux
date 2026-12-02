import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { request } from 'node:http';
import { startQwenBroker, validQwenRequest } from './host-qwen-broker.mjs';
import { createQwenPromptBudget } from './host-qwen-prompt-budget.mjs';
import { QWEN_CHAT_URL } from './host-qwen-credentials.mjs';
const QWEN_MODEL_ID = 'fixture-qwen-model';
const body = () => ({ model: QWEN_MODEL_ID, reasoning_effort: 'medium', max_tokens: 100,
  stream: true, messages: [{ role: 'user', content: 'Synthetic offline probe' }] });
const send = (socketPath, value, headers = {}) => new Promise((resolve, reject) => {
  const req = request({ socketPath, path: '/v1/chat/completions', method: 'POST', headers: {
    'content-type': 'application/json', authorization: 'Bearer guest', connection: 'close', ...headers } }, response => {
    let text = ''; response.setEncoding('utf8'); response.on('data', part => { text += part; });
    response.on('end', () => resolve({ status: response.statusCode, text }));
    response.on('error', reject);
  }); req.on('error', reject); req.end(JSON.stringify(value));
});
async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-'));
  const socketPath = path.join(root, 'b.sock'), calls = [];
  const broker = await startQwenBroker({ socketPath, guestToken: 'guest', credentialReader: async () => ({ key: 'FAKE_PARENT_KEY' }),
    modelId: QWEN_MODEL_ID, effortId: 'medium', fetchUpstream: async (url, request) => {
      calls.push({ url, ...request }); return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    }, ...options });
  t.after(async () => { await broker.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { socketPath, broker, calls };
}
test('Qwen broker accepts only the fixed model, exact effort and finite streaming output', () => {
  const limits = { modelId: QWEN_MODEL_ID, effortId: 'medium', maxOutputTokens: 100 };
  assert.equal(validQwenRequest(body(), limits), true);
  for (const patch of [{ model: 'other' }, { reasoning_effort: 'max' }, { reasoning_effort: 'xhigh' },
    { max_tokens: 101 }, { max_tokens: 0 }, { stream: false }, { messages: [] },
    { max_completion_tokens: 1 }, { reasoning: { effort: 'medium' } }, { enable_thinking: false }])
    assert.equal(validQwenRequest({ ...body(), ...patch }, limits), false, JSON.stringify(patch));
});
test('only parent credentials reach the pinned upstream; rejected selections make no provider contact', async t => {
  const f = await fixture(t);
  for (const patch of [{ model: 'unselected-model' }, { reasoning_effort: 'xhigh' }, { max_tokens: -1 }])
    assert.equal((await send(f.socketPath, { ...body(), ...patch })).status, 403);
  assert.equal((await send(f.socketPath, body(), { authorization: 'Bearer wrong-child' })).status, 403);
  assert.equal(f.calls.length, 0);
  const result = await send(f.socketPath, body()); assert.equal(result.status, 200);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].url, QWEN_CHAT_URL);
  assert.equal(JSON.parse(f.calls[0].body).stream_options.include_usage, true);
  assert.equal(f.calls[0].headers.authorization, 'Bearer FAKE_PARENT_KEY');
  assert(!result.text.includes('FAKE_PARENT_KEY')); assert(!JSON.stringify(f.broker.snapshot()).includes('FAKE_PARENT_KEY'));
  assert.equal(f.broker.snapshot().completed, 1);
});
test('Qwen speed uses provider request windows and streamed usage, not neighboring log timestamps', async t => {
  const times = [1000, 3000, 4000, 7000];
  let requestNumber = 0;
  const f = await fixture(t, { clock: () => times.shift(), fetchUpstream: async () => {
    const output = ++requestNumber === 1 ? 100 : 300;
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode('data: {"usage":{"completion_'));
      controller.enqueue(encoder.encode(`tokens":${output}}}\n\ndata: [DONE]\n\n`));
      controller.close();
    } }));
  } });
  assert.match((await send(f.socketPath, body())).text, /completion_tokens/);
  await send(f.socketPath, body());
  assert.deepEqual(f.broker.requestSpeed(), { meanTokensPerSecond: 75, medianTokensPerSecond: 75, requestCount: 2 });
});
test('Qwen requests streaming usage while retaining other stream options', async t => {
  const times = [1000, 3000];
  const f = await fixture(t, { clock: () => times.shift(), fetchUpstream: async (_url, request) => {
    assert.deepEqual(JSON.parse(request.body).stream_options, { include_usage: true, fixture: 'preserved' });
    return new Response('data: {"usage":{"completion_tokens":100}}\n\ndata: [DONE]\n\n');
  } });
  await send(f.socketPath, { ...body(), stream_options: { include_usage: false, fixture: 'preserved' } });
  assert.equal(f.broker.requestSpeed().meanTokensPerSecond, 50);
});
test('Qwen speed is unavailable when the provider stream has no usage', async t => {
  const f = await fixture(t);
  await send(f.socketPath, body());
  assert.equal(f.broker.requestSpeed(), null);
});
test('the configured DeepSeek model and its selected effort pass through the same Qwen broker', async t => {
  const modelId = 'deepseek-v4.1-flash', effortId = 'max';
  const f = await fixture(t, { modelId, effortId });
  const selected = { ...body(), model: modelId, reasoning_effort: effortId };
  assert.equal((await send(f.socketPath, selected)).status, 200);
  assert.equal(JSON.parse(f.calls[0].body).model, modelId);
  assert.equal((await send(f.socketPath, { ...selected, model: QWEN_MODEL_ID })).status, 403);
});
test('a newly advertised effort is accepted only for the exact selected request', async t => {
  const f = await fixture(t, { effortId: 'future-effort' });
  assert.equal((await send(f.socketPath, { ...body(), reasoning_effort: 'future-effort' })).status, 200);
  assert.equal((await send(f.socketPath, body())).status, 403);
  assert.equal(f.calls.length, 1);
});
test('the selected effort is forwarded when the CLI omits it, but conflicts are refused', async t => {
  for (const effortId of ['xhigh', 'none']) {
    const f = await fixture(t, { effortId });
    const { reasoning_effort: _, ...omitted } = body();
    assert.equal((await send(f.socketPath, omitted)).status, 200);
    assert.equal(JSON.parse(f.calls[0].body).reasoning_effort, effortId);
    assert.equal((await send(f.socketPath, { ...omitted, reasoning_effort: 'medium' })).status, 403);
    if (effortId === 'none') assert.equal((await send(f.socketPath, { ...omitted, enable_thinking: true })).status, 403);
    assert.equal(f.calls.length, 1);
  }
  const f = await fixture(t, { effortId: 'default' });
  const { reasoning_effort: _, ...omitted } = body();
  assert.equal((await send(f.socketPath, omitted)).status, 200);
  assert.equal(Object.hasOwn(JSON.parse(f.calls[0].body), 'reasoning_effort'), false);
});
test('concurrent credential reads cannot bypass the per-prompt request cap', async t => {
  const gate = Promise.withResolvers(); let readers = 0;
  const f = await fixture(t, { maxRequests: 1, credentialReader: async () => { readers++; await gate.promise; return { key: 'FAKE_PARENT_KEY' }; } });
  const calls = [send(f.socketPath, body()), send(f.socketPath, body())];
  const until = Date.now() + 3000;
  while (readers < 2 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(readers, 2); gate.resolve();
  const results = await Promise.all(calls);
  assert.deepEqual(results.map(row => row.status).sort(), [200,403]); assert.equal(f.calls.length, 1);
});
test('a default long prompt can make more than 128 requests and still obey revocation', async t => {
  const budget = createQwenPromptBudget(), token = budget.begin('long-job');
  const f = await fixture(t, { reserveRequest: () => budget.reserve() });
  for (let index = 0; index < 130; index++) assert.equal((await send(f.socketPath, body())).status, 200);
  assert.equal(f.broker.snapshot().maxRequestsPerPrompt, null);
  budget.end(token);
  assert.equal((await send(f.socketPath, body())).status, 403);
  assert.equal(f.calls.length, 130);
});
test('cancellation during a reservation prevents late inference contact', async t => {
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const f = await fixture(t, { reserveRequest: async () => { entered.resolve(); return gate.promise; } });
  const pending = send(f.socketPath, body()); await entered.promise;
  f.broker.revokeRequests(); gate.resolve(true);
  assert.equal((await pending).status, 403); assert.equal(f.calls.length, 0);
});
