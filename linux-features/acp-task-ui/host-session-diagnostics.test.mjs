import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store.mjs';
import { inspectProjectToolDependencies, startProjectTools } from '../../scripts/acp/project-tools.mjs';
import { inspectProjectClient } from '../../scripts/acp/project-tools-provision.mjs';

const modelOptions = [{ id: 'fixture-model', label: 'Fixture', effortOptions: [{ id: 'low', label: 'Low' }] }];
const config = { kind: 'codex-acp', modelId: 'fixture-model', effortId: 'low',
  catalogRevision: createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex'),
  runtimeRevision: 'a'.repeat(64) };
const origin = { conversationId: 'fixture-task', sourceThreadId: 'fixture-task', sourceTurnId: 'fixture-turn',
  sourceHostId: 'local', sourceCallId: 'fixture-call' };

async function clientFor(tools, deps) {
  const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');
  const socket = net.createConnection(tools.socketPath); let buffer = '';
  socket.setEncoding('utf8');
  const wire = { start: () => new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('connect', () => { socket.write(JSON.stringify({ token: tools.token }) + '\n'); resolve(); });
  }), send: async frame => socket.write(JSON.stringify(frame) + '\n'), close: async () => socket.destroy() };
  socket.on('data', chunk => {
    buffer += chunk;
    for (;;) { const end = buffer.indexOf('\n'); if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); wire.onmessage?.(JSON.parse(line)); }
  });
  socket.on('error', error => wire.onerror?.(error)); socket.once('close', () => wire.onclose?.());
  const client = new Client({ name: 'session-diagnostics-fixture', version: '1' });
  await client.connect(wire); return client;
}

async function fixture(t, { diagnostics = ['host-resource-summary'], sources = {}, kind = 'codex-acp' } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-diagnostics-'));
  const workspace = path.join(root, 'workspace'); await mkdir(workspace);
  const selectedConfig = { ...config, kind };
  const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
  const host = createAcpChildTaskHost({ rootDir: path.join(root, 'state'), storeFactory: createChildTaskStore,
    hostDiagnosticsSources: sources });
  let tools, client, endPrompt, announcePrompt, capability, beforePrompt, childId;
  const promptStarted = new Promise(resolve => { announcePrompt = resolve; });
  host.registerAgentAdapter({ kind, label: 'Fixture',
    admission: { admittedBy: 'test', roleId: 'test-readonly', evidence: 'synthetic' },
    readOnlyRole: { admittedBy: 'test', roleId: 'test-readonly', evidence: 'synthetic' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, catalogRevision: config.catalogRevision, modelOptions,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async ({ diagnostics: endpoint, childId: id }) => {
      assert.ok(endpoint, 'the host must supply its session-bound diagnostics capability');
      childId = id; capability = endpoint; beforePrompt = await endpoint.request({ operation: 'host-resource-summary' });
      tools = await startProjectTools({ workspace, dependencies: deps, diagnostics: endpoint });
      return { sessionId: 'fixture-session', jobId: 'fixture-job', connectionId: 'fixture-connection',
        provider: 'fixture', model: selectedConfig.modelId };
    },
    sendMessage: async () => {
      const promptDone = new Promise(resolve => { endPrompt = resolve; });
      tools.activate('fixture-session'); announcePrompt();
      await promptDone; await tools.revoke();
      return { messages: [{ messageId: 'reply', actor: 'agent', text: 'done' }], turnComplete: true,
        sessionClosed: false, cleanupComplete: false, nextJobId: 'fixture-next' };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, jobId: 'fixture-job', descendants: [] }),
    shutdown: async () => { await tools?.close(); return { confirmedEmpty: true }; },
  });
  const selection = { conversationId: origin.conversationId, agentKinds: [kind], agentConfigs: [selectedConfig],
    projectRoot: workspace, diagnostics };
  async function select(turnId = origin.sourceTurnId) {
    const prepared = await host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId: origin.conversationId,
      turnId, intentId: prepared.json.intentId }); assert.equal(committed.ok, true, committed.error);
  }
  await select();
  const sent = host.codexSend({ ...origin, agentKind: kind, message: 'Inspect fixture' });
  t.after(async () => {
    endPrompt?.(); await sent; await client?.close(); await tools?.close();
    await host.shutdown({ deadlineMs: 1000 }); await rm(root, { recursive: true, force: true });
  });
  await Promise.race([promptStarted, sent.then(result => { throw Error(result.error ?? 'prompt ended before fixture started'); })]);
  client = await clientFor(tools, deps);
  return { host, tools, client, capability, beforePrompt, selection, select, endPrompt: () => endPrompt(),
    waitNextPrompt: () => new Promise(resolve => { announcePrompt = resolve; }), sent, deps, childId };
}

const call = (client, operation) => client.callTool({ name: 'host_diagnostics', arguments: { operation } });

