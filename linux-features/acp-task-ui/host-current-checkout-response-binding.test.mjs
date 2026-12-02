import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  BINDING_STATES, RECONCILIATION_REASONS, RESPONSE_BINDING_SCHEMA, WIRE_STOP_REASONS,
  bindingRecord, createPromptResponseBinding, expectedSettlement,
} from './host-current-checkout-response-binding.mjs';

const binding = (overrides = {}) => createPromptResponseBinding({
  requestId: 7, jobId: 'job-1', sessionId: 'sess-1', ...overrides });

// The normalized terminal `core.mjs` produces for a given wire stop reason.
const core = (outcome, reason) => ({ outcome, reason, completeness: 'COMPLETE', admissible: outcome === 'SUCCEEDED' });

test('the binding vocabulary is fixed to the ACP wire values', () => {
  assert.equal(RESPONSE_BINDING_SCHEMA, 1);
  assert.deepEqual([...WIRE_STOP_REASONS], ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);
  assert.deepEqual([...BINDING_STATES], ['created', 'written', 'responded', 'errored', 'cancelled', 'transport-failure']);
  assert.ok(RECONCILIATION_REASONS.includes('cancelled-without-response'));
  assert.ok(RECONCILIATION_REASONS.includes('response-mismatched-id'));
});

test('the settlement table mirrors the core, including the cancel race', () => {
  assert.deepEqual(expectedSettlement({ stopReason: 'end_turn' }), { outcome: 'SUCCEEDED', reason: 'END_TURN' });
  assert.deepEqual(expectedSettlement({ stopReason: 'refusal' }), { outcome: 'BLOCKED', reason: 'AGENT_REFUSAL' });
  assert.deepEqual(expectedSettlement({ stopReason: 'max_tokens' }), { outcome: 'FAILED', reason: 'MAX_TOKENS' });
  assert.deepEqual(expectedSettlement({ stopReason: 'max_turn_requests' }),
    { outcome: 'FAILED', reason: 'MAX_TURN_REQUESTS' });
  // A parent cancel is CANCELLED; an unsolicited one is a failure.
  assert.deepEqual(expectedSettlement({ stopReason: 'cancelled', stopIntent: 'CANCEL_REQUESTED' }),
    { outcome: 'CANCELLED', reason: 'CANCELLED_BY_PARENT' });
  assert.deepEqual(expectedSettlement({ stopReason: 'cancelled' }),
    { outcome: 'FAILED', reason: 'UNSOLICITED_CANCEL' });
  // A cancel that the provider answered with something else is a race.
  assert.deepEqual(expectedSettlement({ stopReason: 'end_turn', stopIntent: 'CANCEL_REQUESTED' }),
    { outcome: 'CANCELLED', reason: 'CANCEL_RACE_UNRECONCILED' });
  // A host-refused tool can make the agent answer cancelled; that refusal is
  // host-solicited and must not reconcile as an unsolicited cancel.
  assert.deepEqual(expectedSettlement({ stopReason: 'cancelled', stopIntent: 'HOST_PERMISSION_REFUSED' }),
    { outcome: 'FAILED', reason: 'PERMISSION_REFUSED' });
  // A deadline that was answered still failed on time.
  assert.deepEqual(expectedSettlement({ stopReason: 'end_turn', stopIntent: 'DEADLINE_EXPIRED' }),
    { outcome: 'FAILED', reason: 'REQUEST_TIMEOUT' });
  assert.equal(expectedSettlement({ stopReason: 'interrupted' }), null);
});

test('a written request answered by its own response reconciles', () => {
  const b = binding();
  assert.equal(b.current(), 'created');
  b.markWritten({ at: '2026-11-01T00:00:00.000Z' });
  assert.equal(b.current(), 'written');
  assert.deepEqual(b.observeResponse({ id: 7, result: { stopReason: 'end_turn' } }),
    { accepted: true, reason: null, state: 'responded' });
  const reconciled = b.reconcile({ coreResult: core('SUCCEEDED', 'END_TURN') });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.reason, null);
  assert.equal(reconciled.binding.stopReason, 'end_turn');
  assert.equal(reconciled.binding.written, true);
  assert.match(reconciled.binding.digest, /^[a-f0-9]{64}$/);
});

test('a response for another request id is not this binding', () => {
  const b = binding();
  b.markWritten();
  assert.deepEqual(b.observeResponse({ id: 8, result: { stopReason: 'end_turn' } }),
    { accepted: false, reason: 'response-mismatched-id' });
  // The binding stays unanswered rather than adopting the foreign response.
  assert.equal(b.reconcile({ coreResult: core('SUCCEEDED', 'END_TURN') }).reason, 'response-missing');
});

test('a duplicate response is a protocol fault, not a retry', () => {
  const b = binding();
  b.markWritten();
  assert.equal(b.observeResponse({ id: 7, result: { stopReason: 'end_turn' } }).accepted, true);
  assert.deepEqual(b.observeResponse({ id: 7, result: { stopReason: 'end_turn' } }),
    { accepted: false, reason: 'response-duplicate' });
  assert.equal(b.reconcile({ coreResult: core('SUCCEEDED', 'END_TURN') }).reason, 'response-duplicate');
});

