import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createChildJournal } from './child-task-journal.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createDurableRouteHealthStore, routeKey, routeTargetId } from './host-route-health.mjs';

const HASH = 'a'.repeat(64);

function serviceFixture(t, { runtimeAuthority = true, fallbackModel = false, checkPlanApproval = null } = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-health-service-'));
  const modelOptions = [
    { id: 'model-a', label: 'Model A', effortOptions: [{ id: 'high', label: 'High' }] },
    ...(fallbackModel ? [{ id: 'model-b', label: 'Model B',
      effortOptions: [{ id: 'high', label: 'High' }] }] : []),
  ];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore,
    ...(checkPlanApproval ? { checkPlanApproval } : {}) });
  host.registerAgentAdapter({
    kind: 'test-agent',
    label: 'Test agent',
    admission: { admittedBy: 'fixture', roleId: 'fixture-read-only', evidence: 'provider-free fixture' },
    readOnlyRole: { admittedBy: 'fixture', roleId: 'fixture-read-only', evidence: 'provider-free fixture' },
    readinessCheck: async () => ({
      eligible: true,
      status: 'ready',
      expectedVersion: '1',
      installedVersion: '1',
      expectedCliVersion: '1',
      installedCliVersion: '1',
      runtimeIdentityVerified: true,
      confinementVerified: true,
      runtimeRevision: HASH,
      ...(runtimeAuthority ? {
        verifiedRuntimeInputs: { provider: 'test-provider', runtimeDigest: HASH },
      } : {}),
      modelOptions,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async ({ selection }) => ({
      sessionId: `session-${selection.modelId}`,
      connectionId: 'connection-1',
      jobId: 'job-1',
      provider: 'test-provider',
      model: selection.modelId,
    }),
    sendMessage: async ({ text }) => {
      if (text.includes('route-health-generic-remote-error')) {
        return {
          messages: [],
          turnComplete: false,
          sessionClosed: true,
          cleanupComplete: true,
          terminalSummary: {
            outcome: 'FAILED',
            completeness: 'COMPLETE',
            reason: 'REMOTE_ERROR',
            failure: { code: 'REMOTE_ERROR', method: 'session/prompt', remoteCode: -32000 },
          },
        };
      }
      if (text.includes('route-health-transport-loss')) {
        return {
          messages: [],
          turnComplete: false,
          sessionClosed: true,
          cleanupComplete: true,
          terminalSummary: {
            outcome: 'FAILED',
            completeness: 'COMPLETE',
            reason: 'TRANSPORT_LOST',
            failure: { code: 'TRANSPORT_LOST', method: 'session/prompt' },
          },
        };
      }
      if (text.includes('route-health-confirmed-failure')) {
        return {
          messages: [],
          turnComplete: false,
          sessionClosed: true,
          cleanupComplete: true,
          terminalSummary: {
            outcome: 'BLOCKED',
            completeness: 'COMPLETE',
            reason: 'AGENT_REFUSAL',
            failure: { code: 'AGENT_REFUSAL', method: 'session/prompt' },
          },
        };
      }
      if (text.includes('route-health-uncertain-failure')) {
        return {
          messages: [],
          turnComplete: false,
          sessionClosed: true,
          cleanupComplete: false,
          terminalSummary: {
            outcome: 'FAILED',
            completeness: 'INCOMPLETE',
            reason: 'TRANSPORT_LOST',
            failure: { code: 'TRANSPORT_LOST', method: 'session/prompt' },
          },
        };
      }
      return {
        messages: [{ messageId: 'reply-1', actor: 'agent', text: 'done' }],
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: false,
        nextJobId: 'next-1',
      };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, jobId: 'job-1', descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  t.after(async () => {
    try { await host.shutdown(); } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
  });
  return { rootDir, host, store, catalogRevision, modelOptions };
}

async function sendAttempt(fixture, intentId, message = `fixture ${intentId}`) {
  const params = {
    conversationId: 'parent-1',
    agentKind: 'test-agent',
    message,
    targetMode: 'read-only',
    projectRoot: fixture.rootDir,
    intentId,
    completion: 'settled',
    agentConfig: {
      kind: 'test-agent',
      modelId: 'model-a',
      effortId: 'high',
      catalogRevision: fixture.catalogRevision,
      runtimeRevision: HASH,
    },
  };
  const token = await fixture.host.commitOwnerDirectSend(params);
  assert.equal(token.ok, true, JSON.stringify(token));
  const sent = await fixture.host.send({ ...params, ownerDirectToken: token.json.ownerDirectToken });
  return { sent, childId: sent.json?.childId ?? sent.childId ?? null };
}

async function sendSettled(fixture, intentId) {
  const result = await sendAttempt(fixture, intentId);
  const { sent } = result;
  assert.equal(sent.ok, true, JSON.stringify(sent));
  return result;
}

async function settledFrame(rootDir, childId) {
  const page = await createChildJournal({ rootDir, childId }).readPage();
  return page.entries.findLast(frame => frame.body.kind === 'dispatch-operation' &&
    frame.body.state === 'settled');
}

function expectedRoute(rootDir) {
  return {
    agentKind: 'test-agent',
    provider: 'test-provider',
    modelId: 'model-a',
    effortId: 'high',
    runtimeDigest: HASH,
    accessMode: 'read-only',
    targetId: routeTargetId(rootDir),
  };
}

test('the host settles the exact route once and selection consumes the persisted health', async t => {
  const fixture = serviceFixture(t);
  const first = await sendSettled(fixture, 'intent-one');
  const frame = await settledFrame(fixture.rootDir, first.childId);
  assert.ok(frame);
  assert.deepEqual(frame.body.route, expectedRoute(fixture.rootDir));
  assert.equal(frame.body.order.sequence, 1);

  const child = (await fixture.store.read({ childId: first.childId })).child;
  assert.equal(child.binding.runtimeDigest, HASH);
  const intent = await createChildTransferLedger({ rootDir: fixture.rootDir })
    .readSendIntent('parent-1', 'intent-one');
  assert.deepEqual(intent.settlementRoute, expectedRoute(fixture.rootDir));
  assert.equal(intent.settlementSequence, 1);

  const health = createDurableRouteHealthStore({ rootDir: fixture.rootDir });
  let view = await health.view();
  assert.equal(view.settlementCount, 1);
  assert.equal(view.snapshot(routeKey(expectedRoute(fixture.rootDir))).state, 'healthy');

  const second = await sendSettled(fixture, 'intent-two');
  assert.equal(second.sent.json.routeHealth.status, 'selected');
  assert.equal(second.sent.json.routeHealth.state, 'healthy');
  view = await health.view();
  assert.equal(view.settlementCount, 2);
  assert.equal(view.snapshot(routeKey(expectedRoute(fixture.rootDir))).attempts, 2);
  const replay = await health.recordSettlement({
    parentTaskId: 'parent-1',
    intentId: 'intent-two',
    followUp: false,
  });
  assert.equal(replay.attempts, 2);
  view = await health.view();
  assert.equal(view.settlementCount, 2);
  assert.equal(view.snapshot(routeKey(expectedRoute(fixture.rootDir))).attempts, 2);
});

test('missing runtime authority refuses route evidence instead of trusting a caller route', async t => {
  const fixture = serviceFixture(t, { runtimeAuthority: false });
  const sent = await sendSettled(fixture, 'intent-without-runtime');
  assert.equal(sent.sent.json.routeHealth.status, 'held');
  assert.equal(sent.sent.json.routeHealth.reason, 'host-runtime-binding-unavailable');

  const intent = await createChildTransferLedger({ rootDir: fixture.rootDir })
    .readSendIntent('parent-1', 'intent-without-runtime');
  assert.equal(intent.settlementIdentityUnavailable, true);
  assert.equal(intent.settlementSequence, null);
  const frame = await settledFrame(fixture.rootDir, sent.childId);
  assert.ok(frame);
  assert.equal(frame.body.route, undefined);
  assert.equal(frame.body.order, undefined);

  const health = createDurableRouteHealthStore({ rootDir: fixture.rootDir });
  await assert.rejects(health.recordSettlement({
    parentTaskId: 'parent-1',
    intentId: 'intent-without-runtime',
    route: expectedRoute(fixture.rootDir),
  }), /caller route keys/u);
  const held = await health.recordSettlement({
    parentTaskId: 'parent-1',
    intentId: 'intent-without-runtime',
  });
  assert.equal(held.status, 'held');
  assert.equal(held.reason, 'host-runtime-binding-unavailable');
  assert.equal((await health.view()).settlementCount, 0);
});

test('non-response failures stay held while genuine refusal failures reach cooldown', async t => {
  const fixture = serviceFixture(t);
  const generic = await sendAttempt(fixture, 'failure-generic',
    'fixture route-health-generic-remote-error');
  assert.equal(generic.sent.ok, false, JSON.stringify(generic.sent));
  assert.equal(generic.sent.delivery, 'uncertain');
  assert.equal(generic.sent.failureClass, undefined);
  const genericChild = (await fixture.store.read({ childId: generic.childId })).child;
  assert.equal(genericChild.status, 'failed');
  const genericIntent = await createChildTransferLedger({ rootDir: fixture.rootDir })
    .readSendIntent('parent-1', 'failure-generic');
  assert.equal(genericIntent.state, 'held');
  let health = createDurableRouteHealthStore({ rootDir: fixture.rootDir });
  assert.equal((await health.view()).settlementCount, 0);

  const transport = await sendAttempt(fixture, 'failure-transport',
    'fixture route-health-transport-loss');
  assert.equal(transport.sent.ok, false, JSON.stringify(transport.sent));
  assert.equal(transport.sent.delivery, 'uncertain');
  assert.equal(transport.sent.failureClass, undefined);
  const transportChild = (await fixture.store.read({ childId: transport.childId })).child;
  assert.equal(transportChild.status, 'failed');
  const transportIntent = await createChildTransferLedger({ rootDir: fixture.rootDir })
    .readSendIntent('parent-1', 'failure-transport');
  assert.equal(transportIntent.state, 'held');
  assert.equal((await health.view()).settlementCount, 0);

  const first = await sendAttempt(fixture, 'failure-one',
    'fixture route-health-confirmed-failure one');
  assert.equal(first.sent.ok, false, JSON.stringify(first.sent));
  assert.equal(first.sent.delivery, 'response-observed');
  assert.equal(first.sent.failureClass, 'provider-refusal');
  const firstChild = (await fixture.store.read({ childId: first.childId })).child;
  assert.equal(firstChild.status, 'failed');
  const firstIntent = await createChildTransferLedger({ rootDir: fixture.rootDir })
    .readSendIntent('parent-1', 'failure-one');
  assert.equal(firstIntent.state, 'settled');
  const firstFrame = await settledFrame(fixture.rootDir, first.childId);
  assert.ok(firstFrame);
  assert.deepEqual(firstFrame.body.route, expectedRoute(fixture.rootDir));

  let view = await health.view();
  let snapshot = view.snapshot(routeKey(expectedRoute(fixture.rootDir)));
  assert.equal(view.settlementCount, 1);
  assert.equal(snapshot.failures, 1);
  assert.equal(snapshot.lastFailureClass, 'provider-refusal');
  assert.equal(snapshot.cooling, false);

  const uncertain = await sendAttempt(fixture, 'failure-uncertain',
    'fixture route-health-uncertain-failure');
  assert.equal(uncertain.sent.ok, false, JSON.stringify(uncertain.sent));
  const uncertainChild = (await fixture.store.read({ childId: uncertain.childId })).child;
  assert.equal(uncertainChild.status, 'reconciliation-required');
  const uncertainIntent = await createChildTransferLedger({ rootDir: fixture.rootDir })
    .readSendIntent('parent-1', 'failure-uncertain');
  assert.equal(uncertainIntent.state, 'held');
  view = await health.view();
  assert.equal(view.settlementCount, 1);
  assert.equal(view.snapshot(routeKey(expectedRoute(fixture.rootDir))).failures, 1);

  const second = await sendAttempt(fixture, 'failure-two',
    'fixture route-health-confirmed-failure two');
  assert.equal(second.sent.ok, false, JSON.stringify(second.sent));
  assert.equal(second.sent.failureClass, 'provider-refusal');
  view = await health.view();
  snapshot = view.snapshot(routeKey(expectedRoute(fixture.rootDir)));
  assert.equal(view.settlementCount, 2);
  assert.equal(snapshot.failures, 2);
  assert.equal(snapshot.cooldownClass, 'provider-refusal');
  assert.equal(snapshot.cooling, true);
  for (const childId of [generic.childId, transport.childId, first.childId,
    uncertain.childId, second.childId]) {
    const child = (await fixture.store.read({ childId })).child;
    assert.equal(child.agentKind, 'test-agent');
    assert.equal(child.modelId, 'model-a');
  }
});

test('an owner-bound group skips only a cooling route while exact sends never substitute', async t => {
  const fixture = serviceFixture(t, { fallbackModel: true, checkPlanApproval: () => true });
  const config = modelId => ({ kind: 'test-agent', modelId, effortId: 'high',
    catalogRevision: fixture.catalogRevision, runtimeRevision: HASH });
  const configs = [config('model-a'), config('model-b')];
  const selection = {
    conversationId: 'group-parent',
    projectRoot: fixture.rootDir,
    agentKinds: ['test-agent'],
    agentConfigs: configs,
    selectionGroups: [{
      id: 'ordinary-main',
      members: [
        { kind: 'test-agent', modelId: 'model-a', effortId: 'high' },
        { kind: 'test-agent', modelId: 'model-b', effortId: 'high' },
      ],
    }],
  };
  const unauthorized = await fixture.host.prepareGrant({ ...selection,
    selectionGroups: [{ id: 'ordinary-main', members: [
      selection.selectionGroups[0].members[0],
      { kind: 'test-agent', modelId: 'model-c', effortId: 'high' },
    ] }],
  });
  assert.equal(unauthorized.ok, false);
  assert.match(unauthorized.error, /not an authorized exact tuple/u);
  const prepared = await fixture.host.prepareGrant(selection);
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.deepEqual(prepared.json.selectionGroups, selection.selectionGroups);
  const committed = await fixture.host.grantCommit({ ...selection,
    threadId: 'group-parent', turnId: 'turn-1', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, JSON.stringify(committed));
  assert.deepEqual(committed.json.selectionGroups, selection.selectionGroups);

  await sendAttempt(fixture, 'group-cool-one', 'fixture route-health-confirmed-failure one');
  await sendAttempt(fixture, 'group-cool-two', 'fixture route-health-confirmed-failure two');
  const routeA = routeKey({ ...expectedRoute(fixture.rootDir), modelId: 'model-a' });
  const routeB = routeKey({ ...expectedRoute(fixture.rootDir), modelId: 'model-b' });
  const health = createDurableRouteHealthStore({ rootDir: fixture.rootDir });
  assert.equal((await health.view()).snapshot(routeA).cooling, true);

  const call = (selectionGroupId, sourceCallId, exact = {}) => fixture.host.codexSend({
    conversationId: 'group-parent',
    sourceThreadId: 'group-parent',
    sourceTurnId: 'turn-1',
    sourceHostId: 'local',
    sourceCallId,
    message: 'fixture ordinary selection',
    targetMode: 'read-only',
    ...(selectionGroupId ? { selectionGroupId } : {}),
    ...exact,
  });
  const exact = await call(null, 'exact-a', { agentKind: 'test-agent', modelId: 'model-a',
    effortId: 'high', completion: 'settled', intentId: 'exact-intent' });
  assert.equal(exact.ok, false, JSON.stringify(exact));
  assert.equal(exact.code, 'route_health_ineligible');

  const grouped = await call('ordinary-main', 'grouped-send', { completion: 'settled', intentId: 'group-intent' });
  assert.equal(grouped.ok, true, JSON.stringify(grouped));
  const child = (await fixture.store.read({ childId: grouped.json.childId })).child;
  assert.equal(child.modelId, 'model-b');
  assert.equal((await health.view()).snapshot(routeB).state, 'healthy');
  assert.equal((await health.view()).snapshot(routeA).cooling, true);
});
