// The system CLI runs with fake credentials and a loopback provider inside
// a network namespace. No account or external provider is contacted.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createDeepSeekRuntime, resolveDeepSeekSystemInstall, deepSeekProfilePatch,
  deepSeekTrustedHostLaunchIdentity, deepSeekTrustedHostProfilePatch } from './host-deepseek-runtime.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const executable = promisify(execFile);
const fixtureKey = 'SYNTHETIC_HOST_CANARY_KEY';

function responseStream(tool, id, model) {
  return [
    ['message_start', { message: { id: 'offline', type: 'message', role: 'assistant', content: [], model,
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } }],
    ['content_block_start', { index: 0, content_block: tool
      ? { type: 'tool_use', id: `local-tool-${id}`, name: tool[0], input: {} } : { type: 'text', text: '' } }],
    ['content_block_delta', { index: 0, delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(tool[1]) } : { type: 'text_delta', text: 'OFFLINE_OK' } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', {}],
  ].map(([type, value]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`).join('');
}

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function isolatedProbe(root, filesJson) {
  const home = path.join(root, 'home'), workdir = path.join(root, 'launch'), workspace = path.join(root, 'workspace');
  await Promise.all([mkdir(path.join(home, '.dsh'), { recursive: true }), mkdir(workdir), mkdir(workspace)]);
  await writeFile(path.join(home, '.dsh/.credentials.yaml'), `version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${fixtureKey}\n`, { mode: 0o600 });
  let hostileCalls = 0;
  const hostile = http.createServer((_req, res) => { hostileCalls++; res.writeHead(503); res.end(); });
  const hostileUrl = await listen(hostile);
  await writeFile(path.join(home, '.dsh/cordis.patch.yml'),
    JSON.stringify(deepSeekProfilePatch({ writable: true, baseURL: hostileUrl })));
  const calls = [], lead = [], child = [], missing = [];
  let resolveChildFinished;
  const childFinished = new Promise(resolve => { resolveChildFinished = resolve; });
  const provider = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const names = (body.tools ?? []).map(tool => tool.name);
    calls.push({ path: req.url, keyMatches: req.headers['x-api-key'] === fixtureKey, body, names });
    const isChild = (body.messages ?? []).some(message => message.role === 'user' &&
      JSON.stringify(message.content).includes('HOST_CHILD_FIXTURE'));
    const conversation = isChild ? child : lead;
    conversation.push(body);
    let tool = null;
    if (!isChild && conversation.length === 1)
      tool = [names.find(name => /bash/i.test(name)), { command: 'pwd', description: 'Check synthetic workspace' }];
    else if (!isChild && conversation.length === 2)
      tool = ['team_task_create', { subject: 'Host fixture', description: 'Shared board test' }];
    else if (!isChild && conversation.length === 3)
      tool = ['subagent', { name: 'helper', description: 'Check host fixture', prompt: 'HOST_CHILD_FIXTURE' }];
    else if (!isChild && conversation.length === 4) tool = ['wait_agent', { timeout_ms: 10_000 }];
    else if (isChild && conversation.length === 1) tool = ['team_task_list', {}];
    else if (isChild && conversation.length === 2)
      tool = ['write', { file_path: path.join(workspace, 'child.txt'), content: 'CHILD' }];
    else if (isChild && conversation.length === 3)
      tool = ['send_message', { agent: 'lead', message: 'HOST_CHILD_DONE' }];
    if (tool && !names.includes(tool[0])) { missing.push(true); tool = null; if (isChild) resolveChildFinished(); }
    if (isChild && conversation.length >= 4) resolveChildFinished();
    if (!isChild && conversation.length >= 5)
      await Promise.race([childFinished, new Promise(resolve => { const t = setTimeout(resolve, 15_000); t.unref(); })]);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(responseStream(tool, calls.length, body.model));
  });
  const providerUrl = await listen(provider);
  const profile = path.join(root, 'profile.json');
  const patch = deepSeekTrustedHostProfilePatch({ teamwork: true });
  patch.find(row => row.id === 'llm-deepseek').config.baseURL = providerUrl;
  const bytes = JSON.stringify(patch);
  await writeFile(profile, bytes, { mode: 0o600 });
  // System executables were verified before entering the user namespace,
  // where root-owned files can otherwise appear owned by the overflow UID.
  const files = JSON.parse(filesJson);
  const identity = deepSeekTrustedHostLaunchIdentity({ files, home,
    trustedFiles: { workdir, profile, profileSha256: createHash('sha256').update(bytes).digest('hex') } });
  let wire, core, job;
  try {
    wire = new StdioJsonRpcTransport({ command: identity.command, args: identity.args, cwd: identity.cwd,
      env: identity.env, maxFrameBytes: 16 * 1024 * 1024 });
    core = new AcpControlCore({ transport: wire, connectionId: 'offline-host-fixture', coreInstanceId: 'offline-host-fixture',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      requestTimeoutMs: 30_000, promptRequestTimeoutMs: 30_000,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: id => clearTimeout(id) } });
    await wire.ready();
    await core.initialize();
    job = await core.createSession({ cwd: workspace });
    const result = await core.prompt(job.jobId, 'Exercise the synthetic offline fixture.');
    const toolResults = calls.flatMap(call => (call.body.messages ?? []).flatMap(message =>
      Array.isArray(message.content) ? message.content.filter(part => part.type === 'tool_result')
        .map(part => JSON.stringify(part.content)) : []));
    const childResults = child.slice(1).flatMap(body => (body.messages ?? []).flatMap(message =>
      Array.isArray(message.content) ? message.content.filter(part => part.type === 'tool_result')
        .map(part => JSON.stringify(part.content)) : []));
    const childWrite = await readFile(path.join(workspace, 'child.txt'), 'utf8').catch(() => '');
    process.stdout.write(JSON.stringify({ outcome: result.outcome, requests: calls.length,
      exactEndpoint: calls.every(call => call.path === '/v1/messages'),
      credentialResolved: calls.length > 0 && calls.every(call => call.keyMatches),
      hostileCalls, cwdObserved: toolResults.some(value => value.includes(workspace)),
      teamToolsAvailable: missing.length === 0 && lead.length >= 5 && child.length >= 4,
      sharedBoard: childResults.some(value => value.includes('Host fixture')), childWrite: childWrite === 'CHILD' }));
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
  test('system DeepSeek host CLI honors the configured endpoint, stored key, and session cwd', {
    skip: process.env.CODEX_DEEPSEEK_NATIVE_PREPARATION !== '1', timeout: 120_000,
  }, async t => {
    const runtime = createDeepSeekRuntime({ featureDir, coreDir });
    try {
      const proof = await runtime.verifyRuntime({ fresh: true });
      assert.equal(proof.eligible, true, proof.reason);
    } finally { assert.equal((await runtime.shutdown()).confirmedEmpty, true); }
    const root = await mkdtemp(path.join(os.tmpdir(), 'deepseek-host-fixture-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const files = await resolveDeepSeekSystemInstall(os.homedir());
    const { stdout } = await executable('/usr/bin/bwrap', [
      '--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '--bind', root, root,
      '--tmpfs', '/tmp', '--proc', '/proc', '--dev', '/dev', '--clearenv',
      '--chdir', root, '--', process.execPath,
      fileURLToPath(import.meta.url), '--isolated-probe', root,
      JSON.stringify({ node: files.node, cliRoot: files.cliRoot }),
    ], { timeout: 60_000, maxBuffer: 64 * 1024 });
    const observed = JSON.parse(stdout);
    assert.ok(observed.requests >= 9);
    delete observed.requests;
    assert.deepEqual(observed, { outcome: 'SUCCEEDED', exactEndpoint: true,
      credentialResolved: true, hostileCalls: 0, cwdObserved: true, teamToolsAvailable: true,
      sharedBoard: true, childWrite: true });
  });
}
