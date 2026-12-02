import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, readFile, writeFile, lstat, link, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startDeepSeekBroker, DEEPSEEK_MESSAGES_URL, DEEPSEEK_MAX_OUTPUT_TOKENS,
  DEEPSEEK_MAX_CONCURRENT_REQUESTS } from './host-deepseek-broker.mjs';
import { readAgentLiveUsageArtifact } from './host-usage-tokens.mjs';
import { deepSeekProfilePatch, deepSeekSandboxArgs } from './host-deepseek-runtime.mjs';
import { deepSeekModelValue } from './host-deepseek-adapter.mjs';

test('only valid official provider/model tuples decode', () => {
  assert.equal(deepSeekModelValue('["deepseek-official","deepseek-flash"]'), 'deepseek-flash');
  assert.equal(deepSeekModelValue('["deepseek-official","deepseek-v4-pro"]'), 'deepseek-v4-pro');
  // Availability is determined by the native catalog, not this decoder.
  assert.equal(deepSeekModelValue('["deepseek-official","future-model"]'), 'future-model');
  for (const value of ['deepseek-flash', 'null', '[]', '["deepseek-account","deepseek-flash"]',
    '["deepseek-official",""]',
    '["deepseek-official","deepseek-flash",true]']) assert.equal(deepSeekModelValue(value), null);
});
test('native profile defaults to standard mode and enables teamwork only when selected', () => {
  for (const writable of [false, true]) {
    const standard = deepSeekProfilePatch({ writable });
    assert.equal(standard.find(r => r.id === 'agent-team')?.config.defaultEnabled, false);
    for (const id of ['tool-agent-team', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control'])
      assert.equal(standard.find(r => r.id === id)?.disabled, true);
    const rows = deepSeekProfilePatch({ writable, teamwork: true, maxOutputTokens: 128 });
    assert.equal(rows.find(r => r.id === 'session-log-deepseek').config.enabled, false);
    assert.equal(rows.find(r => r.id === 'agent-team')?.config.defaultEnabled, true);
    for (const id of ['tool-agent-team', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control'])
      assert.equal(rows.find(r => r.id === id)?.disabled, false);
    for (const id of ['tool-subagent', 'tool-subagent-fork']) {
      const config = rows.find(r => r.id === id).config;
      assert.equal(config.modelSelection, false);
      assert.equal(Object.hasOwn(config, 'agentOptions'), false);
    }
    for (const id of ['tool-web', 'tool-workflow', 'plan-mode']) assert.equal(rows.find(r => r.id === id).disabled, true);
    for (const id of ['tool-todo', 'tool-skill', 'skill-filesystem']) assert.equal(rows.some(r => r.id === id && r.disabled), false);
    assert.deepEqual(rows.find(r => r.id === 'llm-deepseek').config.retryPolicy, { mode: 'normal', maxRetries: 2 });
    assert.equal(rows.find(r => r.id === 'llm-deepseek').config.maxTokens, 128);
    assert.equal(rows.some(r => r.id === 'tool-bash'), !writable);
  }
  assert.throws(() => deepSeekProfilePatch({ teamwork: 'true' }), /teamwork must be boolean/);
});
test('offline tool mode disables native network-capable shells without changing model routing', () => {
  for (const writable of [false, true]) {
    const rows = deepSeekProfilePatch({ writable, toolNetworkDisabled: true });
    for (const id of ['tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-web'])
      assert.equal(rows.find(row => row.id === id)?.disabled, true);
    assert.match(rows.find(row => row.id === 'llm-deepseek').config.baseURL, /^http:\/\/127\.0\.0\.1:/);
    assert.equal(rows.find(row => row.id === 'tool-fs')?.disabled, true);
  }
});
test('sandbox hides the host home and direct network, protects Git, and rejects current-branch targets', () => {
  const f = { node: '/owner/node', cliRoot: '/owner/dsh', socat: '/usr/bin/socat' };
  const args = deepSeekSandboxArgs(f, '/owned/run', { targetMode: 'isolated-worktree', target: '/clone', worktree: { lifecycleState: 'active', path: '/clone' } });
  assert.ok(args.includes('--unshare-net')); assert.ok(args.includes('--disable-userns'));
  assert.ok(args.join('\0').includes('--ro-bind\0/clone/.git\0/workspace/.git'));
  assert.ok(args.join('\0').includes('--setenv\0HOME\0/sandbox-home'));
  assert.ok(!args.some(arg => arg.includes('.credentials.yaml')));
  assert.throws(() => deepSeekSandboxArgs(f, '/owned/run', { targetMode: 'current-branch' }));
  assert.throws(() => deepSeekSandboxArgs(f, '/owned/run', { targetMode: 'isolated-worktree', target: '/other', worktree: { lifecycleState: 'active', path: '/clone' } }));
});

test('the DeepSeek profile leaves model selection to the installed CLI', () => {
  assert.equal(deepSeekProfilePatch().some(row => row.id === 'acp'), false);
});

test('network-off DeepSeek hides mutable policy sources and leaves file work to the project shell', () => {
  const f = { cliRoot: '/opt/dsh', node: '/usr/bin/node', socat: '/usr/bin/socat' };
  const offline = deepSeekProfilePatch({ writable: true, toolNetworkDisabled: true });
  assert.equal(offline.find(row => row.id === 'tool-fs')?.disabled, true);
  assert.equal(deepSeekProfilePatch({ writable: true }).some(row => row.id === 'tool-fs'), false);
  const args = deepSeekSandboxArgs(f, '/owned/run', { sessionHome: '/owned/session', toolNetworkDisabled: true });
  const mounted = args.join('\0');
  assert.ok(mounted.includes('--ro-bind\0/owned/run/offline-policy\0/sandbox-broker/offline-policy'));
  assert.ok(mounted.includes('--ro-bind\0/owned/run/offline-policy/profile.json\0/sandbox-home/profile.json'));
  assert.ok(mounted.includes('--ro-bind\0/owned/run/offline-policy/neutral.patch\0/sandbox-home/dsh/cordis.patch.yml'));
  assert.ok(mounted.includes('--tmpfs\0/sandbox-home/dsh/profiles'));
  assert.equal(deepSeekSandboxArgs(f, '/owned/run').includes('/sandbox-home/dsh/profiles'), false);
});

test('production profiles use the provider maximum independently of write permission', () => {
  assert.equal(DEEPSEEK_MAX_OUTPUT_TOKENS, 393216);
  for (const writable of [false, true]) {
    const config = deepSeekProfilePatch({ writable }).find(row => row.id === 'llm-deepseek').config;
    assert.equal(config.maxTokens, DEEPSEEK_MAX_OUTPUT_TOKENS);
    assert.equal(Object.hasOwn(config, 'models'), false, 'use the pinned harness catalog');
    assert.equal(config.streamIdleTimeoutMs, 2_147_483_647);
  }
  assert.equal(deepSeekProfilePatch({ maxOutputTokens: 4096 }).find(row => row.id === 'llm-deepseek').config.maxTokens, 4096);
  for (const maxOutputTokens of [0, 1.5, DEEPSEEK_MAX_OUTPUT_TOKENS + 1, Infinity])
    assert.throws(() => deepSeekProfilePatch({ writable: true, maxOutputTokens }));
});

test('the DeepSeek production transport explicitly accepts large bounded tool frames', async () => {
  const runtime = await readFile(new URL('./host-deepseek-runtime.mjs', import.meta.url), 'utf8');
  assert.match(runtime, /createProjectToolsTransport\(StdioJsonRpcTransport, \{[\s\S]*?maxFrameBytes: 16 \* 1024 \* 1024,/);
});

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
await mkdir(path.join(os.homedir(), '.cache/codex-desktop-dev'), { recursive: true });
const body = () => ({ model: 'deepseek-flash', stream: true, max_tokens: 128, thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'unit fixture' }] });

// Read the broker's usage record once it exists. The record is written from
// the request's own path, so it lands a moment after the client is done.
async function readUsageRecord(file) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !existsSync(file)) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(existsSync(file), true, `the broker recorded no usage in ${file}`);
  return JSON.parse((await readFile(file, 'utf8')).trim());
}
test('the broker records the provider usage block without changing what the client receives', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-usage-')), socketPath = path.join(root, 'b');
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot, { recursive: true });
  const stream = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":25,"cache_read_input_tokens":1024,"cache_creation_input_tokens":64,"output_tokens":1}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":150}}\n\n',
  ].join('');
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', usageRoot,
    fetchUpstream: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    const result = await post(socketPath, body());
    assert.equal(result.status, 200);
    assert.equal(result.body, stream, 'the client receives exactly the provider bytes');
    const lines = (await readFile(path.join(usageRoot, 'usage.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1, 'one provider request is one record');
    const record = JSON.parse(lines[0]);
    assert.equal(record.usage.input_tokens, 25);
    assert.equal(record.usage.output_tokens, 150);
    assert.equal(record.usage.cache_read_input_tokens, 1024);
    assert.equal(record.usage.cache_creation_input_tokens, 64);
    assert.equal(record.durationMs >= 0, true);
    assert.equal(Number.isFinite(record.at), true);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});

test('a running request publishes the prompt side of its usage for the panel', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-usage-live-')), socketPath = path.join(root, 'b');
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot, { recursive: true });
  const companion = path.join(usageRoot, 'live.json');
  const encoder = new TextEncoder();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  // The provider reports the prompt side with its first event and keeps the
  // completion count for the end of the response, so the stream stays open
  // after the prompt side is known.
  const upstream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"cache_read_input_tokens":1024,"cache_creation_input_tokens":64,"output_tokens":1}}}\n\n'));
      gate.then(() => {
        controller.enqueue(encoder.encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":150}}\n\n'));
        controller.close();
      });
    }
  });
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', usageRoot,
    fetchUpstream: async () => new Response(upstream, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    const pending = post(socketPath, body());
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !existsSync(companion)) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(existsSync(companion), true, 'the running request published its live companion');
    const published = JSON.parse((await readFile(companion, 'utf8')).trim());
    assert.equal(published.requests.length, 1, 'one running request is one live entry');
    assert.equal(published.requests[0].usage.input_tokens, 25);
    assert.equal(published.requests[0].usage.cache_read_input_tokens, 1024);
    assert.equal(published.requests[0].usage.cache_creation_input_tokens, 64);
    assert.equal(published.requests[0].usage.output_tokens, undefined,
      'the completion count stays with the settled record');
    assert.equal(Number.isSafeInteger(published.requests[0].elapsedMs), true);
    assert.equal(existsSync(path.join(usageRoot, 'usage.jsonl')), false,
      'the settled record is not written while the request runs');
    // The host reads the companion from the child's own usage home, so the
    // broker's write path and the reader's read path are the same path.
    const read = await readAgentLiveUsageArtifact({ agentKind: 'deepseek', root });
    assert.equal(read.buckets.inputTokens, 25, 'the reader sees the running request\'s prompt side');
    assert.equal(read.buckets.cacheReadTokens, 1024);
    assert.equal(read.buckets.outputTokens, null,
      'the completion count stays with the settled record');
    release();
    await pending;
    // The request leaves the companion before the settled record is written,
    // so a reader never counts one request on both sides.
    assert.equal(existsSync(companion), false, 'the ended request left the live companion');
    const lines = (await readFile(path.join(usageRoot, 'usage.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1, 'one provider request is one settled record');
    assert.equal(JSON.parse(lines[0]).usage.output_tokens, 150);
  } finally { release(); await broker.close(); await rm(root, { recursive: true }); }
});

