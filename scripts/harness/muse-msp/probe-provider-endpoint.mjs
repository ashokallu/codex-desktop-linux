#!/usr/bin/env node
// Release gate 2 diagnostic: does `muse serve` honor a per-provider
// `api_base_url` and a synthetic `api_key` from a private HOME, and what
// exactly does it send there? A loopback fake upstream records every request.
// No real credential is read or written; nothing here is an admission.
//
// Usage: node probe-provider-endpoint.mjs /absolute/path/to/muse-elf [--prompt TEXT]
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, mkdir, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Connection } from '@muse-code/sdk';
import { createMuseAcpMspTransport } from './acp-msp-transport.mjs';
import { boundedProbeExit } from './probe-lifecycle.mjs';

const MODEL = 'muse-spark-1.3-contributor';
const SYNTHETIC_KEY = 'sk-synthetic-gate2-probe-000000000000';
const argv = process.argv.slice(2);
const binary = argv[0];
const prompt = argv.includes('--prompt') ? argv[argv.indexOf('--prompt') + 1] : 'Reply with exactly the word PONG.';
if (!path.isAbsolute(binary ?? '')) throw Error('Pass an exact absolute Muse binary path');

const redactHeaders = headers => Object.fromEntries(Object.entries(headers).map(([key, value]) => {
  if (/authorization|cookie|api-key|token/i.test(key)) {
    const text = String(value);
    const scheme = text.split(' ')[0];
    return [key, `${scheme} <${text.length} chars, synthetic=${text.includes(SYNTHETIC_KEY)}>`];
  }
  return [key, value];
}));

// Fake upstream: records requests, answers a model list and a minimal
// Responses-style SSE stream so Muse can attempt to parse a completion.
const captured = [];
const upstream = http.createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  let body = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = { unparsed: raw.slice(0, 2048) }; }
  captured.push({ method: request.method, url: request.url, headers: redactHeaders(request.headers), body });
  if (request.method === 'GET' && /models/.test(request.url)) {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] }));
  }
  if (request.method === 'POST') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    const id = 'resp_gate2probe';
    const send = (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('response.created', { type: 'response.created', response: { id, status: 'in_progress', output: [] } });
    send('response.output_item.added', { type: 'response.output_item.added', output_index: 0,
      item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
    send('response.output_text.delta', { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'PONG' });
    send('response.output_text.done', { type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, content_index: 0, text: 'PONG' });
    send('response.output_item.done', { type: 'response.output_item.done', output_index: 0,
      item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'PONG', annotations: [] }] } });
    send('response.completed', { type: 'response.completed', response: { id, status: 'completed', model: MODEL,
      output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'PONG', annotations: [] }] }],
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } });
    return response.end();
  }
  response.writeHead(404); response.end();
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const port = upstream.address().port;
const baseUrl = `http://127.0.0.1:${port}/v1`;

const resolved = await realpath(binary);
const executable = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW);
if (!(await executable.stat()).isFile()) throw Error('Muse executable must be a regular file');
const sha256 = createHash('sha256').update(await executable.readFile()).digest('hex');
const home = await mkdtemp('/tmp/muse-gate2-');
const config = path.join(home, '.config', 'muse');
const workspace = path.join(home, 'workspace');
await mkdir(config, { recursive: true, mode: 0o700 });
await mkdir(workspace, { recursive: true });
await writeFile(path.join(config, 'auth.json'), JSON.stringify({ schema_version: 1,
  providers: { meta: { api_key: SYNTHETIC_KEY, api_base_url: baseUrl } } }, null, 2), { mode: 0o600 });
await writeFile(path.join(config, 'settings.json'), JSON.stringify({ schema_version: 1,
  provider: 'meta', model: MODEL, reasoning_effort: 'max',
  endpoint_transport: { base_url: baseUrl },
  ...(process.env.GATE2_RUN_SETTINGS ? { run: JSON.parse(process.env.GATE2_RUN_SETTINGS) } : {}) }, null, 2), { mode: 0o600 });
await writeFile(path.join(workspace, 'README.md'), '# gate2 probe workspace\n');

