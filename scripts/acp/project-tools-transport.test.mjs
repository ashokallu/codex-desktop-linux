import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createProjectToolsTransport } from './project-tools-transport.mjs';
import { createProjectToolsTransport as createResearchTransport } from './project-tools-research-transport.mjs';
import { inspectProjectToolDependencies, startProjectTools } from './project-tools.mjs';
import { createLocalHostDiagnosticsBroker, startHostDiagnosticsBroker } from '../../linux-features/acp-task-ui/host-diagnostics-broker.mjs';
import { createAcpMemoryAccess, withAcpMemoryAccess } from '../../linux-features/acp-task-ui/host-memory-access.mjs';
import memoryReaderModule from '../../linux-features/memory-access/memory-reader.js';

class Transport {
  constructor(options) { this.options = options; this.frames = []; }
  send(frame) { this.frames.push(frame); }
  onMessage(handler) { this.handler = handler; }
  onClose(handler) { this.closedHandler = handler; }
  close() {}
  async reap() { return { status: 'CONFIRMED_EMPTY' }; }
}
class HeldTransport extends Transport {
  held = true;
  assertSendReady() { if (this.held) throw Error('ACP_SCOPE_GATE_HELD'); }
  send(frame) { this.assertSendReady(); super.send(frame); }
}

test('a held prompt does not create a project-tools lease before a valid retry', async t => {
  for (const [name, createTransport] of [['ordinary', createProjectToolsTransport],
    ['research', createResearchTransport]]) await t.test(name, async subtest => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'held-project-tools-'));
    let transport;
    subtest.after(async () => {
      if (transport) assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
      await fs.rm(workspace, { recursive: true, force: true });
    });
    transport = await createTransport(HeldTransport, { command: '/usr/bin/bwrap',
      args: ['--ro-bind', workspace, '/workspace', '--', '/bin/echo'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    const prompt = { id: 7, method: 'session/prompt', params: { sessionId: 'fixture-session' } };
    assert.throws(() => transport.send(prompt), /ACP_SCOPE_GATE_HELD/u);
    transport.held = false;
    assert.doesNotThrow(() => transport.send(prompt), 'the held attempt must not leave a revoking tool lease');
    assert.equal(transport.frames.length, 1);
  });
});

test('cancelling an unavailable transport still retires the active tool lease', async t => {
  for (const [name, createTransport] of [['ordinary', createProjectToolsTransport],
    ['research', createResearchTransport]]) await t.test(name, async subtest => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'cancel-project-tools-'));
    let transport;
    subtest.after(async () => {
      if (transport) assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
      await fs.rm(workspace, { recursive: true, force: true });
    });
    transport = await createTransport(HeldTransport, { command: '/usr/bin/bwrap',
      args: ['--ro-bind', workspace, '/workspace', '--', '/bin/echo'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    const prompt = { id: 7, method: 'session/prompt', params: { sessionId: 'fixture-session' } };
    transport.held = false;
    transport.send(prompt);
    transport.held = true;
    assert.throws(() => transport.send({ method: 'session/cancel', params: { sessionId: 'fixture-session' } }),
      /ACP_SCOPE_GATE_HELD/u);
    transport.held = false;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.doesNotThrow(() => transport.send({ ...prompt, id: 8 }),
      'the failed cancel must still retire the prior tool lease');
  });
});

test('Claude project tools do not advertise network tools when networking is disabled', async t => {
  const previous = process.env.HOME;
  if (process.env.ACP_PROJECT_TOOL_TEST_HOME) process.env.HOME = process.env.ACP_PROJECT_TOOL_TEST_HOME;
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; });
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'project-tools-wire-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: false }));
  const transport = await createProjectToolsTransport(Transport, { command: '/usr/bin/bwrap',
    args: ['--clearenv', '--ro-bind', workspace, '/workspace', '--remount-ro', '/', '--', '/bin/echo', '--clearenv'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }, { toolNetworkDisabled: true });
  t.after(() => transport.reap());
  const request = { id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [],
    _meta: { claudeCode: { options: { tools: ['Read'] } } } } };
  transport.send(request);
  const allowed = transport.frames[0].params._meta.claudeCode.options.allowedTools;
  assert.ok(allowed.includes('mcp__codex-project-tools__shell'));
  assert.ok(!allowed.includes('mcp__codex-project-tools__web_search'));
  assert.ok(!allowed.includes('mcp__codex-project-tools__host_diagnostics'));
});