test('the broker never writes through a usage path that was replaced', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-usage-link-')), socketPath = path.join(root, 'b');
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot, { recursive: true });
  const victim = path.join(root, 'victim.txt');
  await writeFile(victim, 'original\n');
  // The usage directory is host-owned, but the record path inside it must
  // still be unusable when it is replaced with a link to a file the host
  // owns.
  await symlink(victim, path.join(usageRoot, 'usage.jsonl'));
  const stream = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"output_tokens":1}}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":150}}\n\n',
  ].join('');
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', usageRoot,
    fetchUpstream: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    const result = await post(socketPath, body());
    assert.equal(result.status, 200, 'a usage record that cannot be written never fails the request');
    assert.equal(await readFile(victim, 'utf8'), 'original\n', 'the host did not write through the replaced path');
    assert.equal((await lstat(path.join(usageRoot, 'usage.jsonl'))).isSymbolicLink(), true,
      'the replaced path was not turned into a regular file');
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});

test('the broker never writes through a usage path that is a FIFO', { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-usage-fifo-')), socketPath = path.join(root, 'b');
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot, { recursive: true });
  const fifo = path.join(usageRoot, 'usage.jsonl');
  try { execFileSync('mkfifo', [fifo]); }
  catch { t.skip('mkfifo is not available'); return; }
  const stream = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"output_tokens":1}}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":150}}\n\n',
  ].join('');
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', usageRoot,
    fetchUpstream: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    const result = await post(socketPath, body());
    assert.equal(result.status, 200, 'a usage record that cannot be written never fails the request');
    const info = await lstat(fifo);
    assert.equal(info.isFIFO(), true, 'the replaced path was not turned into a regular file');
    assert.equal(info.isFile(), false);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});

