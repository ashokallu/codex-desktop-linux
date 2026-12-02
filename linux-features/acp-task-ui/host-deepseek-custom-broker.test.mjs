import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDeepSeekUsageScanner, startDeepSeekBroker } from './host-deepseek-broker.mjs';
import { readAgentUsageArtifact } from './host-usage-tokens.mjs';

function post(socketPath, url, value) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(value);
    const req = request({ socketPath, path: url, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
      response.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

for (const [api, suffix, limit] of [
  ['openai-completions', '/chat/completions', { max_tokens: 64 }],
  ['openai-responses', '/responses', { max_output_tokens: 64 }],
  ['anthropic-messages', '/v1/messages', { max_tokens: 64 }],
]) {
  test(`${api} broker binds the selected model, upstream and host credential`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ds-custom-broker-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const socketPath = path.join(root, 'b'), endpoint = `https://fixture.example${suffix}`;
    const received = [];
    const broker = await startDeepSeekBroker({ socketPath, key: 'provider-fixture-key', modelId: 'chosen-model',
      customRoute: { providerId: 'fixture-provider', api, endpoint, headers: { 'x-fixture': 'private-fixture-header' } },
      fetchUpstream: async (url, options) => {
        received.push({ url, options });
        return new Response('data: {"fixture":true}\n\n', { headers: { 'content-type': 'text/event-stream' } });
      } });
    t.after(() => broker.close());
    const route = `/custom/fixture-provider${suffix}`;
    const good = { model: 'chosen-model', stream: true, ...limit, messages: [] };
    assert.equal((await post(socketPath, route, { ...good, model: 'other-model' })).status, 403);
    assert.equal((await post(socketPath, `/custom/other${suffix}`, good)).status, 403);
    assert.equal((await post(socketPath, route, { ...good, stream: false })).status, 403);
    assert.equal(received.length, 0);
    const response = await post(socketPath, route, good);
    assert.equal(response.status, 200);
    assert.equal(response.text, 'data: {"fixture":true}\n\n');
    assert.equal(received[0].url, endpoint);
    assert.equal(JSON.parse(received[0].options.body).model, 'chosen-model');
    assert.equal(received[0].options.headers['x-fixture'], 'private-fixture-header');
    assert.equal(received[0].options.headers[api === 'anthropic-messages' ? 'x-api-key' : 'authorization'],
      api === 'anthropic-messages' ? 'provider-fixture-key' : 'Bearer provider-fixture-key');
  });
}

test('a custom broker uses its owned transport for the configured loopback endpoint', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-custom-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let seen;
  const provider = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      seen = { url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const endpoint = `http://127.0.0.1:${provider.address().port}/v1/chat/completions`;
  const socketPath = path.join(root, 'b');
  const broker = await startDeepSeekBroker({ socketPath, key: 'real-transport-fixture', modelId: 'chosen-model',
    customRoute: { providerId: 'fixture', api: 'openai-completions', endpoint } });
  t.after(() => broker.close());
  const response = await post(socketPath, '/custom/fixture/chat/completions',
    { model: 'chosen-model', stream: true, messages: [] });
  assert.equal(response.status, 200);
  assert.equal(seen.url, '/v1/chat/completions');
  assert.equal(seen.authorization, 'Bearer real-transport-fixture');
  assert.equal(seen.body.model, 'chosen-model');
  assert.equal(seen.body.max_tokens, 4096, 'an omitted limit receives the configured bound');
  await post(socketPath, '/custom/fixture/chat/completions',
    { model: 'chosen-model', stream: true, max_output_tokens: 10 });
  assert.equal(seen.body.max_tokens, 4096, 'a field for another API does not bypass the Chat limit');
});

test('OpenAI usage does not invent a cache split when it was not reported', () => {
  const scanner = createDeepSeekUsageScanner('openai-completions');
  const payload = Buffer.from('data: {"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\n');
  scanner.push(payload.subarray(0, 12)); scanner.push(payload.subarray(12)); scanner.flush();
  assert.equal(scanner.usage.prompt_total_tokens, 100);
  assert.equal(scanner.usage.output_tokens, 20);
  assert.equal(scanner.usage.input_tokens, null);
  assert.equal(scanner.usage.cache_read_input_tokens, null);
  assert.equal(scanner.usage.reasoning_tokens, null);
});

test('the Anthropic route publishes the thinking count the provider reports', () => {
  const scanner = createDeepSeekUsageScanner('anthropic-messages');
  const payload = Buffer.from('data: {"usage":{"input_tokens":100,"output_tokens":30,' +
    '"cache_read_input_tokens":40,"cache_creation_input_tokens":0,' +
    '"output_tokens_details":{"thinking_tokens":12}}}\n\n');
  scanner.push(payload.subarray(0, 12)); scanner.push(payload.subarray(12)); scanner.flush();
  assert.equal(scanner.usage.output_tokens, 30);
  assert.equal(scanner.usage.reasoning_tokens, 12, 'the reported thinking count reaches the panel');
});

test('the Anthropic route leaves the thinking count absent when the provider reports none', () => {
  // DeepSeek's own Anthropic endpoint names no thinking count: its
  // `output_tokens` already carries the thinking. The count stays absent
  // instead of being derived by subtraction from the output count.
  const scanner = createDeepSeekUsageScanner('anthropic-messages');
  const payload = Buffer.from('data: {"usage":{"input_tokens":100,"output_tokens":30,' +
    '"cache_read_input_tokens":40,"cache_creation_input_tokens":0}}\n\n');
  scanner.push(payload.subarray(0, 12)); scanner.push(payload.subarray(12)); scanner.flush();
  assert.equal(scanner.usage.output_tokens, 30);
  assert.equal(scanner.usage.reasoning_tokens, null);
});

test('a thinking count larger than the completion count is withdrawn', () => {
  const scanner = createDeepSeekUsageScanner('anthropic-messages');
  const payload = Buffer.from('data: {"usage":{"output_tokens":10,' +
    '"output_tokens_details":{"thinking_tokens":40}}}\n\n');
  scanner.push(payload.subarray(0, 12)); scanner.push(payload.subarray(12)); scanner.flush();
  assert.equal(scanner.usage.output_tokens, 10, 'the completion count is still published');
  assert.equal(scanner.usage.reasoning_tokens, null, 'the output count cannot hold the thinking count');
});

test('the Anthropic settled usage carries the thinking count and the output split', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-anthropic-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot);
  const socketPath = path.join(root, 'b');
  const payload = 'data: {"usage":{"input_tokens":100,"output_tokens":30,' +
    '"cache_read_input_tokens":40,"cache_creation_input_tokens":0,' +
    '"output_tokens_details":{"thinking_tokens":12}}}\n\ndata: [DONE]\n\n';
  const bytes = Buffer.from(payload);
  const broker = await startDeepSeekBroker({ socketPath, key: 'fixture', modelId: 'chosen-model', usageRoot,
    customRoute: { providerId: 'fixture', api: 'anthropic-messages', endpoint: 'https://fixture.example/v1/messages' },
    fetchUpstream: async () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(bytes.subarray(0, 17)); controller.enqueue(bytes.subarray(17)); controller.close();
    } })) });
  t.after(() => broker.close());
  const result = await post(socketPath, '/custom/fixture/v1/messages', { model: 'chosen-model', stream: true });
  assert.equal(result.status, 200);
  const usage = await readAgentUsageArtifact({ agentKind: 'deepseek', root,
    artifactPath: path.join(usageRoot, 'usage.jsonl') });
  assert.equal(usage.inputTokens, 100);
  assert.equal(usage.cacheReadTokens, 40);
  assert.equal(usage.outputTokens, 30);
  assert.equal(usage.reasoningTokens, 12, 'the thinking count reaches the settled record');
  assert.equal(usage.requests[0].promptTokens, 140, 'the prompt total counts the cached side');
  assert.equal(usage.requests[0].nonReasoningTokens, 18, 'the output count carries its thinking');
});

