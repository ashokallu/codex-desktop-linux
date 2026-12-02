import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { createAssignmentLane } from './host-assignment-lane.mjs';
import { createAssignmentMcpHandlers } from './host-assignment-mcp.mjs';
import { createAssignmentWitnessLedger } from './host-assignment-witness.mjs';

const require = createRequire(import.meta.url);
const { createTaskListCoordinator } = require('../live-task-list/coordinator.js');
const { createTaskListStore } = require('../live-task-list/store.js');
const current = () => {};
const binding = { profile: 'profile', parentTask: 'parent', childId: 'child-a',
  assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1 };
const report = { operation_id: 'report-one', expected_assignment_revision: 1, expected_report_revision: 0,
  status: 'in_progress', summary: 'Checking the source', evidence_refs: ['source reference'] };
class FakeWorker extends EventEmitter {
  postMessage(message) { this.control = new Int32Array(message.control); }
  terminate() { queueMicrotask(() => this.emit('exit', 1)); return Promise.resolve(1); }
}

function fixture(t, factory) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-assignment-lane-test-'));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^acp-assignment-lane-test-/u);
    fs.rmSync(root, { recursive: true, force: false });
  });
  const workerFactory = factory ? file => factory(file, root) : undefined;
  const coordinator = createTaskListCoordinator({ root, storeKind: 'assignment', ...(workerFactory ? { workerFactory } : {}) });
  const lane = createAssignmentLane({ coordinator, binding, assertCurrent: current });
  return { root, coordinator, lane };
}

test('one child reads and reports only its own host-bound assignment', async t => {
  const { root, coordinator, lane } = fixture(t);
  assert.equal((await lane.initialize('Inspect the selected component', current)).ok, true);
  assert.deepEqual(await lane.read(), { ok: true, assignmentRevision: 1, reportRevision: 0,
    assignmentSummary: 'Inspect the selected component', lastReport: null, freshness: 'snapshot' });
  const first = await lane.report(report);
  assert.equal(first.ok, true); assert.equal(first.reportRevision, 1); assert.equal(first.replayed, false);
  const repeated = await lane.report(report);
  assert.equal(repeated.ok, true); assert.equal(repeated.reportRevision, 1); assert.equal(repeated.replayed, true);
  const changed = await lane.report({ ...report, summary: 'Conflicting replay' });
  assert.equal(changed.code, 'operation_conflict');
  const done = await lane.report({ ...report, operation_id: 'report-two', expected_report_revision: 1,
    status: 'reported_done', summary: 'Ready for parent review', evidence_refs: [] });
  assert.equal(done.reportRevision, 2);
  const view = await lane.read(); assert.equal(view.lastReport.status, 'reported_done');
  assert.equal(view.lastReport.summary, 'Ready for parent review');
  // A child report is held in a separate scope and cannot complete a parent row.
  assert.deepEqual(createTaskListStore(root).read({ profile: 'profile', rootTask: 'parent' }, current).items, []);
  const sibling = createAssignmentLane({ coordinator, binding: { ...binding, childId: 'child-b', assignmentId: 'b'.repeat(32) }, assertCurrent: current });
  assert.equal((await sibling.initialize('Different assignment', current)).ok, true);
  assert.equal((await sibling.read()).assignmentSummary, 'Different assignment');
  assert.equal((await sibling.read()).lastReport, null);
});

test('children cannot select another assignment or claim parent completion', async t => {
  const { lane } = fixture(t);
  assert.equal((await lane.initialize('Owned work', current)).ok, true);
  for (const input of [{ ...report, child_id: 'child-b' }, { ...report, parent_task: 'other' },
    { ...report, status: 'completed' }, { ...report, expected_assignment_revision: 2 },
    { ...report, operation_id: 'assignment-init' }, { ...report, summary: '\ud800' }]) {
    assert.equal((await lane.report(input)).code, 'invalid_report');
  }
  assert.equal((await lane.read()).reportRevision, 0);
});

