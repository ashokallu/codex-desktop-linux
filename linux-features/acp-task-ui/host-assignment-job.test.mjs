// Job-lifetime binding for the assignment transport: retirement revokes
// witnesses, close tears down the socket, both idempotent, and a job-bound
// ledger refuses after release. Peer authentication itself is qualified
// separately (host-assignment-peer.test.mjs + gated Qwen feasibility);
// this test qualifies the lifecycle binding with a simple lease.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bindAssignmentToJob, startAssignmentMcpServer } from './host-assignment-launch.mjs';
import { createAssignmentWitnessLedger } from './host-assignment-witness.mjs';

const job = { jobId: 'bound-job', sessionId: 'bound-session' };
const binding = { profile: 'p', parentTask: 'parent', childId: 'child',
  assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, ...job };

test('job binding validates its inputs', () => {
  assert.throws(() => bindAssignmentToJob({}), /invalid assignment job binding/);
  assert.throws(() => bindAssignmentToJob({ server: { close() {} }, ledger: { retire() {} } }),
    /invalid assignment job binding/);
});

test('retire revokes witnesses; close unlinks the socket and is idempotent', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-job-bind-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 'agy-connect.sock');
  let active = true;
  const ledger = createAssignmentWitnessLedger({ binding,
    assertJobCurrent() { if (!active) throw Error('retired'); } });
  const updates = [{ jobId: job.jobId, update: { toolCallId: 'c', sessionUpdate: 'tool_call',
    status: 'pending', rawInput: {}, _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } } }];
  const permission = { sessionId: job.sessionId,
    toolCall: { toolCallId: 'c', status: 'pending', kind: 'read',
      _meta: { toolName: 'mcp__codex-assignment__task_assignment_read' }, rawInput: {} },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] };
  assert.equal(ledger.admit(permission, job, updates), 'allow');
  const peer = { assertCurrent() {} };
  const handlers = { listTools: () => ({ tools: [] }),
    callTool: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }) };
  const server = await startAssignmentMcpServer({ socketPath, handlers,
    authenticatePeer: async () => ({ assertCurrent() {} }),
    retireJob: () => ledger.retire(),
  });
  const bound = bindAssignmentToJob({ server, ledger, isJobReleased: () => !active });
  assert.equal(bound.isReleased(), false);
  // Retire (cancel/denial path): the admitted witness still consumes once,
  // then the ledger is dead.
  bound.retire();
  bound.retire();
  assert.equal(ledger.consume('task_assignment_read', {}, peer), null);
  active = false;
  assert.equal(bound.isReleased(), true);
  await bound.close();
  await bound.close();
  assert.equal(fs.existsSync(socketPath), false, 'close unlinks the socket');
});
