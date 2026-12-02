// Provider-free coverage of the DeepSeek trusted-full-host assignment
// channel: a host-owned token socket serves the exact progress-only tools
// to the child; a tokenless outsider is refused and release retires the
// channel. Uses the real trusted launcher with a scripted ACP stand-in.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createDeepSeekAdapter } from './host-deepseek-adapter.mjs';
import { createTrustedHostActiveRegistry, createTrustedHostRoutes, createTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createTrustedHostTransportForSelection, mintTrustedHostRuntimeDescriptor, registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';
import { holdPromptResponse } from './host-assignment-startup.fixture.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const revision = 'a'.repeat(64);
const runtimeDigest = 'b'.repeat(64);
const agentConfig = Object.freeze({ kind: 'deepseek', modelId: 'deepseek-flash', effortId: 'high' });

// A scripted DeepSeek stand-in. It logs the MCP servers the session was
// created with, so the test can prove the host delivered the assignment
// entry on session/new.
const FAKE_DSH = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const wire = id => JSON.stringify(['deepseek-official', id]);
const state = { model: wire('deepseek-flash'), effort: 'high' };
const options = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: state.model,
    options: ['deepseek-flash', 'deepseek-v4-pro'].map(id => ({ value: wire(id), name: id })) },
  { id: 'reasoning_effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: state.effort,
    options: ['off', 'low', 'high', 'max'].map(value => ({ value, name: value })) },
];
let sessionNewParams = null;
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') {
    send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1, authMethods: [],
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } } });
  } else if (frame.method === 'session/new') {
    sessionNewParams = frame.params;
    fs.writeFileSync(process.env.DS_TEST_MCP_LOG, JSON.stringify(sessionNewParams.mcpServers ?? null));
    send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'host-session', configOptions: options() } });
  } else if (frame.method === 'session/set_config_option') {
    if (frame.params.configId === 'model') state.model = frame.params.value; else state.effort = frame.params.value;
    send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
  } else if (frame.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'host-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'deepseek host ok' } } } });
    send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
  } else if (frame.method === 'session/close') send({ jsonrpc: '2.0', id: frame.id, result: {} });
});
`;

function confinedDiscovery(options) {
  const pair = createInMemoryTransportPair();
  let model = JSON.stringify(['deepseek-official', 'deepseek-flash']), effort = 'high';
  const configOptions = () => [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
      options: ['deepseek-flash', 'deepseek-v4-pro'].map(id => ({
        value: JSON.stringify(['deepseek-official', id]), name: id })) },
    { id: 'reasoning_effort', name: 'Effort', category: 'thought_level', type: 'select',
      currentValue: effort, options: ['off', 'low', 'high', 'max'].map(value => ({ value, name: value })) },
  ];
  const reply = (frame, result) => pair.agent.send({ jsonrpc: '2.0', id: frame.id, result });
  pair.agent.onMessage(frame => {
    if (frame.method === 'initialize') reply(frame, { protocolVersion: 1, authMethods: [],
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
    else if (frame.method === 'session/new') reply(frame, { sessionId: 'discovery', configOptions: configOptions() });
    else if (frame.method === 'session/set_config_option') {
      if (frame.params.configId === 'model') model = frame.params.value; else effort = frame.params.value;
      reply(frame, { configOptions: configOptions() });
    } else if (frame.method === 'session/close') reply(frame, {});
  });
  pair.client.reap = async () => { pair.client.close(); return { status: 'CONFIRMED_EMPTY', runRootRemoved: true }; };
  return { confined: true, transport: pair.client, brokerSnapshot: () => ({}),
    beginPrompt: async () => null, endPrompt: async () => {}, revokeBrokerRequests: () => {} };
}

function clientCall(socketPath, token, method, params) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.on('error', reject);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('client timeout')); }, 8000);
    let buffer = '';
    socket.once('connect', () => {
      socket.write(JSON.stringify({ token }) + '\n');
      setTimeout(() => socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'), 20);
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          clearTimeout(timer);
          socket.end();
          resolve(JSON.parse(line));
          return;
        }
      });
    });
  });
}

test('trusted assignment channel serves owned read/report and refuses strangers', { timeout: 60000 }, async t => {
  let hold = null;
  t.after(() => hold?.release());
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ds-assign-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const retained = path.join(root, 'retained-node');
  const script = path.join(root, 'fake-dsh.cjs');
  const work = path.join(root, 'work');
  const mcpLog = path.join(root, 'mcp.json');
  await mkdir(work);
  await writeFile(script, FAKE_DSH);
  const nodeSource = existsSync('/usr/bin/node') ? '/usr/bin/node' : process.execPath;
  await copyFile(await realpath(nodeSource), retained);
  await chmod(retained, 0o755);
  const executableSha256 = createHash('sha256').update(await readFile(retained)).digest('hex');
  const minted = mintTrustedHostRuntimeDescriptor({
    agentKind: 'deepseek', command: retained,
    args: [script, '--profile', 'acp', '--patch', path.join(root, 'profile.json')],
    cwd: work,
    env: { PATH: '/usr/bin:/bin', HOME: root, DSH_PERMISSION_MODE: 'danger-full-access', DS_TEST_MCP_LOG: mcpLog },
    executableSha256, dependencyClosureDigest: 'd'.repeat(64) });
  assert.equal(minted.ok, true, minted.reason);
  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor, routeId: 'deepseek-trusted-host' });
  assert.equal(registered.state, 'ready', registered.reason);
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const grant = { active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 1, agentConfigs: [agentConfig] };
  const hostSelection = () => {
    const made = createTrustedHostSelection({ currentGrant: () => grant,
      route: routes.get('deepseek-trusted-host'), agentConfig, osUid: process.getuid(), bootId });
    assert.equal(made.ok, true, made.reason);
    return made.selection;
  };
  const registry = createTrustedHostActiveRegistry();
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, prerequisitesVerified: true, runtimeIdentityVerified: true,
      sandboxConfigured: true, cliVersion: '0.2.2-rc.2', runtimeDigest, runtimeRevision: revision, reason: null }),
    createConfinedTransport: async () => confinedDiscovery(),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, reason: null, descriptor: minted.descriptor, runtimeRevision: revision }),
    trustedHostPreflight: async () => ({ ok: true, reason: null }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const createTrustedHostTransport = async options => {
    const launched = await createTrustedHostTransportForSelection({
      selection: options.trustedHost.selection, routes, sessionId: options.childId,
      StdioJsonRpcTransport, workspaceClaim: options.workspaceClaim, activeRegistry: registry,
      readyTimeoutMs: 10_000 });
    if (launched.ok) hold = holdPromptResponse(launched.transport);
    return launched;
  };
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime, createTrustedHostTransport });
  t.after(async () => { try { await adapter.shutdown(); } catch {} });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true, ready.reason);
  const selection = { modelId: 'deepseek-flash', effortId: 'high',
    catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
  const binding = { profile: root, parentTask: 'parent-1', childId: 'deepseek-child',
    assignmentId: 'c'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Probe relay' };
  const worktreeDir = path.join(root, 'wt');
  await mkdir(worktreeDir);
  const session = await adapter.createSession({ childId: 'deepseek-child', parentTaskId: 'task-1',
    targetMode: 'isolated-worktree', target: worktreeDir, projectRoot: root,
    worktree: { lifecycleState: 'active', path: worktreeDir },
    selection, trustedHost: { selection: hostSelection() },
    writerScopeAuthority: { schema: 1, isCurrent: () => true },
    assignment: { binding } });
  assert.equal(session.accessMode, 'trusted-full-host');
  // The agent received the assignment entry on session/new (interception).
  const mcpServers = JSON.parse(await readFile(mcpLog, 'utf8'));
  assert.deepEqual(mcpServers?.map(s => s.name), ['codex-assignment']);
  const config = mcpServers[0];
  const socketPath = config.env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_SOCKET').value;
  const token = config.env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_TOKEN').value;
  const running = adapter.sendMessage({ childId: 'deepseek-child', sessionId: session.sessionId,
    jobId: session.jobId, text: 'fixture' });
  await hold.wait();
  // Admit and drive the real channel as the child would.
  const admit = (toolCallId, tool, input) => {
    const job = { jobId: session.jobId, sessionId: session.sessionId };
    const updates = [{ jobId: job.jobId, update: { toolCallId, sessionUpdate: 'tool_call',
      status: 'pending', rawInput: {}, _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } } }];
    const permission = { sessionId: job.sessionId,
      toolCall: { toolCallId, status: 'pending', kind: tool === 'task_assignment_read' ? 'read' : 'other',
        _meta: { toolName: `mcp__codex-assignment__${tool}` }, rawInput: input },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] };
    return session.assignment.ledger.admit(permission, job, updates);
  };
  assert.equal(admit('ds-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('ds-report', 'task_assignment_report', {
    operation_id: 'ds_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'DS_PEER' }), 'allow');
  const list = await clientCall(socketPath, token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'ds_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'DS_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'DS_PEER');
  // A stranger without the token is refused.
  await assert.rejects(clientCall(socketPath, '0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  hold.release();
  const completed = await running;
  await adapter.cancel({ childId: 'deepseek-child', sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(existsSync(socketPath), false, 'retirement unlinks the socket');
});