test('schema-sized reports survive storage and reporting continues beyond 127 revisions', async t => {
  const { lane, coordinator } = fixture(t);
  assert.equal((await lane.initialize('Owned work', current)).ok, true);
  // The old 2 KiB row rejected a valid summary and four evidence references.
  // Control characters exercise JSON escaping as well as the raw byte limit.
  const large = { ...report, summary: '\u0001'.repeat(1200), evidence_refs: Array(4).fill('\u0002'.repeat(400)) };
  const first = await lane.report(large);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual((await lane.read()).lastReport.evidenceRefs, large.evidence_refs);
  for (let revision = 1; revision < 127; revision++) {
    const result = await lane.report({ ...report, operation_id: `report-${revision + 1}`,
      expected_report_revision: revision });
    assert.equal(result.reportRevision, revision + 1, JSON.stringify(result));
  }
  const next = { ...large, operation_id: 'report-128', expected_report_revision: 127 };
  const applied = await lane.report(next);
  assert.equal(applied.reportRevision, 128, JSON.stringify(applied));
  const replay = await lane.report(next);
  assert.equal(replay.reportRevision, 128); assert.equal(replay.replayed, true);
  const conflict = await lane.report({ ...next, summary: 'different' });
  assert.equal(conflict.code, 'operation_conflict');
  const stale = await lane.report({ ...next, operation_id: 'stale-128' });
  assert.equal(stale.code, 'revision_conflict');
  const view = await lane.read();
  assert.equal(view.reportRevision, 128); assert.equal(view.lastReport.summary, large.summary);
  assert.deepEqual(view.lastReport.evidenceRefs, large.evidence_refs);
  const later = await lane.report({ ...report, operation_id: 'report-129', expected_report_revision: 128 });
  assert.equal(later.reportRevision, 129);
  assert.equal((await lane.read()).lastReport.summary, report.summary);
  const unicode = { ...report, operation_id: 'unicode-130', expected_report_revision: 129,
    summary: '🚀'.repeat(1200), evidence_refs: Array(4).fill('🚀'.repeat(400)) };
  assert.equal((await lane.report(unicode)).reportRevision, 130);
  assert.equal((await lane.read()).lastReport.summary, unicode.summary);
  assert.equal((await lane.report({ ...unicode, operation_id: 'too-long', expected_report_revision: 130,
    summary: '🚀'.repeat(1201) })).code, 'invalid_report');
  const resumed = createAssignmentLane({ coordinator, binding: { ...binding, jobGeneration: 2 }, assertCurrent: current });
  assert.equal((await resumed.initialize('Owned work', current)).ok, true);
  assert.equal((await resumed.read()).reportRevision, 130);
  const oldReplay = await resumed.report(next);
  assert.equal(oldReplay.reportRevision, 128); assert.equal(oldReplay.replayed, true);
}, { timeout: 60000 });

test('a resumed job must obtain a fresh live host binding', async t => {
  const { coordinator } = fixture(t);
  let currentJob = 1;
  const check = identity => { if (identity.jobGeneration !== currentJob) throw Error('retired job'); };
  const old = createAssignmentLane({ coordinator, binding, assertCurrent: check });
  assert.equal((await old.initialize('Owned work', current)).ok, true);
  currentJob = 2;
  assert.equal((await old.report(report)).ok, false);
  const resumed = createAssignmentLane({ coordinator, binding: { ...binding, jobGeneration: 2 }, assertCurrent: check });
  assert.equal((await resumed.initialize('Owned work', current)).ok, true);
  assert.equal((await resumed.report(report)).ok, true);
});

test('a legacy resume recovers the original assignment without replacing it', async t => {
  const { coordinator, lane } = fixture(t);
  const original = 'a'.repeat(300);
  assert.equal((await lane.initialize(original, current)).ok, true);
  assert.equal((await lane.report(report)).ok, true);
  const resumed = createAssignmentLane({ coordinator, binding: { ...binding, jobGeneration: 2 }, assertCurrent: current });
  const recovered = await resumed.initialize('a'.repeat(160), current);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  const view = await resumed.read();
  assert.equal(view.assignmentSummary, original);
  assert.equal(view.reportRevision, 1);
  assert.equal(view.lastReport.summary, report.summary);
});