test('the broker never writes through a usage path that has a second name', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-usage-hardlink-')), socketPath = path.join(root, 'b');
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot, { recursive: true });
  const victim = path.join(root, 'victim.txt');
  await writeFile(victim, 'original\n');
  // A hardlink is a regular file, so the descriptor check alone cannot see
  // it. The record must still not be written into a file with a second name.
  await link(victim, path.join(usageRoot, 'usage.jsonl'));
  const stream = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"output_tokens":1}}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":150}}\n\n',
  ].join('');
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', usageRoot,
    fetchUpstream: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    const result = await post(socketPath, body());
    assert.equal(result.status, 200, 'a usage record that cannot be written never fails the request');
    assert.equal(await readFile(victim, 'utf8'), 'original\n', 'the host did not write through the linked path');
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});

test('the broker marks a usage file that reached its bound instead of dropping the request silently', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-usage-cap-')), socketPath = path.join(root, 'b');
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot, { recursive: true });
  const file = path.join(usageRoot, 'usage.jsonl');
  // The file is filled to just under the broker's bound, so the next record
  // no longer fits.
  const base = { usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1, at: 1 };
  const target = 256 * 1024 - 200;
  const withPad = (n) => JSON.stringify({ ...base, pad: 'x'.repeat(n) });
  await writeFile(file, withPad(target - 1 - withPad(0).length) + '\n');
  assert.equal((await lstat(file)).size, target);
  const stream = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"output_tokens":1}}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":150}}\n\n',
  ].join('');
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', usageRoot,
    fetchUpstream: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    const result = await post(socketPath, body());
    assert.equal(result.status, 200, 'a record that no longer fits never fails the request');
    const lines = (await readFile(file, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 2, 'the marker follows the last record that fitted');
    assert.equal(JSON.parse(lines.at(-1)).truncated, true,
      'the bound is signalled, so the reader knows the totals are incomplete');
    assert.equal(JSON.parse(lines[0]).usage.input_tokens, 1, 'the record that fitted is left intact');
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});