for (const kind of ['deepseek', 'pi']) {
  test(`${kind} can request every selected diagnostics category`, { timeout: 15_000 }, async t => {
    const operations = ['host-resource-summary', 'process-inventory', 'lifecycle-timing', 'diagnostic-events', 'network-health'];
    const fx = await fixture(t, { kind, diagnostics: operations });
    for (const operation of operations) {
      const result = await call(fx.client, operation);
      assert.equal(result.isError, undefined, operation);
      assert.equal(payload(result).ok, true, operation);
      if (['host-resource-summary', 'process-inventory', 'network-health'].includes(operation))
        assert.notEqual(payload(result).data, null, operation);
    }
  });
}
const payload = reply => JSON.parse(reply.content[0].text);

test('session diagnostics explain invalid filters instead of reporting a collection failure', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, { diagnostics: ['host-resource-summary', 'lifecycle-timing'] });
  const unknown = await fx.client.callTool({ name: 'host_diagnostics',
    arguments: { operation: 'host-resource-summary', filters: { limit: 5 } } });
  assert.equal(unknown.isError, true);
  assert.equal(payload(unknown).reason, 'unknown-filter');
  const malformed = await fx.client.callTool({ name: 'host_diagnostics',
    arguments: { operation: 'lifecycle-timing', filters: { key: '../invalid' } } });
  assert.equal(malformed.isError, true);
  assert.equal(payload(malformed).reason, 'malformed-filters');
  assert.equal(payload(await call(fx.client, 'host-resource-summary')).ok, true);
});

test('child diagnostics uses only the active prompt and exact owner selection', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, { sources: { memory: () => ({ totalBytes: 123 }) } });
  assert.equal(fx.beforePrompt.ok, false, 'the session has no authority before its prompt');
  const allowed = await call(fx.client, 'host-resource-summary');
  assert.equal(allowed.isError, undefined);
  assert.equal(payload(allowed).ok, true);
  // The actual static project-tools client runs with no network namespace or
  // owner home mounted, while the collector stays in the host process.
  const { Client } = fx.deps.require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = fx.deps.require('@modelcontextprotocol/sdk/client/stdio.js');
  const executable = (await inspectProjectClient(fx.deps.root)).file;
  const wire = new StdioClientTransport({ command: '/usr/bin/bwrap', args: [
    '--die-with-parent', '--unshare-all', '--unshare-user', '--disable-userns', '--new-session',
    '--proc', '/proc', '--dev', '/dev', '--dir', '/opt', '--dir', '/opt/acp-project-tools',
    '--ro-bind', fx.tools.socketPath, '/opt/acp-project-tools/socket',
    '--ro-bind', executable, '/opt/acp-project-tools/client', '--', '/opt/acp-project-tools/client'],
  env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ACP_PROJECT_TOOLS_TOKEN: fx.tools.token } });
  const confined = new Client({ name: 'confined-session-fixture', version: '1' });
  try {
    await confined.connect(wire);
    assert.equal(payload(await call(confined, 'host-resource-summary')).ok, true);
    const confinedDenial = await call(confined, 'network-health');
    assert.equal(confinedDenial.isError, true);
    assert.equal(payload(confinedDenial).reason, 'category-not-granted');
  } finally { await confined.close(); }
  const denied = await call(fx.client, 'network-health');
  assert.equal(denied.isError, true);
  assert.equal(payload(denied).reason, 'category-not-granted');
  await fx.select();
  const oldPrompt = await call(fx.client, 'host-resource-summary');
  assert.equal(oldPrompt.isError, true, 'a new selection cannot broaden an old prompt');
  fx.endPrompt(); assert.equal((await fx.sent).ok, true);
  assert.equal((await fx.capability.request({ operation: 'host-resource-summary' })).ok, false,
    'a completed prompt has no diagnostic authority');
  const nextStarted = fx.waitNextPrompt();
  const follow = fx.host.codexSend({ ...origin, sourceCallId: 'follow-up', childId: fx.childId, message: 'Continue' });
  try {
    await Promise.race([nextStarted, follow.then(result => { throw Error(result.error ?? 'follow-up ended early'); })]);
    assert.equal(payload(await call(fx.client, 'host-resource-summary')).ok, true,
      'a later prompt may use the newly committed owner selection');
  } finally { fx.endPrompt(); }
  assert.equal((await follow).ok, true);
});

test('a session without selected diagnostic categories cannot read host data', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, { diagnostics: [], sources: { memory: () => ({ totalBytes: 123 }) } });
  const reply = await call(fx.client, 'host-resource-summary');
  assert.equal(reply.isError, true);
  assert.equal(payload(reply).reason, 'category-not-granted');
});

test('a Claude read-only project receives only its selected host diagnostics', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, { kind: 'claude-code', sources: { memory: () => ({ totalBytes: 123 }) } });
  assert.equal(fx.beforePrompt.ok, false);
  assert.equal(payload(await call(fx.client, 'host-resource-summary')).ok, true);
  const denied = await call(fx.client, 'network-health');
  assert.equal(denied.isError, true);
  assert.equal(payload(denied).reason, 'category-not-granted');
  assert.equal((await fx.host.codexHostDiagnosticsRevoke({ ...origin,
    sourceCallId: 'fixture-claude-revoke', childId: fx.childId })).ok, true);
  const revoked = await call(fx.client, 'host-resource-summary');
  assert.equal(revoked.isError, true);
  assert.equal(payload(revoked).reason, 'owner-grant-changed');
});

