// Provider-free coverage of the Antigravity trusted-full-host assignment
// channel: a host-owned token socket serves the exact progress-only tools
// to the child; a tokenless outsider is refused and release retires the
// channel. Uses the real trusted launcher with a scripted ACP stand-in.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAgyReadOnlyAdapter, probeAgyHostModelOptions } from './host-agy-adapter.mjs';
import { AGY_ROLE_ID } from './host-agy-runtime.mjs';
import { attestIsolatedWorkspaceClaim, createTrustedHostActiveRegistry, createTrustedHostRoutes,
  createTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createTrustedHostTransportForSelection, mintTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';
import { createTrustedHostScopeManager } from './host-trusted-host-scopes.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { assignmentStartupFailureProbe, holdPromptResponse } from './host-assignment-startup.fixture.mjs';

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
  ? 'Antigravity closes the assignment socket when core construction fails'
  : 'trusted assignment channel serves owned read/report and refuses strangers', { timeout: 90000 }, async t => {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') return t.skip('Linux host launcher required');
  const failure = failCore ? await assignmentStartupFailureProbe(t) : null;
  let hold = null;
  t.after(() => hold?.release());
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agy-assign-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = path.join(root, 'retained-node');
  await copyFile(process.execPath, command); await chmod(command, 0o755);
  const project = path.join(root, 'project');
  const copy = path.join(project, 'tmp/worktrees/copy');
  await mkdir(copy, { recursive: true });
  const sentinel = path.join(root, 'sentinel.json');
  const mcpLog = path.join(root, 'mcp.json');
  const script = String.raw`
    const fs = require('node:fs');
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin });
    const send = value => process.stdout.write(JSON.stringify(value) + '\n');
    const state = { mode: 'default', model: 'gemini-4-argon', thinking_level: 'high' };
    const options = () => [
      { id: 'mode', name: 'Mode', type: 'select', category: 'mode', currentValue: state.mode,
        options: [{ value: 'default', name: 'Default' }] },
      { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: state.model,
        options: [{ value: 'gemini-4-argon', name: 'Argon' }] },
      { id: 'thinking_level', name: 'Thinking', type: 'select', category: 'thought_level', currentValue: state.thinking_level,
        options: [{ value: 'high', name: 'High' }] },
    ];
    let session;
    rl.on('line', line => {
      const frame = JSON.parse(line);
      if (frame.method === 'initialize') send({ jsonrpc: '2.0', id: frame.id, result: {
        protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
        authMethods: [{ id: 'oauth-personal', type: 'agent', name: 'Personal OAuth' }] } });
      else if (frame.method === 'authenticate') send({ jsonrpc: '2.0', id: frame.id, result: {} });
      else if (frame.method === 'session/new') {
        session = frame.params;
        fs.writeFileSync(process.env.AGY_FIXTURE_MCP, JSON.stringify(session.mcpServers ?? null));
        send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'agy-fixture', configOptions: options() } });
      } else if (frame.method === 'session/resume') {
        session = frame.params;
        send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
      } else if (frame.method === 'session/set_config_option') {
        state[frame.params.configId] = frame.params.value;
        send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
      } else if (frame.method === 'session/prompt') {
        fs.writeFileSync(process.env.AGY_FIXTURE_SENTINEL, JSON.stringify({ cwd: session.cwd, uid: process.getuid(), state }));
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-fixture',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy host ok' } } } });
        send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
      } else if (frame.method === 'session/close') send({ jsonrpc: '2.0', id: frame.id, result: {} });
    });
    process.stdin.on('end', () => process.exit(0));
  `;
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'agy', command, args: ['-e', script], cwd: root,
    env: { PATH: '/usr/bin:/bin', AGY_FIXTURE_SENTINEL: sentinel, AGY_FIXTURE_MCP: mcpLog },
    executableSha256: createHash('sha256').update(await readFile(command)).digest('hex'),
    dependencyClosureDigest: 'a'.repeat(64) });
  assert.equal(minted.ok, true, minted.reason);
  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
  assert.equal(registered.ok, true, registered.reason);
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const config = { kind: 'agy', modelId: 'gemini-4-argon', effortId: 'high' };
  const select = turnId => {
    const selected = createTrustedHostSelection({ currentGrant: () => ({ active: true, taskId: 'task', turnId,
      ownerEpoch: 1, agentConfigs: [config] }), route: registered.route, agentConfig: config,
      osUid: process.getuid(), bootId });
    assert.equal(selected.ok, true, selected.reason); return selected.selection;
  };
  const registry = createTrustedHostActiveRegistry();
  const scopeManager = await createTrustedHostScopeManager({ rootDir: path.join(root, 'state') });
  const start = (sessionId, workspaceClaim, assertTargetCurrent = () => {}, useScope = false) => createTrustedHostTransportForSelection({
    selection: select('turn-' + sessionId), routes, sessionId, StdioJsonRpcTransport,
    activeRegistry: registry, workspaceClaim, assertSelectionCurrent: assertTargetCurrent, readyTimeoutMs: 10_000,
    scopeManager: useScope ? scopeManager : null });
  const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
    runtimeRevision: 'b'.repeat(64), serverVersion: 'fixture' };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: fileURLToPath(new URL('.', import.meta.url)),
    coreDir: fileURLToPath(new URL('../../scripts/acp/', import.meta.url)), verifyRuntime: async () => proof,
    createLeasedTransport: async () => assert.fail('Catalog discovery must not launch a lease'),
    discoverCatalog: () => probeAgyHostModelOptions(async () => ({
      stdout: 'gemini-4-argon-high  Gemini 4 Argon (High)\n',
      runtimeRevision: proof.runtimeRevision,
    })),
    createTrustedHostTransport: async ({ childId, workspaceClaim, worktree, projectRoot, assertTargetCurrent }) => {
      const attested = attestIsolatedWorkspaceClaim({ claim: workspaceClaim, sourceRoot: projectRoot, worktree, assertTargetCurrent });
      assert.equal(attested.ok, true, attested.reason);
      const launched = await start(childId, attested.claim, assertTargetCurrent, true);
      if (failure && launched.ok) failure.inject(launched.transport);
      else if (launched.ok) hold = holdPromptResponse(launched.transport);
      return launched;
    }, shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: proof.runtimeRevision } });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const worktree = { path: copy, sourcePath: project, lifecycleState: 'active', creatorChildId: 'copy' };
  const binding = { profile: root, parentTask: 'task', childId: 'agy-assign-child',
    assignmentId: 'c'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Probe relay' };
  const options = { childId: 'agy-assign-child', parentTaskId: 'task', projectRoot: project,
    targetMode: 'isolated-worktree', target: copy, worktree, trustedHost: { selection: {} },
    writerScopeAuthority: { schema: 1, isCurrent: () => true },
    assignment: { binding },
    selection: { modelId: config.modelId, effortId: config.effortId,
      catalogRevision: ready.catalogRevision, runtimeRevision: proof.runtimeRevision } };
  if (failure) {
    await assert.rejects(adapter.createSession(options), /CORE_SETUP_INJECTED_FAILURE/);
    failure.verify();
    return;
  }
  const session = await adapter.createSession(options);
  assert.equal(session.accessMode, 'trusted-full-host');
  // The agent received the assignment entry on session/new (interception).
  const mcpServers = JSON.parse(await readFile(mcpLog, 'utf8'));
  assert.deepEqual(mcpServers?.map(s => s.name), ['codex-assignment']);
  const socketPath = mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_SOCKET').value;
  const token = mcpServers[0].env.find(e => e.name === 'ACP_ASSIGNMENT_MCP_TOKEN').value;
  const running = adapter.sendMessage({ childId: 'agy-assign-child', sessionId: session.sessionId,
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
  assert.equal(admit('agy-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('agy-report', 'task_assignment_report', {
    operation_id: 'agy_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'AGY_PEER' }), 'allow');
  const list = await clientCall(socketPath, token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'agy_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'AGY_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'AGY_PEER');
  // A stranger without the token is refused.
  await assert.rejects(clientCall(socketPath, '0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  hold.release();
  const completed = await running;
  await adapter.cancel({ childId: 'agy-assign-child', sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(existsSync(socketPath), false, 'retirement unlinks the socket');
});
