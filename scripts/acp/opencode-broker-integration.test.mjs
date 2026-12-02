// Optional integration with an installed OpenCode binary and a synthetic
// provider. The provider credential exists only in this test's host process.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import https from 'node:https';
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolveSystemExecutable } from '../../linux-features/acp-task-ui/host-system-runtime.mjs';
import { createOpenCodeProxyCertificate, startOpenCodeCredentialProxy } from './opencode-credential-proxy.mjs';
import { startOpenCode2012XaiOauth } from './opencode-adapter.mjs';

const run = promisify(execFile);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('the production confined OpenCode launcher places only a placeholder in its data home', { timeout: 30000 }, async t => {
  if (!process.env.CODEX_TEST_OPENCODE_BIN) return t.skip('set CODEX_TEST_OPENCODE_BIN for the installed CLI');
  const instance = await startOpenCode2012XaiOauth({ binary: await realpath(process.env.CODEX_TEST_OPENCODE_BIN),
    model: 'xai/synthetic-model', credential: { type: 'oauth-access', access: 'synthetic-host-only-secret',
      expires: Date.now() + 60 * 60_000 } });
  try {
    const guestKey = await readFile(path.join(instance.usageHome, 'data/opencode/provider-api-key'), 'utf8');
    assert.equal(guestKey.trim(), 'codex-desktop-provider-proxy-placeholder');
    assert.equal(instance.providerEgress.acceptedConnections, 0);
    const containment = await instance.attestContainment();
    assert.equal(containment.providerEgress.overflow, false);
    assert.equal(containment.providerEgress.rejectedNonConnect, 0);
    const certificate = await readFile(path.join(instance.usageHome, 'config/opencode/provider-proxy-ca.pem'), 'utf8');
    assert.match(certificate, /BEGIN CERTIFICATE/);
    assert.doesNotMatch(certificate, /PRIVATE KEY|synthetic-host-only-secret/);
    instance.transport.close();
    const restarted = await instance.restart();
    assert.equal(restarted.status, 'RESTARTED');
    assert.equal((await readFile(path.join(instance.usageHome, 'data/opencode/provider-api-key'), 'utf8')).trim(),
      'codex-desktop-provider-proxy-placeholder');
  } finally {
    const cleanup = await instance.cleanup({ allowEscalated: true });
    assert.equal(cleanup.runRootRemoved, true);
  }
});

test('installed OpenCode uses a host credential broker with the selected model and efforts', { timeout: 90000 }, async t => {
  if (!process.env.CODEX_TEST_OPENCODE_BIN) return t.skip('set CODEX_TEST_OPENCODE_BIN for the installed CLI');
  const binary = await realpath(process.env.CODEX_TEST_OPENCODE_BIN);
  const bwrap = await resolveSystemExecutable('bwrap');
  const node = await realpath(process.execPath);
  const root = await mkdtemp(path.join(os.tmpdir(), 'opencode-host-broker-'));
  const dir = path.join(root, 'test');
  await mkdir(path.join(dir, 'cache/opencode'), { recursive: true, mode: 0o700 });
  for (const name of ['home', 'data', 'state']) await mkdir(path.join(dir, name), { mode: 0o700 });
  const host = 'opencode.ai', model = 'opencode-go/deepseek-v4.1-flash';
  const fake = createOpenCodeProxyCertificate(host), requests = [];
  const upstream = https.createServer({ key: fake.key, cert: fake.certificate }, (request, response) => {
    let data = '';
    request.setEncoding('utf8'); request.on('data', chunk => { data += chunk; });
    request.on('end', () => {
      requests.push({ authorization: request.headers.authorization, body: JSON.parse(data) });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [
        { index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ]) response.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
        created: 1, model: 'fixture', choices: [choice] }) + '\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  let proxy;
  t.after(async () => {
    await proxy?.close();
    await new Promise(resolve => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  proxy = await startOpenCodeCredentialProxy({ socketPath: path.join(dir, 'provider.sock'),
    connectAuthority: `${host}:443`, credential: 'synthetic-host-only-secret',
    requestUpstream: (options, callback) => https.request({ ...options, hostname: '127.0.0.1',
      port: upstream.address().port, servername: host, ca: fake.certificate }, callback) });
  await writeFile(path.join(dir, 'provider-ca.pem'), proxy.certificate, { mode: 0o600 });
  const id = model.slice('opencode-go/'.length);
  const catalog = { 'opencode-go': { id: 'opencode-go', name: 'opencode-go', npm: '@ai-sdk/openai-compatible',
    api: 'https://opencode.ai/zen/go/v1', env: [], models: { [id]: { id, name: id, reasoning: true,
      reasoning_options: [{ type: 'effort', values: ['low', 'max'] }], tool_call: true,
      modalities: { input: ['text'], output: ['text'] },
      limit: { context: 131072, output: 16384 }, cost: { input: 0, output: 0 } } } } };
  await writeFile(path.join(dir, 'cache/opencode/models.json'), JSON.stringify(catalog));
  const args = ['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net', '--proc', '/proc',
    '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/opt',
    ...['/usr', '/bin', '/lib', '/lib64'].flatMap(p => ['--ro-bind-try', p, p]),
    '--ro-bind', node, '/opt/node', '--ro-bind', binary, '/opt/opencode', '--ro-bind', repo, '/repo',
    '--bind', dir, '/test', '--setenv', 'HOME', '/test/home', '--setenv', 'PATH', '/usr/bin:/bin',
    '--setenv', 'PROBE_PARENT_NETNS', await readlink('/proc/self/ns/net'), '--setenv', 'PROBE_PROVIDER', 'opencode-go',
    '--setenv', 'PROBE_MODEL', model, '--setenv', 'PROBE_EFFORTS', 'low,max', '--setenv', 'PROBE_HOST_BROKER', '1',
    '--chdir', '/test', '--', '/opt/node', '/repo/scripts/acp/test-fixtures/opencode-effort-probe.mjs'];
  const { stdout } = await run(bwrap, args, { timeout: 60000, maxBuffer: 65536,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  const report = JSON.parse(stdout.trim());
  assert.deepEqual(report.evidence.map(entry => entry.selected), ['low', 'max']);
  assert.ok(requests.length >= 2 && requests.every(entry => entry.authorization === 'Bearer synthetic-host-only-secret'));
  assert.ok(requests.every(entry => entry.body.model === id));
  for (const effort of ['low', 'max']) assert.ok(requests.some(entry => entry.body.reasoning_effort === effort));
  const guestKey = await readFile(path.join(dir, 'data/opencode/provider-api-key'), 'utf8');
  assert.equal(guestKey, 'codex-desktop-provider-proxy-placeholder');
  assert.doesNotMatch(stdout, /synthetic-host-only-secret/);
});
