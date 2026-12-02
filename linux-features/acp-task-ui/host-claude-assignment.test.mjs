// Provider-free coverage of the Claude Code trusted-full-host assignment
// channel: a host-owned token socket serves the exact progress-only tools
// to the child; a tokenless outsider is refused and release retires the
// channel. Uses the in-memory scripted peer through the adapter seam.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { createClaudeReadOnlyAdapter } from "./host-claude-adapter.mjs";
import { assignmentStartupFailureProbe, holdPromptResponse } from './host-assignment-startup.fixture.mjs';

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts");
const revision = "a".repeat(64);
const modelId = "opus[1m]";
const effortId = "high";
const offered = [{ id: modelId, label: "Opus 5", effortOptions: [{ id: effortId, label: "High" }] }];
const catalogRevision = createHash("sha256").update(JSON.stringify(offered)).digest("hex");
const selection = { modelId, effortId, runtimeRevision: revision, catalogRevision };
const hostAccess = Object.freeze({ readHost: true, writeHost: true, runHostCommands: true, useHostNetwork: true });

function configOptions(current) {
  return [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: current.mode,
      options: [{ value: "default", name: "Default" }, { value: "acceptEdits", name: "Accept edits" },
        { value: "bypassPermissions", name: "Bypass permissions" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: current.model,
      options: [{ value: modelId, name: "Opus 5" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: current.effort,
      options: [{ value: effortId, name: "High" }] },
  ];
}

function scriptedClaude() {
  const pair = createInMemoryTransportPair();
  const current = { mode: "default", model: modelId, effort: effortId };
  const record = { newSession: null };
  pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
  // discovery: the probe needs an initialize + session/new pair; the same
  // agent answers both.
  new ScriptedAgent(pair.agent, { handlers: {
    initialize(frame, peer) { peer.sendResult(frame.id, { protocolVersion: 1, authMethods: [],
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } }); },
    "session/new"(frame, peer) {
      record.newSession = structuredClone(frame.params);
      peer.sendResult(frame.id, { sessionId: "claude-host", configOptions: configOptions(current) });
    },
    "session/set_config_option"(frame, peer) {
      current[frame.params.configId] = frame.params.value;
      peer.sendResult(frame.id, { configOptions: configOptions(current) });
    },
    "session/prompt"(frame, peer) {
      peer.sendNotification("session/update", { sessionId: "claude-host",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "host reply" } } });
      peer.sendResult(frame.id, { stopReason: "end_turn" });
    },
    "session/close"(frame, peer) { peer.sendResult(frame.id, {}); },
  } });
  return { transport: pair.client, record, disconnect: () => pair.agent.close('fixture transport lost') };
}

async function claudeAdapter(createTrustedHostTransport) {
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    ownerHome: '/synthetic-owner',
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => ({ eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.318",
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => { throw new Error("the confined launcher must not be reached"); },
    createTrustedHostTransport,
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  return adapter;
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

for (const scenario of ['normal', 'core-failure', 'disconnect']) test(scenario === 'core-failure'
  ? 'Claude closes the assignment socket when core construction fails'
  : scenario === 'disconnect' ? 'Claude closes the assignment socket after transport loss'
    : 'trusted assignment channel serves owned read/report and refuses strangers', { timeout: 60000 }, async t => {
  const failCore = scenario === 'core-failure';
  const failure = failCore ? await assignmentStartupFailureProbe(t) : null;
  const project = await realpath(await mkdtemp(path.join(os.tmpdir(), 'claude-assign-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  const peer = scriptedClaude();
  const hold = failCore ? null : holdPromptResponse(peer.transport);
  t.after(() => hold?.release());
  failure?.inject(peer.transport);
  // The discovery probe above already consumed one session; the peer's
  // record holds the latest session/new params (the real one, below).
  const adapter = await claudeAdapter(async () => ({ ok: true, transport: peer.transport, hostAccess }));
  t.after(() => adapter.shutdown());
  const binding = { profile: project, parentTask: 'task', childId: 'claude-child',
    assignmentId: 'c'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Probe relay' };
  const options = { childId: 'claude-child', parentTaskId: 'task',
    targetMode: 'read-only', target: '/workspace', projectRoot: project, selection,
    trustedHost: { selection: {} }, assignment: { binding } };
  if (failure) {
    await assert.rejects(adapter.createSession(options), /CORE_SETUP_INJECTED_FAILURE/);
    failure.verify();
    return;
  }
  const session = await adapter.createSession(options);
  assert.equal(session.accessMode, 'trusted-full-host');
  // The agent received the assignment entry on session/new (interception).
  // ClaudeNotificationTransport may nest the params; the entry must be
  // present in the frame the agent saw.
  const mcpServers = peer.record.newSession?.mcpServers;
  assert.deepEqual(mcpServers?.map(s => s.name), ['codex-assignment']);
  const socketPath = mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_SOCKET').value;
  const token = mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_TOKEN').value;
  const running = adapter.sendMessage({ childId: 'claude-child', sessionId: session.sessionId,
    jobId: session.jobId, text: 'fixture' });
  await hold.wait();
  if (scenario === 'disconnect') {
    peer.disconnect();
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
  assert.equal(admit('claude-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('claude-report', 'task_assignment_report', {
    operation_id: 'claude_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'CLAUDE_PEER' }), 'allow');
  const list = await clientCall(socketPath, token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'claude_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'CLAUDE_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'CLAUDE_PEER');
  // A stranger without the token is refused.
  await assert.rejects(clientCall(socketPath, '0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  hold.release();
  const completed = await running;
  await adapter.cancel({ childId: 'claude-child', sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(existsSync(socketPath), false, 'retirement unlinks the socket');
});
