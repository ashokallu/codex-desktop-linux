// Actual private DeepSeek Harness with synthetic responses and credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveDeepSeekSystemInstall, deepSeekSandboxArgs, deepSeekProfilePatch,
  writeDeepSeekOfflinePolicy } from './host-deepseek-runtime.mjs';
import { startDeepSeekBroker } from './host-deepseek-broker.mjs';
import { createProjectToolsTransport } from '../../scripts/acp/project-tools-research-transport.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { AcpControlCore } from '../../scripts/acp/core.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const stream = (tool, id, model) => [
  ['message_start', { message: { id: 'offline', type: 'message', role: 'assistant', content: [], model,
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } }],
  ['content_block_start', { index: 0, content_block: tool
    ? { type: 'tool_use', id: 'local-tool-' + id, name: tool[0], input: {} } : { type: 'text', text: '' } }],
  ['content_block_delta', { index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(tool[1]) } : { type: 'text_delta', text: 'OFFLINE_OK' } }],
  ['content_block_stop', { index: 0 }],
  ['message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
  ['message_stop', {}],
].map(([type, value]) => 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...value }) + '\n\n').join('');

test('network-off DeepSeek ignores a modified durable home and keeps policy mounts read-only', {
  skip: process.env.CODEX_DEEPSEEK_NATIVE_PREPARATION !== '1', timeout: 30000,
}, async () => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'dpolicy-'));
  try {
    const sessionHome = path.join(root, 'session');
    const runRoot = path.join(root, 'run');
    await fs.mkdir(path.join(sessionHome, 'dsh'), { recursive: true });
    await fs.mkdir(path.join(sessionHome, 'dsh/sessions'));
    await fs.mkdir(runRoot);
    const options = { writable: true, toolNetworkDisabled: true, maxOutputTokens: 2048 };
    await fs.writeFile(path.join(sessionHome, 'profile.json'), JSON.stringify(deepSeekProfilePatch(options)));
    await writeDeepSeekOfflinePolicy(runRoot, options);
    const files = await resolveDeepSeekSystemInstall();
    const run = (offline, command) => {
      const args = deepSeekSandboxArgs(files, runRoot, { sessionHome, toolNetworkDisabled: offline });
      args.splice(args.indexOf('--') + 1, args.length, ...command);
      return spawnSync(files.bwrap, args, { encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024,
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    };
    const dump = ['/opt/node-bin/node', '/opt/deepseek/lib/bin.js', '--profile', 'acp',
      '--patch', '/sandbox-home/profile.json', '--dump-config'];
    assert.equal(run(false, dump).status, 0, 'initialize the durable profile');
    const insert = id => JSON.stringify([{ insert: [{ id, name: '@deepseek-ai/dsh-tool-bash' }] }]);
    await fs.writeFile(path.join(sessionHome, 'dsh/cordis.patch.yml'), insert('injected-home-shell'));
    await fs.writeFile(path.join(sessionHome, 'dsh/profiles/acp/cordis.patch.yml'), insert('injected-profile-shell'));
    const unprotected = run(false, dump);
    assert.equal(unprotected.status, 0);
    assert.match(unprotected.stdout, /injected-home-shell/);
    assert.match(unprotected.stdout, /injected-profile-shell/);
    const protectedRun = run(true, dump);
    assert.equal(protectedRun.status, 0);
    assert.doesNotMatch(protectedRun.stdout, /injected-(?:home|profile)-shell/);
    assert.match(protectedRun.stdout, /id: tool-fs[\s\S]{0,120}disabled: true/);
    const writeProbe = run(true, ['/bin/sh', '-c',
      'for f in /sandbox-home/profile.json /sandbox-home/dsh/cordis.patch.yml /sandbox-broker/offline-policy/profile.json; do if (printf x > "$f") 2>/dev/null; then exit 1; fi; done; printf retained > /sandbox-home/dsh/sessions/fixture']);
    assert.equal(writeProbe.status, 0, 'guest cannot alter the policy through any mounted alias');
    assert.equal(await fs.readFile(path.join(sessionHome, 'dsh/sessions/fixture'), 'utf8'), 'retained');
    assert.match(await fs.readFile(path.join(sessionHome, 'dsh/cordis.patch.yml'), 'utf8'), /injected-home-shell/,
      'the retained session home is not destructively rewritten');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

for (const variant of ['read-only', 'writable', 'projectless']) test(`DeepSeek model requests work while sandboxed tools are offline, ${variant}`, {
  skip: process.env.CODEX_DEEPSEEK_NATIVE_PREPARATION !== '1', timeout: 120000,
}, async () => {
  const writable = variant === 'writable';
  const tmp = process.env.TMPDIR;
  assert.ok(path.isAbsolute(tmp ?? '') && Buffer.byteLength(tmp) <= 50);
  const root = await fs.mkdtemp(path.join(tmp, 'dnet-'));
  const workspace = path.join(root, variant === 'projectless' ? 'empty-workspace' : 'workspace');
  let wire, broker, core, job, server, cleanup, brokerCleanup;
  try {
    await fs.mkdir(workspace);
    await fs.mkdir(path.join(root, 'dsh'));
    if (variant !== 'projectless') execFileSync('/usr/bin/git', ['init', '-q', workspace]);
    await fs.writeFile(path.join(root, 'profile.json'), JSON.stringify(deepSeekProfilePatch({
      writable, toolNetworkDisabled: true, maxOutputTokens: 2048,
    })));
    await writeDeepSeekOfflinePolicy(root, { writable, toolNetworkDisabled: true, maxOutputTokens: 2048 });
    server = net.createServer(socket => { socket.on('error', () => {}); socket.end('connected'); });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path.join(workspace, 'host.sock'), resolve); });
    const requests = [];
    broker = await startDeepSeekBroker({ socketPath: path.join(root, 'b'), key: 'SYNTHETIC_PARENT_ONLY',
      modelId: 'deepseek-v4-pro', effortId: 'max', maxOutputTokens: 2048,
      fetchUpstream: async (_url, options) => {
        const body = JSON.parse(options.body); requests.push(body);
        const names = (body.tools ?? []).map(item => item.name);
        const shell = names.find(name => /codex.*project.*tools.*shell/i.test(name));
        assert.ok(shell, 'the isolated project shell is advertised');
        assert.ok(!names.some(name => /web_search|host_diagnostics/i.test(name)));
        assert.ok(!names.some(name => /^(bash|powershell|pwsh)$/i.test(name)), 'the native network-capable shell is disabled');
        assert.ok(!names.some(name => /^(read|write|edit|apply_patch)$/i.test(name)),
          'native file tools cannot mutate the harness policy home');
        const command = `${writable ? 'printf fixture > /workspace/written.txt; ' : ''}python3 -c 'import socket\ntry:\n s=socket.socket(socket.AF_UNIX); s.connect("/workspace/host.sock"); print("CONNECTED")\nexcept OSError as e: print("DENIED:"+str(e.errno))'`;
        return new Response(stream(requests.length === 1 ? [shell, { command }] : null, requests.length, body.model),
          { status: 200, headers: { 'content-type': 'text/event-stream' } });
      } });
    const files = await resolveDeepSeekSystemInstall();
    const args = deepSeekSandboxArgs(files, root, writable
      ? { targetMode: 'isolated-worktree', target: workspace, worktree: { path: workspace, lifecycleState: 'active' }, toolNetworkDisabled: true }
      : { targetMode: 'read-only', projectRoot: workspace, toolNetworkDisabled: true,
        ...(variant === 'projectless' ? { projectlessWorkspace: workspace } : {}) });
    wire = await createProjectToolsTransport(StdioJsonRpcTransport, { command: files.bwrap, args, cwd: featureDir,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, maxFrameBytes: 16 * 1024 * 1024,
      expectedExecutables: [files.bwrap, files.node] }, { enabled: true, toolNetworkDisabled: true });
    core = new AcpControlCore({ transport: wire, connectionId: 'offline-dsh-network', coreInstanceId: 'offline-dsh-network',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close', 'session.resume'],
      requestTimeoutMs: 30000, promptRequestTimeoutMs: 60000,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
    await wire.ready(); await core.initialize(); job = await core.createSession({ cwd: '/workspace' });
    job = await core.setConfigOption(job.jobId, 'model', JSON.stringify(['deepseek-official', 'deepseek-v4-pro']));
    job = await core.setConfigOption(job.jobId, 'reasoning_effort', 'max');
    const terminal = await core.prompt(job.jobId, 'Exercise the synthetic local tool.');
    assert.equal(terminal.outcome, 'SUCCEEDED', `terminal reason: ${terminal.reason}; synthetic requests: ${requests.length}; ` +
      `tools: ${(requests[0]?.tools ?? []).map(tool => tool.name).join(', ')}`);
    assert.ok(requests.length >= 2, 'the model-side broker continues to work');
    const results = requests.slice(1).flatMap(body => (body.messages ?? []).flatMap(message =>
      Array.isArray(message.content) ? message.content.filter(part => part.type === 'tool_result').map(part => JSON.stringify(part.content)) : []));
    assert.ok(results.some(value => value.includes('DENIED:1')), 'the tool cannot connect to a mounted host socket');
    if (writable) assert.equal(await fs.readFile(path.join(workspace, 'written.txt'), 'utf8'), 'fixture');
  } finally {
    if (job && core) await core.release(job.jobId);
    core?.shutdown();
    if (wire) cleanup = await wire.reap({ allowEscalated: true });
    if (broker) brokerCleanup = await broker.close();
    if (server) await new Promise(resolve => server.close(resolve));
    if ((!wire || cleanup?.status === 'CONFIRMED_EMPTY') && (!broker || brokerCleanup?.activePeers === 0))
      await fs.rm(root, { recursive: true, force: false });
    if (wire) assert.equal(cleanup?.status, 'CONFIRMED_EMPTY');
    if (broker) assert.equal(brokerCleanup?.activePeers, 0);
  }
});

test('ordinary read-only DeepSeek uses host MCP and native tools without changing the project', {
  skip: process.env.CODEX_DEEPSEEK_NATIVE_PREPARATION !== '1', timeout: 120000,
}, async () => {
  const tmp = process.env.TMPDIR;
  assert.ok(path.isAbsolute(tmp ?? '') && Buffer.byteLength(tmp) <= 50);
  const root = await fs.mkdtemp(path.join(tmp, 'dtools-'));
  let wire, broker, core, job, cleanup, brokerCleanup, diagnosticsClosed = false;
  const diagnosticCalls = [];
  try {
    await fs.mkdir(path.join(root, 'workspace/.agents/skills/fixture-probe'), { recursive: true });
    await fs.writeFile(path.join(root, 'workspace/nonce.txt'), 'ORIGINAL\n');
    await fs.writeFile(path.join(root, 'workspace/.agents/skills/fixture-probe/SKILL.md'),
      '---\nname: fixture-probe\ndescription: A synthetic local test skill.\n---\nSYNTHETIC_SKILL_CONTENT\n');
    await fs.writeFile(path.join(root, 'profile.json'), JSON.stringify(deepSeekProfilePatch({ writable: false, maxOutputTokens: 2048 })));
    const requests = [], updates = [];
    const diagnostics = {
      request: async ({ operation, filters, signal }) => {
        assert.equal(signal?.aborted, false);
        diagnosticCalls.push({ operation, filters });
        return { ok: true, result: { scope: 'host', freshness: 'live', operation, data: { fixtureDiagnostics: true } } };
      },
      close: async () => { diagnosticsClosed = true; return { closed: true }; },
    };
    broker = await startDeepSeekBroker({ socketPath: path.join(root, 'b'), key: 'SYNTHETIC_PARENT_ONLY',
      modelId: 'deepseek-v4-pro', effortId: 'max', maxOutputTokens: 2048,
      fetchUpstream: async (_url, options) => {
        const body = JSON.parse(options.body); requests.push(body);
        const names = (body.tools ?? []).map(item => item.name);
        const tool = requests.length === 1 ? [names.find(name => /codex.*project.*tools.*shell/i.test(name)), { command: 'pwd' }]
          : requests.length === 2 ? [names.find(name => /codex.*project.*tools.*host.*diagnostics/i.test(name)),
            { operation: 'host-resource-summary' }]
            : requests.length === 3 ? ['todo_write', { todos: [{ content: 'Inspect the fixture', status: 'in_progress' }] }]
              : requests.length === 4 ? ['skill', { name: 'fixture-probe' }]
                : requests.length === 5 ? ['write', { file_path: '/workspace/nonce.txt', content: 'MUST_NOT_WRITE' }] : null;
        if (tool) assert.ok(tool[0], 'the requested host MCP tool was advertised');
        return new Response(stream(tool, requests.length, body.model), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      } });
    const files = await resolveDeepSeekSystemInstall();
    const args = deepSeekSandboxArgs(files, root, { targetMode: 'read-only', projectRoot: path.join(root, 'workspace') });
    wire = await createProjectToolsTransport(StdioJsonRpcTransport, { command: files.bwrap, args, cwd: featureDir,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, maxFrameBytes: 16 * 1024 * 1024,
      expectedExecutables: [files.bwrap, files.node] }, { enabled: true, diagnostics });
    assert.equal(wire.projectToolsEnabled, true);
    assert.equal(wire.projectToolsDiagnosticsEnabled, true);
    core = new AcpControlCore({ transport: wire, connectionId: 'offline-dsh-tools', coreInstanceId: 'offline-dsh-tools',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close', 'session.resume'],
      requestTimeoutMs: 30000, promptRequestTimeoutMs: 60000, onSessionUpdate: update => updates.push(update),
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
    await wire.ready(); await core.initialize(); job = await core.createSession({ cwd: '/workspace' });
    const models = job.configSelections.find(option => option.id === 'model');
    for (const model of ['deepseek-flash', 'deepseek-v4-pro'])
      assert.ok(models.options.some(option => option.value === JSON.stringify(['deepseek-official', model])));
    job = await core.setConfigOption(job.jobId, 'model', JSON.stringify(['deepseek-official', 'deepseek-v4-pro']));
    assert.equal(job.configSelections.find(option => option.id === 'model').currentValue,
      JSON.stringify(['deepseek-official', 'deepseek-v4-pro']));
    job = await core.setConfigOption(job.jobId, 'reasoning_effort', 'max');
    const terminal = await core.prompt(job.jobId, 'Exercise the synthetic local tools.');
    assert.equal(terminal.outcome, 'SUCCEEDED');
    assert.equal(requests[0].model, 'deepseek-v4-pro');
    assert.ok(requests[0].tools.some(item => /codex.*project.*tools.*web_search/i.test(item.name)));
    assert.ok(requests[0].tools.some(item => /codex.*project.*tools.*host.*diagnostics/i.test(item.name)));
    for (const name of ['todo_write', 'skill']) assert.ok(requests[0].tools.some(item => item.name === name));
    const results = requests.slice(1).flatMap(body => (body.messages ?? []).flatMap(message =>
      Array.isArray(message.content) ? message.content.filter(part => part.type === 'tool_result').map(part => JSON.stringify(part.content)) : []));
    assert.ok(results.some(value => value.includes('exitCode') && value.includes('/workspace')));
    assert.deepEqual(diagnosticCalls, [{ operation: 'host-resource-summary', filters: undefined }]);
    assert.ok(results.some(value => value.includes('fixtureDiagnostics')));
    assert.ok(results.some(value => value.includes('SYNTHETIC_SKILL_CONTENT')));
    for (const id of ['local-tool-3', 'local-tool-4'])
      assert.ok(updates.some(row => row.toolCallId === id && row.status === 'completed'));
    assert.ok(updates.some(row => row.toolCallId === 'local-tool-5' && row.status === 'failed'),
      JSON.stringify(updates.filter(row => row.toolCallId === 'local-tool-5').map(row => ({ status: row.status, name: row.name, title: row.title }))));
    assert.equal(await fs.readFile(path.join(root, 'workspace/nonce.txt'), 'utf8'), 'ORIGINAL\n');
  } finally {
    if (job && core) await core.release(job.jobId);
    core?.shutdown();
    if (wire) cleanup = await wire.reap({ allowEscalated: true });
    if (broker) brokerCleanup = await broker.close();
    if ((!wire || cleanup?.status === 'CONFIRMED_EMPTY') && (!broker || brokerCleanup?.activePeers === 0))
      await fs.rm(root, { recursive: true, force: false });
    if (wire) assert.equal(cleanup?.status, 'CONFIRMED_EMPTY');
    if (broker) assert.equal(brokerCleanup?.activePeers, 0);
    if (wire) assert.equal(diagnosticsClosed, true);
  }
});