test('a malformed response is refused rather than guessed', () => {
  for (const response of [
    { id: 7 },
    { id: 7, result: { stopReason: 'interrupted' } },
    { id: 7, result: { stopReason: '' } },
    { id: -1, result: { stopReason: 'end_turn' } },
    { id: 7, result: null, error: null },
  ]) {
    const b = binding();
    b.markWritten();
    assert.equal(b.observeResponse(response).accepted, false, JSON.stringify(response));
  }
});

test('a transport failure is never rounded to a terminal', () => {
  const b = binding();
  b.markWritten();
  b.observeTransportFailure('socket closed');
  assert.equal(b.current(), 'transport-failure');
  const reconciled = b.reconcile({ coreResult: core('FAILED', 'OWNED_TRANSPORT_INTERRUPTED') });
  assert.equal(reconciled.ok, false);
  assert.equal(reconciled.reason, 'transport-failure');
  // A response that arrives after the failure cannot resurrect the binding.
  assert.equal(b.observeResponse({ id: 7, result: { stopReason: 'end_turn' } }).reason,
    'response-after-transport-failure');
});

test('a cancellation the provider never acknowledged stays unconfirmed', () => {
  const b = binding();
  b.markWritten();
  b.observeCancellation('owner cancelled');
  const reconciled = b.reconcile({ coreResult: core('CANCELLED', 'CANCELLED_BY_PARENT'), stopIntent: 'CANCEL_REQUESTED' });
  assert.equal(reconciled.ok, false);
  assert.equal(reconciled.reason, 'cancelled-without-response');
});

test('a cancellation the provider acknowledged reconciles as a parent cancel', () => {
  const b = binding();
  b.markWritten();
  b.observeCancellation('owner cancelled');
  b.observeResponse({ id: 7, result: { stopReason: 'cancelled' } });
  const reconciled = b.reconcile({ coreResult: core('CANCELLED', 'CANCELLED_BY_PARENT'), stopIntent: 'CANCEL_REQUESTED' });
  assert.equal(reconciled.ok, true);
  assert.deepEqual(reconciled.expected, { outcome: 'CANCELLED', reason: 'CANCELLED_BY_PARENT' });
});

test('a cancelled response after a host refusal reconciles as a host refusal', () => {
  const b = binding();
  b.markWritten();
  b.observeCancellation('permission refused');
  b.observeResponse({ id: 7, result: { stopReason: 'cancelled' } });
  const reconciled = b.reconcile({ coreResult: core('FAILED', 'PERMISSION_REFUSED'),
    stopIntent: 'HOST_PERMISSION_REFUSED' });
  assert.equal(reconciled.ok, true);
  assert.deepEqual(reconciled.expected, { outcome: 'FAILED', reason: 'PERMISSION_REFUSED' });
});

test('a normalized result that does not match the wire response is a mismatch', () => {
  const b = binding();
  b.markWritten();
  b.observeResponse({ id: 7, result: { stopReason: 'end_turn' } });
  // The core claims a refusal the wire response never carried.
  const mismatch = b.reconcile({ coreResult: core('BLOCKED', 'AGENT_REFUSAL') });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'outcome-mismatch');
  assert.equal(mismatch.expected, 'SUCCEEDED');
  assert.equal(mismatch.actual, 'BLOCKED');
  // The right outcome with the wrong reason is still a mismatch.
  const reasonMismatch = b.reconcile({ coreResult: core('SUCCEEDED', 'MAX_TOKENS') });
  assert.equal(reasonMismatch.reason, 'reason-mismatch');
});

test('a remote error reconciles only against a failed turn', () => {
  const b = binding();
  b.markWritten();
  assert.equal(b.observeResponse({ id: 7, error: { code: -32000, message: 'provider refused' } }).accepted, true);
  assert.equal(b.current(), 'errored');
  assert.equal(b.reconcile({ coreResult: core('FAILED', 'REMOTE_ERROR') }).ok, true);
  // A successful turn cannot have come from an error response.
  assert.equal(b.reconcile({ coreResult: core('SUCCEEDED', 'END_TURN') }).reason, 'outcome-mismatch');
  assert.equal(b.reconcile({ coreResult: core('FAILED', 'MAX_TOKENS') }).reason, 'reason-mismatch');
  const malformed = binding();
  malformed.markWritten();
  malformed.observeResponse({ id: 7, error: { code: -32000 } });
  assert.equal(malformed.reconcile({ coreResult: core('FAILED', 'REMOTE_ERROR') }).reason, 'response-malformed');
  const missingCode = binding();
  missingCode.markWritten();
  missingCode.observeResponse({ id: 7, error: { message: 'invalid' } });
  assert.equal(missingCode.reconcile({ coreResult: core('FAILED', 'REMOTE_ERROR') }).reason, 'response-malformed');
});

