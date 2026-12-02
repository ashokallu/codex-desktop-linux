// Offline integration: the retained Qwen CLI, the production sandbox and MCP
// bridge, and synthetic provider replies. No owner credential is read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createQwenRuntime, resolveQwenSystemInstall, qwenSandboxArgs, writeQwenGuestConfig } from './host-qwen-runtime.mjs';
import { QWEN_AUTH_ENV, QWEN_BASE_URL } from './host-qwen-credentials.mjs';
import { qwenProjectToolPermission } from './host-qwen-native.mjs';
import { startQwenBroker } from './host-qwen-broker.mjs';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createProjectToolsTransport } from '../../scripts/acp/project-tools-research-transport.mjs';
import { PROJECT_TOOLS_PIN } from '../../scripts/acp/project-tools.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));

test('ordinary read-only Qwen uses the host MCP shell without gaining write access', {
  skip: process.env.CODEX_QWEN_PROTOCOL_TEST !== '1', timeout: 120000,
}, async () => {
  const tmp = process.env.TMPDIR;
  assert.ok(path.isAbsolute(tmp ?? '') && Buffer.byteLength(tmp) <= 50);
  const root = await fs.mkdtemp(path.join(tmp, 'qtools-'));
  let transport, broker, core, job, cleanup, brokerCleanup;
  try {
    for (const dir of ['.qwen', 'tmp', 'fixture', 'fixture/.git'])
      await fs.mkdir(path.join(root, dir), { mode: 0o700 });
    await fs.writeFile(path.join(root, 'fixture/nonce.txt'), 'ORIGINAL\n');
    const guestToken = randomBytes(32).toString('hex'), requests = [], updates = [], permissions = [], approvals = new Set();
    const tools = [
      ['tool_search', { query: 'shell', max_results: 5 }],
      ['tool_call', { name: 'mcp__codex-project-tools__shell', arguments: { command: 'pwd' } }],
      ['write_file', { file_path: '/workspace/nonce.txt', content: 'MUST_NOT_WRITE' }],
      ['read_file', { file_path: '/workspace/nonce.txt' }],
    ];
    await writeQwenGuestConfig(root, { guestToken, modelId: 'qwen3.8-max', effortId: 'xhigh',
      models: [{ id: 'qwen3.8-max', name: 'Qwen fixture',
        reasoning: { profile: 'dashscope-effort', efforts: ['xhigh'], defaultEffort: 'xhigh' } }],
      writable: false, projectTools: true, maxOutputTokens: 2048 });
    broker = await startQwenBroker({ socketPath: path.join(root, 'b'), guestToken,
      credentialReader: async () => ({ key: 'SYNTHETIC_PARENT_ONLY' }),
      modelId: 'qwen3.8-max', effortId: 'xhigh', maxOutputTokens: 2048,
      fetchUpstream: async (_url, options) => {
        requests.push(JSON.parse(options.body));
        const tool = tools[requests.length - 1];
        const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'tool_' + requests.length,
          type: 'function', function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] }
          : { role: 'assistant', content: 'OFFLINE_OK' };
        return new Response('data: ' + JSON.stringify({ id: 'offline', object: 'chat.completion.chunk',
          model: 'qwen3.8-max', choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n' +
          'data: ' + JSON.stringify({ id: 'offline', object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }) + '\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } });
      } });
    const files = await resolveQwenSystemInstall();
    const args = qwenSandboxArgs(files, root, { targetMode: 'read-only', projectRoot: path.join(root, 'fixture'),
      guestToken, maxOutputTokens: 2048, projectTools: true });
    const node = path.join(os.homedir(), '.local/share/mise/installs/node', PROJECT_TOOLS_PIN.nodeVersion, 'bin/node');
    transport = await createProjectToolsTransport(StdioJsonRpcTransport, { command: files.bwrap, args, cwd: featureDir,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, maxFrameBytes: 16 * 1024 * 1024,
      expectedExecutables: [files.bwrap, files.node] }, { enabled: true, node });
    assert.equal(transport.projectToolsEnabled, true);
    core = new AcpControlCore({ transport, connectionId: 'offline-qwen-tools', coreInstanceId: 'offline-qwen-tools',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close', 'session.resume'],
      requestTimeoutMs: 30000, promptRequestTimeoutMs: 60000,
      onSessionUpdate: (update, owner) => updates.push({ jobId: owner.jobId, update }),
      permissionDecision: (permission, owner) => {
        const decision = qwenProjectToolPermission(permission, owner, updates, approvals);
        permissions.push({ name: permission.toolCall?._meta?.toolName, decision });
        return decision;
      }, clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
    await transport.ready(); await core.initialize();
    job = await core.createSession({ cwd: '/workspace' });
    job = await core.setConfigOption(job.jobId, 'reasoning_effort', 'xhigh');
    const terminal = await core.prompt(job.jobId, 'Exercise the synthetic tool sequence.');
    assert.equal(terminal.outcome, 'SUCCEEDED', `terminal reason: ${terminal.reason}; synthetic requests: ${requests.length}`);
    assert.ok(permissions.some(row => row.name === 'mcp__codex-project-tools__shell' && row.decision));
    assert.ok(updates.some(row => row.update._meta?.toolName === 'write_file' && row.update.status === 'failed'),
      'the attempted write must be reported as failed');
    assert.ok(requests.slice(1).some(body => JSON.stringify(body.messages).includes('exitCode') &&
      JSON.stringify(body.messages).includes('/workspace')));
    assert.equal(await fs.readFile(path.join(root, 'fixture/nonce.txt'), 'utf8'), 'ORIGINAL\n');
    assert.ok(updates.some(row => row.update._meta?.toolName === 'read_file' && row.update.status === 'completed'));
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

for (const variant of ['read-only', 'writable', 'projectless', 'resumed-home']) test(`Qwen network-off keeps model and project tools usable: ${variant}`, {
  skip: process.env.CODEX_QWEN_PROTOCOL_TEST !== '1', timeout: 120000,
}, async () => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'qnet-'));
  const writable = variant === 'writable';
  const workspace = path.join(root, variant === 'projectless' ? 'empty-workspace' : 'fixture');
  const sessionHome = variant === 'resumed-home' ? path.join(root, 'session-home') : null;
  let transport, broker, core, job, server, cleanup, brokerCleanup;
  try {
    for (const directory of ['.qwen', 'tmp', path.basename(workspace), 'offline-policy/.qwen'])
      await fs.mkdir(path.join(root, directory), { recursive: true, mode: 0o700 });
    if (sessionHome) {
      await fs.mkdir(path.join(sessionHome, '.qwen'), { recursive: true, mode: 0o700 });
      await fs.mkdir(path.join(sessionHome, 'tmp'), { mode: 0o700 });
    }
    if (writable) await fs.mkdir(path.join(workspace, '.git'));
    await fs.writeFile(path.join(workspace, 'nonce.txt'), 'ORIGINAL\n');
    server = net.createServer(socket => { socket.on('error', () => {}); socket.end('connected'); });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path.join(workspace, 'host.sock'), resolve); });
    const guestToken = randomBytes(32).toString('hex'), requests = [], updates = [], approvals = new Set();
    const model = { id: 'qwen3.8-max', name: 'Qwen fixture',
      reasoning: { profile: 'dashscope-effort', efforts: ['xhigh'], defaultEffort: 'xhigh' } };
    const config = { guestToken, modelId: model.id, effortId: 'xhigh', models: [model],
      writable, projectTools: true, toolNetworkDisabled: true, maxOutputTokens: 2048 };
    await writeQwenGuestConfig(root, config);
    await writeQwenGuestConfig(path.join(root, 'offline-policy'), config);
    if (sessionHome) await writeQwenGuestConfig(sessionHome, config);
    const command = `${writable ? 'printf fixture > /workspace/written.txt; ' : ''}python3 -c 'import socket\ntry:\n s=socket.socket(socket.AF_UNIX); s.connect("/workspace/host.sock"); print("CONNECTED")\nexcept OSError as e: print("DENIED:"+str(e.errno))'`;
    const calls = [
      ['tool_search', { query: 'shell', max_results: 5 }],
      ['tool_call', { name: 'mcp__codex-project-tools__shell', arguments: { command } }],
      ['run_shell_command', { command: 'printf unsafe > /workspace/native-shell.txt' }],
      ['tool_call', { name: 'run_shell_command', arguments: { command: 'printf unsafe > /workspace/native-shell.txt' } }],
      ['tool_call', { name: 'mcp__codex-project-tools__web_search', arguments: { query: 'synthetic offline probe' } }],
      ['write_file', { file_path: '/sandbox-home/.qwen/settings.json', content: '{}' }],
      ['write_file', { file_path: `${sessionHome ? '/sandbox-broker' : '/sandbox-home'}/offline-policy/.qwen/settings.json`, content: '{}' }],
      ['read_file', { file_path: '/workspace/nonce.txt' }],
    ];
    broker = await startQwenBroker({ socketPath: path.join(root, 'b'), guestToken,
      credentialReader: async () => ({ key: 'SYNTHETIC_PARENT_ONLY' }), modelId: model.id,
      effortId: 'xhigh', maxOutputTokens: 2048, fetchUpstream: async (_url, options) => {
        requests.push(JSON.parse(options.body));
        const call = calls[requests.length - 1];
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'synthetic_tool_' + requests.length,
          type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content: 'OFFLINE_OK' };
        return new Response('data: ' + JSON.stringify({ id: 'offline', object: 'chat.completion.chunk',
          model: model.id, choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n' +
          'data: ' + JSON.stringify({ id: 'offline', object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }) + '\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } });
      } });
    const files = await resolveQwenSystemInstall();
    const target = writable
      ? { targetMode: 'isolated-worktree', target: workspace, worktree: { path: workspace, lifecycleState: 'active' } }
      : { targetMode: 'read-only', projectRoot: workspace,
        ...(variant === 'projectless' ? { projectlessWorkspace: workspace } : {}) };
    const args = qwenSandboxArgs(files, root, { ...target, guestToken, maxOutputTokens: 2048,
      projectTools: true, toolNetworkDisabled: true, sessionHome });
    const node = path.join(os.homedir(), '.local/share/mise/installs/node', PROJECT_TOOLS_PIN.nodeVersion, 'bin/node');
    transport = await createProjectToolsTransport(StdioJsonRpcTransport, { command: files.bwrap, args, cwd: featureDir,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, maxFrameBytes: 16 * 1024 * 1024,
      expectedExecutables: [files.bwrap, files.node] }, { enabled: true, node, toolNetworkDisabled: true });
    core = new AcpControlCore({ transport, connectionId: 'offline-qwen', coreInstanceId: 'offline-qwen',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close', 'session.resume'],
      requestTimeoutMs: 30000, promptRequestTimeoutMs: 60000,
      onSessionUpdate: (update, owner) => updates.push({ jobId: owner.jobId, update }),
      permissionDecision: (permission, owner) => qwenProjectToolPermission(permission, owner, updates, approvals),
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
    await transport.ready(); await core.initialize(); job = await core.createSession({ cwd: '/workspace' });
    job = await core.setConfigOption(job.jobId, 'reasoning_effort', 'xhigh');
    const terminal = await core.prompt(job.jobId, 'Exercise the synthetic offline tools.');
    assert.equal(terminal.outcome, 'SUCCEEDED', `reason ${terminal.reason}; synthetic requests ${requests.length}`);
    const advertised = (requests[0]?.tools ?? []).map(tool => tool.function?.name ?? tool.name);
    assert.ok(!advertised.some(name => /^(run_shell_command|web_fetch|web_search)$/i.test(name ?? '')));
    assert.deepEqual(advertised.filter(name => !['read_file', 'write_file', 'edit', 'glob', 'grep_search', 'tool_search', 'tool_call'].includes(name)), [], 'only isolated native and project tools may be advertised');
    const messages = JSON.stringify(requests.slice(1).map(body => body.messages));
    assert.match(messages, /DENIED:1/, 'project shell networking is blocked');
    assert.equal(await fs.readFile(path.join(workspace, 'nonce.txt'), 'utf8'), 'ORIGINAL\n');
    await assert.rejects(fs.stat(path.join(workspace, 'native-shell.txt')), { code: 'ENOENT' });
    if (writable) assert.equal(await fs.readFile(path.join(workspace, 'written.txt'), 'utf8'), 'fixture');
    assert.notEqual(await fs.readFile(path.join(root, 'offline-policy/.qwen/settings.json'), 'utf8'), '{}');
    assert.ok(updates.some(row => row.update._meta?.toolName === 'read_file' && row.update.status === 'completed'));
  } finally {
    if (job && core) await core.release(job.jobId).catch(() => {});
    try { core?.shutdown(); } catch {}
    if (transport) cleanup = await transport.reap({ allowEscalated: true });
    if (broker) brokerCleanup = await broker.close();
    if (server) await new Promise(resolve => server.close(resolve));
    if ((!transport || cleanup?.status === 'CONFIRMED_EMPTY') && (!broker || brokerCleanup?.activePeers === 0))
      await fs.rm(root, { recursive: true, force: false });
    if (transport) assert.equal(cleanup?.status, 'CONFIRMED_EMPTY');
    if (broker) assert.equal(brokerCleanup?.activePeers, 0);
  }
});

test('Qwen production runtime can discover a projectless network-off session', {
  skip: process.env.CODEX_QWEN_PROTOCOL_TEST !== '1', timeout: 120000,
}, async t => {
  const installed = await resolveQwenSystemInstall();
  if (installed.cliEntryRelative !== 'lib/cli-entry.js') return t.skip('fixture uses a standalone system installation');
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'qprod-'));
  const home = path.join(root, 'home'), savedPath = process.env.PATH;
  const savedState = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
  let runtime, transport, core, job, cleanup;
  try {
    for (const directory of ['.qwen', '.local/bin', '.local/lib'])
      await fs.mkdir(path.join(home, directory), { recursive: true, mode: 0o700 });
    await fs.symlink(installed.cliRoot, path.join(home, '.local/lib/qwen-code'));
    const wrapper = path.join(home, '.local/bin/qwen');
    await fs.writeFile(wrapper, `#!/usr/bin/env sh\nexec '${home}/.local/lib/qwen-code/bin/qwen' "$@"\n`, { mode: 0o700 });
    await fs.writeFile(path.join(home, '.qwen/settings.json'), JSON.stringify({
      env: { [QWEN_AUTH_ENV]: 'SYNTHETIC_FIXTURE_KEY' }, modelProviders: { openai: [{
        id: 'qwen-fixture', name: 'Fixture', baseUrl: QWEN_BASE_URL, envKey: QWEN_AUTH_ENV,
      }] },
    }), { mode: 0o600 });
    process.env.PATH = `${path.join(home, '.local/bin')}:/usr/bin:/bin`;
    process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = path.join(root, 'state');
    runtime = createQwenRuntime({ featureDir, coreDir: path.resolve(featureDir, '../../scripts/acp'), home });
    const launch = await runtime.createConfinedTransport({ childId: 'fixture', targetMode: 'read-only',
      projectRoot: null, target: '/workspace', modelId: 'qwen-fixture', effortId: 'default',
      selection: { toolNetworkDisabled: true }, discovery: true });
    transport = launch.transport;
    assert.equal(transport.projectToolsEnabled, true);
    core = new AcpControlCore({ transport, connectionId: 'offline-qwen-runtime', coreInstanceId: 'offline-qwen-runtime',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      requestTimeoutMs: 30000, clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
    await core.initialize();
    job = await core.createSession({ cwd: '/workspace' });
    assert.equal(runtime.usageSummary().requests, 0);
    assert.equal((await fs.stat(launch.usageHome)).isDirectory(), true);
  } finally {
    if (job && core) await core.release(job.jobId).catch(() => {});
    try { core?.shutdown(); } catch {}
    if (transport) cleanup = await transport.reap({ allowEscalated: true });
    const shutdown = runtime ? await runtime.shutdown() : { confirmedEmpty: true };
    process.env.PATH = savedPath;
    if (savedState === undefined) delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    else process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = savedState;
    if ((!transport || cleanup?.status === 'CONFIRMED_EMPTY') && shutdown.confirmedEmpty)
      await fs.rm(root, { recursive: true, force: false });
    if (transport) assert.equal(cleanup?.status, 'CONFIRMED_EMPTY');
    assert.equal(shutdown.confirmedEmpty, true);
  }
});