test('Claude research tools do not advertise network tools when networking is disabled', async t => {
  const previous = process.env.HOME;
  if (process.env.ACP_PROJECT_TOOL_TEST_HOME) process.env.HOME = process.env.ACP_PROJECT_TOOL_TEST_HOME;
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; });
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'project-tools-wire-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: false }));
  const transport = await createResearchTransport(Transport, { command: '/usr/bin/bwrap',
    args: ['--clearenv', '--ro-bind', workspace, '/workspace', '--remount-ro', '/', '--', '/bin/echo', '--clearenv'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }, { toolNetworkDisabled: true });
  t.after(() => transport.reap());
  const request = { id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [],
    _meta: { claudeCode: { options: { tools: ['Read'] } } } } };
  transport.send(request);
  const allowed = transport.frames[0].params._meta.claudeCode.options.allowedTools;
  assert.ok(allowed.includes('mcp__codex-project-tools__shell'));
  assert.ok(!allowed.includes('mcp__codex-project-tools__web_search'));
  assert.ok(!allowed.includes('mcp__codex-project-tools__host_diagnostics'));
});

test('host injection follows empty-MCP validation and preserves the command and active prompt identity', async t => {
  const previous = process.env.HOME;
  if (process.env.ACP_PROJECT_TOOL_TEST_HOME) process.env.HOME = process.env.ACP_PROJECT_TOOL_TEST_HOME;
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; });
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'project-tools-wire-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: false }));
  const transport = await createProjectToolsTransport(Transport, { command: '/usr/bin/bwrap',
    args: ['--clearenv', '--ro-bind', workspace, '/workspace', '--remount-ro', '/', '--', '/bin/echo', '--clearenv'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  t.after(() => transport.reap());
  assert.equal(transport.projectToolsEnabled, true);
  assert.equal(transport.projectToolsDiagnosticsEnabled, false);
  assert.throws(() => { transport.projectToolsDiagnosticsEnabled = true; }, TypeError);
  assert.ok(!transport.options.args.includes(transport.options.env.ACP_PROJECT_TOOLS_TOKEN));
  assert.deepEqual(transport.options.args.slice(-3), ['--', '/bin/echo', '--clearenv']);
  assert.equal(transport.options.args[0], '--ro-bind');
  assert.ok(transport.options.args.indexOf('/opt/acp-project-tools') < transport.options.args.indexOf('--remount-ro'));
  const request = { id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [],
    _meta: { claudeCode: { options: { tools: ['Read'] } } } } };
  transport.send(request);
  assert.equal(request.params.mcpServers.length, 0, 'caller frame is not mutated');
  assert.equal(transport.frames[0].params.mcpServers[0].name, 'codex-project-tools');
  assert.deepEqual(transport.frames[0].params._meta.claudeCode.options.tools, ['Read']);
  assert.deepEqual(transport.frames[0].params._meta.claudeCode.options.allowedTools,
    ['mcp__codex-project-tools__shell', 'mcp__codex-project-tools__web_search']);
  assert.throws(() => transport.send({ ...request, params: { mcpServers: [{ name: 'rogue' }] } }), /UNTRUSTED_MCP/);
  const resume = { id: 11, method: 'session/resume', params: { sessionId: 'session', mcpServers: [] } };
  transport.send(resume);
  assert.deepEqual(resume.params.mcpServers, []);
  assert.equal(transport.frames[1].params.sessionId, 'session');
  assert.equal(transport.frames[1].params.mcpServers[0].name, 'codex-project-tools');
  assert.throws(() => transport.send({ ...resume, params: { ...resume.params, mcpServers: [{ name: 'rogue' }] } }),
    /UNTRUSTED_MCP/);
  transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'session' } });
  assert.throws(() => transport.send({ id: 3, method: 'session/prompt', params: { sessionId: 'other' } }), /OVERLAP/);
  const settled = new Promise(resolve => transport.onMessage(resolve));
  transport.handler({ id: 2, result: { stopReason: 'end_turn' } });
  assert.equal((await settled).id, 2);
  transport.send({ id: 4, method: 'session/prompt', params: { sessionId: 'session' } });
  transport.send({ method: 'session/cancel', params: { sessionId: 'session' } });
  assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
});