test('a cancelled DeepSeek request still records the usage the provider already billed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-usage-cancel-')), socketPath = path.join(root, 'b');
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot, { recursive: true });
  // The provider stream carries the prompt side of the usage block and then
  // stays open, so the client can leave in the middle of it.
  const encoder = new TextEncoder();
  const upstreamBody = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"cache_read_input_tokens":1024}}}\n\n'));
    },
  });
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', usageRoot,
    fetchUpstream: async () => new Response(upstreamBody, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    await new Promise((resolve) => {
      const payload = JSON.stringify(body());
      const req = request({ socketPath, method: 'POST', path: '/v1/messages', agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, response => {
        response.once('data', () => { req.destroy(); resolve(); });
        response.on('error', () => resolve());
      });
      req.on('error', () => resolve());
      req.end(payload);
    });
    const record = await readUsageRecord(path.join(usageRoot, 'usage.jsonl'));
    assert.equal(record.usage.input_tokens, 25);
    assert.equal(record.usage.cache_read_input_tokens, 1024);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});

test('a DeepSeek request whose provider stream breaks still records the usage it was billed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-usage-broken-')), socketPath = path.join(root, 'b');
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot, { recursive: true });
  // The provider sends the prompt side of the usage block and then the
  // connection breaks. The tokens it already billed must not disappear.
  const encoder = new TextEncoder();
  const upstreamBody = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25}}}\n\n'));
      // The connection breaks after the provider sent the prompt side of the
      // usage block.
      setTimeout(() => controller.error(new Error('provider connection reset')), 50);
    },
  });
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', usageRoot,
    fetchUpstream: async () => new Response(upstreamBody, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    try { await post(socketPath, body()); } catch { /* the client may see the truncated stream */ }
    const record = await readUsageRecord(path.join(usageRoot, 'usage.jsonl'));
    assert.equal(record.usage.input_tokens, 25);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});