test('retiring an admitted report waits for its outcome and never promises it was not applied', async t => {
  let fake = false, worker;
  const { lane } = fixture(t, (file, root) => fake ? (worker = new FakeWorker()) : new Worker(file, { workerData: { root } }));
  assert.equal((await lane.initialize('Owned work', current)).ok, true);
  fake = true;
  const pending = lane.report(report);
  await new Promise(resolve => setImmediate(resolve));
  worker.emit('message', { type: 'commit-ready' });
  assert.equal(Atomics.load(worker.control, 0), 1);
  const retirement = lane.retire(); assert.equal(retirement.state, 'retirement_pending');
  worker.emit('message', { type: 'result', result: { ok: true, value: { revision: 2, replayed: false }, delivery: 'committed' } });
  worker.emit('exit', 0);
  assert.equal((await pending).delivery, 'unknown');
  assert.equal((await retirement.settled)[0].delivery, 'committed');
  assert.equal((await lane.read()).code, 'assignment_unavailable');
});

test('parent authority lost after initialization admission reports an unknown outcome', async t => {
  let worker, parentActive = true;
  const { lane } = fixture(t, () => (worker = new FakeWorker()));
  const pending = lane.initialize('Owned work', () => { if (!parentActive) throw Error('parent retired'); });
  await new Promise(resolve => setImmediate(resolve));
  worker.emit('message', { type: 'commit-ready' });
  assert.equal(Atomics.load(worker.control, 0), 1);
  parentActive = false;
  worker.emit('message', { type: 'result', result: { ok: true,
    value: { generation: 'a'.repeat(32), revision: 1, replayed: false }, delivery: 'committed' } });
  worker.emit('exit', 0);
  const result = await pending;
  assert.equal(result.ok, false); assert.equal(result.delivery, 'unknown');
  assert.equal((await lane.read()).code, 'assignment_unavailable');
});

test('MCP handlers require a peer witness and do not accept a child selector', async t => {
  const { lane } = fixture(t);
  assert.equal((await lane.initialize('Owned work', current)).ok, true);
  const witness = {}, lease = { assertCurrent() {} };
  const handlers = createAssignmentMcpHandlers({ lane, authenticatePeer: async value => value === witness ? lease : null });
  assert.deepEqual(handlers.listTools().tools.map(tool => tool.name), ['task_assignment_read', 'task_assignment_report']);
  const body = result => JSON.parse(result.content[0].text);
  assert.equal(body(await handlers.callTool('task_assignment_read', {}, {})).code, 'mcp_peer_unverified');
  assert.equal(body(await handlers.callTool('task_assignment_read', { child_id: 'child-b' }, witness)).code, 'invalid_arguments');
  const first = body(await handlers.callTool('task_assignment_read', {}, witness));
  assert.equal(first.assignmentSummary, 'Owned work');
  assert.equal(body(await handlers.callTool('task_assignment_report', { ...report, child_id: 'child-b' }, witness)).code, 'invalid_report');
  assert.equal(body(await handlers.callTool('task_assignment_report', report, witness)).reportRevision, 1);
  assert.equal(body(await handlers.callTool('task_assignment_read', {}, witness)).lastReport.status, 'in_progress');
});

test('an invalid peer lease is released when authentication is refused', async () => {
  let releases = 0;
  const handlers = createAssignmentMcpHandlers({ lane: { read() {}, report() {} },
    authenticatePeer: async () => ({ release() { releases++; } }) });
  const result = await handlers.callTool('task_assignment_read', {}, {});
  assert.equal(JSON.parse(result.content[0].text).code, 'mcp_peer_unverified');
  assert.equal(releases, 1);
});