test('a DeepSeek read-only project receives only its selected host diagnostics', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, { kind: 'deepseek', sources: { memory: () => ({ totalBytes: 123 }) } });
  assert.equal(fx.beforePrompt.ok, false);
  assert.equal(payload(await call(fx.client, 'host-resource-summary')).ok, true);
  const denied = await call(fx.client, 'network-health');
  assert.equal(denied.isError, true);
  assert.equal(payload(denied).reason, 'category-not-granted');
  assert.equal((await fx.host.codexHostDiagnosticsRevoke({ ...origin,
    sourceCallId: 'fixture-deepseek-revoke', childId: fx.childId })).ok, true);
  const revoked = await call(fx.client, 'host-resource-summary');
  assert.equal(revoked.isError, true);
  assert.equal(payload(revoked).reason, 'owner-grant-changed');
});

test('a Vibe read-only project receives only its selected host diagnostics', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, { kind: 'vibe', sources: { memory: () => ({ totalBytes: 123 }) } });
  assert.equal(fx.beforePrompt.ok, false);
  assert.equal(payload(await call(fx.client, 'host-resource-summary')).ok, true);
  const denied = await call(fx.client, 'network-health');
  assert.equal(denied.isError, true);
  assert.equal(payload(denied).reason, 'category-not-granted');
  assert.equal((await fx.host.codexHostDiagnosticsRevoke({ ...origin,
    sourceCallId: 'fixture-vibe-revoke', childId: fx.childId })).ok, true);
  const revoked = await call(fx.client, 'host-resource-summary');
  assert.equal(revoked.isError, true);
  assert.equal(payload(revoked).reason, 'owner-grant-changed');
});

for (const kind of ['pi', 'mcode', 'qwen-code', 'muse', 'opencode', 'mimo', 'agy', 'grok-build']) {
  test(`${kind} read-only projects receive only their selected host diagnostics`, { timeout: 15_000 }, async t => {
    const fx = await fixture(t, { kind, sources: { memory: () => ({ totalBytes: 123 }) } });
    assert.equal(fx.beforePrompt.ok, false);
    assert.equal(payload(await call(fx.client, 'host-resource-summary')).ok, true);
    const denied = await call(fx.client, 'network-health');
    assert.equal(denied.isError, true);
    assert.equal(payload(denied).reason, 'category-not-granted');
  });
}

test('another child\'s token cannot authenticate to this project-tools session', { timeout: 15_000 }, async t => {
  const first = await fixture(t, { sources: { memory: () => ({ totalBytes: 123 }) } });
  const second = await fixture(t, { sources: { memory: () => ({ totalBytes: 456 }) } });
  assert.notEqual(first.tools.token, second.tools.token);
  for (const token of [undefined, first.tools.token]) {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection(second.tools.socketPath);
      const timeout = setTimeout(() => { socket.destroy(); reject(Error('authentication refusal timed out')); }, 2000);
      socket.on('connect', () => socket.write(JSON.stringify({ token }) + '\n'));
      socket.on('data', () => { socket.destroy(); reject(Error('foreign token received a response')); });
      socket.on('error', error => { clearTimeout(timeout); reject(error); });
      socket.on('close', () => { clearTimeout(timeout); resolve(); });
    });
  }
  assert.equal(payload(await call(second.client, 'host-resource-summary')).ok, true,
    'a refused peer must not retire the correct session');
});

test('retiring authority withholds a diagnostic response from an active child', { timeout: 45_000 }, async t => {
 for (const kind of ['codex-acp', 'claude-code', 'deepseek']) for (const action of ['owner-revoke', 'child-revoke', 'same-turn', 'new-turn', 'prompt-finished']) {
  await t.test(`${kind}: ${action}`, { timeout: 15_000 }, async subtest => {
  let begin, release, observedSignal;
  const started = new Promise(resolve => { begin = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  subtest.after(() => release({ totalBytes: 123 }));
  const fx = await fixture(subtest, { kind, sources: { memory: signal => { observedSignal = signal; begin(); return blocked; } } });
  const pending = call(fx.client, 'host-resource-summary'); await started;
  if (action === 'owner-revoke') assert.equal(fx.host.revokeGrant({ conversationId: origin.conversationId,
    threadId: origin.conversationId, turnId: origin.sourceTurnId }).ok, true);
  else if (action === 'child-revoke') assert.equal((await fx.host.codexHostDiagnosticsRevoke({ ...origin,
    sourceCallId: 'fixture-revoke', childId: fx.childId })).ok, true);
  else if (action === 'same-turn') await fx.select();
  else if (action === 'new-turn') await fx.select('next-turn');
  else fx.endPrompt();
  if (action === 'prompt-finished') await fx.sent;
  assert.equal(observedSignal.aborted, true);
  const reply = await pending; assert.equal(reply.isError, true);
  assert.ok(!JSON.stringify(reply).includes('123'));
  release({ totalBytes: 123 });
  });
 }
});