async function connectProjectTools(transport) {
  const args = transport.options.args;
  const mount = args.indexOf('/opt/acp-project-tools/socket');
  assert.equal(args[mount - 2], '--ro-bind');
  const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
  const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');
  const socket = net.createConnection(args[mount - 1]);
  socket.setEncoding('utf8');
  let buffer = '';
  const wire = { start: () => new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.write(JSON.stringify({ token: transport.options.env.ACP_PROJECT_TOOLS_TOKEN }) + '\n');
      resolve();
    });
  }), send: async frame => socket.write(JSON.stringify(frame) + '\n'), close: async () => socket.destroy() };
  socket.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      wire.onmessage?.(JSON.parse(line));
    }
  });
  socket.on('error', error => wire.onerror?.(error));
  socket.once('close', () => wire.onclose?.());
  const client = new Client({ name: 'diagnostics-transport-fixture', version: '1' });
  await client.connect(wire);
  return client;
}

test('host diagnostics transport injects only a private broker-backed tool', async t => {
  for (const [name, createTransport] of [['ordinary', createProjectToolsTransport],
    ['research', createResearchTransport]]) {
    await t.test(name, async subtest => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-diagnostics-wire-'));
      const workspace = path.join(root, 'workspace'), socketPath = path.join(root, 'broker.sock');
      await fs.mkdir(workspace);
      const token = 'a'.repeat(64), diagnostics = { socketPath, token };
      let broker, transport, client, permitted = true;
      subtest.after(async () => {
        await client?.close();
        if (transport) assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
        if (broker) assert.equal((await broker.close()).closed, true);
        await fs.rm(root, { recursive: true, force: true });
      });
      broker = await startHostDiagnosticsBroker({ socketPath, token,
        authorize: async () => permitted ? true : { reason: 'category-not-granted' },
        collect: async ({ operation }) => ({ operation, value: 'local fixture' }),
        pendingCollections: () => 0 });
      transport = await createTransport(Transport, { command: '/usr/bin/bwrap',
        args: ['--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify({ permissions: [] }),
          '--ro-bind', workspace, '/workspace', '--', '/bin/echo'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }, { diagnostics });
      // Later caller mutation must not replace the captured broker capability.
      diagnostics.token = 'b'.repeat(64);
      diagnostics.socketPath = '/tmp/replaced-broker.sock';
      assert.equal(transport.projectToolsDiagnosticsEnabled, true);
      assert.throws(() => { transport.projectToolsDiagnosticsEnabled = false; }, TypeError);
      const encodedArgs = JSON.stringify(transport.options.args);
      assert.ok(!encodedArgs.includes(token));
      assert.ok(!encodedArgs.includes(socketPath));
      assert.ok(!JSON.stringify(transport.options.env).includes(token));
      const configAt = transport.options.args.indexOf('OPENCODE_CONFIG_CONTENT');
      const config = JSON.parse(transport.options.args[configAt + 1]);
      assert.ok(config.permissions.some(rule => rule.action === 'codex-project-tools_host_diagnostics' &&
        rule.resource === '*' && rule.effect === 'allow'));
      transport.send({ id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [],
        _meta: { claudeCode: { options: {} } } } });
      assert.ok(transport.frames[0].params._meta.claudeCode.options.allowedTools
        .includes('mcp__codex-project-tools__host_diagnostics'));
      assert.ok(!JSON.stringify(transport.frames[0]).includes(token));
      assert.ok(!JSON.stringify(transport.frames[0]).includes(socketPath));
      client = await connectProjectTools(transport);
      assert.ok((await client.listTools()).tools.some(tool => tool.name === 'host_diagnostics'));
      transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'fixture' } });
      const reply = await client.callTool({ name: 'host_diagnostics',
        arguments: { operation: 'host-resource-summary' } });
      assert.deepEqual(JSON.parse(reply.content[0].text),
        { operation: 'host-resource-summary', value: 'local fixture' });
      permitted = false;
      const denied = await client.callTool({ name: 'host_diagnostics',
        arguments: { operation: 'host-resource-summary' } });
      assert.equal(denied.isError, true);
      assert.equal(JSON.parse(denied.content[0].text).reason, 'category-not-granted');
    });
  }
});