test('the usage scan reads a whole event stream that arrives in one large chunk', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-usage-chunk-')), socketPath = path.join(root, 'b');
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot, { recursive: true });
  // One chunk carries the whole stream and is larger than the event buffer,
  // so the prompt side of the usage block is only found when complete events
  // are read before the unfinished remainder is bounded.
  const filler = 'x'.repeat(96 * 1024);
  const stream = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"cache_read_input_tokens":1024,"cache_creation_input_tokens":64,"output_tokens":1}}}\n\n',
    `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"${filler}"}}\n\n`,
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":150}}\n\n',
  ].join('');
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', usageRoot,
    fetchUpstream: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    assert.equal((await post(socketPath, body())).status, 200);
    const record = JSON.parse((await readFile(path.join(usageRoot, 'usage.jsonl'), 'utf8')).trim());
    assert.equal(record.usage.input_tokens, 25);
    assert.equal(record.usage.cache_read_input_tokens, 1024);
    assert.equal(record.usage.cache_creation_input_tokens, 64);
    assert.equal(record.usage.output_tokens, 150);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});

test('a response without a usage block spends none of the usage file budget', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-usage-empty-')), socketPath = path.join(root, 'b');
  const usageRoot = path.join(root, 'usage');
  await mkdir(usageRoot, { recursive: true });
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', usageRoot,
    fetchUpstream: async () => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    assert.equal((await post(socketPath, body())).status, 200);
    await assert.rejects(readFile(path.join(usageRoot, 'usage.jsonl')), /ENOENT/);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});

test('broker forwards the supported maximum exactly and refuses any higher output bound', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-max-')), socketPath = path.join(root, 'b');
  let forwarded;
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', maxOutputTokens: DEEPSEEK_MAX_OUTPUT_TOKENS,
    fetchUpstream: async (_url, options) => {
      forwarded = JSON.parse(options.body);
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
  try {
    assert.equal((await post(socketPath, { ...body(), max_tokens: DEEPSEEK_MAX_OUTPUT_TOKENS })).status, 200);
    assert.equal(forwarded.max_tokens, DEEPSEEK_MAX_OUTPUT_TOKENS);
    assert.equal(broker.snapshot().maxOutputTokens, DEEPSEEK_MAX_OUTPUT_TOKENS);
    assert.equal((await post(socketPath, { ...body(), max_tokens: DEEPSEEK_MAX_OUTPUT_TOKENS + 1 })).status, 403);
    await assert.rejects(startDeepSeekBroker({ socketPath, key: 'unit-key', maxOutputTokens: DEEPSEEK_MAX_OUTPUT_TOKENS + 1 }));
    assert.equal(broker.snapshot().requests, 1);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('broker injects only the parent key, fixes destination, and enforces one-request budget', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-test-')), socketPath = path.join(root, 'b');
  const seen = [];
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-parent-key', modelId: 'deepseek-flash', effortId: 'off', maxRequests: 1, maxOutputTokens: 128,
    fetchUpstream: async (url, options) => { seen.push({ url, options }); return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); } });
  try {
    assert.equal((await post(socketPath, body(), { headers: { 'x-api-key': 'untrusted-child-key', authorization: 'ignored' } })).status, 200);
    assert.equal(seen[0].url, DEEPSEEK_MESSAGES_URL);
    assert.equal(seen[0].options.headers['x-api-key'], 'unit-parent-key');
    assert.equal(seen[0].options.headers.authorization, undefined);
    assert.equal((await post(socketPath, body())).status, 403);
    assert.equal(seen.length, 1);
    broker.resetPromptRequests();
    assert.equal((await post(socketPath, body())).status, 200);
    assert.equal(seen.length, 2);
    assert.equal(broker.snapshot().requests, 2);
    assert.equal(broker.snapshot().promptRequests, 1);
    broker.revokeRequests();
    assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
  } finally { assert.equal((await broker.close()).socketRemoved, true); await rm(root, { recursive: true }); }
});