test('the core may refuse an empty successful turn, and that is the only override', () => {
  const b = binding();
  b.markWritten();
  b.observeResponse({ id: 7, result: { stopReason: 'end_turn' } });
  const overridden = b.reconcile({ coreResult: core('FAILED', 'EMPTY_RESULT') });
  assert.equal(overridden.ok, true);
  assert.equal(overridden.override, 'empty-result-override');
  // Any other divergence is still a mismatch.
  assert.equal(b.reconcile({ coreResult: core('FAILED', 'SOMETHING_ELSE') }).reason, 'outcome-mismatch');
});

test('an unwritten request proves nothing', () => {
  const b = binding();
  assert.equal(b.reconcile({ coreResult: core('SUCCEEDED', 'END_TURN') }).reason, 'not-written');
});

test('a missing or malformed core result is refused', () => {
  const b = binding();
  b.markWritten();
  b.observeResponse({ id: 7, result: { stopReason: 'end_turn' } });
  assert.equal(b.reconcile({}).reason, 'core-result-missing');
  assert.equal(b.reconcile({ coreResult: { outcome: 'SUCCEEDED' } }).reason, 'core-result-malformed');
  assert.equal(b.reconcile({ coreResult: { outcome: 1, reason: 2 } }).reason, 'core-result-malformed');
});

test('the durable record distinguishes a bound completion from a normalized one', () => {
  const bound = binding();
  bound.markWritten();
  bound.observeResponse({ id: 7, result: { stopReason: 'end_turn' } });
  const record = bindingRecord(bound.reconcile({ coreResult: core('SUCCEEDED', 'END_TURN') }));
  assert.equal(record.schema, RESPONSE_BINDING_SCHEMA);
  assert.equal(record.bound, true);
  assert.equal(record.requestId, 7);
  assert.equal(record.wireStopReason, 'end_turn');
  assert.match(record.bindingDigest, /^[a-f0-9]{64}$/);
  const unbound = binding();
  unbound.markWritten();
  assert.equal(bindingRecord(unbound.reconcile({ coreResult: core('SUCCEEDED', 'END_TURN') })).bound, false);
  assert.throws(() => bindingRecord({}), /reconciliation result/);
});

test('the binding refuses malformed identity up front', () => {
  assert.throws(() => createPromptResponseBinding({ requestId: -1, jobId: 'j', sessionId: 's' }), /requestId/);
  assert.throws(() => createPromptResponseBinding({ requestId: 1.5, jobId: 'j', sessionId: 's' }), /requestId/);
  assert.throws(() => createPromptResponseBinding({ requestId: 1, jobId: 'bad job', sessionId: 's' }), /required/);
  assert.throws(() => createPromptResponseBinding({ requestId: 1, jobId: 'j' }), /required/);
  const b = binding();
  assert.equal(b.requestId, 7);
  assert.equal(b.jobId, 'job-1');
  assert.equal(b.sessionId, 'sess-1');
});

test('a binding is only a binding when this module created it', async () => {
  const { createPromptResponseBinding, isPromptResponseBinding, bindingRecord } =
    await import('./host-current-checkout-response-binding.mjs');
  const binding = createPromptResponseBinding({ requestId: 7, jobId: 'job-1', sessionId: 'sess-1' });
  assert.equal(isPromptResponseBinding(binding), true);
  // A caller-built object with the same shape is not a binding.
  const forged = { requestId: 7, jobId: 'job-1', sessionId: 'sess-1',
    reconcile: () => ({ ok: true, requestId: 7, jobId: 'job-1', sessionId: 'sess-1',
      binding: { stopReason: 'end_turn', digest: 'a'.repeat(64) } }),
    record: () => ({ bound: true }) };
  assert.equal(isPromptResponseBinding(forged), false);
  // The record is derived from the binding's own reconciliation.
  binding.markWritten();
  binding.observeResponse({ id: 7, result: { stopReason: 'end_turn' } });
  const record = bindingRecord(binding.reconcile({ coreResult: { outcome: 'SUCCEEDED', reason: 'END_TURN' } }));
  assert.equal(record.bound, true);
  assert.equal(record.requestId, 7);
  assert.match(record.bindingDigest, /^[a-f0-9]{64}$/u);
  assert.equal(binding.record({ coreResult: { outcome: 'SUCCEEDED', reason: 'END_TURN' } }).bound, true);
});

test('an unbound binding cannot produce a bound record', async () => {
  const { createPromptResponseBinding, bindingRecord } =
    await import('./host-current-checkout-response-binding.mjs');
  const binding = createPromptResponseBinding({ requestId: 9, jobId: 'job-9', sessionId: 'sess-9' });
  // No response was observed, so reconciliation cannot be positive.
  const record = bindingRecord(binding.reconcile({ coreResult: { outcome: 'SUCCEEDED', reason: 'END_TURN' } }));
  assert.equal(record.bound, false);
});

test('the module belongs to the installed resource closure', async () => {
  const manifest = JSON.parse(await readFile(new URL('./feature.json', import.meta.url), 'utf8'));
  assert.ok(manifest.resources.some((row) => row.source === 'host-current-checkout-response-binding.mjs' &&
    row.target === '.codex-linux/features/acp-task-ui/host-current-checkout-response-binding.mjs'));
});
