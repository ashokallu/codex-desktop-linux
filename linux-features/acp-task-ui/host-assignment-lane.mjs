import { createHash } from 'node:crypto';

// Source-only assignment lane. A trusted launcher must bind the exact parent,
// child and prompt generation and provide the coordinator and lifetime check.
// This module is not registered as an MCP server and does not authenticate a
// connecting process. Reports never modify the parent's task list.
const STATUS = new Set(['pending', 'in_progress', 'blocked', 'reported_done']);
// One store row holds the assignment; after 127 reports reuse the final
// report row while the durable operation receipts retain replay identities.
const MAX_REPORT_ROWS = 127;
const MAX_EXPECTED_REPORT_REVISION = 4094;
const ID = /^[a-f0-9]{32}$/u;
const OP = /^[A-Za-z0-9_-]{1,128}$/u;
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 &&
  !value.includes('\0') && Array.from(value).length <= limit && Buffer.from(value, 'utf8').toString('utf8') === value;
const validName = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/u.test(value);
const safeFailure = (code, delivery = 'not_applied') => ({ ok: false, code, delivery });
const keysOnly = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));

export function createAssignmentLane({ coordinator, binding, assertCurrent, scopeChildId = binding?.childId }) {
  if (!coordinator || typeof coordinator.start !== 'function' ||
      !keysOnly(binding, ['profile', 'parentTask', 'childId', 'assignmentId', 'assignmentRevision', 'jobGeneration']) ||
      !validName(binding.profile) || !validName(binding.parentTask) || !validName(binding.childId) || !validName(scopeChildId) ||
      typeof binding.assignmentId !== 'string' || !ID.test(binding.assignmentId) ||
      !Number.isSafeInteger(binding.assignmentRevision) || binding.assignmentRevision < 1 ||
      !Number.isSafeInteger(binding.jobGeneration) || binding.jobGeneration < 1 || typeof assertCurrent !== 'function')
    throw Error('invalid assignment lane binding');
  const identity = Object.freeze({ ...binding });
  const taskKey = createHash('sha256').update(JSON.stringify([identity.parentTask, scopeChildId,
    identity.assignmentId, identity.assignmentRevision])).digest('hex');
  const scope = Object.freeze({ profile: identity.profile, rootTask: `acp-assignment:${taskKey}` });
  let retired = false, initialized = false, generation = null;
  const active = new Set();
  const current = () => {
    if (retired) throw Error('assignment retired');
    const value = assertCurrent(identity);
    if (value !== undefined && value !== true) {
      if (value && typeof value.then === 'function') Promise.resolve(value).catch(() => {});
      throw Error('assignment lifetime check must be synchronous');
    }
  };
  const caller = peerCheck => {
    const check = () => {
      current();
      if (peerCheck !== null) {
        const value = peerCheck();
        if (value !== undefined && value !== true) {
          if (value && typeof value.then === 'function') Promise.resolve(value).catch(() => {});
          throw Error('assignment peer check must be synchronous');
        }
      }
    };
    if (typeof peerCheck?.verifyCurrent === 'function') check.verifyCurrent = async () => {
      check();
      const result = await peerCheck.verifyCurrent();
      if (result !== undefined && result !== true) throw Error('assignment peer verification failed');
      check();
    };
    return check;
  };
  function start(kind, input, check = current) {
    const handle = coordinator.start({ kind, scope, input, assertCurrent: check });
    active.add(handle);
    void handle.result.then(() => active.delete(handle), () => active.delete(handle));
    return handle;
  }
  async function initialize(summary, parentCheck, { requireExisting = false } = {}) {
    if (typeof requireExisting !== 'boolean') return safeFailure('invalid_assignment');
    if (!text(summary, 1500) || typeof parentCheck !== 'function' || retired) return safeFailure('invalid_assignment');
    const body = JSON.stringify({ version: 1, kind: 'assignment', assignmentRevision: identity.assignmentRevision, summary });
    const checkParent = () => {
      if (retired) throw Error('assignment retired');
      const value = parentCheck(identity);
      if (value !== undefined && value !== true) {
        if (value && typeof value.then === 'function') Promise.resolve(value).catch(() => {});
        throw Error('parent lifetime check must be synchronous');
      }
    };
    let handle;
    try {
      handle = start('update', { expectedGeneration: null, expectedRevision: 0, operationId: 'assignment-init',
        operations: [{ type: 'add', text: body }], ...(requireExisting ? { requireExisting: true } : {}) }, checkParent);
      const result = await handle.result;
      if (!result.ok) {
        if (result.code !== 'operation_conflict') return result;
        // A retained session from an older build may not have saved its
        // original summary in the child record. The assignment lane already
        // owns that immutable first row: recover it without changing it.
        const existing = await start('read', { offset: 0, limit: 1 }, checkParent).result;
        if (!existing.ok) return existing;
        try { checkParent(); } catch { return safeFailure('assignment_retired', 'unknown'); }
        const value = existing.value;
        if (!value || typeof value.generation !== 'string' || !ID.test(value.generation) ||
            !Number.isSafeInteger(value.revision) || value.revision < 1 ||
            !Array.isArray(value.items) || value.items.length !== 1) return safeFailure('assignment_corrupt');
        let first;
        try { first = JSON.parse(value.items[0].text); } catch { return safeFailure('assignment_corrupt'); }
        if (!keysOnly(first, ['version', 'kind', 'assignmentRevision', 'summary']) ||
            first.version !== 1 || first.kind !== 'assignment' || first.assignmentRevision !== identity.assignmentRevision ||
            !text(first.summary, 1500)) return safeFailure('assignment_corrupt');
        generation = value.generation; initialized = true;
        return { ok: true, assignmentRevision: identity.assignmentRevision };
      }
      try { checkParent(); } catch { return safeFailure('assignment_retired', 'unknown'); }
      if (typeof result.value?.generation !== 'string' || !ID.test(result.value.generation) || result.value.revision !== 1)
        return safeFailure('assignment_outcome_unknown', 'unknown');
      generation = result.value.generation; initialized = true;
      return { ok: true, assignmentRevision: identity.assignmentRevision };
    } catch { return safeFailure('assignment_unavailable', handle ? 'unknown' : 'not_applied'); }
  }
  async function read(peerCheck = null) {
    if (!initialized || retired || peerCheck !== null && typeof peerCheck !== 'function') return safeFailure('assignment_unavailable');
    try {
      const check = caller(peerCheck);
      const result = await start('read', { offset: 0, limit: 128 }, check).result;
      if (!result.ok) return result;
      if (check.verifyCurrent) await check.verifyCurrent();
      check();
      if (retired || !result.value || result.value.generation !== generation || !result.value.complete ||
          !Array.isArray(result.value.items) || !result.value.items.length ||
          !Number.isSafeInteger(result.value.revision) || result.value.revision < 1)
        return safeFailure('assignment_unavailable');
      const items = result.value.items.map(item => JSON.parse(item.text));
      const first = items[0];
      if (!keysOnly(first, ['version', 'kind', 'assignmentRevision', 'summary']) ||
          first.version !== 1 || first.kind !== 'assignment' || first.assignmentRevision !== identity.assignmentRevision ||
          !text(first.summary, 1500)) return safeFailure('assignment_corrupt');
      const reports = items.slice(1);
      if (reports.length !== Math.min(result.value.revision - 1, MAX_REPORT_ROWS) || reports.some(report =>
          !keysOnly(report, ['version', 'kind', 'status', 'summary', 'evidenceRefs']) ||
          report.version !== 1 || report.kind !== 'report' || !STATUS.has(report.status) ||
          report.summary !== null && !text(report.summary, 1200) || !Array.isArray(report.evidenceRefs) ||
          report.evidenceRefs.length > 4 || report.evidenceRefs.some(ref => !text(ref, 400))))
        return safeFailure('assignment_corrupt');
      return { ok: true, assignmentRevision: identity.assignmentRevision, reportRevision: result.value.revision - 1,
        assignmentSummary: first.summary, lastReport: reports.at(-1) ?? null, freshness: 'snapshot' };
    } catch { return safeFailure('assignment_unavailable'); }
  }
  async function report(input, peerCheck = null) {
    if (!initialized || retired || peerCheck !== null && typeof peerCheck !== 'function' ||
        !input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['operation_id', 'expected_assignment_revision', 'expected_report_revision', 'status', 'summary', 'evidence_refs'].includes(key)) ||
        typeof input.operation_id !== 'string' || !OP.test(input.operation_id) || input.operation_id === 'assignment-init' ||
        input.expected_assignment_revision !== identity.assignmentRevision ||
        !Number.isSafeInteger(input.expected_report_revision) || input.expected_report_revision < 0 || input.expected_report_revision > MAX_EXPECTED_REPORT_REVISION ||
        !STATUS.has(input.status) || input.summary != null && !text(input.summary, 1200) ||
        input.evidence_refs != null && (!Array.isArray(input.evidence_refs) || input.evidence_refs.length > 4 ||
          input.evidence_refs.some(ref => !text(ref, 400)))) return safeFailure('invalid_report');
    const body = JSON.stringify({ version: 1, kind: 'report', status: input.status,
      summary: input.summary ?? null, evidenceRefs: input.evidence_refs ?? [] });
    // Match the assignment store envelope, including worst-case JSON escaping.
    if (Buffer.byteLength(body) > 18 * 1024) return safeFailure('invalid_report');
    let handle, mutationStarted = false;
    try {
      const check = caller(peerCheck);
      let operation = { type: 'add', text: body };
      if (input.expected_report_revision >= MAX_REPORT_ROWS) {
        // Read the stable final row id first. The update still carries the
        // original expected revision, so a concurrent report cannot be lost.
        handle = start('read', { offset: 0, limit: 128 }, check);
        const snapshot = await handle.result;
        if (!snapshot.ok) return snapshot;
        if (check.verifyCurrent) await check.verifyCurrent();
        check();
        if (snapshot.value?.generation !== generation || !snapshot.value.complete ||
            !Array.isArray(snapshot.value.items) || snapshot.value.items.length !== MAX_REPORT_ROWS + 1 ||
            !ID.test(snapshot.value.items.at(-1)?.id ?? '')) return safeFailure('revision_conflict');
        operation = { type: 'update', itemId: snapshot.value.items.at(-1).id, text: body };
      }
      handle = start('update', { expectedGeneration: generation,
        expectedRevision: input.expected_report_revision + 1, operationId: input.operation_id,
        operations: [operation] }, check);
      mutationStarted = true;
      const result = await handle.result;
      if (!result.ok) return result;
      try { if (check.verifyCurrent) await check.verifyCurrent(); check(); }
      catch { return safeFailure('assignment_retired', 'unknown'); }
      if (!result.value || result.value.revision !== input.expected_report_revision + 2 ||
          typeof result.value.replayed !== 'boolean') return safeFailure('assignment_outcome_unknown', 'unknown');
      return { ok: true, assignmentRevision: identity.assignmentRevision,
        reportRevision: result.value.revision - 1, replayed: result.value.replayed, delivery: result.delivery };
    } catch { return safeFailure('assignment_unavailable', mutationStarted ? 'unknown' : 'not_applied'); }
  }
  function retire() {
    retired = true;
    const handles = [...active];
    for (const handle of handles) handle.retire();
    return { state: handles.length ? 'retirement_pending' : 'retired',
      settled: Promise.all(handles.map(handle => handle.result)) };
  }
  return Object.freeze({ initialize, read, report, retire });
}
