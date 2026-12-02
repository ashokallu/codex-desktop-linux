import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectToolsTransport } from './project-tools-research-transport.mjs';

test('project tools use Desktop Node while a distinct agent Node stays mounted separately', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'two-node-transport-'));
  const workspace = path.join(root, 'workspace'); await mkdir(workspace);
  const systemNode = await realpath('/usr/bin/node');
  assert.notEqual(systemNode, process.execPath, 'fixture needs distinct system and Desktop Node paths');
  const ordinary = await import('./project-tools-transport.mjs');
  let captured;
  class CaptureTransport {
    constructor(options) { captured = options; }
    onMessage() {} onClose() {} close() {} async reap() { return { status: 'CONFIRMED_EMPTY' }; }
  }
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const create of [ordinary.createProjectToolsTransport, createProjectToolsTransport]) {
    const wire = await create(CaptureTransport, { command: '/usr/bin/bwrap',
      args: ['--ro-bind', workspace, '/workspace', '--ro-bind', systemNode, '/opt/agent-node', '--', '/bin/true'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    try {
      const sourceFor = target => {
        const index = captured.args.indexOf(target);
        assert.ok(index >= 2 && captured.args[index - 2] === '--ro-bind');
        return captured.args[index - 1];
      };
      assert.equal(sourceFor('/opt/agent-node'), systemNode);
      assert.equal(sourceFor('/opt/node'), process.execPath);
    } finally { await wire.reap(); }
  }
});

test('the Qwen assignment relay accepts only the exact sandbox registration', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qwen-mcp-shape-'));
  const workspace = path.join(root, 'workspace'); await mkdir(workspace);
  let inner, wire;
  class CaptureTransport {
    constructor() { this.frames = []; inner = this; }
    assertSendReady() {} send(frame) { this.frames.push(frame); }
    onMessage() {} onClose() {} async reap() { return { status: 'CONFIRMED_EMPTY' }; }
  }
  t.after(async () => { await wire?.reap().catch(() => {}); await rm(root, { recursive: true, force: true }); });
  wire = await createProjectToolsTransport(CaptureTransport, { command: '/usr/bin/bwrap',
    args: ['--ro-bind', workspace, '/workspace', '--', '/bin/true'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } },
  { extraHostServers: ['codex-assignment'] });
  const expected = { name: 'codex-assignment', command: '/opt/qwen-socat',
    args: ['STDIO', 'UNIX-CONNECT:/sandbox-assignment/agy-connect.sock'], env: [] };
  assert.throws(() => wire.send({ method: 'session/new', params: { mcpServers: [{ ...expected, command: '/bin/evil' }] } }),
    /ACP_TOOLS_UNTRUSTED_MCP/);
  wire.send({ method: 'session/new', params: { mcpServers: [expected] } });
  assert.equal(inner.frames[0].params.mcpServers[0].command, '/opt/qwen-socat');
});

test('the research transport retains the owner-MCP policy with its route and search worker', async () => {
  const original = await readFile(new URL('./project-tools-transport.mjs', import.meta.url), 'utf8');
  const research = await readFile(new URL('./project-tools-research-transport.mjs', import.meta.url), 'utf8');
  const replacement = "node, expectedNodeSha256, bwrap: options.command, coreDir: path.join(coreDir, 'research-tools')";
  assert.equal(research.split(replacement).length, 2);
  assert.match(original,
    /OWNER_MCP_ROUTES = Object\.freeze\(\[\s*'codex-acp', 'vibe', 'claude-code', 'agy', 'grok-build', 'mimo', 'opencode', 'pi',\s*\]\)/u);
  assert.match(research,
    /OWNER_MCP_ROUTES = Object\.freeze\(\['deepseek', 'qwen-code', 'mcode'\]\)/u);
  assert.match(original,
    /OWNER_MCP_TARGET_MODES = Object\.freeze\(\['read-only', 'isolated-worktree', 'current-branch'\]\)/u);
  assert.match(research,
    /OWNER_MCP_TARGET_MODES = Object\.freeze\(\['read-only', 'isolated-worktree', 'current-branch'\]\)/u);
  for (const marker of ['ownerMcp?.configs', 'ownerMcp?.activate(frame.params.sessionId)',
    'revokeOwner(true)', 'ownerMcp.close()', '`mcp__${server.name}__*`',
    '`${server.name}_*`']) {
    assert.ok(original.includes(marker), `ordinary transport is missing ${marker}`);
    assert.ok(research.includes(marker), `research transport is missing ${marker}`);
  }
});

test('owner MCP route capabilities stay adapter-specific', async () => {
  const capability = (route) => Object.freeze({
    version: 1, route, targetMode: 'read-only',
    configs: Object.freeze([]), mounts: Object.freeze([]), servers: Object.freeze([]),
    activate() { return Object.freeze({}); }, async revoke() { return { revoked: false }; },
    async close() { return { closed: true, workers: 0, peers: 0, socketRemoved: true }; },
    snapshot() { return Object.freeze({ route }); },
  });
  const { createProjectToolsTransport: createOrdinary } =
    await import('./project-tools-transport.mjs');
  class UnusedTransport {}
  for (const route of ['deepseek', 'qwen-code', 'mcode']) {
    await assert.rejects(createOrdinary(UnusedTransport, {}, { ownerMcp: capability(route) }),
      /ACP_OWNER_MCP_CAPABILITY_INVALID/u);
  }
  for (const route of ['codex-acp', 'vibe']) {
    await assert.rejects(createProjectToolsTransport(UnusedTransport, {}, { ownerMcp: capability(route) }),
      /ACP_OWNER_MCP_CAPABILITY_INVALID/u);
  }
});

