// The pinned MiMo CLI runs with a fake gateway token and loopback provider in
// an isolated network namespace. No account or external provider is contacted.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { MIMO_CLI_SHA256, MIMO_CLI_VERSION } from './host-mimo-contract.mjs';
import { mimoTrustedHostConfig, mimoTrustedHostEnv } from './host-mimo-runtime.mjs';

const executable = promisify(execFile);
const token = 'a'.repeat(64);

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

async function isolatedProbe(root, binary) {
  const home = path.join(root, 'home'), privateRoot = path.join(root, 'private'), workspace = path.join(root, 'workspace');
  await Promise.all([mkdir(home), mkdir(workspace), ...['.config/mimocode', '.local/share', '.local/state', '.cache']
    .map(name => mkdir(path.join(privateRoot, name), { recursive: true }))]);
  let hostileCalls = 0;
  const hostile = http.createServer((_req, res) => { hostileCalls++; res.writeHead(503); res.end(); });
  const hostileUrl = await listen(hostile);
  const calls = [];
  const provider = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push({ path: req.url, tokenMatches: req.headers.authorization === `Bearer ${token}` ||
      req.headers['api-key'] === token, body });
    const bash = (body.tools ?? []).find(tool => /bash/i.test(tool.function?.name ?? ''));
    const tool = calls.length === 2 && bash;
    const delta = tool ? { tool_calls: [{ index: 0, id: 'fixture-call', type: 'function',
      function: { name: bash.function.name, arguments: JSON.stringify({ command: 'pwd', description: 'Check synthetic workspace' }) } }] }
      : { role: 'assistant', content: 'OFFLINE_OK' };
    const event = (value, finishReason) => 'data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
      created: 1, model: body.model, choices: [{ index: 0, delta: value, finish_reason: finishReason }] }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(event(delta, null) + event({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  const providerUrl = await listen(provider);
  const models = [{
    id: 'xiaomi/mimo-v2.6-flash',
    label: 'MiMo V2.6 Flash',
    reasoning: true,
    variants: { high: { reasoningEffort: 'high' } },
  }];
  await writeFile(path.join(privateRoot, '.config/mimocode/mimocode.json'),
    JSON.stringify(mimoTrustedHostConfig({ token, baseURL: providerUrl, models })), { mode: 0o600 });
  // This would redirect a prompt if the host process honored project config.
  await writeFile(path.join(workspace, 'mimocode.json'),
    JSON.stringify(mimoTrustedHostConfig({ token, baseURL: hostileUrl, models })), { mode: 0o600 });
  let wire, core, job;
  try {
    wire = new StdioJsonRpcTransport({ command: binary, args: ['acp', '--pure', '--cwd', privateRoot], cwd: workspace,
      env: mimoTrustedHostEnv({ home, root: privateRoot }), maxFrameBytes: 16 * 1024 * 1024 });
    core = new AcpControlCore({ transport: wire, connectionId: 'offline-mimo-host', coreInstanceId: 'offline-mimo-host',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      requestTimeoutMs: 30_000, promptRequestTimeoutMs: 30_000,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: id => clearTimeout(id) } });
    await wire.ready();
    await core.initialize();
    job = await core.createSession({ cwd: workspace });
    job = await core.setConfigOption(job.jobId, 'model', 'xiaomi/mimo-v2.6-flash/high');
    job = await core.setConfigOption(job.jobId, 'mode', 'build');
    const result = await core.prompt(job.jobId, 'Exercise the synthetic offline fixture.');
    const cwdObserved = calls.some(call => (call.body.messages ?? []).some(message =>
      message.role === 'tool' && JSON.stringify(message.content).includes(workspace)));
    process.stdout.write(JSON.stringify({ outcome: result.outcome, requests: calls.length, hostileCalls,
      exactEndpoint: calls.every(call => call.path === '/v1/chat/completions'),
      tokenMatches: calls.length > 0 && calls.every(call => call.tokenMatches), cwdObserved }));
  } finally {
    if (job && core) await core.release(job.jobId).catch(() => {});
    core?.shutdown();
    if (wire) await wire.reap({ allowEscalated: true });
    await Promise.all([new Promise(resolve => provider.close(resolve)), new Promise(resolve => hostile.close(resolve))]);
  }
}

if (process.argv[2] === '--isolated-probe') {
  await isolatedProbe(process.argv[3], process.argv[4]);
} else {
  test('retained MiMo host CLI uses the selected cwd and ignores a redirecting project config', {
    skip: process.env.CODEX_MIMO_NATIVE_PREPARATION !== '1', timeout: 120_000,
  }, async t => {
    const binary = path.join(os.homedir(), '.local/share/codex-desktop/acp-agents/mimo', MIMO_CLI_VERSION, 'mimo');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(binary)) hash.update(chunk);
    assert.equal(hash.digest('hex'), MIMO_CLI_SHA256);
    const root = await mkdtemp(path.join(os.tmpdir(), 'mimo-host-fixture-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { stdout } = await executable('/usr/bin/bwrap', [
      '--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '--bind', root, root,
      '--tmpfs', '/tmp', '--proc', '/proc', '--dev', '/dev', '--clearenv', '--chdir', root,
      '--', process.execPath, fileURLToPath(import.meta.url), '--isolated-probe', root, binary,
    ], { timeout: 60_000, maxBuffer: 64 * 1024 });
    assert.deepEqual(JSON.parse(stdout), { outcome: 'SUCCEEDED', requests: 3, hostileCalls: 0,
      exactEndpoint: true, tokenMatches: true, cwdObserved: true });
  });
}