test('host diagnostics transport rejects malformed broker capabilities', async () => {
  for (const diagnostics of [
    {}, { socketPath: 'relative', token: 'a'.repeat(64) },
    { socketPath: '/tmp/../broker.sock', token: 'a'.repeat(64) },
    { socketPath: '/tmp/broker.sock', token: 'short' },
    { socketPath: '/tmp/broker.sock', token: 'a'.repeat(32) + '\n' },
    { request() {} }, { close() {} },
    { request() {}, close() {}, socketPath: '/tmp/broker.sock', token: 'a'.repeat(64) },
  ]) {
    await assert.rejects(startProjectTools({ workspace: '/tmp', diagnostics }),
      /ACP_DIAGNOSTICS_ENDPOINT_INVALID/u);
  }
});

test('host-local diagnostics capability travels only through the host transport', async t => {
  for (const [name, createTransport] of [['ordinary', createProjectToolsTransport],
    ['research', createResearchTransport]]) {
    await t.test(name, async subtest => {
      const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'project-local-transport-'));
      const broker = createLocalHostDiagnosticsBroker({
        authorize: ({ phase }) => phase === 'request' ? { ok: true, binding: {} } : true,
        collect: ({ operation }) => ({ operation, scope: 'host' }),
        pendingCollections: () => 0,
      });
      let transport, client;
      subtest.after(async () => {
        await client?.close();
        if (transport) await transport.reap(); else await broker.close();
        await fs.rm(workspace, { recursive: true, force: true });
      });
      transport = await createTransport(Transport, { command: '/usr/bin/bwrap',
        args: ['--ro-bind', workspace, '/workspace', '--', '/bin/echo'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }, { diagnostics: broker });
      assert.equal(transport.projectToolsDiagnosticsEnabled, true);
      assert.ok(!JSON.stringify(transport.options).includes('host-diagnostics-broker'));
      client = await connectProjectTools(transport);
      transport.send({ id: 1, method: 'session/prompt', params: { sessionId: 'fixture' } });
      const reply = await client.callTool({ name: 'host_diagnostics', arguments: { operation: 'network-health' } });
      assert.deepEqual(JSON.parse(reply.content[0].text), { operation: 'network-health', scope: 'host' });
      await client.close(); client = null;
      assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
      transport = null;
      assert.equal((await broker.request({ operation: 'network-health' })).reason, 'broker-closed');
    });
  }
});

test('host diagnostics transport carries a requested endpoint on a project and not on a project-free session', async () => {
  const diagnostics = { socketPath: '/tmp/fixture-broker.sock', token: 'c'.repeat(64) };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-diagnostics-marker-'));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  try {
    for (const createTransport of [createProjectToolsTransport, createResearchTransport]) {
      const project = await createTransport(Transport, { command: '/usr/bin/bwrap',
        args: ['--ro-bind', workspace, '/workspace', '--', '/bin/echo'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }, { diagnostics });
      try {
        // A project route still carries the granted endpoint.
        assert.equal(project.projectToolsDiagnosticsEnabled, true);
        const marker = project.options.args.indexOf('ACP_PROJECT_DIAGNOSTICS_ENABLED');
        assert.equal(project.options.args[marker + 1], '1');
      } finally { await project.reap().catch(() => {}); }
      for (const enabled of [false, true]) {
        const free = await createTransport(Transport, { command: '/usr/bin/bwrap',
          args: ['--', '/bin/echo'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } },
          { enabled, diagnostics });
        try {
          // Host diagnostics need a project root, so a project-free session
          // does not advertise the endpoint.
          assert.equal(free.options.args.includes('ACP_PROJECT_DIAGNOSTICS_ENABLED'), false);
          assert.notEqual(free.projectToolsDiagnosticsEnabled, true);
        } finally { await free.reap().catch(() => {}); }
      }
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

const PROJECT_FREE_ARGS = ['--tmpfs', '/workspace', '--remount-ro', '/workspace', '--', '/bin/echo'];

async function memoryStore(root) {
  const store = path.join(root, 'store');
  await fs.mkdir(store);
  await fs.writeFile(path.join(store, 'MEMORY.md'), '# Memory\nA bounded example\n');
  return store;
}

test('a project-free session gets the bounded memory tools and no project tools', async t => {
  for (const [name, createTransport] of [['ordinary', createProjectToolsTransport],
    ['research', createResearchTransport]]) {
    await t.test(name, async subtest => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-free-memory-'));
      const store = await memoryStore(root);
      let granted = true;
      const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root: store }), isGranted: () => granted });
      let transport, client;
      subtest.after(async () => {
        await client?.close();
        if (transport) await transport.reap();
        await fs.rm(root, { recursive: true, force: true });
      });
      transport = await withAcpMemoryAccess(access, () => createTransport(Transport, { command: '/usr/bin/bwrap',
        args: ['--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify({ permissions: [] }), ...PROJECT_FREE_ARGS],
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }));
      assert.equal(transport.projectToolsEnabled, true);
      // The managed server is mounted, and nothing else from the host is.
      assert.ok(transport.options.args.includes('/opt/acp-project-tools/socket'));
      assert.equal(JSON.stringify(transport.options.args).includes(path.join(root, 'store')), false,
        'the memory store is never mounted into the session');
      const configAt = transport.options.args.indexOf('OPENCODE_CONFIG_CONTENT');
      const config = JSON.parse(transport.options.args[configAt + 1]);
      assert.deepEqual(config.permissions.map(rule => rule.action),
        ['codex-project-tools_memory_search', 'codex-project-tools_memory_read'],
        'the project-free route offers no shell or web search permission');
      transport.send({ id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [],
        _meta: { claudeCode: { options: {} } } } });
      assert.equal(transport.frames[0].params.mcpServers[0].name, 'codex-project-tools');
      assert.deepEqual(transport.frames[0].params._meta.claudeCode.options.allowedTools,
        ['mcp__codex-project-tools__memory_search', 'mcp__codex-project-tools__memory_read'],
        'the project-free route offers no shell or web search tool');
      client = await connectProjectTools(transport);
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['memory_search', 'memory_read']);
      transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'fixture' } });
      const found = JSON.parse((await client.callTool({ name: 'memory_search', arguments: { query: 'bounded' } })).content[0].text);
      assert.equal(found.hits[0].text, 'A bounded example');
      const refused = await client.callTool({ name: 'shell', arguments: { command: 'id' } });
      assert.equal(refused.isError, true);
      // The live grant decides every later read.
      granted = false;
      assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md' } })).isError, true);
      granted = true;
      assert.notEqual((await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md' } })).isError, true);
      // Ending the turn retires the tool lease, and the route closes with it.
      transport.send({ method: 'session/cancel', params: { sessionId: 'fixture' } });
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md' } })).isError, true);
    });
  }
});

