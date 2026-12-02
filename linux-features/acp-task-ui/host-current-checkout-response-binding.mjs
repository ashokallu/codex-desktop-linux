// Bind a `session/prompt` request to the response that actually answered it.
//
// The current-checkout qualification record binds its terminal to a job id and a
// session id, and that terminal is the adapter's *normalized* core result. The
// wire response is gone by then: the core maps `stopReason` onto an outcome and a
// reason code, so a serialized terminal cannot show that a provider answered this
// request at all. That is the gap that holds signing and publication.
//
// This module keeps the missing half. It records the request id the transport
// observed on the outbound `session/prompt` frame, the response frame that
// carried the same id, and whether the two agree with the normalized core result.
// It never invents a terminal: a missing response, a transport failure, a
// cancellation the provider never acknowledged and a mismatched id all stay
// unconfirmed rather than being rounded to "finished".
//
// The reconciliation table mirrors `scripts/acp/core.mjs`, which settles a prompt
// from the wire `stopReason` plus the job's stop intent. A disagreement between
// the two is the signal that the normalized result did not come from this
// response.

import { createHash } from 'node:crypto';

export const RESPONSE_BINDING_SCHEMA = 1;

// `acp.schema.StopReason`: the only values a prompt response may carry.
export const WIRE_STOP_REASONS = Object.freeze(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);

export const BINDING_STATES = Object.freeze([
  'created', 'written', 'responded', 'errored', 'cancelled', 'transport-failure',
]);