test('the default broker permits a long prompt beyond 1024 requests and stops on revocation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-long-')), socketPath = path.join(root, 'b');
  let allowed = true, calls = 0;
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', reserveRequest: () => allowed,
    fetchUpstream: async () => { calls++; return new Response('data: [DONE]\n\n'); } });
  try {
    for (let index = 0; index < 1026; index++) assert.equal((await post(socketPath, body())).status, 200);
    assert.equal(broker.snapshot().maxRequestsPerPrompt, null);
    allowed = false;
    assert.equal((await post(socketPath, body())).status, 403);
    assert.equal(calls, 1026);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('the production broker permits a long prompt past 128 requests', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-long-')), socketPath = path.join(root, 'b');
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key',
    fetchUpstream: async () => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    for (let i = 0; i < 129; i++) assert.equal((await post(socketPath, body())).status, 200);
    assert.equal(broker.snapshot().promptRequests, 129);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('broker forwards the selected native catalog model and effort', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-pro-')), socketPath = path.join(root, 'b');
  const seen = [];
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', modelId: 'deepseek-v4-pro', effortId: 'max',
    maxOutputTokens: 128, fetchUpstream: async (url, options) => {
      seen.push({ url, body: JSON.parse(options.body) });
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
  try {
    const payload = { ...body(), model: 'deepseek-v4-pro', thinking: { type: 'enabled' }, output_config: { effort: 'max' } };
    assert.equal((await post(socketPath, payload)).status, 200);
    assert.equal(seen[0].url, DEEPSEEK_MESSAGES_URL);
    assert.equal(seen[0].body.model, 'deepseek-v4-pro');
    assert.equal(seen[0].body.output_config.effort, 'max');
    assert.equal((await post(socketPath, { ...payload, model: 'deepseek-flash' })).status, 403);
    assert.equal(seen.length, 1);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('broker refuses other routes/models/efforts, session-log upload, oversized output and malformed JSON', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-test-')), socketPath = path.join(root, 'b');
  let forwards = 0;
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-key', modelId: 'deepseek-flash', effortId: 'off', maxOutputTokens: 128,
    fetchUpstream: async () => { forwards++; throw Error('must not run'); } });
  try {
    for (const [payload, options] of [[body(), { method: 'GET' }], [body(), { url: '/v1/files' }],
      [{ ...body(), model: 'deepseek-v4-pro' }], [{ ...body(), max_tokens: 129 }],
      [{ ...body(), thinking: { type: 'enabled' } }], [{ ...body(), dsh_session_log: {} }], ['invalid JSON']]) {
      assert.ok((await post(socketPath, payload, options)).status >= 400);
    }
    assert.equal(forwards, 0);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('broker never returns provider error bodies or fetch exceptions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-test-')), socketPath = path.join(root, 'b');
  const broker = await startDeepSeekBroker({ socketPath, key: 'unit-parent-secret', maxRequests: 2,
    fetchUpstream: async () => new Response('unit-parent-secret', { status: 401 }) });
  try { const result = await post(socketPath, body()); assert.equal(result.status, 401); assert.ok(!result.body.includes('unit-parent-secret')); }
  finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('the broker supports the default team and lead concurrently while bounding extra requests', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-team-limit-')), socketPath = path.join(root, 'b');
  let enter, release, active = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const broker = await startDeepSeekBroker({ socketPath, key: 'fixture-key',
    fetchUpstream: async () => { if (++active === 9) enter(); await pending; return new Response('fixture'); } });
  const calls = Array.from({ length: 9 }, () => post(socketPath, body()));
  try {
    assert.equal(DEEPSEEK_MAX_CONCURRENT_REQUESTS, 9);
    await Promise.race([entered, new Promise((_, reject) => { const t = setTimeout(() => reject(Error('team requests did not enter')), 10_000); t.unref(); })]);
    assert.equal((await post(socketPath, body())).status, 429);
    release();
    assert.deepEqual((await Promise.all(calls)).map(result => result.status), Array(9).fill(200));
  } finally { release(); await Promise.allSettled(calls); await broker.close(); await rm(root, { recursive: true }); }
});

test('asynchronous reservations cannot exceed the HTTP ceiling under concurrent requests', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-reserve-')), socketPath = path.join(root, 'b');
  let enter, release, contacts = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const broker = await startDeepSeekBroker({ socketPath, key: 'fixture-key', maxRequests: 1,
    reserveRequest: async () => { enter(); await pending; return true; },
    fetchUpstream: async () => { contacts++; return new Response('data: unit-only\n\n', { status: 200 }); } });
  try {
    const first = post(socketPath, body()); await entered;
    assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
    assert.equal((await post(socketPath, body())).status, 403);
    release(); assert.equal((await first).status, 200);
    assert.equal(contacts, 1); assert.equal(broker.snapshot().requests, 1);
  } finally { release(); await broker.close(); await rm(root, { recursive: true }); }
});
test('broker revocation aborts the active request and refuses a racing request before contact', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-cancel-'));
  const socketPath = path.join(root, 'b');
  let entered, aborted = false, contacts = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const broker = await startDeepSeekBroker({ socketPath, key: 'fixture-key', maxRequests: 2,
    fetchUpstream: async (_url, { signal }) => {
      contacts++;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(Error('revoked')); }, { once: true });
        entered();
      });
    } });
  try {
    const sending = post(socketPath, body());
    await started;
    assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
    assert.deepEqual(broker.revokeRequests(), { revoked: true, activeRequests: 1 });
    assert.equal((await post(socketPath, body())).status, 403);
    assert.equal((await sending).status, 502);
    assert.equal(aborted, true);
    assert.equal(contacts, 1);
    assert.equal(broker.snapshot().requests, 1);
    assert.equal(broker.snapshot().activeRequests, 0);
  } finally { assert.equal((await broker.close()).activePeers, 0); await rm(root, { recursive: true }); }
});

