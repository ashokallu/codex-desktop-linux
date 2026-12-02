// The installed Qwen CLI uses a fake key and loopback provider in a private
// network namespace. The fixture does not contact an account or provider.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { qwenTrustedHostPermission } from './host-qwen-adapter.mjs';
import { QWEN_AUTH_ENV } from './host-qwen-credentials.mjs';
import { resolveQwenSystemInstall, qwenTrustedHostArgs, qwenTrustedHostEnv, qwenTrustedHostProfile } from './host-qwen-runtime.mjs';

const exec = promisify(execFile);
const fakeKey = 'SYNTHETIC_QWEN_HOST_KEY';
const models = [{ id: 'qwen3.8-max', name: 'Qwen Max',
  reasoning: { profile: 'dashscope-effort', efforts: ['medium', 'xhigh'], defaultEffort: 'xhigh' } }];

async function probe(root, files) {
  const home = path.join(root, 'home'), workspace = path.join(root, 'workspace');
  await Promise.all([mkdir(path.join(home, '.qwen'), { recursive: true }), mkdir(workspace)]);
  const calls = [];
  const provider = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const shell = (body.tools ?? []).find(tool => /shell|bash/i.test(tool.function?.name ?? ''));
    calls.push({ body, keyMatches: req.headers.authorization === `Bearer ${fakeKey}` });
    const useTool = calls.length === 1 && shell;
    const delta = useTool ? { tool_calls: [{ index: 0, id: 'fixture-call', type: 'function',
      function: { name: shell.function.name, arguments: JSON.stringify({ command: 'pwd', description: 'Check synthetic workspace' }) } }] }
      : { role: 'assistant', content: 'OFFLINE_OK' };
    const event = (part, finish) => 'data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
      created: 1, model: body.model, choices: [{ index: 0, delta: part, finish_reason: finish }] }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(event(delta, null) + event({}, useTool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  await new Promise((resolve, reject) => { provider.once('error', reject); provider.listen(0, '127.0.0.1', resolve); });
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
  const profile = path.join(root, 'profile.json');
  const profileText = JSON.stringify(qwenTrustedHostProfile({ models, baseUrl }));
  await writeFile(profile, profileText, { mode: 0o600 });
  await writeFile(path.join(home, '.qwen/settings.json'), JSON.stringify({
    security: { auth: { selectedType: 'openai' } }, env: { [QWEN_AUTH_ENV]: fakeKey },
    modelProviders: { openai: models.map(row => ({ id: row.id, name: row.name, baseUrl, envKey: QWEN_AUTH_ENV,
      capabilities: { reasoning: row.reasoning } })) },
  }), { mode: 0o600 });
  let wire, core, job;
  try {
    wire = new StdioJsonRpcTransport({ command: files.node, args: qwenTrustedHostArgs(files), cwd: home,
      env: qwenTrustedHostEnv({ home, profilePath: profile, baseUrl }), maxFrameBytes: 16 * 1024 * 1024 });
    core = new AcpControlCore({ transport: wire, connectionId: 'offline-qwen-host', coreInstanceId: 'offline-qwen-host',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      permissionDecision: qwenTrustedHostPermission, requestTimeoutMs: 30_000, promptRequestTimeoutMs: 30_000,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: id => clearTimeout(id) } });
    await wire.ready();
    await core.initialize();
    job = await core.createSession({ cwd: workspace });
    job = await core.setConfigOption(job.jobId, 'model', 'qwen3.8-max(openai)');
    job = await core.setConfigOption(job.jobId, 'reasoning_effort', 'xhigh');
    const result = await core.prompt(job.jobId, 'Exercise the synthetic offline fixture.');
    // The CLI migrates a system-settings file that lacks its schema marker by writing it back
    // in place, which changes the bytes the trusted-host profile digest was minted over.
    const profileUnchanged = await readFile(profile, 'utf8') === profileText;
    const cwdObserved = calls.some(call => (call.body.messages ?? []).some(message =>
      message.role === 'tool' && JSON.stringify(message.content).includes(workspace)));
    process.stdout.write(JSON.stringify({ outcome: result.outcome, requests: calls.length,
      tokenMatches: calls.length > 0 && calls.every(call => call.keyMatches), cwdObserved, profileUnchanged,
      tools: (calls[0]?.body.tools ?? []).map(tool => tool.function?.name).filter(Boolean) }));
  } finally {
    if (job && core) await core.release(job.jobId).catch(() => {});
    core?.shutdown();
    if (wire) await wire.reap({ allowEscalated: true });
    await new Promise(resolve => provider.close(resolve));
  }
}

if (process.argv[2] === '--isolated-probe') {
  await probe(process.argv[3], { cliRoot: process.argv[4], cliEntryRelative: process.argv[5], node: process.argv[6] });
} else {
  test('installed Qwen host CLI runs a native command in the selected workspace', {
    skip: process.env.CODEX_QWEN_NATIVE_PREPARATION !== '1', timeout: 120_000,
  }, async t => {
    const realHome = os.homedir();
    const files = await resolveQwenSystemInstall(realHome);
    const root = await mkdtemp(path.join(os.tmpdir(), 'qwen-host-fixture-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { stdout } = await exec('/usr/bin/bwrap', [
      '--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '--bind', root, root,
      '--tmpfs', '/tmp', '--proc', '/proc', '--dev', '/dev', '--clearenv', '--chdir', root,
      '--', process.execPath, fileURLToPath(import.meta.url), '--isolated-probe', root,
      files.cliRoot, files.cliEntryRelative, files.node,
    ], { timeout: 60_000, maxBuffer: 64 * 1024 });
    const observed = JSON.parse(stdout);
    assert.equal(observed.outcome, 'SUCCEEDED');
    assert.ok(observed.requests >= 2, JSON.stringify(observed));
    assert.equal(observed.tokenMatches, true);
    assert.equal(observed.cwdObserved, true, JSON.stringify(observed));
    assert.equal(observed.profileUnchanged, true, 'the CLI rewrote the trusted-host profile in place');
  });
}
