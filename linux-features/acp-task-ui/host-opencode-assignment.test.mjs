// Provider-free coverage of the OpenCode trusted-full-host assignment
// channel: a host-owned token socket serves the exact progress-only tools
// to the child; a tokenless outsider is refused and release retires the
// channel. Uses the in-memory scripted peer through the adapter seam.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, mkdir } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { createOpenCodeReadOnlyAdapter } from './host-opencode-adapter.mjs';
import { createTrustedHostSelection } from './host-trusted-host-access.mjs';
import { holdPromptResponse } from './host-assignment-startup.fixture.mjs';

const featureDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts');
const revision = 'a'.repeat(64), digest = 'b'.repeat(64), modelId = 'opencode-go/test-model';

function scriptedOpenCode() {
  const pair = createInMemoryTransportPair();
  const record = { newSession: null };
  pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
  new ScriptedAgent(pair.agent, { handlers: {
    initialize(frame, agent) { agent.sendResult(frame.id, { protocolVersion: 1, authMethods: [],
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } }); },
    'session/new'(frame, agent) {
      record.newSession = structuredClone(frame.params);
      agent.sendResult(frame.id, { sessionId: 'native-session', configOptions: [
        { id: 'mode', name: 'Mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }] },
        { id: 'model', name: 'Model', type: 'select', currentValue: modelId, options: [{ value: modelId, name: modelId }] },
        { id: 'effort', name: 'Effort', type: 'select', currentValue: 'max', options: [{ value: 'max', name: 'Max' }] }] });
    },
    'session/resume'(frame, agent) { agent.sendResult(frame.id, { configOptions: [
      { id: 'mode', name: 'Mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }] },
      { id: 'model', name: 'Model', type: 'select', currentValue: modelId, options: [{ value: modelId, name: modelId }] },
      { id: 'effort', name: 'Effort', type: 'select', currentValue: 'max', options: [{ value: 'max', name: 'Max' }] }] }); },
    'session/set_config_option'(frame, agent) { agent.sendResult(frame.id, { configOptions: [
      { id: 'mode', name: 'Mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }] },
      { id: 'model', name: 'Model', type: 'select', currentValue: modelId, options: [{ value: modelId, name: modelId }] },
      { id: 'effort', name: 'Effort', type: 'select', currentValue: 'max', options: [{ value: 'max', name: 'Max' }] }] }); },
    'session/prompt'(frame, agent) {
      agent.sendNotification('session/update', { sessionId: 'native-session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'opencode host ok' } } });
      agent.sendResult(frame.id, { stopReason: 'end_turn' });
    },
    'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
  } });
  return { transport: pair.client, record, disconnect: () => pair.agent.close('fixture transport lost') };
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

for (const scenario of ['normal', 'disconnect']) test(scenario === 'disconnect'
  ? 'OpenCode closes the assignment socket after transport loss'
  : 'trusted assignment channel serves owned read/report and refuses strangers', { timeout: 60000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opencode-assign-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'workspace');
  await mkdir(project);
  await mkdir(path.join(root, '.git'));
  const config = { kind: 'opencode', modelId, effortId: 'max' };
  const selected = createTrustedHostSelection({
    currentGrant: () => ({ active: true, taskId: 'task', turnId: 'turn', ownerEpoch: 1, agentConfigs: [config] }),
    route: { routeId: 'opencode-trusted-host', kind: 'opencode', accessModes: ['trusted-full-host'],
      launchReady: true, runtimeDigest: digest }, agentConfig: config, osUid: process.getuid(), bootId: 'boot',
  });
  assert.equal(selected.ok, true);
  const hostPeer = scriptedOpenCode();
  const hold = holdPromptResponse(hostPeer.transport);
  t.after(() => hold.release());
  const adapter = await createOpenCodeReadOnlyAdapter({ featureDir, modelId,
    connectAuthority: 'opencode.ai:443', runtimeRevision: revision,
    verifyRuntime: async () => ({ eligible: true, adapterVersion: '2.2.5', cliVersion: '2.2.5',
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision }),
    probeModelOptions: async () => ({ runtimeRevision: revision, modelOptions: [{ id: modelId, label: modelId,
      effortOptions: [{ id: 'max', label: 'Max' }] }], modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    resolveReadOnlyTarget: async () => '/workspace',
    createConfinedInstance: async () => { throw Error('unexpected sandbox'); },
    createConfinedWriter: async () => { throw Error('unexpected sandbox'); },
    drainRetainedInstances: async () => ({ confirmedEmpty: true }),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: { runtimeDigest: digest } }),
    createTrustedHostTransport: async ({ workspaceClaim, assertTargetCurrent }) => {
      assertTargetCurrent();
      return { ok: true, transport: hostPeer.transport,
        hostAccess: { readHost: true, writeHost: true, runHostCommands: true, useHostNetwork: true } };
    },
  });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const selection = { modelId, effortId: 'max', catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
  const binding = { profile: root, parentTask: 'task', childId: 'opencode-child',
    assignmentId: 'c'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Probe relay' };
  const session = await adapter.createSession({ childId: 'opencode-child', parentTaskId: 'task',
    targetMode: 'isolated-worktree', target: root, worktree: { lifecycleState: 'active', path: root },
    projectRoot: project, selection, trustedHost: { selection: selected.selection },
    writerScopeAuthority: { schema: 1, isCurrent: () => true }, assignment: { binding } });
  assert.ok(session.assignment, 'assignment channel attached');
  // The agent received the assignment entry on session/new (interception).
  const mcpServers = hostPeer.record.newSession?.mcpServers;
  assert.deepEqual(mcpServers?.map(s => s.name), ['codex-assignment']);
  const socketPath = mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_SOCKET').value;
  const token = mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_TOKEN').value;
  const running = adapter.sendMessage({ childId: 'opencode-child', sessionId: session.sessionId,
    jobId: session.jobId, text: 'fixture' });
  await hold.wait();
  if (scenario === 'disconnect') {
    hostPeer.disconnect();
    await running.catch(() => null);
    assert.equal(existsSync(socketPath), false, 'transport loss closes the assignment socket');
    return;
  }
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
  assert.equal(admit('oc-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('oc-report', 'task_assignment_report', {
    operation_id: 'oc_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'OC_PEER' }), 'allow');
  const list = await clientCall(socketPath, token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'oc_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'OC_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'OC_PEER');
  // A stranger without the token is refused.
  await assert.rejects(clientCall(socketPath, '0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  hold.release();
  const completed = await running;
  await adapter.cancel({ childId: 'opencode-child', sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(existsSync(socketPath), false, 'retirement unlinks the socket');
});
