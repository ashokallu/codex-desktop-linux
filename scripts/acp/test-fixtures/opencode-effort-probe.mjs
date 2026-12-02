// Runs only in the test's network namespace. The installed OpenCode CLI talks
// to this local synthetic provider; no user credentials or provider are used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { mkdir, readlink, writeFile } from 'node:fs/promises';
import { AcpControlCore } from '../core.mjs';
import { StdioJsonRpcTransport } from '../stdio-transport.mjs';
import { buildOpenRouterExperimentalConfig, waitForOpenCodeSessionConfig } from '../opencode-adapter.mjs';
import { buildDirectKeyCandidateConfig } from '../opencode-direct-key-candidates.mjs';

assert.notEqual(await readlink('/proc/self/ns/net'), process.env.PROBE_PARENT_NETNS);
const providerId = process.env.PROBE_PROVIDER;
const model = process.env.PROBE_MODEL;
const selectedEfforts = process.env.PROBE_EFFORTS.split(',');
const brokered = process.env.PROBE_HOST_BROKER === '1';
const requests = [];
const server = brokered ? null : createServer((req, res) => {
  let data = '';
  req.setEncoding('utf8');
  req.on('data', chunk => { data += chunk; });
  req.on('end', () => {
    try { requests.push(JSON.parse(data)); }
    catch { requests.push(null); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [
      { index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: 'stop' },
    ]) res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
      created: 1, model: 'fixture', choices: [choice] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
});
if (server) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let relay;
if (brokered) {
  relay = spawn('/usr/bin/socat', ['TCP-LISTEN:38119,bind=127.0.0.1,reuseaddr,fork', 'UNIX-CONNECT:/test/provider.sock'],
    { stdio: 'ignore' });
  const deadline = Date.now() + 5000;
  for (;;) {
    const ready = await new Promise(resolve => {
      const socket = createConnection({ host: '127.0.0.1', port: 38119, autoSelectFamily: false });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (ready) break;
    if (Date.now() >= deadline || relay.exitCode !== null) throw Error('synthetic proxy relay did not start');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
const base = providerId === 'openrouter' ? buildOpenRouterExperimentalConfig(model, [model])
  : buildDirectKeyCandidateConfig(providerId, model);
const selectedProvider = base.providers[providerId];
await mkdir('/test/data/opencode', { recursive: true });
if (brokered) await writeFile('/test/data/opencode/provider-api-key', 'codex-desktop-provider-proxy-placeholder');
const config = { ...base, providers: { [providerId]: { ...selectedProvider,
  settings: { ...selectedProvider.settings,
    apiKey: brokered ? '{file:/test/data/opencode/provider-api-key}' : 'synthetic-local-key',
    baseURL: brokered ? 'https://opencode.ai/zen/go/v1' : `http://127.0.0.1:${server.address().port}/v1` } } } };
await mkdir('/test/config/opencode', { recursive: true });
await mkdir('/test/workspace', { recursive: true });
await writeFile('/test/config/opencode/opencode.json', JSON.stringify(config));
const env = { HOME: '/test/home', XDG_CONFIG_HOME: '/test/config', XDG_DATA_HOME: '/test/data',
  XDG_CACHE_HOME: '/test/cache', XDG_STATE_HOME: '/test/state', OPENCODE_CONFIG_DIR: '/test/config/opencode',
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_FILEWATCHER: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', NO_COLOR: '1',
  ...(brokered ? { HTTPS_PROXY: 'http://127.0.0.1:38119', https_proxy: 'http://127.0.0.1:38119',
    SSL_CERT_FILE: '/test/provider-ca.pem', NODE_EXTRA_CA_CERTS: '/test/provider-ca.pem' } : {}) };
const transport = new StdioJsonRpcTransport({ command: '/opt/opencode', args: ['acp'], cwd: '/test/workspace',
  env, expectedExecutables: ['/opt/opencode'], captureSensitiveStderr: true });
let core, job;
try {
  await transport.ready({ timeoutMs: 10000 });
  core = new AcpControlCore({ transport, clock: { schedule: setTimeout, cancel: clearTimeout },
    connectionId: 'effort-probe', coreInstanceId: 'effort-probe',
    hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
    requestTimeoutMs: 15000, promptRequestTimeoutMs: 30000 });
  await core.initialize();
  job = await core.createSession({ cwd: '/test/workspace' });
  job = await waitForOpenCodeSessionConfig(core, job, { mode: 'readonly-contributor', model });
  job = await core.setConfigOption(job.jobId, 'mode', 'readonly-contributor', { settleTimeoutMs: 1000 });
  job = await core.setConfigOption(job.jobId, 'model', model, { settleTimeoutMs: 1000 });
  const evidence = [];
  for (const selected of selectedEfforts) {
    job = await core.setConfigOption(job.jobId, 'effort', selected, { settleTimeoutMs: 1000 });
    const start = requests.length;
    const terminal = await core.prompt(job.jobId, 'Verification message ' + selected);
    assert.equal(terminal.outcome, 'SUCCEEDED');
    await new Promise(resolve => setTimeout(resolve, 100));
    const observed = requests.slice(start);
    const expectedModel = model.slice(providerId.length + 1);
    if (!brokered) assert.ok(observed.length > 0 && observed.every(body => body?.model === expectedModel),
      'every observed request must use the selected model');
    const value = body => providerId === 'openrouter' ? body.reasoning?.effort : body.reasoning_effort;
    if (!brokered) assert.ok(observed.some(body => value(body) === selected), `selected ${selected} effort did not reach the provider`);
    evidence.push({ selected, requestCount: observed.length, observedEfforts: observed.map(value) });
    job = core.continueSession(job.jobId);
  }
  await core.release(job.jobId);
  console.log(JSON.stringify({ providerId, model, evidence }));
} finally {
  try { core?.shutdown(); } catch {}
  transport.close();
  await transport.reap();
  if (server) await new Promise(resolve => server.close(resolve));
  relay?.kill('SIGTERM');
}