test('offline tool isolation refuses bypassing the project-tools transport', async () => {
  const ordinary = await import('./project-tools-transport.mjs');
  class UnusedTransport {}
  for (const create of [ordinary.createProjectToolsTransport, createProjectToolsTransport]) {
    await assert.rejects(create(UnusedTransport, {}, { enabled: false, toolNetworkDisabled: true }),
      /ACP_TOOL_NETWORK_POLICY_UNAVAILABLE/);
    await assert.rejects(create(UnusedTransport, { command: '/usr/bin/bwrap',
      args: ['--ro-bind', '/usr', '/usr', '--', '/bin/true'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } },
    { toolNetworkDisabled: true }), /ACP_TOOL_NETWORK_POLICY_UNAVAILABLE/);
    await assert.rejects(create(UnusedTransport, {}, { toolNetworkDisabled: 'true' }),
      /ACP_TOOL_NETWORK_POLICY_INVALID/);
  }
});

test('the research transport injects, leases and closes a DeepSeek owner MCP capability', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'deepseek-owner-mcp-transport-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  let inner, transport, ownerClosed = false;
  const activated = [], revoked = [];
  class CaptureTransport {
    constructor(options) { this.options = options; this.frames = []; inner = this; }
    assertSendReady() {}
    send(frame) { this.frames.push(structuredClone(frame)); }
    onMessage(handler) { this.messageHandler = handler; }
    onClose(handler) { this.closeHandler = handler; }
    async reap() { return { status: 'CONFIRMED_EMPTY' }; }
  }
  const ownerMcp = Object.freeze({
    version: 1,
    route: 'deepseek',
    targetMode: 'read-only',
    configs: Object.freeze([{ name: 'deepseek-owner-fixture', command: '/opt/acp-owner-mcp/client', args: [], env: [] }]),
    mounts: Object.freeze(['--dir', '/opt/acp-owner-mcp']),
    servers: Object.freeze([{ name: 'deepseek-owner-fixture' }]),
    activate(sessionId) { activated.push(sessionId); return Object.freeze({ sessionId }); },
    async revoke(options) { revoked.push(options.terminate); return { revoked: true }; },
    async close() {
      ownerClosed = true;
      return { closed: true, workers: 0, peers: 0, socketRemoved: true };
    },
    snapshot() { return { route: 'deepseek' }; },
  });
  t.after(async () => {
    if (transport) await transport.reap().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  transport = await createProjectToolsTransport(CaptureTransport, {
    command: '/usr/bin/bwrap',
    args: ['--ro-bind', workspace, '/workspace', '--', '/bin/echo'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  }, { ownerMcp });
  assert.equal(transport.ownerMcpEnabled, true);
  assert.deepEqual(transport.ownerMcpServers, ['deepseek-owner-fixture']);
  transport.send({ jsonrpc: '2.0', id: 1, method: 'session/new',
    params: { cwd: '/workspace', mcpServers: [] } });
  assert.deepEqual(inner.frames[0].params.mcpServers.map(server => server.name),
    ['codex-project-tools', 'deepseek-owner-fixture']);
  const resume = { jsonrpc: '2.0', id: 11, method: 'session/resume',
    params: { sessionId: 'deepseek-owner-session', mcpServers: [] } };
  transport.send(resume);
  assert.deepEqual(resume.params.mcpServers, []);
  assert.deepEqual(inner.frames[1].params.mcpServers.map(server => server.name),
    ['codex-project-tools', 'deepseek-owner-fixture']);
  assert.throws(() => transport.send({ ...resume, params: { ...resume.params, mcpServers: [{ name: 'rogue' }] } }),
    /UNTRUSTED_MCP/);
  transport.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt',
    params: { sessionId: 'deepseek-owner-session' } });
  assert.deepEqual(activated, ['deepseek-owner-session']);
  const settled = new Promise(resolve => transport.onMessage(resolve));
  inner.messageHandler({ id: 2, result: { stopReason: 'end_turn' } });
  assert.equal((await settled).id, 2);
  assert.deepEqual(revoked, [false]);
  assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
  transport = null;
  assert.equal(ownerClosed, true);
});

test('a project-free research session does not advertise host diagnostics', async () => {
  const diagnostics = { socketPath: '/tmp/fixture-broker.sock', token: 'c'.repeat(64) };
  class CaptureTransport {
    constructor(options) { this.options = options; }
    onMessage() {} onClose() {} close() {}
    async reap() { return { status: 'CONFIRMED_EMPTY' }; }
  }
  const sandbox = { command: '/usr/bin/bwrap', args: ['--', '/bin/echo'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } };
  for (const enabled of [false, true]) {
    const transport = await createProjectToolsTransport(CaptureTransport, sandbox, { enabled, diagnostics });
    assert.equal(transport.options.args.includes('ACP_PROJECT_DIAGNOSTICS_ENABLED'), false);
    assert.notEqual(transport.projectToolsDiagnosticsEnabled, true);
  }
});
