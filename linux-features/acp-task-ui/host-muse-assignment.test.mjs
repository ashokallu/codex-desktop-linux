// Provider-free coverage of the Muse trusted-full-host assignment channel:
// the agent receives the assignment MCP entry on session/new, the host
// token socket serves owned read/report, a tokenless outsider is refused,
// and release retires the channel. This test requires an installed
// @muse-code/sdk (resolveSystemMuseSdk); without it the test skips explicitly
// and claims no assignment-channel coverage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createMuseReadOnlyAdapter } from './host-muse-adapter.mjs';
import { MUSE_ROLE_ID, resolveSystemMuseNode, resolveSystemMuseSdk } from './host-muse-runtime.mjs';
import { createTrustedHostActiveRegistry, createTrustedHostRoutes, createTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createTrustedHostTransportForSelection, mintTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';
import { attachTrustedHostMcp } from './host-trusted-host-mcp.mjs';
import { holdPromptResponse } from './host-assignment-startup.fixture.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const featureDir = path.join(repo, 'scripts');
const modelId = 'muse-wonder-full-1.0', effortId = 'max', revision = 'a'.repeat(64);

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

test('trusted assignment channel serves owned read/report and refuses strangers', { timeout: 120000 }, async t => {
  let sdk;
  try {
    sdk = await resolveSystemMuseSdk(os.homedir(), await resolveSystemMuseNode());
  } catch (error) {
    // Skip only a positively missing SDK, without claiming coverage.
    if (/^System Muse SDK was not found/u.test(error?.message ?? '')) {
      t.skip('Muse SDK not installed; trusted-full-host assignment not exercised');
      return;
    }
    throw error;
  }
  // This small fixture includes owner-MCP Unix sockets, which need a short
  // private path even when the caller's disk-backed TMPDIR is long.
  const root = await realpath(await mkdtemp('/tmp/muse-assign-'));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = root;
  let adapter;
  let hold = null;
  t.after(() => hold?.release());
  t.after(async () => {
    try { if (adapter) await adapter.shutdown(); }
    finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      await rm(root, { recursive: true, force: true });
    }
  });
  const project = path.join(root, 'project');
  await mkdir(project);
  await writeFile(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: {
    fixture: { type: 'http', url: 'https://fixture.invalid/mcp' },
  } }));
  const fakeMuse = path.join(repo, 'scripts/acp/test-fixtures/fake-muse-serve.mjs');
  await chmod(fakeMuse, 0o755);
  const node = await realpath(process.execPath);
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'muse', command: node,
    args: [path.join(repo, 'scripts/acp/muse-acp-agent.mjs')], cwd: root, cwdMode: 'workspace',
    env: { HOME: root, PATH: `${path.dirname(node)}:/usr/bin:/bin`, LANG: 'C.UTF-8',
      MUSE_ACP_TRUSTED_HOST: '1', MUSE_ACP_DURABLE_SESSION_HOME: '1',
      MUSE_ACP_TRUSTED_MCP_NODE: node,
      MUSE_ACP_TRUSTED_MCP_CLIENT: path.join(repo, 'linux-features/acp-task-ui/host-owner-mcp-client.mjs'),
      MUSE_ACP_ASSIGNMENT_CLIENT: path.join(repo, 'linux-features/acp-task-ui/host-assignment-mcp-client.mjs'),
      MUSE_ACP_MUSE_BIN: fakeMuse, MUSE_ACP_SDK_ENTRY: path.join(sdk, 'dist/src/index.js') },
    executableSha256: createHash('sha256').update(await readFile(node)).digest('hex'),
    dependencyClosureDigest: 'b'.repeat(64) });
  assert.equal(minted.ok, true);
  const routes = createTrustedHostRoutes(), activeRegistry = createTrustedHostActiveRegistry();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
  assert.equal(registered.ok, true);
  const agentConfig = { kind: 'muse', modelId, effortId };
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  let grant = { active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 1, agentConfigs: [agentConfig] };
  const createSelection = () => createTrustedHostSelection({ currentGrant: () => grant,
    route: registered.route, agentConfig, osUid: process.getuid(), bootId }).selection;
  const proof = { eligible: true, providerId: 'meta', roleId: MUSE_ROLE_ID,
    adapterVersion: '1.4.15', cliVersion: '1.4.15', runtimeIdentityVerified: true,
    confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision };
  adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: revision,
    verifyRuntime: async () => proof,
    probeModelOptions: async () => ({ providerId: 'meta', modelOptions: [{ id: modelId, label: modelId,
      effortOptions: [{ id: effortId, label: effortId }] }], acpCatalogSnapshotVerified: true,
      cleanupComplete: true, providerEgress: { connectAuthority: 'api.meta.ai:443', evidence: [], closed: true, socketRemoved: true },
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() }, runtimeRevision: revision }),
    createConfinedInstance: async () => { throw Error('unexpected sandbox fallback'); },
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: minted.descriptor }),
    createTrustedHostTransport: async options => {
      const launched = await createTrustedHostTransportForSelection({ selection: options.trustedHost.selection, routes,
        sessionId: options.childId, StdioJsonRpcTransport, workspaceClaim: options.workspaceClaim,
        activeRegistry, assertSelectionCurrent: options.assertTargetCurrent });
      if (!launched.ok) return launched;
      try {
        const transport = await attachTrustedHostMcp(launched.transport, {
          featureDir: path.join(repo, 'linux-features/acp-task-ui'),
          coreDir: path.join(repo, 'scripts/acp'),
          projectRoot: options.projectRoot, workspaceClaim: options.workspaceClaim, childId: options.childId,
          route: 'muse', assertTargetCurrent: options.assertTargetCurrent,
          env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
        });
        hold = holdPromptResponse(transport);
        return { ...launched, transport };
      } catch (error) {
        try { launched.transport.close(); } catch {}
        await launched.transport.reap();
        throw error;
      }
    } });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const selection = { modelId, effortId, catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
  const binding = { profile: root, parentTask: 'task-1', childId: 'muse-assign-child',
    assignmentId: 'c'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Probe relay' };
  const session = await adapter.createSession({ childId: 'muse-assign-child', targetMode: 'read-only',
    target: '/workspace', projectRoot: project, selection, trustedHost: { selection: createSelection() },
    assignment: { binding } });
  assert.equal(session.accessMode, 'trusted-full-host');
  // The agent received the assignment MCP entry on session/new (the real
  // agent recorded the server names it was created with).
  const stateFile = path.join(root, '.local/share/muse/sessions', `${session.sessionId}.json`);
  const serverNames = JSON.parse(await readFile(stateFile, 'utf8')).mcpServerNames;
  assert.ok(serverNames.includes('codex-assignment'), serverNames.join(','));
  const socketPath = session.assignment.socketPath;
  const token = session.assignment.token;
  const running = adapter.sendMessage({ childId: 'muse-assign-child', sessionId: session.sessionId,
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
  assert.equal(admit('muse-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('muse-report', 'task_assignment_report', {
    operation_id: 'muse_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'MUSE_PEER' }), 'allow');
  const list = await clientCall(socketPath, token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'muse_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'MUSE_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'MUSE_PEER');
  // A stranger without the token is refused.
  await assert.rejects(clientCall(socketPath, '0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  hold.release();
  const completed = await running;
  await adapter.cancel({ childId: 'muse-assign-child', sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(existsSync(socketPath), false, 'retirement unlinks the socket');
  grant = { ...grant, active: false };
});
