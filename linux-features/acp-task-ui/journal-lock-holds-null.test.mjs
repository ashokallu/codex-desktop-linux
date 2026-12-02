import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLockHoldRecorder, LOCK_HOLDS_FILE } from './journal-lock-holds.mjs';

test('unmeasured lock timings remain unknown in the diagnostic record', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'journal-lock-metrics-'));
  try {
    const record = createLockHoldRecorder(root);
    assert.equal(record({ outcome: 'failed', label: 'read', queueDepth: 0,
      queueWaitMs: null, setupMs: null, flockMs: null, bodyMs: null, totalMs: 4 }), true);
    const row = JSON.parse(await readFile(path.join(root, LOCK_HOLDS_FILE), 'utf8'));
    for (const field of ['queueWaitMs', 'setupMs', 'flockMs', 'bodyMs']) assert.equal(row[field], null);
    assert.equal(row.queueDepth, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