for (const [api, suffix, event] of [
  ['openai-completions', '/chat/completions', { usage: { prompt_tokens: 100, completion_tokens: 30,
    prompt_tokens_details: { cached_tokens: 60 }, completion_tokens_details: { reasoning_tokens: 7 } } }],
  ['openai-responses', '/responses', { response: { usage: { input_tokens: 100, output_tokens: 30,
    input_tokens_details: { cached_tokens: 60 }, output_tokens_details: { reasoning_tokens: 7 } } } }],
]) {
  test(`${api} settled usage reaches the panel without double-counting cached input`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ds-custom-usage-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const usageRoot = path.join(root, 'usage');
    await mkdir(usageRoot);
    const socketPath = path.join(root, 'b');
    const payload = `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`;
    const bytes = Buffer.from(payload);
    const broker = await startDeepSeekBroker({ socketPath, key: 'fixture', modelId: 'chosen-model', usageRoot,
      customRoute: { providerId: 'fixture', api, endpoint: `https://fixture.example${suffix}` },
      fetchUpstream: async () => new Response(new ReadableStream({ start(controller) {
        controller.enqueue(bytes.subarray(0, 17)); controller.enqueue(bytes.subarray(17)); controller.close();
      } })) });
    t.after(() => broker.close());
    const result = await post(socketPath, `/custom/fixture${suffix}`, { model: 'chosen-model', stream: true });
    assert.equal(result.status, 200);
    assert.equal(result.text, payload);
    const usage = await readAgentUsageArtifact({ agentKind: 'deepseek', root,
      artifactPath: path.join(usageRoot, 'usage.jsonl') });
    assert.equal(usage.inputTokens, 40);
    assert.equal(usage.cacheReadTokens, 60);
    assert.equal(usage.outputTokens, 30);
    assert.equal(usage.reasoningTokens, 7);
    assert.equal(usage.requests[0].promptTokens, 100);
  });
}

