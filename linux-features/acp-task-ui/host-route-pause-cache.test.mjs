import assert from 'node:assert/strict';
import test from 'node:test';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';

const revision = 'a'.repeat(64);
const models = [
  { id: 'a', label: 'A', effortOptions: [{ id: 'max', label: 'Max' }] },
  { id: 'b', label: 'B', effortOptions: [{ id: 'max', label: 'Max' }] },
];
const open = { schemaVersion: 1, pausedKinds: [], allowedTuples: {} };
const paused = { schemaVersion: 1, pausedKinds: ['test-agent'], allowedTuples: {} };
const only = id => ({ schemaVersion: 1, pausedKinds: [], allowedTuples: {
  'test-agent': [{ modelId: id, effortId: 'max' }],
} });

function hostFor(state) {
  const storeFactory = () => Object.fromEntries(['create', 'appendMessage', 'setBinding',
    'setStatus', 'setProgress', 'read', 'list'].map(name => [name, async () => ({})]));
  const host = createAcpChildTaskHost({ rootDir: '/unused-route-pause-test', storeFactory,
    readRoutePausePolicy: () => ({ ok: true, policy: state.policy }) });
  host.registerAgentAdapter({ kind: 'test-agent', label: 'Test agent',
    role: { roleId: 'test-reader', runtimeRevision: revision },
    readinessCheck: async () => {
      state.checks++;
      return { eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
        expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true,
        confinementVerified: true, runtimeRevision: revision, modelOptions: models,
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } };
    },
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async () => { throw Error('unexpected provider session'); },
    sendMessage: async () => { throw Error('unexpected provider prompt'); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }),
  });
  return host;
}

test('policy-only checks observe pause changes without rescanning the adapter', async () => {
  const state = { policy: open, checks: 0 }, host = hostFor(state);
  const before = await host.eligibleAgents();
  const checks = state.checks;
  state.policy = paused;
  const policy = await host.eligibleAgents({ pausePolicyOnly: true });
  assert.notEqual(policy.json.pausePolicyRevision, before.json.pausePolicyRevision);
  assert.equal(state.checks, checks);
  assert.equal((await host.eligibleAgents()).json.agents[0].pausePolicy.state, 'paused');
});

test('unpausing restores the runtime catalog after a filtered inventory', async () => {
  const state = { policy: only('a'), checks: 0 }, host = hostFor(state);
  const filtered = await host.eligibleAgents();
  assert.deepEqual(filtered.json.agents[0].modelOptions.map(row => row.id), ['a']);
  state.policy = open;
  const restored = await host.eligibleAgents();
  assert.deepEqual(restored.json.agents[0].modelOptions.map(row => row.id), ['a', 'b']);
});
