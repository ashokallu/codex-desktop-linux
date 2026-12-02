// Actual installed MiniMax CLI with synthetic provider replies and credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { resolveMcodeSystemInstall, mcodeSandboxArgs, writeMcodeGuestConfig } from './host-mcode-runtime.mjs';
import { startMcodeBroker } from './host-mcode-broker.mjs';
import { mcodeModelValue } from './host-mcode-adapter.mjs';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createProjectToolsTransport } from '../../scripts/acp/project-tools-research-transport.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { withSharedWriterScope } from './host-writer-scope.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const stream = (tool, id) => [
  ['message_start', { type: 'message_start', message: { id: 'offline', type: 'message', role: 'assistant',
    content: [], model: 'MiniMax-M3.1-Flash', stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: tool
    ? { type: 'tool_use', id: 'offline-tool-' + id, name: tool[0], input: {} } : { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(tool[1]) } : { type: 'text_delta', text: 'OFFLINE_OK' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }],
  ['message_stop', { type: 'message_stop' }],
].map(([event, value]) => 'event: ' + event + '\ndata: ' + JSON.stringify(value) + '\n\n').join('');

test('the installed MiniMax writer launches and closes its tracked sandbox with offline replies', {
  skip: process.env.CODEX_MCODE_PROTOCOL_TEST !== '1', timeout: 120000,
}, async () => {
  const tmp = process.env.TMPDIR;
  assert.ok(path.isAbsolute(tmp ?? '') && Buffer.byteLength(tmp) <= 50);
  const files = await resolveMcodeSystemInstall();
  const root = await fs.mkdtemp(path.join(tmp, 'mwscope-'));
  const runRoot = path.join(root, 'run'), target = path.join(root, 'worktree');
  const testFeature = path.join(root, 'feature'), rootDir = path.join(root, 'state');
  let transport, broker, core, job, cleanup, brokerCleanup;
  try {
    for (const dir of [runRoot, path.join(runRoot, 'data'), path.join(runRoot, 'tmp'),
      target, path.join(target, '.git'), path.join(target, '.git/objects'), testFeature])
      await fs.mkdir(dir, { mode: 0o700 });
    const helper = path.join(testFeature, 'host-scope-gate');
    const compiled = spawnSync('cc', ['-std=c11', '-O2', '-static',
      path.join(featureDir, 'host-scope-gate/gate.c'), '-o', helper], { encoding: 'utf8', timeout: 15000 });
    assert.equal(compiled.status, 0, compiled.stderr);
    await fs.chmod(helper, 0o555);
    await writeMcodeGuestConfig(runRoot, { writable: true, maxOutputTokens: 2048 });
    broker = await startMcodeBroker({ socketPath: path.join(runRoot, 'b'), key: 'SYNTHETIC_PARENT_ONLY',
      maxOutputTokens: 2048, fetchUpstream: async () => new Response(stream(null, 1),
        { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
    const store = createChildTaskStore({ rootDir });
    const parentTaskId = 'offline-mcode', child = await store.create({ parentTaskId, agentKind: 'mcode',
      targetMode: 'isolated-worktree', target, actor: 'codex', text: 'offline writer fixture' });
    const identity = async dir => { const info = await fs.stat(dir); return `${info.dev}:${info.ino}`; };
    const worktree = { path: target, lifecycleState: 'active', creatorChildId: child.childId, ownerEpoch: 1,
      rootIdentity: await identity(target), gitIdentity: await identity(path.join(target, '.git')),
      objectsIdentity: await identity(path.join(target, '.git/objects')) };
    const result = await withSharedWriterScope({ featureDir: testFeature, rootDir, childId: child.childId,
      parentTaskId, target, worktree,
      authority: { schema: 1, generationId: 'grant_fixture', isCurrent: () => true } }, async () => {
      const args = mcodeSandboxArgs(files, runRoot, { targetMode: 'isolated-worktree', target, worktree });
      transport = await createProjectToolsTransport(StdioJsonRpcTransport, { command: files.bwrap, args,
        cwd: featureDir, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, maxFrameBytes: 16 * 1024 * 1024,
        expectedExecutables: [files.bwrap, files.node] }, { enabled: true });
      core = new AcpControlCore({ transport, connectionId: 'offline-mcode-scope', coreInstanceId: 'offline-mcode-scope',
        hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
        requestTimeoutMs: 30000, promptRequestTimeoutMs: 60000,
        clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
      await transport.ready();
      await core.initialize();
      job = await core.createSession({ cwd: '/workspace' });
      const selector = job.configSelections.find(row => row.id === 'model' && row.type === 'select');
      const model = selector.options.find(row => mcodeModelValue(row.value) === 'minimax/MiniMax-M3.1-Flash' && row.value.endsWith(':thinking'));
      assert.ok(model);
      job = await core.setConfigOption(job.jobId, 'model', model.value);
      assert.equal((await core.prompt(job.jobId, 'Exercise the offline writer session.')).outcome, 'SUCCEEDED');
      await core.release(job.jobId); job = null; core.shutdown(); core = null;
      return true;
    });
    assert.equal(result.value, true);
    assert.ok(result.controller);
    transport.close();
    cleanup = await transport.reap({ allowEscalated: true });
    assert.equal(cleanup.status, 'CONFIRMED_EMPTY');
    assert.equal((await result.controller.observe()).closed, true);
  } finally {
    if (job && core) await core.release(job.jobId);
    core?.shutdown();
    if (transport && !cleanup) cleanup = await transport.reap({ allowEscalated: true });
    if (broker) brokerCleanup = await broker.close();
    if ((!transport || cleanup?.status === 'CONFIRMED_EMPTY') && (!broker || brokerCleanup?.activePeers === 0))
      await fs.rm(root, { recursive: true, force: false });
  }
});

test('ordinary read-only MiniMax uses host MCP tools without changing the project', {
  skip: process.env.CODEX_MCODE_PROTOCOL_TEST !== '1', timeout: 120000,
}, async () => {
  const tmp = process.env.TMPDIR;
  assert.ok(path.isAbsolute(tmp ?? '') && Buffer.byteLength(tmp) <= 50);
  const files = await resolveMcodeSystemInstall();
  const root = await fs.mkdtemp(path.join(tmp, 'mtools-'));
  let transport, broker, core, job, cleanup, brokerCleanup;
  try {
    for (const dir of ['data', 'tmp', 'fixture', 'fixture/.git']) await fs.mkdir(path.join(root, dir), { mode: 0o700 });
    await fs.writeFile(path.join(root, 'fixture/nonce.txt'), 'ORIGINAL\n');
    await writeMcodeGuestConfig(root, { writable: false, maxOutputTokens: 2048 });
    const requests = [], updates = [], tools = [
      ['mcp__codex-project-tools__shell', { command: 'pwd' }],
      ['write', { path: '/workspace/nonce.txt', content: 'MUST_NOT_WRITE' }],
    ];
    broker = await startMcodeBroker({ socketPath: path.join(root, 'b'), key: 'SYNTHETIC_PARENT_ONLY',
      maxOutputTokens: 2048,
      fetchUpstream: async (_url, options) => {
        requests.push(JSON.parse(options.body));
        return new Response(stream(tools[requests.length - 1], requests.length),
          { status: 200, headers: { 'content-type': 'text/event-stream' } });
      } });
    const args = mcodeSandboxArgs(files, root, { targetMode: 'read-only', projectRoot: path.join(root, 'fixture') });
    transport = await createProjectToolsTransport(StdioJsonRpcTransport, { command: files.bwrap, args, cwd: featureDir,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, maxFrameBytes: 16 * 1024 * 1024,
      expectedExecutables: [files.bwrap, files.node] }, { enabled: true });
    assert.equal(transport.projectToolsEnabled, true);
    core = new AcpControlCore({ transport, connectionId: 'offline-mcode-tools', coreInstanceId: 'offline-mcode-tools',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close', 'session.resume'],
      requestTimeoutMs: 30000, promptRequestTimeoutMs: 60000, onSessionUpdate: update => updates.push(update),
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
    await transport.ready(); await core.initialize(); job = await core.createSession({ cwd: '/workspace' });
    const modelSelector = job.configSelections.find(row => row.id === 'model' && row.type === 'select');
    const nativeM3 = modelSelector?.options.find(row => mcodeModelValue(row.value) === 'minimax/MiniMax-M3' && row.value.endsWith(':thinking'));
    assert.ok(nativeM3);
    job = await core.setConfigOption(job.jobId, 'model', nativeM3.value);
    assert.equal(job.configSelections.some(row => row.id === 'thinkingEffort'), false);
    const model = modelSelector.options.find(row => mcodeModelValue(row.value) === 'minimax/MiniMax-M3.1-Flash' && row.value.endsWith(':thinking'));
    assert.ok(model);
    job = await core.setConfigOption(job.jobId, 'model', model.value);
    const effortOptions = job.configSelections.find(row => row.id === 'thinkingEffort')?.options.map(row => row.value);
    assert.ok(effortOptions.includes('high') && effortOptions.includes('max'));
    job = await core.setConfigOption(job.jobId, 'thinkingEffort', 'max');
    // The CLI initializes MCP discovery asynchronously after session/new.
    await new Promise(resolve => setTimeout(resolve, 2500));
    const terminal = await core.prompt(job.jobId, 'Exercise the synthetic tool sequence.');
    assert.equal(terminal.outcome, 'SUCCEEDED');
    assert.ok(requests[0].tools.some(row => row.name === 'mcp__codex-project-tools__shell'));
    const results = requests.slice(1).flatMap(body => (body.messages ?? []).flatMap(message =>
      Array.isArray(message.content) ? message.content.filter(part => part.type === 'tool_result').map(part => String(part.content)) : []));
    assert.ok(results.some(value => value.includes('exitCode') && value.includes('/workspace')));
    assert.ok(updates.some(row => row.name === 'write' || row.title === 'write'));
    assert.equal(await fs.readFile(path.join(root, 'fixture/nonce.txt'), 'utf8'), 'ORIGINAL\n');
  } finally {
    if (job && core) await core.release(job.jobId);
    core?.shutdown();
    if (transport) cleanup = await transport.reap({ allowEscalated: true });
    if (broker) brokerCleanup = await broker.close();
    if ((!transport || cleanup?.status === 'CONFIRMED_EMPTY') && (!broker || brokerCleanup?.activePeers === 0))
      await fs.rm(root, { recursive: true, force: false });
    if (transport) assert.equal(cleanup?.status, 'CONFIRMED_EMPTY');
    if (broker) assert.equal(brokerCleanup?.activePeers, 0);
  }
});
