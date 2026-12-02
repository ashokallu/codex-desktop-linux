// Provider-free integration across the real AcpControlCore and project-tools
// transport. The child ACP process is a Codex-shaped fixture, not Codex CLI or
// provider evidence; it is confined by the same outer transport mechanics.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createCodexReadOnlyAdapter } from './host-codex-adapter.mjs';
import { createOwnerMcpRouteFromConfig } from './host-owner-mcp-broker.mjs';
import { createProjectToolsTransport } from '../../scripts/acp/project-tools-transport.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { PROJECT_TOOLS_PIN } from '../../scripts/acp/project-tools.mjs';

// The owner broker falls back to a short private directory when the fixture's
// TMPDIR-based broker root is too long for a Unix socket path. These suites run
// at long TMPDIR lengths too, so provide a runtime directory that always fits.
const scratchDirs = new Set();
after(async () => {
  for (const dir of scratchDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  scratchDirs.clear();
});

async function shortPrivateDir(prefix = '.omcp-transport-') {
  for (const base of [process.env.XDG_RUNTIME_DIR, os.homedir()]) {
    if (typeof base !== 'string' || !path.isAbsolute(base)) continue;
    try {
      const dir = await fsp.mkdtemp(path.join(base, prefix));
      await fsp.chmod(dir, 0o700);
      scratchDirs.add(dir);
      return dir;
    } catch {}
  }
  throw new Error('owner MCP transport tests need a short private directory');
}

async function ownerMcpEnv() {
  return { ...process.env, XDG_RUNTIME_DIR: await shortPrivateDir() };
}

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const revision = 'd'.repeat(64);
const exactNode = path.join(os.homedir(), '.local/share/mise/installs/node',
  PROJECT_TOOLS_PIN.nodeVersion, 'bin/node');
const bwrap = '/usr/bin/bwrap';

function ownerServerSource(id) {
  return `#!/usr/bin/node
const fs = require('node:fs');
const readline = require('node:readline');
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: ${JSON.stringify(id)}, version: '1' } } }) + '\\n');
  } else if (request.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
      result: { tools: [{ name: 'identity', inputSchema: { type: 'object' } }] } }) + '\\n');
  } else if (request.method === 'tools/call') {
    const text = JSON.stringify({ id: ${JSON.stringify(id)}, pid: process.pid,
      cwd: process.cwd(), target: fs.readFileSync('/workspace/target.txt', 'utf8'),
      hostSentinel: fs.existsSync('/host-sentinel'),
      authVisible: fs.existsSync('/sandbox-home/.codex/auth.json') });
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
      result: { content: [{ type: 'text', text }] } }) + '\\n');
  }
});
`;
}

function codexShapedAgentSource() {
  return `
const { spawn } = require('node:child_process');
const readline = require('node:readline');

let nextSession = 1;
let nextPermission = 100;
const sessions = new Map();
const permissionWaiters = new Map();
const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
const result = (id, value) => send({ jsonrpc: '2.0', id, result: value });
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
const fail = (id, error) => send({ jsonrpc: '2.0', id, error: { code: -32603, message: error } });

function options(session) {
  return [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: session.mode,
      options: [{ value: 'read-only', name: 'Read only' }] },
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: session.model,
      options: [{ value: 'gpt-6-luna', name: 'Luna' }] },
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: session.effort,
      options: [{ value: 'low', name: 'Low' }] },
  ];
}

function permission(session, server, tool) {
  const id = 'permission-' + nextPermission++;
  const callId = 'call-' + id;
  const rawInput = { server, tool, arguments: {} };
  notify('session/update', { sessionId: session.id, update: {
    sessionUpdate: 'tool_call', toolCallId: callId, title: 'Owner MCP tool',
    kind: 'execute', status: 'in_progress', rawInput,
    _meta: { is_mcp_tool_call: true },
  } });
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { permissionWaiters.delete(id); reject(Error('permission timeout')); }, 5000);
    permissionWaiters.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject });
  });
  send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: {
    sessionId: session.id, _meta: { is_mcp_tool_approval: true },
    toolCall: { toolCallId: callId, kind: 'execute', status: 'pending' },
    options: [
      { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  } });
  return reply;
}

function mcp(config) {
  const environment = Object.fromEntries(config.env.map(entry => [entry.name, entry.value]));
  const child = spawn(config.command, config.args, { cwd: '/workspace',
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ...environment }, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let next = 1;
  lines.on('line', line => {
    const frame = JSON.parse(line);
    const waiter = pending.get(String(frame.id));
    if (waiter) { pending.delete(String(frame.id)); waiter.resolve(frame); }
  });
  const request = (method, params) => {
    const id = next++;
    const reply = new Promise((resolve, reject) => pending.set(String(id), { resolve, reject }));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
    return reply;
  };
  return {
    async identity() {
      await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
      const reply = await request('tools/call', { name: 'identity', arguments: {} });
      return JSON.parse(reply.result.content[0].text);
    },
    close() {
      child.stdin.end();
      return new Promise(resolve => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 1000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

async function prompt(frame, session) {
  const observed = [];
  for (const server of session.mcpServers.filter(entry => !entry.name.startsWith('codex-project-tools'))) {
    const decision = await permission(session, server.name, 'identity');
    if (decision?.result?.outcome?.outcome !== 'selected' || decision.result.outcome.optionId !== 'allow') {
      observed.push({ server: server.name, decision: 'denied' });
      continue;
    }
    const client = mcp(server);
    try { observed.push({ server: server.name, decision: 'allowed', identity: await client.identity() }); }
    finally { await client.close(); }
  }
  notify('session/update', { sessionId: session.id, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(observed) },
  } });
  result(frame.id, { stopReason: 'end_turn' });
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  const frame = JSON.parse(line);
  if (!frame.method) {
    const waiter = permissionWaiters.get(frame.id);
    if (waiter) { permissionWaiters.delete(frame.id); waiter.resolve(frame); }
    return;
  }
  try {
    if (frame.method === 'initialize') {
      result(frame.id, { protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {} } },
        agentInfo: { name: 'provider-free-codex-shaped-agent', version: '1' } });
    } else if (frame.method === 'session/new') {
      const session = { id: 'owner-mcp-session-' + nextSession++, mode: 'read-only',
        model: 'gpt-6-luna', effort: 'low', mcpServers: frame.params.mcpServers };
      sessions.set(session.id, session);
      result(frame.id, { sessionId: session.id, configOptions: options(session) });
    } else if (frame.method === 'session/set_config_option') {
      const session = sessions.get(frame.params.sessionId);
      if (!session) throw Error('unknown session');
      if (frame.params.configId === 'mode') session.mode = frame.params.value;
      if (frame.params.configId === 'model') session.model = frame.params.value;
      if (frame.params.configId === 'effort') session.effort = frame.params.value;
      result(frame.id, { configOptions: options(session) });
    } else if (frame.method === 'session/prompt') {
      const session = sessions.get(frame.params.sessionId);
      prompt(frame, session).catch(error => fail(frame.id, error.message));
    } else if (frame.method === 'session/close') {
      sessions.delete(frame.params.sessionId);
      result(frame.id, {});
    } else if (frame.method === 'session/cancel') {
      const session = sessions.get(frame.params.sessionId);
      if (session) result(frame.id, { stopReason: 'cancelled' });
    }
  } catch (error) {
    fail(frame.id, error.message);
  }
});
`;
}

function record(id, executable) {
  return {
    id,
    name: id,
    transport: 'stdio',
    executable: { path: executable, sha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex') },
    args: [],
    cwd: { mode: 'target' },
    environment: [],
    credentials: [],
    network: 'none',
    routes: ['codex-acp'],
    targetModes: ['read-only'],
  };
}

async function fixture() {
  const root = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), 'owner-mcp-transport-'));
  await fsp.chmod(root, 0o700);
  const workspace = path.join(root, 'workspace');
  const bin = path.join(root, 'bin');
  const brokerRoot = path.join(root, 'broker');
  await Promise.all([
    fsp.mkdir(workspace, { mode: 0o700 }),
    fsp.mkdir(bin, { mode: 0o700 }),
    fsp.mkdir(brokerRoot, { mode: 0o700 }),
  ]);
  await fsp.writeFile(path.join(workspace, 'target.txt'), 'owner-mcp-target\n', { mode: 0o600 });
  await fsp.writeFile(path.join(root, 'host-sentinel'), 'not-mounted\n', { mode: 0o600 });
  const agent = path.join(root, 'codex-shaped-agent.js');
  const alpha = path.join(bin, 'alpha');
  const beta = path.join(bin, 'beta');
  await fsp.writeFile(agent, codexShapedAgentSource(), { mode: 0o600 });
  await fsp.writeFile(alpha, ownerServerSource('alpha'), { mode: 0o700 });
  await fsp.writeFile(beta, ownerServerSource('beta'), { mode: 0o700 });
  return { root, workspace, bin, brokerRoot, agent, alpha, beta };
}

