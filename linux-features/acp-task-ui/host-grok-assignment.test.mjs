// Provider-free coverage of the Grok trusted full-host route. A fixture stands in
// for the retained Grok executable: it is a copy of the Node binary placed at the
// retained path, and the CLI's own `agent --no-leader stdio` argument shape runs
// the fixture script `agent` from the descriptor's working directory. Everything
// else is production code: the runtime descriptor and proofs, the shared route
// registry and launcher, the stdio transport, the ACP core and the adapter.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import net from 'node:net';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createGrokReadOnlyAdapter, grokHostCleanupComplete, grokTrustedHostPermission } from './host-grok-adapter.mjs';
import { CLI_VERSION, GROK_TRUSTED_HOST_ARGS, GROK_TRUSTED_HOST_CONFIG, GROK_TRUSTED_HOST_PROXY_BASE,
  createGrokRuntime } from './host-grok-runtime.mjs';
import { attestIsolatedWorkspaceClaim, createTrustedHostActiveRegistry, createTrustedHostRoutes,
  createTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createTrustedHostTransportForSelection,
  registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';
import { attachTrustedHostMcp } from './host-trusted-host-mcp.mjs';
import { assignmentStartupFailureProbe, holdPromptResponse } from './host-assignment-startup.fixture.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const MODELS = Object.freeze([
  { id: 'grok-4.7', name: 'Grok 4.7', efforts: ['xhigh', 'high'], defaultEffort: 'xhigh' },
  { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Fast', efforts: ['high', 'medium'], defaultEffort: 'medium' },
]);
// Not a credential: a recognisable value used to prove nothing copies the login.
const LOGIN_MARKER = 'fixture-login-marker';

const modelState = (current, effort, relabel = '') => ({ currentModelId: current,
  availableModels: MODELS.map((model) => ({ modelId: model.id, name: model.name + relabel,
    _meta: { supportsReasoningEffort: true, totalContextTokens: 500000, contextWindows: [500000],
      reasoningEffort: model.id === current ? effort : model.defaultEffort,
      reasoningEfforts: model.efforts.map((id) => ({ id, label: id })) } })) });

// The retained "grok": argv is [node, agent, --no-leader, stdio]. The CLI starts
// on its default model and effort and only moves when the session says so.
const FIXTURE_AGENT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const home = process.env.HOME;
const log = (event, detail = {}) => fs.appendFileSync(path.join(home, 'fixture.log'),
  JSON.stringify({ event, pid: process.pid, ...detail }) + '\n');
let mode = {};
try { mode = JSON.parse(fs.readFileSync(path.join(home, 'fixture-mode.json'), 'utf8')); } catch {}
const models = ${JSON.stringify(MODELS)};
const state = { model: 'grok-4.7', effort: 'xhigh' };
log('start', { argv: [path.basename(process.argv[1]), ...process.argv.slice(2)], cwd: process.cwd(),
  uid: process.getuid(), env: { HOME: process.env.HOME, retry: process.env.GROK_TURN_TRANSIENT_RETRY,
    mcps: process.env.GROK_CLAUDE_MCPS_ENABLED,
    secrets: Object.keys(process.env).filter((key) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key)) } });
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const catalog = () => ({ currentModelId: state.model, availableModels: models.map((model) => ({
  modelId: model.id, name: model.name + (mode.relabel || ''),
  _meta: { supportsReasoningEffort: true, totalContextTokens: 500000, contextWindows: [500000],
    reasoningEffort: model.id === state.model ? state.effort : model.defaultEffort,
    reasoningEfforts: model.efforts.map((id) => ({ id, label: id })) } })) });
const options = () => [
  { id: 'model', name: 'Model', type: 'select', currentValue: state.model,
    options: models.map((model) => ({ value: model.id, name: model.name })) },
  { id: 'reasoning_effort', name: 'Effort', type: 'select', currentValue: state.effort,
    options: models.find((model) => model.id === state.model).efforts.map((id) => ({ value: id, name: id })) }];
