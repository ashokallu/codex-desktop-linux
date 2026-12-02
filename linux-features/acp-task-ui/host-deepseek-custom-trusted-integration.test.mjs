import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { deepSeekEffortTransport, selectDeepSeekNativeModel } from './host-deepseek-adapter.mjs';
import { deepSeekTrustedHostLaunchIdentity, deepSeekTrustedHostProfilePatch,
  resolveDeepSeekSystemInstall, snapshotDeepSeekTrustedHostProfile } from './host-deepseek-runtime.mjs';

const exec = promisify(execFile);
const sha = text => createHash('sha256').update(text).digest('hex');

async function probe(root, node, cliRoot) {
  const home = path.join(root, 'home'), workdir = path.join(root, 'work'), workspace = path.join(root, 'workspace');
  await mkdir(path.join(home, '.dsh/profiles/web'), { recursive: true });
  await mkdir(workdir);
  await mkdir(workspace);
  await writeFile(path.join(home, '.dsh/.credentials.yaml'), 'version: 1\nrefs:\n  CUSTOM_KEY: fixture-key\n', { mode: 0o600 });
  const observed = [], lead = [], child = [], missing = [];
  let resolveChildFinished;
  const childFinished = new Promise(resolve => { resolveChildFinished = resolve; });
  const provider = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks));
      observed.push({ path: req.url, credentialResolved: req.headers.authorization === 'Bearer fixture-key', model: body.model });
      const isChild = (body.messages ?? []).some(message => message.role === 'user' &&
        JSON.stringify(message.content).includes('CUSTOM_CHILD_FIXTURE'));
      const conversation = isChild ? child : lead;
      conversation.push(body);
      const names = (body.tools ?? []).map(item => item.function?.name ?? item.name);
      let tool = null;
      if (!isChild && conversation.length === 1)
        tool = ['team_task_create', { subject: 'Custom fixture', description: 'Shared custom model task' }];
      else if (!isChild && conversation.length === 2)
        tool = ['subagent', { name: 'helper', description: 'Check custom fixture', prompt: 'CUSTOM_CHILD_FIXTURE' }];
      else if (!isChild && conversation.length === 3) tool = ['wait_agent', { timeout_ms: 10_000 }];
      else if (isChild && conversation.length === 1) tool = ['team_task_list', {}];
      else if (isChild && conversation.length === 2)
        tool = ['send_message', { agent: 'lead', message: 'CUSTOM_CHILD_DONE' }];
      if (tool && !names.includes(tool[0])) { missing.push(true); tool = null; if (isChild) resolveChildFinished(); }
      if (isChild && conversation.length >= 3) resolveChildFinished();
      if (!isChild && conversation.length >= 4)
        await Promise.race([childFinished, new Promise(resolve => { const t = setTimeout(resolve, 15_000); t.unref(); })]);
      const frame = (delta, finish_reason) => JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
        created: 1, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason }] });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: `fixture-${isChild ? 'child' : 'lead'}-${conversation.length}`,
        type: 'function', function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] }
        : { role: 'assistant', content: 'offline reply' };
      res.end(`data: ${frame(delta, null)}\n\ndata: ${frame({}, tool ? 'tool_calls' : 'stop')}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const customProfile = path.join(home, '.dsh/profiles/web/cordis.patch.yml');
  const customBytes = JSON.stringify([{ id: 'llm-pi-ai', config: { providers: { fixture: {
    api: 'openai-completions', baseURL: `http://127.0.0.1:${provider.address().port}/v1`,
    apiKeyEnv: 'CUSTOM_KEY', models: [{ id: 'fixture-model', contextWindow: 4096, maxTokens: 512,
      reasoningEfforts: { high: 'high' } }],
  } } } }, { id: 'tool-subagent', disabled: true, config: { provider: 'spawn', toolName: 'subagent',
    modelSelection: true, modelDiscovery: true, agentOptions: { provider: 'fixture', model: 'wrong-model' } } }]);
  await writeFile(customProfile, customBytes, { mode: 0o600 });
  const profile = path.join(root, 'trusted.json'), bytes = JSON.stringify(deepSeekTrustedHostProfilePatch({ teamwork: true }));
  await writeFile(profile, bytes, { mode: 0o600 });
  const trustedFiles = { root, workdir, profile, profileSha256: sha(bytes) };
  const snapshot = await snapshotDeepSeekTrustedHostProfile(trustedFiles,
    { sourcePath: customProfile, sourceBytes: Buffer.from(customBytes), sourceDigest: sha(customBytes) });
  await writeFile(customProfile, '[]');
  const files = { node, cliRoot };
  const identity = deepSeekTrustedHostLaunchIdentity({ files, home,
    trustedFiles, customProfile: snapshot, customProfileDigest: sha(customBytes) });
  let wire, core, job;
  try {
    wire = new StdioJsonRpcTransport({ command: identity.command, args: identity.args, cwd: identity.cwd,
      env: identity.env, maxFrameBytes: 16 * 1024 * 1024 });
    core = new AcpControlCore({ transport: deepSeekEffortTransport(wire), connectionId: 'fixture', coreInstanceId: 'fixture',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      requestTimeoutMs: 30000, promptRequestTimeoutMs: 30000,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: id => clearTimeout(id) } });
    await wire.ready();
    await core.initialize();
    job = await core.createSession({ cwd: workspace });
    job = await selectDeepSeekNativeModel(core, job, { providerId: 'fixture', wireValue: JSON.stringify(['fixture', 'fixture-model']) });
    if (job.configSelections.some(option => option.id === 'reasoning_effort'))
      job = await core.setConfigOption(job.jobId, 'reasoning_effort', 'high');
    const reply = await core.prompt(job.jobId, 'Return the fixture response.');
    process.stdout.write(JSON.stringify({ outcome: reply.outcome,
      routePreserved: observed.length > 0 && observed.every(item => item.path === '/v1/chat/completions' &&
        item.credentialResolved && item.model === 'fixture-model'),
      teamToolsAvailable: missing.length === 0 && lead.length >= 4 && child.length >= 3,
      sharedBoard: child.slice(1).some(body => JSON.stringify(body.messages).includes('Custom fixture')) }));
  } finally {
    if (job && core) await core.release(job.jobId).catch(() => {});
    core?.shutdown();
    if (wire) await wire.reap({ allowEscalated: true });
    await new Promise(resolve => provider.close(resolve));
  }
}

if (process.argv[2] === '--probe') {
  await probe(process.argv[3], process.argv[4], process.argv[5]);
} else {
  test('trusted host launch loads the checked web snapshot and its managed credential', {
    skip: process.env.CODEX_DEEPSEEK_NATIVE_PREPARATION !== '1', timeout: 120000,
  }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dth-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const files = await resolveDeepSeekSystemInstall(os.homedir());
    const { stdout } = await exec('/usr/bin/bwrap', [
      '--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '--bind', root, root,
      '--tmpfs', '/tmp', '--proc', '/proc', '--dev', '/dev', '--clearenv', '--chdir', root,
      '--', process.execPath, fileURLToPath(import.meta.url), '--probe', root, files.node, files.cliRoot,
    ], { timeout: 60000, maxBuffer: 64 * 1024 });
    assert.deepEqual(JSON.parse(stdout), { outcome: 'SUCCEEDED', routePreserved: true,
      teamToolsAvailable: true, sharedBoard: true });
  });
}