test('AcpControlCore reaches two owner MCP servers through the existing Codex transport seam', async (t) => {
  const f = await fixture();
  const document = { schemaVersion: 1, servers: [record('alpha', f.alpha), record('beta', f.beta)] };
  const brokers = [];
  let adapter;
  t.after(async () => {
    if (adapter) await adapter.shutdown().catch(() => {});
    await Promise.all(brokers.map((broker) => broker.close().catch(() => {})));
    await fsp.rm(f.root, { recursive: true, force: true });
  });

  const createConfinedTransport = async (options = undefined) => {
    const ownerMcp = options?.childId
      ? await createOwnerMcpRouteFromConfig({
        document,
        configRevision: 'e'.repeat(64),
        targetMode: options.targetMode,
        target: options.projectRoot,
        bwrap,
        rootDir: f.brokerRoot,
        env: await ownerMcpEnv(),
      })
      : null;
    if (ownerMcp) brokers.push(ownerMcp);
    const args = [
      '--die-with-parent', '--unshare-user', '--disable-userns',
      '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/etc',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
      '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
      '--dir', '/opt', '--ro-bind', exactNode, '/opt/node',
      '--ro-bind', f.workspace, '/workspace', '--ro-bind', f.agent, '/opt/fake-acp',
      '--remount-ro', '/etc', '--chdir', '/workspace', '--', '/opt/node', '/opt/fake-acp',
    ];
    try {
      const transport = await createProjectToolsTransport(StdioJsonRpcTransport, {
        command: bwrap,
        args,
        cwd: f.root,
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        expectedExecutables: [bwrap],
        maxFrameBytes: 1024 * 1024,
      }, { node: exactNode, ownerMcp });
      return { confined: true, transport, usageHome: null };
    } catch (error) {
      await ownerMcp?.close().catch(() => {});
      throw error;
    }
  };

  adapter = await createCodexReadOnlyAdapter({
    featureDir,
    coreDir,
    runtimeRole: { roleId: 'codex-readonly-contributor', runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace',
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    createConfinedTransport,
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const child = await adapter.createSession({
    childId: 'owner-mcp-child',
    projectRoot: f.workspace,
    targetMode: 'read-only',
    target: '/workspace',
    selection: { modelId: 'gpt-6-luna', effortId: 'low',
      runtimeRevision: revision, catalogRevision: ready.catalogRevision },
  });
  const turn = await adapter.sendMessage({
    childId: 'owner-mcp-child', sessionId: child.sessionId, jobId: child.jobId,
    text: 'Use the two provider-free owner MCP fixtures.',
  });
  assert.equal(turn.turnComplete, true);
  const observed = JSON.parse(turn.messages[0].text);
  assert.deepEqual(observed.map((row) => [row.server, row.decision]), [
    ['alpha', 'allowed'], ['beta', 'allowed'],
  ]);
  assert.deepEqual(observed.map((row) => row.identity.id), ['alpha', 'beta']);
  for (const row of observed) {
    assert.equal(row.identity.target, 'owner-mcp-target\n');
    assert.equal(row.identity.hostSentinel, false);
    assert.equal(row.identity.authVisible, false);
  }
  const hostPids = brokers[0].snapshot().servers.map((server) => server.pid);
  assert.notEqual(hostPids[0], hostPids[1]);
  const shutdown = await adapter.shutdown();
  adapter = null;
  assert.equal(shutdown.confirmedEmpty, true);
  brokers.length = 0;
});

test('an unconfigured or caller-supplied MCP array creates no owner server authority', async (t) => {
  const f = await fixture();
  let transport;
  t.after(async () => {
    await transport?.reap().catch(() => {});
    await fsp.rm(f.root, { recursive: true, force: true });
  });
  const args = [
    '--die-with-parent', '--unshare-user', '--disable-userns',
    '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/etc',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--dir', '/opt', '--ro-bind', exactNode, '/opt/node',
    '--ro-bind', f.workspace, '/workspace', '--ro-bind', f.agent, '/opt/fake-acp',
    '--remount-ro', '/etc', '--chdir', '/workspace', '--', '/opt/node', '/opt/fake-acp',
    '--fixture-unused',
  ];
  // The test transport only needs the configured launcher shape; no core
  // request is required for the authority rejection below.
  const CapturingTransport = class {
    constructor(options) { this.options = options; this.frames = []; }
    send(frame) { this.frames.push(frame); }
    onMessage() {}
    onClose() {}
    close() {}
    async reap() { return { status: 'CONFIRMED_EMPTY' }; }
  };
  transport = await createProjectToolsTransport(CapturingTransport, {
    command: bwrap, args, cwd: f.root,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  }, { node: exactNode });
  assert.equal(transport.ownerMcpEnabled, false);
  transport.send({ id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [] } });
  assert.deepEqual(transport.frames[0].params.mcpServers.map((server) => server.name), ['codex-project-tools']);
  assert.throws(() => transport.send({ id: 2, method: 'session/new', params: {
    cwd: '/workspace', mcpServers: [{ name: 'caller-owned' }],
  } }), /ACP_TOOLS_UNTRUSTED_MCP/u);
});

test('session cancellation reaches the owner broker and terminates its server', async (t) => {
  const f = await fixture();
  const document = { schemaVersion: 1, servers: [record('alpha', f.alpha)] };
  let transport, broker;
  t.after(async () => {
    await transport?.reap().catch(() => {});
    await broker?.close().catch(() => {});
    await fsp.rm(f.root, { recursive: true, force: true });
  });
  broker = await createOwnerMcpRouteFromConfig({
    document,
    configRevision: 'f'.repeat(64),
    targetMode: 'read-only',
    target: f.workspace,
    rootDir: f.brokerRoot,
    env: await ownerMcpEnv(),
  });
  const CapturingTransport = class {
    constructor(options) { this.options = options; this.frames = []; }
    send(frame) { this.frames.push(frame); }
    onMessage() {}
    onClose() {}
    close() {}
    async reap() { return { status: 'CONFIRMED_EMPTY' }; }
  };
  const args = [
    '--die-with-parent', '--unshare-user', '--disable-userns',
    '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/etc',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--dir', '/opt', '--ro-bind', exactNode, '/opt/node',
    '--ro-bind', f.workspace, '/workspace', '--remount-ro', '/etc',
    '--', '/bin/echo',
  ];
  transport = await createProjectToolsTransport(CapturingTransport, {
    command: bwrap, args, cwd: f.root,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  }, { node: exactNode, ownerMcp: broker });
  transport.send({ id: 1, method: 'session/new', params: { cwd: '/workspace', mcpServers: [] } });
  assert.deepEqual(transport.frames[0].params.mcpServers.map((server) => server.name),
    ['codex-project-tools', 'alpha']);
  transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'cancel-session' } });
  assert.equal(broker.snapshot().leased, true);
  transport.send({ method: 'session/cancel', params: { sessionId: 'cancel-session' } });
  for (let attempt = 0; attempt < 100 && broker.snapshot().servers[0].available; attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(broker.snapshot().servers[0].available, false);
  await transport.reap();
  transport = null;
  broker = null;
});