test('an unavailable memory grant does not break a project-free launch', async t => {
  for (const [name, createTransport] of [['ordinary', createProjectToolsTransport],
    ['research', createResearchTransport]]) {
    await t.test(name, async subtest => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-free-no-grant-'));
      const store = await memoryStore(root);
      const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root: store }), isGranted: () => false });
      let transport;
      subtest.after(async () => {
        if (transport) await transport.reap();
        await fs.rm(root, { recursive: true, force: true });
      });
      transport = await withAcpMemoryAccess(access, () => createTransport(Transport, { command: '/usr/bin/bwrap',
        args: PROJECT_FREE_ARGS, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }));
      assert.notEqual(transport.projectToolsEnabled, true);
      assert.equal(transport.options.args.includes('/opt/acp-project-tools/socket'), false);
      transport.send({ id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [] } });
      assert.deepEqual(transport.frames[0].params.mcpServers, []);
    });
  }
});

test('a project-free session without the memory feature keeps no managed MCP server', async t => {
  for (const [name, createTransport] of [['ordinary', createProjectToolsTransport],
    ['research', createResearchTransport]]) {
    await t.test(name, async subtest => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-free-no-feature-'));
      let transport;
      subtest.after(async () => {
        if (transport) await transport.reap();
        await fs.rm(root, { recursive: true, force: true });
      });
      transport = await createTransport(Transport, { command: '/usr/bin/bwrap',
        args: PROJECT_FREE_ARGS, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
      assert.notEqual(transport.projectToolsEnabled, true);
      assert.equal(transport.options.args.includes('/opt/acp-project-tools/socket'), false);
      transport.send({ id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [] } });
      assert.deepEqual(transport.frames[0].params.mcpServers, []);
    });
  }
});

