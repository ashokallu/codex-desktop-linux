// Focused production-boundary tests for the ACP task-assignment channel.
// These assert the honest unavailable status and the progress-only,
// single-child scoping contract. The offline Qwen fixtures that use a
// test-only verifier are never production proof and are not invoked here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ASSIGNMENT_TRANSPORT_STATUS, createAssignmentTransport } from './host-assignment-transport.js';
import { createAssignmentLane } from './host-assignment-lane.mjs';
import { ASSIGNMENT_MCP_TOOLS, createAssignmentMcpHandlers } from './host-assignment-mcp.mjs';

const require = createRequire(import.meta.url);
const { createTaskListCoordinator } = require('../live-task-list/coordinator.js');

test('assignment transport stays unavailable without a packaged verifier', async () => {
  assert.equal(ASSIGNMENT_TRANSPORT_STATUS.available, false);
  assert.equal(ASSIGNMENT_TRANSPORT_STATUS.reason, 'production_peer_witness_packaging_pending');
  assert.ok(ASSIGNMENT_TRANSPORT_STATUS.missing.some(item => item.includes('packaged verifier binary')));
  assert.ok(ASSIGNMENT_TRANSPORT_STATUS.missing.some(item => item.includes('trusted expectations')));
  await assert.rejects(createAssignmentTransport(), error => error?.code === 'assignment_transport_unavailable');
  await assert.rejects(createAssignmentTransport({ verifierPath: '/no/such/verifier' }),
    error => error?.code === 'assignment_transport_unavailable');
});

test('assignment transport accepts a complete host-provided peer binding', async t => {
  const root = fs.mkdtempSync('/tmp/acp-sock-');
  let server;
  t.after(async () => {
    await server?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const socketPath = path.join(root, 'agy-connect.sock');
  server = await createAssignmentTransport({
    verifierPath: '/no/such/verifier',
    getCandidate: () => null,
    handlers: { listTools: () => ({ tools: [] }), callTool: () => ({}) },
    socketPath,
  });
  assert.equal(fs.statSync(socketPath).isSocket(), true);
});

test('MCP surface is progress-only: no sibling, parent, shell or filesystem tools', () => {
  assert.deepEqual(ASSIGNMENT_MCP_TOOLS.map(tool => tool.name), ['task_assignment_read', 'task_assignment_report']);
  assert.ok(ASSIGNMENT_MCP_TOOLS.every(tool => Object.keys(tool.inputSchema.properties ?? {})
    .every(key => !['child_id', 'parent_task', 'command', 'file_path', 'shell'].includes(key))));
  assert.ok(ASSIGNMENT_MCP_TOOLS.find(tool => tool.name === 'task_assignment_report')
    .description.includes('does not complete a parent task'));
});

test('without a peer witness every call is refused and no report is applied', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-assignment-transport-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const coordinator = createTaskListCoordinator({ root });
  const lane = createAssignmentLane({ coordinator,
    binding: { profile: 'profile', parentTask: 'parent', childId: 'child-a',
      assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1 },
    assertCurrent() {} });
  assert.equal((await lane.initialize('Owned work', () => {})).ok, true);
  const handlers = createAssignmentMcpHandlers({ lane });
  const read = await handlers.callTool('task_assignment_read', {}, {});
  assert.equal(JSON.parse(read.content[0].text).code, 'mcp_peer_unverified');
  assert.equal(read.isError, true);
  const report = await handlers.callTool('task_assignment_report',
    { operation_id: 'try', expected_assignment_revision: 1, expected_report_revision: 0, status: 'in_progress' }, {});
  assert.equal(JSON.parse(report.content[0].text).code, 'mcp_peer_unverified');
  assert.equal((await lane.read()).reportRevision, 0, 'unwitnessed attempts must not advance the log');
});

test('a witnessed child cannot select siblings, claim parents, or use completed status', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-assignment-transport-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const coordinator = createTaskListCoordinator({ root });
  const binding = { profile: 'profile', parentTask: 'parent', childId: 'child-a',
    assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1 };
  const lane = createAssignmentLane({ coordinator, binding, assertCurrent() {} });
  assert.equal((await lane.initialize('Owned work', () => {})).ok, true);
  const witness = {};
  const handlers = createAssignmentMcpHandlers({ lane,
    authenticatePeer: async value => value === witness ? { assertCurrent() {} } : null });
  const body = result => JSON.parse(result.content[0].text);
  assert.equal(body(await handlers.callTool('task_assignment_report',
    { operation_id: 'x', expected_assignment_revision: 1, expected_report_revision: 0,
      status: 'in_progress', child_id: 'child-b' }, witness)).code, 'invalid_report');
  assert.equal(body(await handlers.callTool('task_assignment_report',
    { operation_id: 'x', expected_assignment_revision: 1, expected_report_revision: 0,
      status: 'completed' }, witness)).code, 'invalid_report');
  assert.equal(body(await handlers.callTool('task_assignment_report',
    { operation_id: 'x', expected_assignment_revision: 1, expected_report_revision: 0,
      status: 'reported_done', summary: 'Ready for parent review' }, witness)).reportRevision, 1);
  const view = body(await handlers.callTool('task_assignment_read', {}, witness));
  assert.equal(view.lastReport.status, 'reported_done');
  assert.equal(view.lastReport.summary, 'Ready for parent review');
  // reported_done is a request for parent verification only.
  assert.equal(JSON.stringify(view).includes('"completed"'), false);
  // Sibling scope is empty and parent scope is untouched.
  assert.equal((await lane.read()).assignmentSummary, 'Owned work');
});
