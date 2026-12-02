import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { rendererBridgeSource, BRIDGE_GLOBAL } = require('./host-renderer-bridge.js');
const { ROUTES } = require('./host-main-bridge.js');

function makeHarness(rows, refresh) {
  const calls = [];
  const post = async (route, { params }) => {
    if (route === ROUTES.eligibleAgents) return { ok: true, json: {
      agents: rows, eligibleAgents: [], startupPending: false,
      agentStates: Object.fromEntries(rows.map(row => [row.kind, row.disabled ? 'disabled' : 'enabled'])),
    } };
    if (route === ROUTES.refreshAgentModels) {
      calls.push(params.kind);
      return refresh(params.kind, calls.length, params.automatic);
    }
    if (route === ROUTES.setAcpStartupEnabled)
      return { ok: true, json: { enabled: params.enabled, revision: 1 } };
    return { ok: false, error: 'unexpected host operation' };
  };
  const load = () => ({ post });
  load.e = async () => {};
  const context = vm.createContext({ load, clearTimeout, console,
    setTimeout: (fn, ms, ...args) => setTimeout(fn, ms === 5000 ? 30 : ms, ...args) });
  const source = rendererBridgeSource({ requestExportName: 'post', requestModuleId: 0,
    requestChunkId: 0, requireName: 'load', initialEnabledForTests: true });
  vm.runInContext(source, context);
  return { bridge: context[BRIDGE_GLOBAL], calls };
}

function cold(kind, bootstrap = true) {
  return { kind, label: kind, eligible: false, status: 'model-discovery-required',
    catalogBootstrapReady: bootstrap, modelOptions: [], capabilities: {} };
}

function ready(kind) {
  const agent = { kind, label: kind, eligible: true, status: 'ready', capabilities: {},
    modelOptions: [{ id: 'model', label: 'Model', effortOptions: [{ id: 'normal', label: 'Normal' }] }],
    modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    runtimeRevision: 'a'.repeat(64), catalogRevision: 'b'.repeat(64) };
  return { ok: true, json: { refreshed: true, kind, agent, eligibleAgent: { kind, label: kind } } };
}

async function waitFor(predicate) {
  for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate(), 'the bounded background work should settle');
}

test('a verified cold catalog retries one transient failure and becomes ready', async () => {
  const disabled = { ...cold('disabled'), disabled: true };
  const harness = makeHarness([cold('qwen-code'), cold('unverified', false), cold('pi'), disabled], (kind, attempt) =>
    attempt === 1 ? { ok: false, error: 'model discovery did not finish within 20s' } : ready(kind));
  await harness.bridge.refreshEligibleAgents({ waitForCompletion: true });
  await waitFor(() => harness.calls.length === 2 && harness.bridge.agents.some(row => row.kind === 'qwen-code' && row.eligible));
  assert.equal(harness.calls.filter(kind => kind === 'qwen-code').length, 2);
  assert.equal(harness.calls.includes('unverified'), false);
  assert.equal(harness.calls.includes('pi'), false);
  assert.equal(harness.calls.includes('disabled'), false);
});

test('authentication failures and repeated timeouts do not cause retry loops', async () => {
  const harness = makeHarness([cold('claude-code')], () => ({ ok: false, error: 'credential authentication required' }));
  const timedOut = makeHarness([cold('qwen-code')], () => ({ ok: false, error: 'model discovery did not finish within 20s' }));
  await harness.bridge.refreshEligibleAgents({ waitForCompletion: true });
  await timedOut.bridge.refreshEligibleAgents({ waitForCompletion: true });
  await waitFor(() => harness.calls.length === 1);
  await waitFor(() => timedOut.calls.length === 2);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(harness.calls.length, 1);
  assert.equal(timedOut.calls.length, 2);
  assert.equal(harness.bridge.agents[0].eligible, false);
  assert.equal(timedOut.bridge.agents[0].eligible, false);
});