test('a session with the project tools disabled still gets the bounded memory tools', async t => {
  for (const [name, createTransport] of [['ordinary', createProjectToolsTransport],
    ['research', createResearchTransport]]) {
    await t.test(name, async subtest => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'disabled-project-tools-memory-'));
      const store = await memoryStore(root);
      let granted = true;
      const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root: store }), isGranted: () => granted });
      let transport, client;
      subtest.after(async () => {
        await client?.close();
        if (transport) await transport.reap();
        await fs.rm(root, { recursive: true, force: true });
      });
      transport = await withAcpMemoryAccess(access, () => createTransport(Transport, { command: '/usr/bin/bwrap',
        args: ['--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify({ permissions: [] }), ...PROJECT_FREE_ARGS],
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }, { enabled: false }));
      assert.equal(transport.projectToolsEnabled, true);
      assert.ok(transport.options.args.includes('/opt/acp-project-tools/socket'));
      assert.equal(JSON.stringify(transport.options.args).includes(path.join(root, 'store')), false);
      const marker = transport.options.args.indexOf('ACP_PROJECT_MEMORY_ONLY');
      assert.equal(transport.options.args[marker + 1], '1', 'the session is marked memory-only');
      const configAt = transport.options.args.indexOf('OPENCODE_CONFIG_CONTENT');
      const config = JSON.parse(transport.options.args[configAt + 1]);
      assert.deepEqual(config.permissions.map(rule => rule.action),
        ['codex-project-tools_memory_search', 'codex-project-tools_memory_read']);
      transport.send({ id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [],
        _meta: { claudeCode: { options: {} } } } });
      assert.deepEqual(transport.frames[0].params._meta.claudeCode.options.allowedTools,
        ['mcp__codex-project-tools__memory_search', 'mcp__codex-project-tools__memory_read']);
      client = await connectProjectTools(transport);
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['memory_search', 'memory_read']);
      transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'fixture' } });
      const found = JSON.parse((await client.callTool({ name: 'memory_search', arguments: { query: 'bounded' } })).content[0].text);
      assert.equal(found.hits[0].text, 'A bounded example');
      granted = false;
      assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md' } })).isError, true);
    });
  }
});

test('an unavailable grant does not break a launch with the project tools disabled', async t => {
  for (const [name, createTransport] of [['ordinary', createProjectToolsTransport],
    ['research', createResearchTransport]]) {
    await t.test(name, async subtest => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'disabled-project-tools-no-grant-'));
      const store = await memoryStore(root);
      const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root: store }), isGranted: () => false });
      let transport;
      subtest.after(async () => {
        if (transport) await transport.reap();
        await fs.rm(root, { recursive: true, force: true });
      });
      transport = await withAcpMemoryAccess(access, () => createTransport(Transport, { command: '/usr/bin/bwrap',
        args: PROJECT_FREE_ARGS, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }, { enabled: false }));
      assert.notEqual(transport.projectToolsEnabled, true);
      assert.equal(transport.options.args.includes('/opt/acp-project-tools/socket'), false);
      transport.send({ id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [] } });
      assert.deepEqual(transport.frames[0].params.mcpServers, []);
    });
  }
});

function ownerMcpFixture(route) {
  const activated = [], revoked = [];
  let closed = false;
  const capability = Object.freeze({
    version: 1,
    route,
    targetMode: 'read-only',
    configs: Object.freeze([{ name: 'owner-fixture', command: '/opt/acp-owner-mcp/client', args: [], env: [] }]),
    mounts: Object.freeze(['--dir', '/opt/acp-owner-mcp']),
    servers: Object.freeze([{ name: 'owner-fixture' }]),
    activate(sessionId) { activated.push(sessionId); return Object.freeze({ sessionId }); },
    async revoke(options) { revoked.push(options.terminate); return { revoked: true }; },
    async close() { closed = true; return { closed: true, workers: 0, peers: 0, socketRemoved: true }; },
    snapshot() { return { route }; },
  });
  return { capability, activated, revoked, isClosed: () => closed };
}