test('assignment MCP consumes one exact live call witness and releases it after the report', async t => {
  const { lane } = fixture(t);
  assert.equal((await lane.initialize('Owned work', current)).ok, true);
  const job = { jobId: 'job', sessionId: 'session' }, fullBinding = { ...binding, ...job };
  const ledger = createAssignmentWitnessLedger({ binding: fullBinding, assertJobCurrent() {} });
  const peer = { assertCurrent(value) { assert.deepEqual(value, fullBinding); } };
  const updates = [{ jobId: job.jobId, update: { sessionUpdate: 'tool_call', toolCallId: 'call', status: 'pending',
    rawInput: {}, _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } } }];
  const permission = { sessionId: job.sessionId, toolCall: { toolCallId: 'call', kind: 'other', status: 'pending',
    _meta: { toolName: 'mcp__codex-assignment__task_assignment_report' }, rawInput: report },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] };
  assert.equal(ledger.admit(permission, job, updates), 'allow');
  const handlers = createAssignmentMcpHandlers({ lane, authenticatePeer: async (context, call) =>
    ledger.consume(call.name, call.args, context.peer) });
  const context = { peer };
  const result = await handlers.callTool('task_assignment_report', report, context);
  assert.equal(JSON.parse(result.content[0].text).reportRevision, 1);
  assert.equal(JSON.parse((await handlers.callTool('task_assignment_report', report, context)).content[0].text).code, 'mcp_peer_unverified');
  assert.equal((await lane.read()).lastReport.summary, report.summary);
});

test('MCP call arguments are captured before asynchronous peer verification', async () => {
  let resolve, matched, reported;
  const lease = new Promise(done => { resolve = done; });
  const handlers = createAssignmentMcpHandlers({
    lane: { async read() {}, async report(input) { reported = input.summary; return { ok: true }; } },
    authenticatePeer: async (_context, call) => { matched = call.args.summary; return await lease; },
  });
  const input = { ...report, summary: 'Original' };
  const pending = handlers.callTool('task_assignment_report', input, {});
  input.summary = 'Changed while verifying';
  resolve({ assertCurrent() {} });
  assert.equal((await pending).isError, undefined);
  assert.equal(matched, 'Original'); assert.equal(reported, 'Original');
});

test('a peer that retires during asynchronous publication verification cannot write', { timeout: 10000 }, async t => {
  const { lane } = fixture(t);
  assert.equal((await lane.initialize('Owned work', current)).ok, true);
  let active = true, verificationStarted, finishVerification;
  const entered = new Promise(resolve => { verificationStarted = resolve; });
  const handlers = createAssignmentMcpHandlers({ lane, authenticatePeer: async () => ({
    assertCurrent() { if (!active) throw Error('peer retired'); },
    verifyCurrent() {
      verificationStarted();
      return new Promise(resolve => { finishVerification = resolve; });
    },
  }) });
  const pending = handlers.callTool('task_assignment_report', report, {});
  await entered;
  active = false;
  finishVerification();
  const result = JSON.parse((await pending).content[0].text);
  assert.equal(result.ok, false);
  assert.equal(result.delivery, 'not_applied');
  assert.equal((await lane.read()).reportRevision, 0);
});

test('a peer that retires after report admission gets an unknown outcome', async t => {
  let fake = false, worker, peerActive = true;
  const { lane } = fixture(t, (file, root) => fake ? (worker = new FakeWorker()) : new Worker(file, { workerData: { root } }));
  assert.equal((await lane.initialize('Owned work', current)).ok, true);
  const handlers = createAssignmentMcpHandlers({ lane, authenticatePeer: async () => ({
    assertCurrent() { if (!peerActive) throw Error('peer retired'); },
  }) });
  fake = true;
  const pending = handlers.callTool('task_assignment_report', report, {});
  await new Promise(resolve => setImmediate(resolve));
  worker.emit('message', { type: 'commit-ready' });
  peerActive = false;
  worker.emit('message', { type: 'result', result: { ok: true, value: { revision: 2, replayed: false }, delivery: 'committed' } });
  worker.emit('exit', 0);
  const result = await pending;
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).delivery, 'unknown');
});

test('an unexpected report-handler failure does not claim that no report was applied', async () => {
  const handlers = createAssignmentMcpHandlers({ lane: { read() {}, async report() { throw Error('lost'); } },
    authenticatePeer: async () => ({ assertCurrent() {} }) });
  const result = await handlers.callTool('task_assignment_report', report, {});
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).delivery, 'unknown');
});
