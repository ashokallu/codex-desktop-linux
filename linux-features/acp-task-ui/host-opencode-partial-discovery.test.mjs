import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOpenCodeMultiReadOnlyAdapter } from './host-opencode-adapter.mjs';

test('a slow OpenCode provider does not block a verified sibling catalog', async () => {
  const featureDir = await mkdtemp(path.join(os.tmpdir(), 'opencode-partial-'));
  const acpDir = fileURLToPath(new URL('../../scripts/acp/', import.meta.url));
  await symlink(acpDir, path.join(featureDir, 'acp'), 'dir');
  const revision = 'a'.repeat(64);
  let releaseSlow;
  const slow = new Promise(resolve => { releaseSlow = resolve; });
  let active = 0, maximum = 0, finished = 0;
  const started = new Set();
  const routes = [
    ['alibaba-token-plan/model', 'token-plan.ap-southeast-1.maas.aliyuncs.com:443', true],
    ['deepseek/model', 'api.deepseek.com:443', false],
    ['longcat/model', 'api.longcat.chat:443', false],
  ].map(([modelId, authority, isSlow]) => ({ modelId, authority, runtimeRevision: revision,
    runtime: {
      prerequisite: { modelId, connectAuthority: authority },
      verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true,
        confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision }),
      resolveReadOnlyTarget: async () => '/workspace',
      createConfinedInstance: async () => { throw new Error('not used'); },
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      probeModelOptions: async () => {
        active++; maximum = Math.max(maximum, active); started.add(modelId);
        try {
          if (isSlow) await slow;
          return { runtimeRevision: revision,
            modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
            modelOptions: [{ id: modelId, label: 'Model', effortOptions: [{ id: 'normal', label: 'Normal' }] }] };
        } finally { active--; finished++; }
      },
    },
  }));
  let adapter;
  try {
    adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir, routes, routeReadinessDeadlineMs: 100 });
    let timer;
    const result = await Promise.race([
      adapter.discoverModelOptions({ deadlineAt: Date.now() + 2_000 }),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 500); }),
    ]);
    clearTimeout(timer);
    assert.ok(result?.refreshed, 'a ready sibling must be returned while another provider is slow');
    assert.equal(result.partial, true);
    const readiness = await adapter.readinessCheck();
    assert.ok(readiness.modelOptions.some(model => model.id === 'deepseek/model'));
    for (let i = 0; i < 100 && !started.has('longcat/model'); i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(started.has('longcat/model'), 'another provider should use the free probe slot');
    assert.ok(maximum <= 2, 'discovery must retain its two-probe limit');
  } finally {
    releaseSlow();
    for (let i = 0; i < 100 && finished < started.size; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    if (adapter) await adapter.shutdown();
    await rm(featureDir, { recursive: true, force: true });
  }
});

test('a selected OpenCode provider moves ahead of queued background providers', async () => {
  const featureDir = await mkdtemp(path.join(os.tmpdir(), 'opencode-priority-'));
  const acpDir = fileURLToPath(new URL('../../scripts/acp/', import.meta.url));
  await symlink(acpDir, path.join(featureDir, 'acp'), 'dir');
  const revision = 'a'.repeat(64), started = [], releases = [];
  const routes = [
    ['alibaba-token-plan/model', 'token-plan.ap-southeast-1.maas.aliyuncs.com:443'],
    ['deepseek/model', 'api.deepseek.com:443'],
    ['longcat/model', 'api.longcat.chat:443'],
    ['minimax-coding-plan/model', 'api.minimax.io:443'],
  ].map(([modelId, authority], index) => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    releases.push(release);
    return { modelId, authority, runtimeRevision: revision, runtime: {
      prerequisite: { modelId, connectAuthority: authority },
      verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true,
        confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision }),
      resolveReadOnlyTarget: async () => '/workspace',
      createConfinedInstance: async () => { throw new Error('not used'); },
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      probeModelOptions: async () => {
        started.push(modelId);
        if (index < 2) await gate;
        return { runtimeRevision: revision,
          modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
          modelOptions: [{ id: modelId, label: 'Model', effortOptions: [{ id: 'normal', label: 'Normal' }] }] };
      },
    } };
  });
  let adapter;
  try {
    adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir, routes, routeReadinessDeadlineMs: 100 });
    const background = adapter.discoverModelOptions({ deadlineAt: Date.now() + 2_000 });
    for (let i = 0; i < 100 && started.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(started.length, 2);
    const selected = adapter.discoverModelOptions({ modelIds: ['minimax-coding-plan/model'], deadlineAt: Date.now() + 2_000 });
    releases[0]();
    for (let i = 0; i < 100 && !started.includes('minimax-coding-plan/model'); i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(started.includes('minimax-coding-plan/model'));
    assert.ok(!started.includes('longcat/model') ||
      started.indexOf('minimax-coding-plan/model') < started.indexOf('longcat/model'));
    releases[1]();
    assert.ok((await selected).refreshed);
    assert.ok((await background).refreshed);
  } finally {
    releases.forEach(release => release());
    if (adapter) await adapter.shutdown();
    await rm(featureDir, { recursive: true, force: true });
  }
});
