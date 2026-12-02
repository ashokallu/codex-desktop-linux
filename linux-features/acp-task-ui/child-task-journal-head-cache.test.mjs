import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createChildJournal } from './child-task-journal.mjs';

test('a cold head cache detects a published frame beyond the recorded head', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'journal-head-cache-'));
  let interrupt = false;
  try {
    const journal = createChildJournal({ rootDir, childId: 'probe', fault: async phase => {
      if (interrupt && phase === 'published') throw new Error('simulated interruption');
    } });
    await journal.append({ event: 'first' });
    interrupt = true;
    await assert.rejects(journal.append({ event: 'second' }));

    // A fresh instance models a restart after the final frame was published
    // but the head cache was not updated.
    const reopened = createChildJournal({ rootDir, childId: 'probe' });
    assert.equal(await reopened.headCache(), null);
    const recovered = await reopened.head();
    assert.equal(recovered.seq, 2);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