test('turning ACP off prevents a scheduled catalog retry', async () => {
  const harness = makeHarness([cold('qwen-code')], () => ({ ok: false, error: 'model discovery timed out' }));
  await harness.bridge.refreshEligibleAgents({ waitForCompletion: true });
  await waitFor(() => harness.calls.length === 1);
  await harness.bridge.setAcpEnabled({ enabled: false });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(harness.calls.length, 1);
});

test('cold catalog discovery respects the two-agent background limit', async () => {
  let active = 0;
  let maximum = 0;
  const releases = [];
  const harness = makeHarness([cold('qwen-code'), cold('claude-code'), cold('vibe')], kind =>
    new Promise(resolve => {
      active++;
      maximum = Math.max(maximum, active);
      releases.push(() => { active--; resolve(ready(kind)); });
    }));
  await harness.bridge.refreshEligibleAgents({ waitForCompletion: true });
  await waitFor(() => releases.length === 2);
  assert.equal(harness.calls.length, 2);
  releases.shift()();
  await waitFor(() => harness.calls.length === 3);
  while (releases.length) releases.shift()();
  await waitFor(() => active === 0);
  assert.equal(maximum, 2);
});

test('background OpenCode startup joins an exact model refresh in progress', async () => {
  let release;
  const harness = makeHarness([cold('opencode')], kind => new Promise(resolve => {
    release = () => resolve(ready(kind));
  }));
  const exact = harness.bridge.refreshAgentModels({ kind: 'opencode', modelIds: ['provider/model'] });
  await waitFor(() => harness.calls.length === 1);
  await harness.bridge.refreshEligibleAgents({ waitForCompletion: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(harness.calls.length, 1);
  release();
  await exact;
});

test('a manual OpenCode refresh follows an in-flight automatic refresh', async () => {
  let release;
  let attempts = 0;
  const modes = [];
  const harness = makeHarness([cold('opencode')], (kind, count, automatic) => {
    modes.push(automatic);
    attempts++;
    if (attempts === 1) return new Promise(resolve => { release = () => resolve(ready(kind)); });
    return Promise.resolve(ready(kind));
  });
  const automatic = harness.bridge.refreshAgentModels({ kind: 'opencode', automatic: true });
  await waitFor(() => harness.calls.length === 1);
  const manual = harness.bridge.refreshAgentModels({ kind: 'opencode' });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(harness.calls.length, 1);
  release();
  await Promise.all([automatic, manual]);
  assert.equal(harness.calls.length, 2);
  assert.deepEqual(modes, [true, false]);
});

test('a startup catalog refresh inside the quiet window reuses the checked catalog', async () => {
  const harness = makeHarness([], kind => ready(kind));
  const first = await harness.bridge.refreshAgentModels({ kind: 'opencode' });
  assert.equal(first.refreshed, true);
  assert.equal(harness.calls.length, 1);
  const background = await harness.bridge.refreshAgentModels({ kind: 'opencode', startup: true });
  assert.equal(background.cached, true);
  assert.equal(background.fresh, true);
  assert.equal(harness.calls.length, 1, 'a startup refresh must not probe the host inside the quiet window');
});

test('full inventory is not blocked by an in-flight automatic catalog', async () => {
  const releases = new Map();
  const harness = makeHarness([cold('claude-code')], kind => new Promise(resolve => {
    releases.set(kind, () => resolve(ready(kind)));
  }));
  const automatic = harness.bridge.refreshAgentModels({ kind: 'opencode', automatic: true });
  await waitFor(() => harness.calls.includes('opencode'));
  const inventoryPromise = harness.bridge.refreshEligibleAgents({ waitForCompletion: true });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(harness.bridge.agents.length, 1, 'inventory must apply without waiting for the background catalog');
  assert.equal(harness.bridge.agents[0].kind, 'claude-code');
  for (const release of releases.values()) release();
  await Promise.all([automatic, inventoryPromise]);
});