test('broker revocation while reading a partial body cannot reach the provider', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-revoke-'));
  const socketPath = path.join(root, 'b');
  let contacts = 0;
  const broker = await startDeepSeekBroker({ socketPath, key: 'fixture-key',
    fetchUpstream: async () => { contacts++; throw Error('must not contact'); } });
  let req;
  try {
    const payload = JSON.stringify(body());
    const received = new Promise((resolve, reject) => {
      req = request({ socketPath, method: 'POST', path: '/v1/messages', agent: false,
        headers: { 'content-length': Buffer.byteLength(payload) } }, response => {
        response.resume(); response.on('error', reject);
        response.on('end', () => resolve(response.statusCode));
      });
      req.on('error', reject); req.write(payload.slice(0, 1));
    });
    for (let i = 0; i < 100 && broker.snapshot().activeRequests !== 1; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(broker.snapshot().activeRequests, 1);
    broker.revokeRequests();
    req.end(payload.slice(1));
    assert.equal(await received, 403);
    assert.equal(contacts, 0);
    assert.equal(broker.snapshot().requests, 0);
  } finally { req?.destroy(); await broker.close(); await rm(root, { recursive: true }); }
});
test('broker startup failure does not delete a pre-existing socket-path file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-test-'));
  const socketPath = path.join(root, 'b'); await writeFile(socketPath, 'preserve existing bytes');
  try {
    await assert.rejects(startDeepSeekBroker({ socketPath, key: 'unit-key' }), /could not establish/);
    assert.equal(await readFile(socketPath, 'utf8'), 'preserve existing bytes');
  } finally { await rm(root, { recursive: true }); }
});
