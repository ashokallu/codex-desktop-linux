import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createOpenCodeReadOnlyAdapter, createOpenCodeMultiReadOnlyAdapter } from './host-opencode-adapter.mjs';

const revision = 'a'.repeat(64);
const featureDir = path.resolve('scripts');
const authority = 'opencode.ai:443';
const initialModel = 'opencode/initial-model';
const newModel = 'opencode/new-model';
const entry = id => ({ id, label: id, effortOptions: [{ id: 'default', label: 'Default' }] });
function fixture() {
  let calls = 0;
  let models = [initialModel];
  let valid = true;
  const verifyRuntime = async () => ({ eligible: true, runtimeIdentityVerified: true,
    confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision });
  const probeModelOptions = async () => {
    calls++;
    return { modelOptions: models.map(entry),
      modelDiscovery: { source: valid ? 'acp-session-config' : 'unverified', observedAt: new Date().toISOString() },
      runtimeRevision: revision };
  };
  const runtime = { prerequisite: { modelId: initialModel, connectAuthority: authority }, verifyRuntime,
    resolveReadOnlyTarget: async () => ({}), createConfinedInstance: async () => { throw new Error('unexpected launch'); },
    drainRetainedInstances: async () => ({ confirmedEmpty: true }), probeModelOptions };
  return { runtime, get calls() { return calls; }, set models(value) { models = value; },
    set valid(value) { valid = value; } };
}

test('manual OpenCode refresh updates the verified catalog without admitting an unverified result', async () => {
  const f = fixture();
  const adapter = await createOpenCodeReadOnlyAdapter({ featureDir, modelId: initialModel,
    connectAuthority: authority, runtimeRevision: revision, providerWide: true, ...f.runtime });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  f.models = [initialModel, newModel];
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal(f.calls, 1);
  assert.equal((await adapter.readinessCheck()).modelOptions.length, 1);
  assert.equal((await adapter.discoverModelOptions({ forceRefresh: true })).refreshed, true);
  assert.equal(f.calls, 2);
  assert.deepEqual((await adapter.readinessCheck()).modelOptions.map(model => model.id), [initialModel, newModel]);
  f.valid = false;
  f.models = [initialModel];
  assert.equal((await adapter.discoverModelOptions({ forceRefresh: true })).refreshed, false);
  assert.equal((await adapter.readinessCheck()).modelOptions.length, 2);
  await adapter.shutdown();
});

test('multi-provider OpenCode refresh carries the explicit refresh through the route', async () => {
  const f = fixture();
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir, routes: [{ modelId: initialModel,
    authority, runtimeRevision: revision, providerWide: true, runtime: f.runtime }] });
  assert.equal((await adapter.discoverModelOptions({ modelIds: [initialModel] })).refreshed, true);
  f.models = [initialModel, newModel];
  assert.equal((await adapter.discoverModelOptions({ modelIds: [initialModel] })).refreshed, true);
  assert.equal(f.calls, 1);
  assert.equal((await adapter.discoverModelOptions({ modelIds: [initialModel], forceRefresh: true })).refreshed, true);
  assert.equal(f.calls, 2);
  assert.equal((await adapter.readinessCheck()).modelOptions.length, 2);
  await adapter.shutdown();
});

test('manual OpenCode refresh follows an already running cached route check', async () => {
  const f = fixture();
  const verify = f.runtime.verifyRuntime;
  let hold = null;
  f.runtime.verifyRuntime = async () => {
    if (hold) { const gate = hold; hold = null; await gate; }
    return verify();
  };
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir, routes: [{ modelId: initialModel,
    authority, runtimeRevision: revision, providerWide: true, runtime: f.runtime }] });
  assert.equal((await adapter.discoverModelOptions({ modelIds: [initialModel] })).refreshed, true);
  f.models = [initialModel, newModel];
  let release;
  hold = new Promise(resolve => { release = resolve; });
  const background = adapter.discoverModelOptions({ modelIds: [initialModel] });
  await new Promise(resolve => setImmediate(resolve));
  const manual = adapter.discoverModelOptions({ modelIds: [initialModel], forceRefresh: true });
  release();
  assert.equal((await background).refreshed, true);
  assert.equal((await manual).refreshed, true);
  assert.equal(f.calls, 2);
  assert.equal((await adapter.readinessCheck()).modelOptions.length, 2);
  await adapter.shutdown();
});

test('exact OpenCode refresh probes requested routes concurrently', async () => {
  const secondModel = 'opencode/second-model';
  const secondAuthority = 'opencode.ai:443';
  let releaseFirst, releaseSecond;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  const started = [];
  let active = 0, maximum = 0;
  const makeRuntime = (modelId, hold) => ({
    prerequisite: { modelId, connectAuthority: authority },
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true,
      confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace',
    createConfinedInstance: async () => { throw new Error('not used'); },
    drainRetainedInstances: async () => ({ confirmedEmpty: true }),
    probeModelOptions: async () => {
      started.push(modelId);
      active++; maximum = Math.max(maximum, active);
      try {
        await hold;
        return { modelOptions: [entry(modelId)],
          modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
          runtimeRevision: revision };
      } finally { active--; }
    },
  });
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir,
    routes: [
      { modelId: initialModel, authority, runtimeRevision: revision, providerWide: true,
        runtime: makeRuntime(initialModel, firstGate) },
      { modelId: secondModel, authority: secondAuthority, runtimeRevision: revision, providerWide: true,
        runtime: makeRuntime(secondModel, secondGate) },
    ] });
  try {
    const pending = adapter.discoverModelOptions({ modelIds: [initialModel, secondModel], deadlineAt: Date.now() + 2_000 });
    for (let i = 0; i < 100 && started.length < 2; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(started.length, 2, 'requested routes must probe concurrently');
    assert.ok(maximum <= 2, 'discovery must retain its two-probe limit');
    releaseFirst(); releaseSecond();
    assert.equal((await pending).refreshed, true);
    assert.deepEqual((await adapter.readinessCheck()).modelOptions.map(model => model.id).sort(),
      [initialModel, secondModel].sort());
  } finally {
    releaseFirst(); releaseSecond();
    await adapter.shutdown();
  }
});
