// Parent-side minting of the assignment binding: host-owned identity from
// the parent task/list and selected child.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mintAssignmentBinding } from './host-child-task-service.mjs';
import { createAssignmentLane } from './host-assignment-lane.mjs';

const { createTaskListCoordinator } = createRequire(import.meta.url)('../live-task-list/coordinator.js');

test('minted binding is host-derived, bounded, and stable per child key', () => {
  const binding = mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'parent-1',
    childId: 'child-a', label: '  Probe the relay  ', message: 'ignored' });
  assert.ok(binding);
  assert.equal(binding.profile, '/var/state');
  assert.equal(binding.parentTask, 'parent-1');
  assert.equal(binding.childId, 'child-a');
  assert.match(binding.assignmentId, /^[a-f0-9]{32}$/u);
  assert.equal(binding.assignmentRevision, 1);
  assert.equal(binding.jobGeneration, 1);
  assert.equal(binding.summary, 'Probe the relay');
  // Same child key mints the same assignment (stable across resume).
  const again = mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'parent-1',
    childId: 'child-b', assignmentChildKey: 'child-a', label: 'Probe the relay' });
  assert.equal(again.assignmentId, binding.assignmentId);
  // Different child keys mint different assignments.
  const other = mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'parent-1',
    childId: 'child-b', label: 'Probe the relay' });
  assert.notEqual(other.assignmentId, binding.assignmentId);
});

test('minting falls back to the first message line and bounds long summaries', () => {
  const fromMessage = mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'p',
    childId: 'c', message: 'First line\nsecond line' });
  assert.equal(fromMessage.summary, 'First line');
  const long = 'x'.repeat(3000);
  const bounded = mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'p',
    childId: 'c', label: long });
  assert.ok(Buffer.byteLength(bounded.summary) <= 1500);
  const exactUnicode = mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'p',
    childId: 'c', label: 'a'.repeat(1496) + '😀' });
  assert.equal(exactUnicode.summary, 'a'.repeat(1496) + '😀');
  const truncatedUnicode = mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'p',
    childId: 'c', label: 'a'.repeat(1497) + '😀' });
  assert.equal(truncatedUnicode.summary, 'a'.repeat(1497));
});

test('minting refuses malformed identity and empty summaries', () => {
  assert.equal(mintAssignmentBinding({ rootDir: 'relative', parentTaskId: 'p', childId: 'c', label: 'x' }), null);
  assert.equal(mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: '', childId: 'c', label: 'x' }), null);
  assert.equal(mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'p', childId: 'c' }), null);
  assert.equal(mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'p', childId: 'c', label: '   ' }), null);
  assert.equal(mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'p', childId: 'c', label: '' }), null);
});

test('long state paths use a stable bounded profile key without changing existing short keys', async t => {
  const rootDir = '/' + Array(5).fill('long-directory-name-'.repeat(4)).join('/');
  assert.ok(rootDir.length > 256);
  const args = { rootDir, parentTaskId: 'p', childId: 'c', label: 'Owned work' };
  const binding = mintAssignmentBinding(args);
  assert.match(binding.profile, /^path-sha256:[a-f0-9]{64}$/u);
  assert.equal(mintAssignmentBinding(args).profile, binding.profile);
  assert.notEqual(mintAssignmentBinding({ ...args, rootDir: rootDir + '/other' }).profile, binding.profile);
  assert.equal(mintAssignmentBinding({ ...args, rootDir: '/short/path' }).profile, '/short/path');
  const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'assignment-long-profile-'));
  t.after(() => fs.rm(stateRoot, { recursive: true, force: true }));
  const coordinator = createTaskListCoordinator({ root: stateRoot });
  const { summary, ...identity } = binding;
  const lane = createAssignmentLane({ coordinator, binding: identity, assertCurrent() {} });
  const initialized = await lane.initialize(summary, () => {});
  assert.equal(initialized.ok, true, JSON.stringify(initialized));
  assert.equal((await lane.read()).assignmentSummary, 'Owned work');
});

test('resume reuses exact original summary longer than 160 chars instead of truncated label', () => {
  const longFirstLine = 'x'.repeat(200);
  const original = mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'p',
    childId: 'c1', message: longFirstLine + '\nsecond line' });
  assert.ok(original);
  assert.equal(original.summary, longFirstLine);
  // Simulate resume: label is the 160-char truncated label stored on the child.
  const truncatedLabel = longFirstLine.slice(0, 160);
  const resumed = mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'p',
    childId: 'c2', assignmentChildKey: 'c1', label: truncatedLabel, message: 'follow-up message', priorSummary: longFirstLine });
  assert.ok(resumed);
  assert.equal(resumed.summary, longFirstLine);
  assert.equal(resumed.assignmentId, original.assignmentId);
  // Without priorSummary the resume would truncate to 160 and conflict.
  const withoutPrior = mintAssignmentBinding({ rootDir: '/var/state', parentTaskId: 'p',
    childId: 'c2', assignmentChildKey: 'c1', label: truncatedLabel, message: 'follow-up' });
  assert.equal(withoutPrior.summary, truncatedLabel);
  assert.notEqual(withoutPrior.summary, original.summary);
});