test('a project-free session keeps memory tools and the owner MCP servers without host diagnostics', async t => {
  for (const [name, createTransport, route] of [['ordinary', createProjectToolsTransport, 'opencode'],
    ['research', createResearchTransport, 'deepseek']]) {
    await t.test(name, async subtest => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-free-granted-services-'));
      const store = await memoryStore(root);
      const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root: store }), isGranted: () => true });
      const calls = [];
      const diagnostics = { request: async ({ operation }) => {
        calls.push(operation);
        return { ok: true, result: { operation } };
      }, close: async () => ({ closed: true }) };
      const owner = ownerMcpFixture(route);
      let transport, client;
      subtest.after(async () => {
        await client?.close();
        if (transport) await transport.reap().catch(() => {});
        await fs.rm(root, { recursive: true, force: true });
      });
      transport = await withAcpMemoryAccess(access, () => createTransport(Transport, { command: '/usr/bin/bwrap',
        args: ['--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify({ permissions: [] }), ...PROJECT_FREE_ARGS],
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }, { diagnostics, ownerMcp: owner.capability }));
      assert.equal(transport.projectToolsEnabled, true);
      assert.notEqual(transport.projectToolsDiagnosticsEnabled, true);
      assert.equal(transport.ownerMcpEnabled, true);
      assert.deepEqual(transport.ownerMcpServers, ['owner-fixture']);
      // Memory and the owner MCP reach the session side by side. Host
      // diagnostics stay off. The owner MCP keeps its own name and never
      // joins the project-tools server.
      const configAt = transport.options.args.indexOf('OPENCODE_CONFIG_CONTENT');
      const config = JSON.parse(transport.options.args[configAt + 1]);
      assert.deepEqual(config.permissions.map(rule => rule.action),
        ['codex-project-tools_memory_search', 'codex-project-tools_memory_read', 'owner-fixture_*']);
      transport.send({ id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [],
        _meta: { claudeCode: { options: {} } } } });
      assert.deepEqual(transport.frames[0].params.mcpServers.map(server => server.name),
        ['codex-project-tools', 'owner-fixture']);
      assert.deepEqual(transport.frames[0].params._meta.claudeCode.options.allowedTools,
        ['mcp__codex-project-tools__memory_search', 'mcp__codex-project-tools__memory_read',
          'mcp__owner-fixture__*']);
      client = await connectProjectTools(transport);
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name),
        ['memory_search', 'memory_read']);
      transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'fixture' } });
      assert.deepEqual(owner.activated, ['fixture'], 'the owner MCP keeps its own lease');
      assert.deepEqual(calls, [], 'a project-free session never reaches the diagnostics endpoint');
      // The project tools stay out of reach without a project.
      assert.equal((await client.callTool({ name: 'shell', arguments: { command: 'id' } })).isError, true);
      assert.equal((await client.callTool({ name: 'web_search', arguments: { query: 'example' } })).isError, true);
    });
  }
});

test('a project-free session without a servable route refuses to drop a granted owner MCP server', async t => {
  for (const [name, createTransport, route] of [['ordinary', createProjectToolsTransport, 'opencode'],
    ['research', createResearchTransport, 'deepseek']]) {
    await t.test(name, async subtest => {
      const owner = ownerMcpFixture(route);
      // Without a service to serve, the granted owner MCP server is not
      // dropped silently: the launch is refused instead.
      await assert.rejects(createTransport(Transport, { command: '/usr/bin/bwrap',
        args: PROJECT_FREE_ARGS, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }, { ownerMcp: owner.capability }),
        /ACP_OWNER_MCP_TRANSPORT_UNAVAILABLE/);
      assert.deepEqual(owner.activated, [], 'the refused route never activates a lease');
    });
  }
});

test('the project-free memory route survives the offline tool network policy', async t => {
  for (const [name, createTransport] of [['ordinary', createProjectToolsTransport],
    ['research', createResearchTransport]]) {
    await t.test(name, async subtest => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-free-offline-'));
      const store = await memoryStore(root);
      const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root: store }), isGranted: () => true });
      const calls = [];
      const diagnostics = { request: async ({ operation }) => {
        calls.push(operation);
        return { ok: true, result: { operation } };
      }, close: async () => ({ closed: true }) };
      let transport, client;
      subtest.after(async () => {
        await client?.close();
        if (transport) await transport.reap().catch(() => {});
        await fs.rm(root, { recursive: true, force: true });
      });
      transport = await withAcpMemoryAccess(access, () => createTransport(Transport, { command: '/usr/bin/bwrap',
        args: PROJECT_FREE_ARGS, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } },
        { diagnostics, toolNetworkDisabled: true }));
      assert.equal(transport.projectToolsEnabled, true);
      assert.equal(transport.projectToolsDiagnosticsEnabled, false);
      client = await connectProjectTools(transport);
      // The memory read is a host-local bounded read, so it stays available
      // while the network-capable services stay closed.
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['memory_search', 'memory_read']);
      transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'fixture' } });
      const found = JSON.parse((await client.callTool({ name: 'memory_search', arguments: { query: 'bounded' } })).content[0].text);
      assert.equal(found.hits[0].text, 'A bounded example');
      assert.deepEqual(calls, [], 'the offline policy never reaches the diagnostics endpoint');
    });
  }
});
