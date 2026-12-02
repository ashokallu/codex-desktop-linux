import assert from 'node:assert/strict';
import test from 'node:test';
import { createAssignmentWitnessLedger } from './host-assignment-witness.mjs';

const job = { jobId: 'job', sessionId: 'session' };
const binding = { ...job, profile: 'profile', parentTask: 'parent', childId: 'child',
  assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1 };
const request = (id, tool = 'task_assignment_read', input = {}) => ({ sessionId: job.sessionId,
  toolCall: { toolCallId: id, status: 'pending', kind: tool === 'task_assignment_read' ? 'read' : 'other',
    _meta: { toolName: `mcp__codex-assignment__${tool}` }, rawInput: input },
  options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] });
const updates = id => [{ jobId: job.jobId, update: { toolCallId: id, sessionUpdate: 'tool_call', status: 'pending',
  rawInput: {}, _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } } }];
const peer = { assertCurrent(actual) { assert.deepEqual(actual, binding); } };

test('a verified peer consumes the exact observed call only once', () => {
  const ledger = createAssignmentWitnessLedger({ binding, assertJobCurrent() {} });
  assert.equal(ledger.admit(request('one'), job, updates('one')), 'allow');
  assert.equal(ledger.consume('task_assignment_read', { child_id: 'other' }, peer), null);
  assert.equal(ledger.consume('task_assignment_read', {}, { assertCurrent() { throw Error('foreign peer'); } }), null);
  const lease = ledger.consume('task_assignment_read', {}, peer);
  assert.ok(lease); assert.doesNotThrow(() => lease.assertCurrent());
  assert.equal(ledger.consume('task_assignment_read', {}, peer), null);
  lease.release(); assert.throws(() => lease.assertCurrent(), /expired/);
});

test('ambiguous identical pending calls are refused and no other job can use them', () => {
  const ledger = createAssignmentWitnessLedger({ binding, assertJobCurrent() {} });
  assert.equal(ledger.admit(request('one'), job, updates('one')), 'allow');
  assert.equal(ledger.admit(request('two'), job, updates('two')), null);
  assert.equal(ledger.admit(request('three'), { ...job, jobId: 'other' }, updates('three')), null);
  assert.equal(ledger.consume('task_assignment_read', {}, { assertCurrent: async () => true }), null);
  assert.ok(ledger.consume('task_assignment_read', {}, peer));
});

test('retirement, expiry and peer changes revoke an acquired witness', () => {
  let active = true, now = 0, peerActive = true;
  const ledger = createAssignmentWitnessLedger({ binding, assertJobCurrent() { if (!active) throw Error('retired'); }, now: () => now });
  assert.equal(ledger.admit(request('one'), job, updates('one')), 'allow');
  const lease = ledger.consume('task_assignment_read', {}, { assertCurrent() { if (!peerActive) throw Error('peer'); } });
  assert.ok(lease); peerActive = false; assert.throws(() => lease.assertCurrent());
  peerActive = true; now = 10000; assert.throws(() => lease.assertCurrent(), /expired/);
  active = false; assert.equal(ledger.admit(request('two'), job, updates('two')), null);
  ledger.retire(); assert.equal(ledger.consume('task_assignment_read', {}, peer), null);
});

test('a reentrant job retirement prevents the permission from being admitted', () => {
  let ledger;
  ledger = createAssignmentWitnessLedger({ binding, assertJobCurrent() { ledger.retire(); } });
  assert.equal(ledger.admit(request('one'), job, updates('one')), null);
  assert.equal(ledger.consume('task_assignment_read', {}, peer), null);
});

test('report matching ignores object key order but not content', () => {
  const ledger = createAssignmentWitnessLedger({ binding, assertJobCurrent() {} });
  const report = { operation_id: 'one', expected_assignment_revision: 1, expected_report_revision: 0, status: 'in_progress' };
  assert.equal(ledger.admit(request('one', 'task_assignment_report', report), job, updates('one')), 'allow');
  assert.equal(ledger.consume('task_assignment_report', { ...report, status: 'reported_done' }, peer), null);
  assert.ok(ledger.consume('task_assignment_report', { status: 'in_progress', expected_report_revision: 0,
    expected_assignment_revision: 1, operation_id: 'one' }, peer));
});