const acp = [];
let child, bridge, failure, stderr = '', exit;
const push = frame => acp.push(frame);
try {
  child = spawn('/proc/self/fd/3', ['serve', '--disable-write', '--disable-shell'], {
    cwd: workspace, detached: true, stdio: ['pipe', 'pipe', 'pipe', executable.fd],
    env: { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
      PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', MUSE_NO_AUTO_UPDATE: '1' },
  });
  exit = new Promise(resolve => {
    child.once('error', () => resolve({ spawnFailed: true }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const launched = createHash('sha256').update(await readFile(`/proc/${child.pid}/exe`)).digest('hex');
  if (launched !== sha256) throw Error('Launched executable digest mismatch');
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { if (stderr.length < 65536) stderr += chunk; });
  child.stdin.on('error', () => {});
  const transport = { incoming: child.stdout,
    write: chunk => new Promise((resolve, reject) => child.stdin.write(chunk, error => error ? reject(error) : resolve())),
    close: async () => { child.stdin.end(); } };
  if (argv.includes('--raw')) {
    // Raw MSP drive: record every notification so unsupported shapes are visible.
    const connection = new Connection(transport, { frameLimitBytes: 1024 * 1024 });
    const events = [];
    let terminal;
    const done = new Promise(resolve => { terminal = resolve; });
    connection.onNotification(event => {
      if (events.length < 512) events.push(event);
      if (event.method === 'turn/completed') terminal(event);
    });
    connection.onServerRequest(async request => { events.push({ serverRequest: request }); throw Error('Unsupported'); });
    void connection.closed.then(() => terminal({ closed: true }), error => terminal({ closed: true, error: String(error) }));
    const init = await connection.request('initialize', { clientInfo: { name: 'codex_desktop_muse_gate2', version: '0.1.0' } });
    connection.notify('initialized'); await connection.flush();
    const start = await connection.command('session/start', { workspaceRoot: workspace, modelId: MODEL,
      providerId: 'meta', approvalMode: 'denyUnmatched' }, { commandId: connection.mintCommandId(), maxAttempts: 1 });
    const sessionId = start.session.sessionId;
    const turn = await connection.command('turn/start', { sessionId, input: [{ type: 'text', text: prompt }],
      reasoningEffort: 'max' }, { commandId: connection.mintCommandId(), maxAttempts: 1 });
    const outcome = await Promise.race([done, new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 90_000))]);
    push({ raw: true, initialize: { serverInfo: init.serverInfo, sessionDurability: init.sessionDurability, schema: init.schema },
      sessionStart: start, turnStart: turn, outcome, events });
    await connection.close().catch(() => {});
    throw Error('raw-mode-complete');
  }
  bridge = createMuseAcpMspTransport({ transport, timeoutMs: 90_000,
    target: { workspaceRoot: workspace, modelId: MODEL, effort: 'max' },
    acceptInitialize: result => typeof result.serverInfo?.version === 'string' });
  const waitFor = (id, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`ACP reply ${id} deadline`)), ms);
    const off = bridge.onClose(info => { clearTimeout(timer); reject(Error(`Translator closed: ${info.reason}`)); });
    bridge.onMessage(frame => {
      push(frame);
      if (frame.id === id) { clearTimeout(timer); frame.error ? reject(Error(frame.error.message)) : resolve(frame.result); }
    });
    void off;
  });
  const p1 = waitFor(1, 20_000); bridge.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }); await p1;
  const p2 = waitFor(2, 20_000); bridge.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: workspace, mcpServers: [] } });
  const session = await p2;
  const p3 = waitFor(3, 90_000);
  bridge.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: session.sessionId, prompt: [{ type: 'text', text: prompt }] } });
  await p3;
} catch (error) { failure = error.message; }
finally {
  bridge?.close(); child?.stdin.end();
  let cleanup = null;
  if (child && Number.isInteger(child.pid)) {
    const signal = kind => { try { process.kill(-child.pid, kind); } catch (error) { if (error.code !== 'ESRCH') throw error; } };
    const result = await boundedProbeExit(exit, signal);
    let groupGone = false;
    try { process.kill(-child.pid, 0); } catch (error) { if (error.code === 'ESRCH') groupGone = true; }
    if (!groupGone) { try { signal('SIGKILL'); } catch {} }
    cleanup = { ...result, groupGone };
    if (groupGone) await rm(home, { recursive: true, force: true });
  }
  await new Promise(resolve => upstream.close(resolve));
  await executable.close();
  const text = acp.filter(f => f.method === 'session/update').map(f => f.params.update.content?.text ?? '').join('');
  console.log(JSON.stringify({ binary: resolved, sha256, baseUrl, syntheticKeyUsedUpstream: captured.some(r => JSON.stringify(r.headers).includes('synthetic=true')),
    upstreamRequests: captured, acpReplies: acp.filter(f => f.id !== undefined), raw: acp.find(f => f.raw) ?? null, streamedText: text,
    failure: failure === 'raw-mode-complete' ? null : failure ?? null,
    stderrTail: stderr.slice(-4000), cleanup, admission: false, realProviderCalls: 0 }, null, 2));
  if (failure && failure !== 'raw-mode-complete') process.exitCode = 1;
}