export const RECONCILIATION_REASONS = Object.freeze([
  'not-written',
  'response-missing',
  'response-mismatched-id',
  'response-duplicate',
  'response-malformed',
  'response-after-transport-failure',
  'transport-failure',
  'cancelled-without-response',
  'cancelled-with-response',
  'core-result-missing',
  'core-result-malformed',
  'outcome-mismatch',
  'reason-mismatch',
  'empty-result-override',
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isRequestId = (value) => Number.isSafeInteger(value) && value >= 0;
const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value);

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

// What `core.mjs` settles for a given wire stop reason and stop intent. The
// `empty-result-override` case is separate: the core may turn a SUCCEEDED
// settlement into FAILED/EMPTY_RESULT when no text was observed.
export function expectedSettlement({ stopReason, stopIntent = 'NONE' } = {}) {
  if (stopIntent === 'DEADLINE_EXPIRED') return { outcome: 'FAILED', reason: 'REQUEST_TIMEOUT' };
  // The host refused a tool during the turn; an agent that ends the prompt
  // cancelled in response is failing because of that refusal, not because of
  // an unsolicited cancel. Mirror `core.mjs` `PERMISSION_REFUSED`.
  if (stopIntent === 'HOST_PERMISSION_REFUSED') return { outcome: 'FAILED', reason: 'PERMISSION_REFUSED' };
  if (stopReason === 'cancelled') {
    return stopIntent === 'CANCEL_REQUESTED'
      ? { outcome: 'CANCELLED', reason: 'CANCELLED_BY_PARENT' }
      : { outcome: 'FAILED', reason: 'UNSOLICITED_CANCEL' };
  }
  if (stopIntent === 'CANCEL_REQUESTED') return { outcome: 'CANCELLED', reason: 'CANCEL_RACE_UNRECONCILED' };
  if (stopReason === 'refusal') return { outcome: 'BLOCKED', reason: 'AGENT_REFUSAL' };
  if (stopReason === 'max_tokens') return { outcome: 'FAILED', reason: 'MAX_TOKENS' };
  if (stopReason === 'max_turn_requests') return { outcome: 'FAILED', reason: 'MAX_TURN_REQUESTS' };
  if (stopReason === 'end_turn') return { outcome: 'SUCCEEDED', reason: 'END_TURN' };
  return null;
}

// Only a binding this module created may satisfy the signing gate. A caller can
// build an object with the same methods, so the brand is the proof.
const PROMPT_RESPONSE_BINDINGS = new WeakSet();

export function isPromptResponseBinding(value) {
  return value !== null && typeof value === 'object' && PROMPT_RESPONSE_BINDINGS.has(value);
}

export function createPromptResponseBinding({ requestId, jobId, sessionId, writtenAt = null } = {}) {
  if (!isRequestId(requestId)) throw new TypeError('requestId must be a non-negative integer');
  if (!isId(jobId) || !isId(sessionId)) throw new TypeError('jobId and sessionId are required');
  const state = {
    state: 'created',
    written: false,
    writtenAt: null,
    respondedAt: null,
    stopReason: null,
    errorCode: null,
    errorClass: null,
    cancellation: null,
    transportFailure: null,
    response: null,
    duplicate: false,
  };

  function markWritten({ at = null } = {}) {
    if (state.written) return { written: true, state: state.state };
    state.written = true;
    state.writtenAt = at ?? new Date().toISOString();
    if (state.state === 'created') state.state = 'written';
    return { written: true, state: state.state };
  }

  // The response frame must carry this exact id. A response for another request
  // is not this binding, and a second response is a protocol fault, not a retry.
  function observeResponse({ id, result, error } = {}) {
    if (!isRequestId(id)) return { accepted: false, reason: 'response-malformed' };
    if (id !== requestId) return { accepted: false, reason: 'response-mismatched-id' };
    if (state.response !== null) { state.duplicate = true; return { accepted: false, reason: 'response-duplicate' }; }
    if (state.transportFailure !== null) return { accepted: false, reason: 'response-after-transport-failure' };
    const hasError = error !== undefined && error !== null;
    const hasResult = isObject(result);
    if (!hasError && !hasResult) return { accepted: false, reason: 'response-malformed' };
    if (hasError) {
      const code = isObject(error) && Number.isSafeInteger(error.code) ? error.code : null;
      state.errorCode = code;
      state.errorClass = code !== null && isObject(error) && typeof error.message === 'string' ? 'remote-error' : 'malformed-error';
      state.state = 'errored';
    } else {
      const stopReason = typeof result.stopReason === 'string' ? result.stopReason : null;
      if (!WIRE_STOP_REASONS.includes(stopReason)) return { accepted: false, reason: 'response-malformed' };
      state.stopReason = stopReason;
      state.state = 'responded';
    }
    state.respondedAt = new Date().toISOString();
    state.response = hasError ? { error: { code: state.errorCode, class: state.errorClass } }
      : { result: { stopReason: state.stopReason } };
    return { accepted: true, reason: null, state: state.state };
  }

  function observeCancellation(reason = null) {
    if (state.cancellation !== null) return { cancelled: true };
    state.cancellation = typeof reason === 'string' ? reason : 'cancel-requested';
    if (state.state === 'created' || state.state === 'written') state.state = 'cancelled';
    return { cancelled: true };
  }

  function observeTransportFailure(reason = null) {
    if (state.transportFailure !== null) return { failed: true };
    state.transportFailure = typeof reason === 'string' ? reason : 'transport-failure';
    if (state.state !== 'responded' && state.state !== 'errored') state.state = 'transport-failure';
    return { failed: true };
  }

  function snapshot() {
    const body = {
      schema: RESPONSE_BINDING_SCHEMA,
      requestId,
      jobId,
      sessionId,
      state: state.state,
      written: state.written,
      writtenAt: state.writtenAt,
      respondedAt: state.respondedAt,
      stopReason: state.stopReason,
      errorCode: state.errorCode,
      errorClass: state.errorClass,
      cancellation: state.cancellation,
      transportFailure: state.transportFailure,
      duplicate: state.duplicate,
    };
    return Object.freeze({ ...body, digest: createHash('sha256').update(stable(body)).digest('hex') });
  }

  // Decide whether this binding proves the normalized core result came from this
  // response. `coreResult` is the adapter's terminal; `stopIntent` is the job's
  // intent at settlement, which the core uses to distinguish a parent cancel
  // from an unsolicited one.
  function reconcile({ coreResult, stopIntent = 'NONE' } = {}) {
    const base = { requestId, jobId, sessionId, state: state.state, binding: snapshot() };
    if (!state.written) return { ok: false, reason: 'not-written', ...base };
    if (state.transportFailure !== null) return { ok: false, reason: 'transport-failure', ...base };
    if (state.response === null) {
      return { ok: false, reason: state.cancellation !== null ? 'cancelled-without-response' : 'response-missing', ...base };
    }
    if (state.duplicate) return { ok: false, reason: 'response-duplicate', ...base };
    if (!isObject(coreResult)) return { ok: false, reason: 'core-result-missing', ...base };
    const outcome = typeof coreResult.outcome === 'string' ? coreResult.outcome : null;
    const reason = typeof coreResult.reason === 'string' ? coreResult.reason : null;
    if (outcome === null || reason === null) return { ok: false, reason: 'core-result-malformed', ...base };

    if (state.errorClass !== null) {
      // A remote error settles as FAILED with a REMOTE_ERROR failure, not as a
      // successful turn. Anything else did not come from this response.
      if (state.errorClass !== 'remote-error') return { ok: false, reason: 'response-malformed', ...base };
      if (outcome !== 'FAILED') return { ok: false, reason: 'outcome-mismatch', expected: 'FAILED', actual: outcome, ...base };
      if (reason !== 'REMOTE_ERROR') return { ok: false, reason: 'reason-mismatch', expected: 'REMOTE_ERROR', actual: reason, ...base };
      return { ok: true, reason: null, expected: { outcome: 'FAILED', reason: 'REMOTE_ERROR' }, actual: { outcome, reason }, ...base };
    }

    const expected = expectedSettlement({ stopReason: state.stopReason, stopIntent });
    if (expected === null) return { ok: false, reason: 'response-malformed', ...base };
    if (outcome !== expected.outcome) {
      // The one legitimate divergence: the core refuses an empty successful turn.
      if (expected.outcome === 'SUCCEEDED' && outcome === 'FAILED' && reason === 'EMPTY_RESULT') {
        return { ok: true, reason: null, override: 'empty-result-override', expected, actual: { outcome, reason }, ...base };
      }
      return { ok: false, reason: 'outcome-mismatch', expected: expected.outcome, actual: outcome, ...base };
    }
    if (reason !== expected.reason) {
      return { ok: false, reason: 'reason-mismatch', expected: expected.reason, actual: reason, ...base };
    }
    return { ok: true, reason: null, expected, actual: { outcome, reason }, ...base };
  }

  const binding = Object.freeze({ requestId, jobId, sessionId, markWritten, observeResponse,
    observeCancellation, observeTransportFailure, reconcile, snapshot,
    current: () => state.state,
    // The record is derived from this binding's own reconciliation, not from a
    // function the caller supplies.
    record: (options) => bindingRecord(reconcile(options)) });
  PROMPT_RESPONSE_BINDINGS.add(binding);
  return binding;
}

// A durable, self-describing record for the qualification evidence. It carries
// the request id, the wire stop reason and the reconciliation verdict, so a later
// reader can tell a bound completion from a normalized one.
export function bindingRecord(reconciliation) {
  if (!isObject(reconciliation) || !isObject(reconciliation.binding)) {
    throw new TypeError('a reconciliation result is required');
  }
  return Object.freeze({
    schema: RESPONSE_BINDING_SCHEMA,
    requestId: reconciliation.requestId,
    jobId: reconciliation.jobId,
    sessionId: reconciliation.sessionId,
    bound: reconciliation.ok === true,
    reason: reconciliation.reason ?? null,
    wireStopReason: reconciliation.binding.stopReason,
    bindingDigest: reconciliation.binding.digest,
    expected: reconciliation.expected ?? null,
    actual: reconciliation.actual ?? null,
  });
}
