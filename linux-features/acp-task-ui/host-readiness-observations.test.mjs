// Host-level readiness observation evidence: the state fingerprint the panel
// keys cached verdicts by, runtime revision agreement, and resume
// availability. These are the host halves of WP2-11, WP2-15, WP2-16 and
// WP2-27; the evaluator contracts are covered in host-workflow-readiness.test.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { inspectHostWorkflowReadiness } from './host-workflow-readiness.mjs';

const modelOptions = [{ id: 'test-model', label: 'Test model',
  effortOptions: [{ id: 'high', label: 'High' }] }];
const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
const revisionA = 'a'.repeat(64);
const revisionB = 'b'.repeat(64);

async function fixture(t, { readRoutePausePolicy = null } = {}) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-readiness-obs-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const observed = { runtimeRevision: revisionA };
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store,
    ...(readRoutePausePolicy === null ? {} : { readRoutePausePolicy }) });
  service.registerAgentAdapter({
    kind: 'test-agent', label: 'Test agent',
    readOnlyRole: { admittedBy: 'provider-free test', roleId: 'test-readonly' },
    worktreeRole: { admittedBy: 'provider-free test', roleId: 'test-worktree' },
    resumeNeedsSessionHome: true,
    readinessCheck: async () => ({ eligible: true, status: 'ready',
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: observed.runtimeRevision, modelOptions,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`,
      connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: 'test-agent', model: 'test-model' }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true,
      nextJobId: 'job-2', messages: [] }),
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  t.after(async () => { await service.shutdown(); });
  async function seedChild({ status = 'running', runtimeRevision = revisionA,
    binding = true, sessionHomeIdentity = undefined } = {}) {
    const created = await store.create({
      parentTaskId: 'parent-1', agentKind: 'test-agent', targetMode: 'read-only',
      target: '/workspace', modelId: 'test-model', effortId: 'high',
      catalogRevision, runtimeRevision, actor: 'user', text: 'Investigate',
    });
    const childId = created.childId;
    if (binding) {
      await store.setBinding({ childId, sessionId: `session-${childId}`,
        connectionId: `conn-${childId}`, provider: 'test-agent', model: 'test-model',
        ...(sessionHomeIdentity === undefined ? {} : { sessionHomeIdentity }) });
    }
    await store.setStatus({ childId, status });
    return childId;
  }
  return { rootDir, store, service, observed, seedChild };
}

test('read and list expose a content-free observation revision that tracks child state', async (t) => {
  const f = await fixture(t);
  const childId = await f.seedChild();
  const read = await f.service.read({ conversationId: 'parent-1', childId });
  assert.equal(read.ok, true, read.error);
  assert.match(read.json.child.observationRevision, /^[a-f0-9]{64}$/,
    'read carries the host observation fingerprint');

  const listBefore = await f.service.list({ conversationId: 'parent-1' });
  const rowBefore = listBefore.json.children.find((row) => row.childId === childId);
  assert.match(rowBefore.observationRevision, /^[a-f0-9]{64}$/,
    'list rows carry the host observation fingerprint');
  assert.notEqual(rowBefore.observationRevision, read.json.child.observationRevision,
    'the list row and the exact read are distinct observations, not one cached value');

  await f.store.setStatus({ childId, status: 'cancelled' });
  const listAfter = await f.service.list({ conversationId: 'parent-1' });
  const rowAfter = listAfter.json.children.find((row) => row.childId === childId);
  assert.notEqual(rowAfter.observationRevision, rowBefore.observationRevision,
    'a child state change invalidates the observation fingerprint');
});

test('the observation revision also tracks the owner route-pause policy', async (t) => {
  let policy = { schemaVersion: 1, pausedKinds: [], allowedTuples: {} };
  const f = await fixture(t, { readRoutePausePolicy: () => ({ ok: true, policy, present: true }) });
  const childId = await f.seedChild();
  const before = (await f.service.read({ conversationId: 'parent-1', childId })).json.child;
  policy = { schemaVersion: 1, pausedKinds: ['some-other-kind'], allowedTuples: {} };
  const after = (await f.service.read({ conversationId: 'parent-1', childId })).json.child;
  assert.notEqual(after.observationRevision, before.observationRevision,
    'a route-pause policy change invalidates the observation fingerprint');
  assert.match(after.observationRevision, /^[a-f0-9]{64}$/);
});

test('send readiness fails when the observed runtime revision changed', async (t) => {
  const f = await fixture(t);
  const childId = await f.seedChild({ runtimeRevision: revisionA });
  // Refresh the live observation through the adapter readiness interface.
  await f.service.eligibleAgents({ fresh: true });
  const before = await f.service.inspectWorkflowReadiness({ conversationId: 'parent-1',
    workflow: 'send', childId, agentKind: 'test-agent', modelId: 'test-model', effortId: 'high' });
  assert.equal(before.ok, true, before.error);
  assert.equal(before.json.blockers.some((reason) => /does not match expected runtime revision/.test(reason)), false,
    'a matching runtime observation is not a revision mismatch');

  f.observed.runtimeRevision = revisionB;
  await f.service.eligibleAgents({ fresh: true });
  const after = await f.service.inspectWorkflowReadiness({ conversationId: 'parent-1',
    workflow: 'send', childId, agentKind: 'test-agent', modelId: 'test-model', effortId: 'high' });
  assert.equal(after.ok, true, after.error);
  assert.ok(after.json.blockers.some((reason) =>
    /does not match expected runtime revision/.test(reason) && reason.includes(revisionB)),
    'the changed observation is a hard readiness blocker');
  assert.match(after.json.observationRevision, /^[a-f0-9]{64}$/);
  assert.match(after.json.pausePolicyRevision, /^[a-f0-9]{64}$/);
});

test('route pause readiness uses the exact model and effort tuple', async (t) => {
  let policy = { schemaVersion: 1, pausedKinds: [],
    allowedTuples: { 'test-agent': [{ modelId: 'other-model', effortId: 'other-effort' }] } };
  const f = await fixture(t, { readRoutePausePolicy: () => ({ ok: true, policy, present: true }) });
  const childId = await f.seedChild();
  const query = { conversationId: 'parent-1', workflow: 'send', childId,
    agentKind: 'test-agent', modelId: 'test-model', effortId: 'high' };
  const paused = await f.service.inspectWorkflowReadiness(query);
  assert.equal(paused.ok, true, paused.error);
  assert.equal(paused.json.level, 'LOW');
  assert.ok(paused.json.blockers.some((reason) => /Agent route is paused by owner policy/.test(reason)),
    'a kind-level allow-list that omits this exact tuple is a pause');

  policy = { schemaVersion: 1, pausedKinds: [],
    allowedTuples: { 'test-agent': [{ modelId: 'test-model', effortId: 'high' }] } };
  const allowed = await f.service.inspectWorkflowReadiness(query);
  assert.equal(allowed.ok, true, allowed.error);
  assert.equal(allowed.json.blockers.some((reason) => /Agent route is paused by owner policy/.test(reason)),
    false, 'the exact allowed tuple is not paused');
  assert.ok(allowed.json.verifiedPrerequisites.some((reason) =>
    /Agent route is not paused/.test(reason)),
    JSON.stringify(allowed.json.unknownEvidence));
});

test('the trusted-host fallback observes boot-ID validity through the host context', async () => {
  let bootCalls = 0;
  let bootValid = true;
  const context = {
    trustedHostRoutes: () => [{ routeId: 'route-1', agentKind: 'test-agent',
      launchState: 'ready', runtimeDigest: revisionA }],
    verifyRuntimeDigest: () => true,
    isOsUidValid: () => true,
    isBootIdValid: () => { bootCalls += 1; return bootValid; },
    isWorkspaceIdentityValid: () => true,
  };
  const query = { workflow: 'start', grantStatus: 'active', grantVerified: true,
    agentKind: 'test-agent', modelId: 'test-model', effortId: 'high',
    targetMode: 'read-only', accessMode: 'trusted-full-host',
    draining: false, routePaused: false, projectRoot: null };

  const verified = await inspectHostWorkflowReadiness(context, query);
  assert.ok(bootCalls >= 1,
    'the fallback asks the host for boot-ID validity instead of a block-scoped value');
  assert.ok(verified.verifiedPrerequisites.some((reason) =>
    /Trusted-host route, digests, OS identity and workspace verified/.test(reason)),
    JSON.stringify(verified.unknownEvidence));

  bootValid = false;
  const changed = await inspectHostWorkflowReadiness(context, query);
  assert.ok(bootCalls >= 2, 'the fallback re-observes boot-ID validity');
  assert.ok(changed.blockers.some((reason) => /Host boot ID is invalid or changed/.test(reason)),
    JSON.stringify(changed.blockers));
});

test('resume readiness is LOW when the host cannot verify the session home', async (t) => {
  const f = await fixture(t);
  const childId = await f.seedChild({ status: 'failed', binding: true });
  const inspection = await f.service.inspectWorkflowReadiness({ conversationId: 'parent-1',
    workflow: 'resume', resumeChildId: childId, agentKind: 'test-agent',
    modelId: 'test-model', effortId: 'high' });
  assert.equal(inspection.ok, true, inspection.error);
  assert.equal(inspection.json.level, 'LOW');
  assert.ok(inspection.json.blockers.some((reason) =>
    /Resume is unavailable for the prior child session: session-home-unavailable/.test(reason)),
    'the host resume-availability hint becomes a visible blocker');
});