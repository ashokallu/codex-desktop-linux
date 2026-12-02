// Provider-free coverage of the Codex trusted-full-host assignment channel:
// a host-owned token socket serves the exact progress-only tools to the
// child; a tokenless outsider is refused and release retires the channel.
// Uses the in-memory scripted peer through the adapter seam.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { createCodexReadOnlyAdapter } from "./host-codex-adapter.mjs";
import { assignmentStartupFailureProbe, holdPromptResponse } from './host-assignment-startup.fixture.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, "../../scripts/acp");
const revision = "a".repeat(64);
const offered = [{ id: "gpt-6-luna", label: "Luna", effortOptions: [{ id: "low", label: "Low" }] }];

const configOptions = (mode = 'agent-full-access') => [
  { id: 'mode', name: 'Mode', type: 'select', currentValue: mode,
    options: ['agent-full-access', 'read-only'].map(value => ({ value, name: value })) },
  { id: 'model', name: 'Model', category: 'model', type: 'select',
    currentValue: 'gpt-6-luna', options: [{ value: 'gpt-6-luna', name: 'Luna' }] },
  { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select',
    currentValue: 'low', options: [{ value: 'low', name: 'Low' }] },
];

function scriptedCodex(mode = 'agent-full-access') {
  const pair = createInMemoryTransportPair();
  const record = { newSession: null };
  pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true });
  const wire = { send: frame => pair.agent.send(frame), close: reason => pair.agent.close(reason),
    onMessage: handler => pair.agent.onMessage(frame => handler(frame)) };
  new ScriptedAgent(wire, { handlers: {
    initialize(frame, helpers) { helpers.sendResult(frame.id, { protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }); },
    'session/new'(frame, helpers) {
      record.newSession = structuredClone(frame.params);
      helpers.sendResult(frame.id, { sessionId: 'codex-session', configOptions: configOptions(mode) });
    },
    'session/resume'(frame, helpers) { helpers.sendResult(frame.id, { configOptions: configOptions(mode) }); },
    'session/set_config_option'(frame, helpers) { helpers.sendResult(frame.id, { configOptions: configOptions(mode) }); },
    'session/prompt'(frame, helpers) {
      helpers.sendNotification('session/update', { sessionId: 'codex-session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'codex host ok' } } });
      helpers.sendResult(frame.id, { stopReason: 'end_turn' });
    },
    'session/close'(frame, helpers) { helpers.sendResult(frame.id, {}); },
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

for (const failCore of [false, true]) test(failCore
  ? 'Codex closes the assignment socket when core construction fails'
  : 'trusted assignment channel serves owned read/report and refuses strangers', { timeout: 60000 }, async t => {
  const failure = failCore ? await assignmentStartupFailureProbe(t) : null;
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'codex-assign-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'codex-assign-project-')));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const confined = scriptedCodex('read-only');
  const hostPeer = scriptedCodex('agent-full-access');
  const hold = failCore ? null : holdPromptResponse(hostPeer.transport);
  t.after(() => hold?.release());
  failure?.inject(hostPeer.transport);
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { roleId: 'codex-readonly-contributor', runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace', shutdownRuntime: async () => ({ confirmedEmpty: true }),
    ownerHome: root,
    createConfinedTransport: async () => ({ confined: true, transport: confined.transport }),
    createTrustedHostTransport: async () => ({ confined: false,
      hostAccess: { runHostCommands: true, readHost: true, writeHost: true },
      transport: hostPeer.transport }),
  });
  t.after(() => adapter.shutdown());
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const selection = { modelId: 'gpt-6-luna', effortId: 'low', runtimeRevision: revision,
    catalogRevision: ready.catalogRevision };
  const binding = { profile: root, parentTask: 'task', childId: 'codex-child',
    assignmentId: 'c'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Probe relay' };
  const options = { childId: 'codex-child', parentTaskId: 'task',
    projectRoot, targetMode: 'read-only', target: '/workspace', selection,
    trustedHost: { selection: {} }, assignment: { binding } };
  if (failure) {
    await assert.rejects(adapter.createSession(options), /CORE_SETUP_INJECTED_FAILURE/);
    failure.verify();
    return;
  }
  const session = await adapter.createSession(options);
  assert.equal(session.accessMode, 'trusted-full-host');
  // The agent received the assignment entry on session/new (interception).
  const mcpServers = hostPeer.record.newSession?.mcpServers;
  assert.deepEqual(mcpServers?.map(s => s.name), ['codex-assignment']);
  const socketPath = mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_SOCKET').value;
  const token = mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_TOKEN').value;
  const running = adapter.sendMessage({ childId: 'codex-child', sessionId: session.sessionId,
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
  assert.equal(admit('codex-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('codex-report', 'task_assignment_report', {
    operation_id: 'codex_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'CODEX_PEER' }), 'allow');
  const list = await clientCall(socketPath, token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'codex_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'CODEX_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'CODEX_PEER');
  // A stranger without the token is refused.
  await assert.rejects(clientCall(socketPath, '0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  hold.release();
  const completed = await running;
  const afterTurn = await clientCall(socketPath, token, 'tools/call', {
    name: 'task_assignment_read', arguments: {},
  });
  assert.equal(JSON.parse(afterTurn.result.content[0].text).code, 'mcp_peer_unverified');
  const followUp = adapter.sendMessage({ childId: 'codex-child', sessionId: session.sessionId,
    jobId: completed.nextJobId, text: 'follow-up fixture' });
  await hold.wait();
  const duringFollowUp = await clientCall(socketPath, token, 'tools/call', {
    name: 'task_assignment_read', arguments: {},
  });
  assert.equal(JSON.parse(duringFollowUp.result.content[0].text).reportRevision, 1);
  hold.release();
  const followUpDone = await followUp;
  const afterFollowUp = await clientCall(socketPath, token, 'tools/call', {
    name: 'task_assignment_read', arguments: {},
  });
  assert.equal(JSON.parse(afterFollowUp.result.content[0].text).code, 'mcp_peer_unverified');
  await adapter.cancel({ childId: 'codex-child', sessionId: session.sessionId, jobId: followUpDone.nextJobId });
  assert.equal(existsSync(socketPath), false, 'retirement unlinks the socket');
});

test('a closed Codex transport retires its assignment socket without an explicit cancel', { timeout: 60000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'codex-close-assignment-')));
  const projectRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'codex-close-project-')));
  const confined = scriptedCodex('read-only'), hostPeer = scriptedCodex('agent-full-access');
  const hold = holdPromptResponse(hostPeer.transport);
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { roleId: 'codex-readonly-contributor', runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace', shutdownRuntime: async () => ({ confirmedEmpty: true }),
    ownerHome: root,
    createConfinedTransport: async () => ({ confined: true, transport: confined.transport }),
    createTrustedHostTransport: async () => ({ confined: false,
      hostAccess: { runHostCommands: true, readHost: true, writeHost: true }, transport: hostPeer.transport }),
  });
  t.after(async () => {
    hold.release();
    await adapter.shutdown();
    await rm(root, { recursive: true, force: true });
    await rm(projectRoot, { recursive: true, force: true });
  });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const binding = { profile: root, parentTask: 'task', childId: 'closed-child',
    assignmentId: 'd'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Close fixture' };
  const session = await adapter.createSession({ childId: 'closed-child', parentTaskId: 'task',
    projectRoot, targetMode: 'read-only', target: '/workspace', trustedHost: { selection: {} },
    selection: { modelId: 'gpt-6-luna', effortId: 'low', runtimeRevision: revision, catalogRevision: ready.catalogRevision },
    assignment: { binding } });
  const socketPath = hostPeer.record.newSession.mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_SOCKET').value;
  assert.equal(existsSync(socketPath), true);
  const running = adapter.sendMessage({ childId: 'closed-child', sessionId: session.sessionId, jobId: session.jobId, text: 'fixture' })
    .catch(() => null);
  await hold.wait();
  hostPeer.disconnect();
  await running;
  assert.equal(existsSync(socketPath), false, 'transport failure closes the exact assignment channel');
});