test('the broker rejects provider headers that could replace its authority', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-custom-headers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const headers of [{ Authorization: 'other' }, { host: 'other' }, { 'x-test': 'line\nbreak' }])
    await assert.rejects(startDeepSeekBroker({ socketPath: path.join(root, 'b'), key: 'fixture', modelId: 'm',
      customRoute: { providerId: 'fixture', api: 'openai-responses', endpoint: 'https://fixture.example/responses', headers } }), /exact credentials, route and finite bounds/u);
});

test('custom output limits can exceed the official DeepSeek limit without losing their own bound', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-custom-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 'b');
  let calls = 0;
  const broker = await startDeepSeekBroker({ socketPath, key: 'fixture', modelId: 'chosen-model',
    maxOutputTokens: 524288,
    customRoute: { providerId: 'fixture', api: 'openai-completions', endpoint: 'https://fixture.example/chat/completions' },
    fetchUpstream: async () => { calls++; return new Response('data: [DONE]\n\n'); } });
  t.after(() => broker.close());
  const body = { model: 'chosen-model', stream: true };
  assert.equal((await post(socketPath, '/custom/fixture/chat/completions', { ...body, max_tokens: 524289 })).status, 403);
  assert.equal((await post(socketPath, '/custom/fixture/chat/completions',
    { ...body, max_tokens: 1, max_completion_tokens: 524289 })).status, 403);
  assert.equal((await post(socketPath, '/custom/fixture/chat/completions', { ...body, max_tokens: null })).status, 403);
  assert.equal((await post(socketPath, '/custom/fixture/chat/completions', { ...body, max_tokens: 524288 })).status, 200);
  assert.equal(calls, 1);
  await assert.rejects(startDeepSeekBroker({ socketPath: path.join(root, 'official'), key: 'fixture',
    maxOutputTokens: 524288 }), /exact credentials, route and finite bounds/u);
});

for (const field of ['max_tokens', 'max_completion_tokens']) {
  test(`an omitted Chat limit uses the configured ${field} and model maximum`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ds-custom-default-limit-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const socketPath = path.join(root, 'b');
    let sent;
    const broker = await startDeepSeekBroker({ socketPath, key: 'fixture', modelId: 'chosen-model',
      maxOutputTokens: 131072, customRoute: { providerId: 'fixture', api: 'openai-completions',
        endpoint: 'https://fixture.example/chat/completions', maxTokensField: field },
      fetchUpstream: async (_url, options) => { sent = JSON.parse(options.body); return new Response('data: [DONE]\n\n'); } });
    t.after(() => broker.close());
    assert.equal((await post(socketPath, '/custom/fixture/chat/completions', { model: 'chosen-model', stream: true })).status, 200);
    assert.equal(sent[field], 131072);
  });
}
