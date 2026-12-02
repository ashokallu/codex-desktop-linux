import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createOpenCode2012RouteRuntime } from "./host-opencode-runtime.mjs";
import { createOpenCodeMultiReadOnlyAdapter, openCodeMultiRuntimeRevision } from "./host-opencode-adapter.mjs";

const featureDir = path.resolve("linux-features/acp-task-ui");

test("OpenCode composite accepts configured routes and rejects cross-provider authority swaps", () => {
  for (const [modelId, authority] of [['zai-coding-plan/glm-5.3-flash', 'api.z.ai:443'],
    ['xai/another-model', 'api.x.ai:443']]) {
    const runtime = createOpenCode2012RouteRuntime({ featureDir, modelId });
    assert.equal(runtime.prerequisite.connectAuthority, authority);
  }
  for (const modelId of ['openai/gpt-5.6-luna', 'meta/muse-spark-1.3-contributor'])
    assert.throws(() => createOpenCode2012RouteRuntime({ featureDir, modelId }));
  assert.throws(() => openCodeMultiRuntimeRevision([{ modelId: 'deepseek/deepseek-v4-flash',
    authority: 'opencode.ai:443', runtimeRevision: 'a'.repeat(64) }]));
  assert.match(openCodeMultiRuntimeRevision([{ modelId: 'opencode/beam-free',
    authority: 'opencode.ai:443', runtimeRevision: 'a'.repeat(64) }]), /^[0-9a-f]{64}$/);
  assert.throws(() => openCodeMultiRuntimeRevision([{ modelId: 'opencode/beam-free',
    authority: 'api.deepseek.com:443', runtimeRevision: 'a'.repeat(64) }]));
});

test('provider-free composite retries one route and isolates a later route failure', async () => {
  const revision = 'a'.repeat(64), ids = ['deepseek/deepseek-v4-flash', 'opencode-go/deepseek-v4.1-flash'];
  const authorities = ['api.deepseek.com:443', 'opencode.ai:443'];
  let probes = 0, stale = false;
  const routes = ids.map((modelId, i) => {
    const authority = authorities[i];
    const proof = { eligible: true, adapterVersion: '2.2.5', cliVersion: 'fixture',
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision };
    return { modelId, authority, runtimeRevision: revision, runtime: {
      prerequisite: { modelId, connectAuthority: authority },
      verifyRuntime: async () => i === 0 && stale ? { ...proof, eligible: false, reason: 'synthetic stale route' } : proof,
      probeModelOptions: async () => {
        if (i === 1 && ++probes === 1) throw Error('synthetic startup miss');
        return { modelOptions: [{ id: modelId, label: modelId,
          effortOptions: (i === 1 ? ['low', 'high', 'max'] : ['high']).map(id => ({ id, label: id })) }],
          modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() }, runtimeRevision: revision };
      },
      resolveReadOnlyTarget: async () => '/workspace',
      createConfinedInstance: async () => { throw Error('no provider session expected'); },
      drainRetainedInstances: async () => ({ confirmedEmpty: true, cleanedChildIds: [] }),
    } };
  });
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve('scripts'), routes });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal(probes, 2, 'only the failing route was retried');
    let ready = await adapter.readinessCheck();
    assert.deepEqual(ready.modelOptions.map(model => model.id).sort(), [...ids].sort());
    assert.deepEqual(ready.modelOptions.find(model => model.id === ids[1]).effortOptions.map(effort => effort.id), ['low', 'high', 'max']);
    stale = true;
    ready = await adapter.readinessCheck();
    assert.deepEqual(ready.modelOptions.map(model => model.id), [ids[1]]);
    assert.match(ready.routeGaps[0].reason, /synthetic stale route/);
    stale = false;
    ready = await adapter.readinessCheck();
    assert.deepEqual(ready.modelOptions.map(model => model.id).sort(), [...ids].sort());
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
