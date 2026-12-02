// Provider-free coverage of the Mistral Vibe trusted-full-host assignment
// channel: a host-owned token socket serves the exact progress-only tools
// to the child; a tokenless outsider is refused and release retires the
// channel. Uses the in-memory scripted peer through the trusted seam.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { createVibeAdapter } from './host-vibe-adapter.mjs';
import { holdPromptResponse } from './host-assignment-startup.fixture.mjs';
import { newRecorder, confinedRuntime, installFixture, grantFor, REQUESTS, ACCOUNT_BINDING, CREDENTIAL_SOURCE, CREDENTIAL_BINDING, IDENTITY } from './host-vibe-trusted.fixture.mjs';
import { createVibeTrustedRuntime } from './host-vibe-trusted.mjs';
import { VIBE_FIXTURE_EFFORTS } from './host-vibe-effort.fixture.mjs';
import { vibeCredentialAccountBinding } from './host-vibe-credential.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');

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
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-assign-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const layout = await installFixture(home);
  const recorder = newRecorder();
  const record = { newSession: null };
  let hold = null;
  t.after(() => hold?.release());
  function peer() {
    const pair = createInMemoryTransportPair();
    const sessionId = 'vibe-assign-session';
    let mode = 'ask', model = 'mistral-large-4', thinking = 'high';
    const config = () => [
      { id: 'mode', name: 'Mode', type: 'select', currentValue: mode,
        options: ['ask', 'accept-edits'].map(value => ({ value, name: value })) },
      { id: 'model', name: 'Model', type: 'select', currentValue: model,
        options: Object.keys(REQUESTS).map(value => ({ value, name: value })) },
      { id: 'thinking', name: 'Thinking', type: 'select', currentValue: thinking,
        options: REQUESTS[model].map(value => ({ value, name: value })) },
    ];
    const reply = (id, result) => pair.agent.send({ jsonrpc: '2.0', id, result });
    pair.agent.onMessage(frame => {
      if (frame.method === 'initialize') reply(frame.id, { protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
      else if (frame.method === 'session/new') {
        record.newSession = structuredClone(frame.params);
        reply(frame.id, { sessionId, configOptions: config() });
      } else if (frame.method === 'session/resume') reply(frame.id, { configOptions: config() });
      else if (frame.method === '_identity/read') reply(frame.id, structuredClone(IDENTITY));
      else if (frame.method === '_account/read') reply(frame.id, { status: 'ready', plan: { kind: 'api', name: 'synthetic-plan' } });
      else if (frame.method === 'session/set_config_option') {
        if (frame.params.configId === 'mode') mode = frame.params.value;
        if (frame.params.configId === 'model') model = frame.params.value;
        if (frame.params.configId === 'thinking') thinking = frame.params.value;
        reply(frame.id, { configOptions: config() });
      } else if (frame.method === 'session/prompt') {
        pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'vibe host ok' } } } });
        reply(frame.id, { stopReason: 'end_turn' });
      } else if (frame.method === 'session/close') reply(frame.id, {});
    });
    const client = pair.client;
    client.onLocalWrite = () => {};
    client.reap = async () => { client.close(); return { status: 'CONFIRMED_EMPTY', remainingMembers: 0 }; };
    return client;
  }
  const inspect = async () => ({ root: layout.tool, entry: layout.entry, interpreter: layout.interpreter,
    pythonRoot: layout.python, siteDirectories: [path.join(layout.tool, 'lib', 'site-packages')],
    version: '3.1.1', nativeArchitecture: 'linux-amd64' });
  const trustedRuntime = createVibeTrustedRuntime({ home, env: {}, coreDir, inspect,
    probeEffort: async () => VIBE_FIXTURE_EFFORTS,
    readCredential: async () => Object.freeze({ source: CREDENTIAL_SOURCE, credentialBindingDigest: CREDENTIAL_BINDING }),
    createTrustedHostTransport: async ({ trustedHost }) => {
      const granted = trustedHost?.selection?.snapshot?.();
      if (granted?.accessMode !== 'trusted-full-host') return { ok: false, reason: 'VIBE_TRUSTED_SELECTION_MISSING' };
      const transport = peer();
      hold = holdPromptResponse(transport);
      return { ok: true, transport, hostAccess: { runHostCommands: true, readHost: true, writeHost: true } };
    } });
  const confined = confinedRuntime({ recorder });
  const adapter = await createVibeAdapter({ featureDir, coreDir, runtime: confined.runtime, trustedRuntime });
  t.after(() => adapter.shutdown({ deadlineMs: 5_000 }));
  const project = path.join(home, 'project');
  await mkdir(project, { recursive: true });
  const descriptor = (await trustedRuntime.trustedHostRuntimeDescriptor({ fresh: true })).descriptor;
  const trustedHost = grantFor({ descriptor });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const selection = { modelId: 'mistral-large-4', effortId: 'high',
    catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
  const binding = { profile: home, parentTask: 'task', childId: 'vibe-child',
    assignmentId: 'c'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Probe relay' };
  const session = await adapter.createSession({ childId: 'vibe-child', parentTaskId: 'task',
    projectRoot: project, targetMode: 'read-only', target: '/workspace', selection,
    trustedHost, assignment: { binding } });
  assert.equal(session.accessMode, 'trusted-full-host');
  // The agent received the assignment entry on session/new (interception).
  assert.ok(record.newSession?.mcpServers?.map(s => s.name).includes('codex-assignment'));
  const mcpServers = record.newSession.mcpServers;
  const socketPath = mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_SOCKET').value;
  const token = mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_TOKEN').value;
  const running = adapter.sendMessage({ childId: 'vibe-child', sessionId: session.sessionId,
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
  assert.equal(admit('vibe-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('vibe-report', 'task_assignment_report', {
    operation_id: 'vibe_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'VIBE_PEER' }), 'allow');
  const list = await clientCall(socketPath, token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'vibe_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'VIBE_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'VIBE_PEER');
  // A stranger without the token is refused.
  await assert.rejects(clientCall(socketPath, '0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  hold.release();
  const completed = await running;
  await adapter.cancel({ childId: 'vibe-child', sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(existsSync(socketPath), false, 'retirement unlinks the socket');
});
