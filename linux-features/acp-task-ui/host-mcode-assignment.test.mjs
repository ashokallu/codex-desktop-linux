// Provider-free coverage of the MiniMax trusted-full-host assignment
// channel: a host-owned token socket serves the exact progress-only tools
// to the child; a tokenless outsider is refused and release retires the
// channel. Uses the real trusted launcher harness (no provider contact).
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { createMcodeAdapter } from './host-mcode-adapter.mjs';
import { createTrustedHostRoutes, createTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createMcodeTrustedHostDescriptor, mcodeInstallPaths } from './host-mcode-runtime.mjs';
import { startTrustedAssignmentMcpServer } from './host-assignment-launch.mjs';
import { holdPromptResponse } from './host-assignment-startup.fixture.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const { realpathSync } = await import('node:fs');
const PROJECT = realpathSync(path.resolve(featureDir, '../..'));
const revision = 'a'.repeat(64);
const MODEL = 'minimax/MiniMax-M3.1-Flash';
const WIRE_VALUE = 'm:minimax:MiniMax-M3.1-Flash:v:thinking';
const EFFORT = 'max';

function routeIdentity(home = '/owner') {
  const files = mcodeInstallPaths(home, '/system/node', '/system/mcode');
  const made = createMcodeTrustedHostDescriptor({ files, home, nodeSha256: 'c'.repeat(64), treeSha256: 'b'.repeat(64) });
  assert.equal(made.ok, true, made.reason);
  return made.descriptor;
}

function hostSelection() {
  const routes = createTrustedHostRoutes();
  routes.register('mcode', { routeId: 'mcode-trusted-host', accessModes: ['trusted-full-host'],
    runtimeDigest: routeIdentity().runtimeDigest, runtimeDescriptor: routeIdentity(), launchReady: true,
    launchReason: null });
  const created = createTrustedHostSelection({
    currentGrant: () => ({ active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 1,
      agentConfigs: [{ kind: 'mcode', modelId: MODEL, effortId: EFFORT }] }),
    route: routes.get('mcode-trusted-host'), agentConfig: { kind: 'mcode', modelId: MODEL, effortId: EFFORT },
    osUid: process.getuid(), bootId: 'boot-1' });
  assert.equal(created.ok, true, created.reason);
  return created.selection;
}

function mcodePeer(pair, log = {}) {
  const values = { model: WIRE_VALUE, thinkingEffort: EFFORT };
  const options = () => Object.entries(values).map(([id, value]) => ({ id, name: id, type: 'select',
    currentValue: value, options: [{ value, name: value }] }));
  new ScriptedAgent(pair.agent, { handlers: {
    initialize(frame, agent) { agent.sendResult(frame.id, { protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } }); },
    'session/new'(frame, agent) {
      log.sessionCwd = frame.params.cwd;
      log.mcpServers = frame.params.mcpServers ?? null;
      agent.sendResult(frame.id, { sessionId: 'mcode-host-fixture', configOptions: options() });
    },
    'session/resume'(frame, agent) {
      log.sessionCwd = frame.params.cwd;
      log.resumeMcpServers = frame.params.mcpServers ?? null;
      agent.sendResult(frame.id, { configOptions: options() });
    },
    'session/set_config_option'(frame, agent) {
      values[frame.params.configId] = frame.params.value;
      agent.sendResult(frame.id, { configOptions: options() });
    },
    'session/prompt'(frame, agent) {
      log.prompts = (log.prompts ?? 0) + 1;
      agent.sendNotification('session/update', { sessionId: 'mcode-host-fixture', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'host answer' } } });
      agent.sendResult(frame.id, { stopReason: 'end_turn' });
    },
    'session/cancel'(_frame, agent) { log.cancels = (log.cancels ?? 0) + 1; },
    'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
  } });
}

function hostLaunchResult(pair) {
  pair.client.onLocalWrite = () => {};
  pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY',
    trustedHost: { confirmed: true, scope: 'owned-process-group', completeHostScope: false } });
  return { ok: true, reason: null, transport: pair.client,
    hostAccess: { runHostCommands: true, readHost: true, writeHost: true, useHostNetwork: true } };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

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

test('trusted assignment channel serves owned read/report and refuses strangers', { timeout: 20000 }, async t => {
  let hold = null;
  t.after(() => hold?.release());
  const hostHome = await fs.mkdtemp(path.join(os.tmpdir(), 'mcode-assign-host-'));
  t.after(() => fs.rm(hostHome, { recursive: true, force: true }));
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcode-assign-state-'));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const descriptor = routeIdentity();
  const routes = createTrustedHostRoutes();
  routes.register('mcode', { routeId: 'mcode-trusted-host', accessModes: ['trusted-full-host'],
    runtimeDigest: descriptor.runtimeDigest, runtimeDescriptor: descriptor, launchReady: true, launchReason: null });
  const peerLog = {};
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, sandboxConfigured: true,
      cliVersion: '0.7.6', runtimeDigest: 'b'.repeat(64), runtimeRevision: revision }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
      mcodePeer(pair);
      return { transport: pair.client, confined: true, usageHome: '/host/mcode-usage-home',
        revokeBrokerRequests() {}, async beginPrompt(_jobId, beforeOpen) { await beforeOpen?.(); return {}; },
        endPrompt() {}, brokerSnapshot() { return {}; }, requestSpeed() { return null; } };
    },
    trustedHostRuntimeDescriptor: async () => ({ ok: true, reason: null, descriptor }),
    trustedHostPreflight: async () => ({ ok: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const trustedHost = { selection: hostSelection() };
  const createTrustedHostTransport = async () => {
    const pair = createInMemoryTransportPair();
    mcodePeer(pair, peerLog);
    const launched = hostLaunchResult(pair);
    hold = holdPromptResponse(launched.transport);
    return launched;
  };
  const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime, createTrustedHostTransport });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true, ready.reason);
  const selection = { modelId: MODEL, effortId: EFFORT,
    catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
  const binding = { profile: stateDir, parentTask: 'parent-1', childId: 'mcode-child',
    assignmentId: 'c'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Probe relay' };
  const session = await adapter.createSession({ childId: 'mcode-child', targetMode: 'read-only',
    target: '/workspace', projectRoot: PROJECT, selection,
    trustedHost, assignment: { binding } });
  // The agent received the assignment entry on session/new (interception).
  const mcpServers = peerLog.mcpServers;
  assert.deepEqual(mcpServers?.map(s => s.name), ['codex-assignment']);
  const config = mcpServers[0];
  assert.ok(config.env.some(e => e.name === 'ACP_ASSIGNMENT_MCP_TOKEN'));
  const socketPath = config.env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_SOCKET').value;
  const token = config.env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_TOKEN').value;
  const running = adapter.sendMessage({ childId: 'mcode-child', sessionId: session.sessionId,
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
  assert.equal(admit('m-code-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('m-code-report', 'task_assignment_report', {
    operation_id: 'mcode_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'MCODE_PEER' }), 'allow');
  const list = await clientCall(socketPath, token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(socketPath, token, 'tools/call',
    { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'mcode_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'MCODE_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'MCODE_PEER');
  // A stranger without the token is refused; a sibling token does not exist.
  await assert.rejects(clientCall(socketPath, '0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  hold.release();
  const completed = await running;
  await adapter.cancel({ childId: 'mcode-child', sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(await fs.stat(socketPath).then(() => true, () => false), false, 'retirement unlinks the socket');
});
