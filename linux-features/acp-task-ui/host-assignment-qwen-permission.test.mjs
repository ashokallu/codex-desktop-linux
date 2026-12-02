import assert from 'node:assert/strict';
import test from 'node:test';
import { qwenAssignmentPermission } from './host-assignment-qwen-permission.mjs';
import { qwenProjectToolPermission } from './host-qwen-native.mjs';

const job = { jobId: 'job', sessionId: 'session' };
const update = { sessionUpdate: 'tool_call', toolCallId: 'call', status: 'pending', rawInput: {},
  _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } };
const updates = [{ jobId: job.jobId, update }];
const permission = (tool, input) => ({ sessionId: job.sessionId, toolCall: { toolCallId: 'call', kind: 'other',
  status: 'pending', _meta: { toolName: `mcp__codex-assignment__${tool}` }, rawInput: input },
  options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] });
const report = { operation_id: 'report_one', expected_assignment_revision: 1, expected_report_revision: 0,
  status: 'in_progress', summary: 'Progress', evidence_refs: ['source'] };

test('only a current exact assignment read or report receives one allow-once decision', () => {
  for (const request of [permission('task_assignment_read', {}), permission('task_assignment_report', report)]) {
    const approved = new Set();
    assert.equal(qwenAssignmentPermission(request, job, updates, approved), 'allow-once');
    assert.equal(qwenAssignmentPermission(request, job, updates, approved), null);
    assert.equal(qwenAssignmentPermission(request, { ...job, jobId: 'other' }, updates, new Set()), null);
    assert.equal(qwenAssignmentPermission(request, job, [...updates, updates[0]], new Set()), null);
  }
  const read = permission('task_assignment_read', {});
  read.toolCall.kind = 'read';
  assert.equal(qwenAssignmentPermission(read, job, updates, new Set()), 'allow-once');
  const edit = permission('task_assignment_report', report);
  edit.toolCall.kind = 'edit';
  assert.equal(qwenAssignmentPermission(edit, job, updates, new Set()), 'allow-once');
  assert.equal(qwenAssignmentPermission(permission('task_assignment_report', { ...report, expected_report_revision: 128 }),
    job, updates, new Set()), 'allow-once');
  const shared = new Set(), unannotated = permission('task_assignment_read', {});
  assert.equal(qwenAssignmentPermission(unannotated, job, updates, shared), 'allow-once');
  assert.equal(qwenProjectToolPermission(unannotated, job, updates, shared, ['codex-assignment']), null);
});

test('foreign tools, parent selectors, completion claims and malformed reports are refused', () => {
  const attempts = [
    permission('shell', { command: 'pwd' }),
    { ...permission('task_assignment_read', {}), toolCall: { ...permission('task_assignment_read', {}).toolCall,
      _meta: { toolName: 'mcp__codex-project-tools__shell' }, rawInput: { command: 'pwd' } } },
    permission('task_assignment_read', { child_id: 'other' }),
    permission('task_assignment_report', { ...report, child_id: 'other' }),
    permission('task_assignment_report', { ...report, status: 'completed' }),
    permission('task_assignment_report', { ...report, operation_id: 'assignment-init' }),
    permission('task_assignment_report', { ...report, expected_report_revision: 4095 }),
    permission('task_assignment_report', { ...report, summary: '\ud800' }),
    permission('task_assignment_report', { ...report, evidence_refs: Array(5).fill('ref') }),
    { ...permission('task_assignment_report', report), toolCall: { ...permission('task_assignment_report', report).toolCall, kind: 'read' } },
    { ...permission('task_assignment_read', {}), options: [null] },
    { ...permission('task_assignment_read', {}), toolCall: { ...permission('task_assignment_read', {}).toolCall, toolCallId: 'bad\0id' } },
  ];
  const approved = new Set();
  for (const request of attempts) assert.equal(qwenAssignmentPermission(request, job, updates, approved), null);
  assert.equal(qwenAssignmentPermission(permission('task_assignment_read', {}), { ...job, sessionId: undefined }, updates, new Set()), null);
  assert.equal(qwenAssignmentPermission(permission('task_assignment_report', report), job, updates, approved), 'allow-once');
});