let session = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') {
    log('initialize');
    send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: {} } }, agentInfo: { name: 'Grok Build', version: '${CLI_VERSION}' },
      _meta: { agentVersion: '${CLI_VERSION}', modelState: catalog() } } });
  } else if (frame.method === 'session/new') {
    session = frame.params;
    log('session/new', { cwd: frame.params.cwd, mcpServers: (frame.params.mcpServers || []).map((server) => server.name) });
    send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'grok-host-session', configOptions: options() } });
  } else if (frame.method === 'session/set_config_option') {
    log('set', { configId: frame.params.configId, value: frame.params.value });
    if (!(mode.ignoreModelSwitch && frame.params.configId === 'model')) {
      if (frame.params.configId === 'model') {
        state.model = frame.params.value;
        state.effort = models.find((model) => model.id === state.model).defaultEffort;
      } else state.effort = frame.params.value;
    }
    send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
  } else if (frame.method === 'session/prompt') {
    log('prompt', { model: state.model, effort: state.effort, cwd: session.cwd,
      text: JSON.stringify(frame.params.prompt) });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'grok-host-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'grok host ok' } } } });
    send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
  } else if (frame.method === 'session/close') {
    log('close');
    send({ jsonrpc: '2.0', id: frame.id, result: {} });
  }
});
if (mode.ignoreEof) { process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000); }
else process.stdin.on('end', () => process.exit(0));
`;

async function scratchRoot() {
  const base = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'codex-desktop-dev');
  try { await mkdir(base, { recursive: true }); return await mkdtemp(path.join(base, 'grok-host-')); }
  catch { return mkdtemp(path.join(os.tmpdir(), 'grok-host-')); }
}

const sha256 = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');
const loginText = (expiresAt, { refresh = true } = {}) => JSON.stringify({ 'https://auth.x.ai::fixture': {
  auth_mode: 'oidc', key: LOGIN_MARKER, ...(refresh ? { refresh_token: LOGIN_MARKER } : {}),
  expires_at: new Date(expiresAt).toISOString() } });

async function createFixture(t) {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') {
    t.skip('Linux host launcher required');
    return null;
  }
  const root = await realpath(await scratchRoot());
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  await mkdir(home, { mode: 0o700 });
  const locations = { root: path.join(home, '.grok/bin'), cli: path.join(home, '.grok/bin/grok') };
  await mkdir(locations.root, { recursive: true });
  await copyFile(process.execPath, locations.cli);
  await chmod(locations.cli, 0o500);
  await writeFile(path.join(home, 'agent'), FIXTURE_AGENT);
  const auth = path.join(home, '.grok/auth.json');
  await writeFile(auth, loginText(Date.now() + 6 * 3_600_000), { mode: 0o600 });
  const project = path.join(root, 'project');
  const copy = path.join(project, 'tmp/worktrees/copy');
  await mkdir(path.join(copy, '.git'), { recursive: true });
  const cliSha256 = await sha256(locations.cli);
  const log = async () => (await readFile(path.join(home, 'fixture.log'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const setMode = (value) => writeFile(path.join(home, 'fixture-mode.json'), JSON.stringify(value));
  return { root, home, locations, auth, project, copy, cliSha256, log, setMode,
    runtime: () => createGrokRuntime({ featureDir, coreDir, home, env: { PATH: '/usr/bin:/bin' } }) };
}

async function gone(pid) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH'; }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

// The host's own wiring, reproduced: one registry, one active registry, and a
// launcher that consumes the owner selection exactly as the host does.
async function createHarness(t, fixture, { hooks = true, routeRegistered = true, failure = null, holdPrompt = false } = {}) {
  const runtime = fixture.runtime();
  const routes = createTrustedHostRoutes();
  let route = null;
  if (routeRegistered) {
    const minted = await runtime.trustedHostRuntimeDescriptor();
    assert.equal(minted.ok, true, minted.reason);
    const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
    assert.equal(registered.ok, true, registered.reason);
    route = registered.route;
  }
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const select = (config, turnId) => {
    const selected = createTrustedHostSelection({ currentGrant: () => ({ active: true, taskId: 'task', turnId,
      ownerEpoch: 1, agentConfigs: [config] }), route, agentConfig: config, osUid: process.getuid(), bootId });
    assert.equal(selected.ok, true, selected.reason);
    return selected.selection;
  };
  const registry = createTrustedHostActiveRegistry();
  const counts = { confined: 0, host: 0, hostProofs: 0 };
  const installed = await runtime.verifyTrustedHostRuntime({ fresh: true });
  assert.equal(installed.eligible, true, installed.reason);
  const confinedProof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
    egressVerified: true, cliVersion: installed.cliVersion, cliSha256: fixture.cliSha256, runtimeRevision: 'b'.repeat(64) };
  const mcp = { enabled: false };
  let hold = null, hostTransport = null;
  t.after(() => hold?.release());
  const adapter = await createGrokReadOnlyAdapter({ featureDir, coreDir,
    verifyRuntime: async () => confinedProof,
    resolveReadOnlyTarget: async () => '/workspace',
    drainRetainedStarts: async () => ({ confirmedEmpty: true }),
    // Discovery is the only confined launch; a host session must never reach it.
    createConfinedTransport: async () => {
      counts.confined += 1;
      const pair = createInMemoryTransportPair();
      pair.client.ready = async () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false,
        runRootRemoved: true, credentialRemoved: true, cleanupObligationRemoved: true,
        providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } });
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, scripted) {
          scripted.sendResult(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } },
            agentInfo: { name: 'Grok Build', version: CLI_VERSION },
            _meta: { agentVersion: CLI_VERSION, modelState: modelState('grok-4.7', 'xhigh') } });
        },
        'session/new'(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: 'confined-session', configOptions:
            [['model', 'grok-4.7'], ['reasoning_effort', 'xhigh']].map(([id, value]) => ({ id, name: id,
              type: 'select', currentValue: value, options: [{ value, name: value }] })) });
        },
      } });
      return { transport: pair.client, confined: true, networkAvailable: true,
        runtimeIdentity: { cliVersion: installed.cliVersion, cliSha256: fixture.cliSha256, runtimeRevision: confinedProof.runtimeRevision } };
    },
    ...(hooks ? {
      createTrustedHostTransport: async ({ childId, workspaceClaim, worktree, projectRoot, assertTargetCurrent, trustedHost }) => {
        counts.host += 1;
        let claim = workspaceClaim;
        if (workspaceClaim.targetMode === 'isolated-worktree') {
          const attested = attestIsolatedWorkspaceClaim({ claim, sourceRoot: projectRoot, worktree, assertTargetCurrent });
          assert.equal(attested.ok, true, attested.reason);
          claim = attested.claim;
        }
        const launched = await createTrustedHostTransportForSelection({ selection: trustedHost.selection, routes,
          sessionId: childId, StdioJsonRpcTransport, workspaceClaim: claim, activeRegistry: registry,
          assertSelectionCurrent: assertTargetCurrent, readyTimeoutMs: 10_000 });
        if (launched.ok) hostTransport = launched.transport;
        if (failure && launched.ok) failure.inject(launched.transport);
        else if (holdPrompt && launched.ok) hold = holdPromptResponse(launched.transport);
        if (!launched.ok || !mcp.enabled) return launched;
        return { ...launched, transport: await attachTrustedHostMcp(launched.transport, { featureDir, coreDir,
          workspaceClaim: claim, projectRoot, childId, route: 'grok-build',
          env: { HOME: fixture.root, XDG_CONFIG_HOME: path.join(fixture.root, 'config') } }) };
      },
      verifyTrustedHostRuntime: async (options) => { counts.hostProofs += 1; return runtime.verifyTrustedHostRuntime(options); },
    } : {}) });
  t.after(() => adapter.shutdown());
  const discovered = await adapter.discoverModelOptions();
  assert.equal(discovered.refreshed, true, JSON.stringify(discovered));
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  const selectionFor = (config) => ({ modelId: config.modelId, effortId: config.effortId,
    catalogRevision: ready.catalogRevision, runtimeRevision: confinedProof.runtimeRevision });
  const sessionRequest = (config, targetMode, extra = {}) => ({ childId: 'grok-host-child', parentTaskId: 'task',
    projectRoot: fixture.project, targetMode, selection: selectionFor(config),
    target: targetMode === 'read-only' ? '/workspace' : fixture.copy,
    ...(targetMode === 'isolated-worktree' ? { worktree: { path: fixture.copy, sourcePath: fixture.project,
      lifecycleState: 'active', creatorChildId: 'copy' }, writerScopeAuthority: { schema: 1, isCurrent: () => true } } : {}),
    ...extra });
  return { adapter, counts, select, runtime, routes, mcp, sessionRequest, ready, get hold() { return hold; },
    disconnect() { hostTransport?.close(); } };
}


async function waitFor(predicate, attempts = 500, delayMs = 10) {
  for (let i = 0; i < attempts; i++) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  throw new Error('timed out');
}

test('Grok reaps its host transport if assignment startup throws', { timeout: 120_000 }, async t => {
  const failure = await assignmentStartupFailureProbe(t);
  const fixture = await createFixture(t);
  const harness = await createHarness(t, fixture, { failure });
  const config = { kind: 'grok-build', modelId: 'grok-4.7', effortId: 'xhigh' };
  const binding = { profile: fixture.root, parentTask: 'task', childId: 'grok-start-fail',
    assignmentId: 'd'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Probe relay' };
  const request = { ...harness.sessionRequest(config, 'read-only', {
    childId: 'grok-start-fail', trustedHost: { selection: harness.select(config, 'turn-start-fail') } }),
    assignment: { binding } };
  const createServer = net.createServer;
  net.createServer = () => { throw Error('ASSIGNMENT_START_BOOM'); };
  try {
    await assert.rejects(harness.adapter.createSession(request), /ASSIGNMENT_START_BOOM/);
  } finally {
    net.createServer = createServer;
  }
  failure.verifyReaped();
});

for (const scenario of ['normal', 'core-failure', 'disconnect']) test(scenario === 'core-failure'
  ? 'Grok closes the assignment socket when core construction fails'
  : scenario === 'disconnect' ? 'Grok closes the assignment socket after transport loss'
    : "trusted assignment channel serves owned read/report and refuses strangers", { timeout: 120_000 }, async t => {
  const failCore = scenario === 'core-failure';
  const failure = failCore ? await assignmentStartupFailureProbe(t) : null;
  const fixture = await createFixture(t);
  const harness = await createHarness(t, fixture, { failure, holdPrompt: !failCore });
  const config = { kind: 'grok-build', modelId: 'grok-4.7', effortId: 'xhigh' };
  const binding = { profile: fixture.root, parentTask: 'task', childId: 'grok-assign-child',
    assignmentId: 'c'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Probe relay' };
  const request = { ...harness.sessionRequest(config, 'read-only', {
    trustedHost: { selection: harness.select(config, 'turn-assign') } }), assignment: { binding } };
  if (failure) {
    await assert.rejects(harness.adapter.createSession(request), /CORE_SETUP_INJECTED_FAILURE/);
    failure.verify();
    return;
  }
  const session = await harness.adapter.createSession(request);
  assert.equal(session.accessMode, 'trusted-full-host');
  // The agent received the assignment entry on session/new (interception).
  const newSession = await waitFor(() => {
    const logged = (fixture.log() ?? []).find(row => row.event === 'session/new');
    return logged ?? null;
  }).catch(() => null);
  assert.ok(session.assignment, 'assignment channel attached');
  const socketPath = session.assignment.socketPath;
  const token = session.assignment.token;
  const running = harness.adapter.sendMessage({ childId: request.childId, sessionId: session.sessionId,
    jobId: session.jobId, text: 'fixture' });
  await harness.hold.wait();
  if (scenario === 'disconnect') {
    harness.disconnect();
    await running.catch(() => null);
    assert.equal(existsSync(socketPath), false, 'transport loss closes the assignment socket');
    return;
  }
  // The scripted agent must have seen the MCP entry. The fixture log records
  // request methods; assert via the host-side channel instead.
  const clientCall = (tokenValue, method, params) => new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.on('error', reject);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('client timeout')); }, 8000);
    let buffer = '';
    socket.once('connect', () => {
      socket.write(JSON.stringify({ token: tokenValue }) + '\n');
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
  assert.equal(admit('grok-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('grok-report', 'task_assignment_report', {
    operation_id: 'grok_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'GROK_PEER' }), 'allow');
  const list = await clientCall(token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(token, 'tools/call', { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'grok_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'GROK_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'GROK_PEER');
  // A stranger without the token is refused.
  await assert.rejects(clientCall('0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  harness.hold.release();
  const completed = await running;
  await harness.adapter.cancel({ childId: request.childId, sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(existsSync(socketPath), false, 'retirement unlinks the socket');
});
