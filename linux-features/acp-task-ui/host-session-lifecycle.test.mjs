import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveSessionLifecycle, isoTime, promptStagesFor } from './host-session-lifecycle.mjs';

const now = Date.parse('2026-01-01T00:00:10.000Z');
const prompt = { messageId: 'prompt-1', createdAt: '2026-01-01T00:00:00.000Z' };
const stage = (name) => [{ stage: name, at: '2026-01-01T00:00:05.000Z' }];

test('reports prompt delivery and elapsed time without claiming provider acceptance', () => {
  const result = deriveSessionLifecycle({ status: 'running', prompt,
    stages: stage('local-write-complete'), now });
  assert.equal(result.phase, 'waiting-provider');
  assert.equal(result.scope, 'prompt');
  assert.equal(result.phaseElapsedMs, 5_000);
  assert.equal(result.elapsedMs, 10_000);
  assert.equal(result.providerAcceptance, 'unconfirmed');
});

test('unverified streamed output is session-scoped even after a local write', () => {
  const result = deriveSessionLifecycle({ status: 'running', prompt,
    stages: stage('local-write-complete'), durableBytes: 5, now });
  assert.equal(result.phase, 'working');
  assert.equal(result.scope, 'session');
  assert.equal(result.providerAcceptance, 'unconfirmed');
  const response = deriveSessionLifecycle({ status: 'running', prompt,
    stages: stage('response-observed'), now });
  assert.equal(response.scope, 'prompt');
  assert.equal(response.providerAcceptance, 'observed');
});

test('failures before a response do not imply provider acceptance', () => {
  for (const name of ['failed-unconfirmed', 'write-denied']) {
    const result = deriveSessionLifecycle({ status: 'failed', prompt, stages: stage(name), now });
    assert.equal(result.phase, 'failed');
    assert.equal(result.providerAcceptance, 'unconfirmed');
  }
  const afterResponse = deriveSessionLifecycle({ status: 'failed', prompt,
    stages: stage('failed-after-response'), now });
  assert.equal(afterResponse.providerAcceptance, 'observed');
  const unscoped = deriveSessionLifecycle({ status: 'failed', prompt, now });
  assert.equal(unscoped.providerAcceptance, 'unknown');
});

test('old milestones cannot describe a new prompt and session activity stays unbound', () => {
  const old = { phase: 'prompt-write-complete', at: '2025-12-31T23:59:59.000Z' };
  const unknown = deriveSessionLifecycle({ status: 'running', prompt, milestone: old, now });
  assert.equal(unknown.phase, 'unknown');
  const active = deriveSessionLifecycle({ status: 'running', prompt, milestone: old,
    sessionActivityAt: now - 2_000, now });
  assert.equal(active.phase, 'working');
  assert.equal(active.scope, 'session');
  assert.equal(active.phaseElapsedMs, 2_000);
  assert.equal(active.providerAcceptance, 'unconfirmed');
});

test('a recorded prompt does not hide a newer startup milestone', () => {
  const result = deriveSessionLifecycle({ status: 'starting', prompt,
    stages: [{ stage: 'recorded', at: '2026-01-01T00:00:01.000Z' }],
    milestone: { phase: 'acp-initialize-begin', at: '2026-01-01T00:00:05.000Z' }, now });
  assert.equal(result.phase, 'protocol-initialize');
  assert.equal(result.phaseElapsedMs, 5_000);
  assert.equal(result.providerAcceptance, 'not-applicable');
});

test('cancelled prompt evidence is distinct from closing an idle completed session', () => {
  for (const observed of [false, true]) {
    const stages = stage(observed ? 'failed-after-response' : 'failed-unconfirmed');
    const result = deriveSessionLifecycle({ status: 'cancelled', prompt, stages, promptCancelled: true, now });
    assert.equal(result.phase, 'failed');
    assert.equal(result.terminalCause, 'cancelled');
    assert.equal(result.providerAcceptance, observed ? 'observed' : 'unconfirmed');
    assert.equal(result.elapsedMs, 5_000);
    assert.equal(deriveSessionLifecycle({ status: 'cancelled', prompt, stages, promptCancelled: true, now: now + 60_000 }).elapsedMs, 5_000);
  }
  const completed = deriveSessionLifecycle({ status: 'cancelled', prompt, stages: stage('complete'), now });
  assert.equal(completed.phase, 'complete');
  assert.equal(completed.elapsedMs, 5_000);
});

test('terminal startup without a prompt settlement does not invent an elapsed duration', () => {
  for (const status of ['failed', 'cancelled', 'succeeded']) {
    const result = deriveSessionLifecycle({ status, prompt, stages: stage('recorded'), now });
    assert.equal(result.elapsedMs, null);
    assert.equal(deriveSessionLifecycle({ status, prompt, stages: stage('recorded'), now: now + 60_000 }).elapsedMs, null);
  }
});

test('startup milestones and prompt activity retain their actual time and scope', () => {
  const started = deriveSessionLifecycle({ status: 'starting', createdAt: now - 10_000,
    milestone: { phase: 'session-create-begin', at: '2026-01-01T00:00:05.000Z' }, now });
  assert.equal(started.phase, 'session-creation');
  assert.equal(started.phaseElapsedMs, 5_000);
  assert.equal(started.elapsedMs, 10_000);
  for (const [milestonePhase, expected] of [
    ['review-snapshot-begin', 'review-snapshot'],
    ['review-identity-begin', 'review-identity'],
    ['review-persist-begin', 'review-persistence'],
    ['review-capture-complete', 'host-queue'],
    ['runtime-verification-begin', 'runtime-verification'],
    ['adapter-transport-begin', 'transport-launch'],
    ['acp-initialize-begin', 'protocol-initialize'],
    ['acp-authenticate-begin', 'protocol-authentication'],
    ['acp-session-begin', 'session-open'],
    ['acp-configuration-begin', 'model-configuration'],
  ]) {
    const stage = deriveSessionLifecycle({ status: 'starting', createdAt: now - 10_000,
      milestone: { phase: milestonePhase, at: '2026-01-01T00:00:05.000Z' }, now });
    assert.equal(stage.phase, expected);
    assert.equal(stage.phaseElapsedMs, 5_000);
    assert.equal(stage.providerAcceptance, 'not-applicable');
  }
  assert.deepEqual(promptStagesFor({ activity: [
    { messageId: 'other', stage: 'complete', at: 'ignored' },
    { messageId: 'prompt-1', stage: 'recorded', at: 'kept' },
  ] }, 'prompt-1'), [{ stage: 'recorded', at: 'kept' }]);
  assert.equal(isoTime(Number.POSITIVE_INFINITY), null);
});
