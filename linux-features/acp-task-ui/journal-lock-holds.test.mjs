import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createLockHoldRecorder, isNotableLockEvent, LOCK_HOLDS_FILE, SLOW_HOLD_MS, DEEP_QUEUE_DEPTH,
} from './journal-lock-holds.mjs';

async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-lock-holds-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  return rootDir;
}

async function rows(rootDir) {
  const text = await fs.readFile(path.join(rootDir, LOCK_HOLDS_FILE), 'utf8');
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('an ordinary lock operation is not recorded', async t => {
  const rootDir = await fixture(t);
  const record = createLockHoldRecorder(rootDir);
  const written = record({ label: 'appendMessage', outcome: 'settled', queueDepth: 1,
    queueWaitMs: 3, setupMs: 1, flockMs: 2, bodyMs: 5, totalMs: 12 });
  assert.equal(written, false);
  const present = await fs.stat(path.join(rootDir, LOCK_HOLDS_FILE)).then(() => true, () => false);
  assert.equal(present, false, 'an ordinary operation leaves no row');
});

test('a slow hold is recorded with the operation that held the lock', async t => {
  const rootDir = await fixture(t);
  const record = createLockHoldRecorder(rootDir);
  const written = record({ label: 'appendEvidence', outcome: 'settled', queueDepth: 2, frames: 42,
    queueWaitMs: 10, setupMs: 3, flockMs: 4, bodyMs: SLOW_HOLD_MS + 500, totalMs: SLOW_HOLD_MS + 900 });
  assert.equal(written, true);
  const [row] = await rows(rootDir);
  assert.equal(row.event, 'journal-lock-hold');
  assert.equal(row.label, 'appendEvidence');
  assert.equal(row.outcome, 'settled');
  assert.equal(row.bodyMs, SLOW_HOLD_MS + 500);
  assert.equal(row.queueWaitMs, 10);
  assert.equal(row.queueDepth, 2);
  assert.equal(row.framesRead, 42, 'the row says how many journal frames the holder read');
  assert.equal(typeof row.at, 'string');
});

test('a deep queue and a refused operation are recorded', async t => {
  const rootDir = await fixture(t);
  const record = createLockHoldRecorder(rootDir);
  assert.equal(record({ label: 'read', outcome: 'settled', queueDepth: DEEP_QUEUE_DEPTH,
    queueWaitMs: 1, bodyMs: 1 }), true);
  assert.equal(record({ label: 'create', outcome: 'rejected', queueDepth: 128,
    queueWaitMs: 0, bodyMs: 0 }), true);
  const recorded = await rows(rootDir);
  assert.equal(recorded.length, 2);
  assert.equal(recorded[0].label, 'read');
  assert.equal(recorded[1].label, 'create');
  assert.equal(recorded[1].outcome, 'rejected');
});

test('the recorded file stays owner private', async t => {
  const rootDir = await fixture(t);
  const record = createLockHoldRecorder(rootDir);
  record({ label: 'list', outcome: 'settled', queueDepth: 1, queueWaitMs: 1, bodyMs: SLOW_HOLD_MS + 1 });
  const info = await fs.stat(path.join(rootDir, LOCK_HOLDS_FILE));
  assert.equal(info.mode & 0o077, 0, 'the row file is not readable by another user');
  assert.equal(info.uid, process.getuid());
});

test('notable events are decided by duration, depth and outcome', () => {
  assert.equal(isNotableLockEvent({ outcome: 'settled', bodyMs: 1, queueWaitMs: 1, queueDepth: 0 }), false);
  assert.equal(isNotableLockEvent({ outcome: 'settled', bodyMs: SLOW_HOLD_MS, queueWaitMs: 0, queueDepth: 0 }), true);
  assert.equal(isNotableLockEvent({ outcome: 'settled', bodyMs: 0, queueWaitMs: SLOW_HOLD_MS, queueDepth: 0 }), true);
  assert.equal(isNotableLockEvent({ outcome: 'settled', bodyMs: 0, queueWaitMs: 0, queueDepth: DEEP_QUEUE_DEPTH }), true);
  assert.equal(isNotableLockEvent({ outcome: 'failed', bodyMs: 0, queueWaitMs: 0, queueDepth: 0 }), true);
  assert.equal(isNotableLockEvent({ outcome: 'rejected', bodyMs: 0, queueWaitMs: 0, queueDepth: 0 }), true);
  assert.equal(isNotableLockEvent(null), false);
  assert.equal(isNotableLockEvent('not an event'), false);
});
