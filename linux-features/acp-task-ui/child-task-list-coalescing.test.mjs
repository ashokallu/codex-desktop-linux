import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { withJournalLock } from './child-task-journal.mjs';
import { recordRouteTiming } from './host-route-timing.mjs';

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'acp-list-coalesce-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: createChildTaskStore({ rootDir: root, ...options }) };
}

test('overlapping lists for one parent share a locked snapshot without sharing mutable results', async t => {
  const { store } = await fixture(t);
  const timings = [];
  const results = await Promise.all(Array.from({ length: 12 }, () =>
    store.list({ parentTaskId: 'parent-one' }, { onLockTiming: timing => timings.push(timing) })));
  assert.equal(timings.filter(timing => timing.coalesced === false).length, 1);
  assert.equal(timings.filter(timing => timing.coalesced === true).length, 11);
  assert.ok(timings.every(timing => Number.isFinite(timing.queueWaitMs) &&
    Number.isFinite(timing.flockMs) && Number.isFinite(timing.bodyMs)));
  results[0].children.push({ marker: true });
  assert.equal(results[1].children.length, 0);
  let nextTiming;
  await store.list({ parentTaskId: 'parent-one' }, { onLockTiming: timing => { nextTiming = timing; } });
  assert.equal(nextTiming.coalesced, false);
});

test('lists for different parents do not share a snapshot', async t => {
  const { store } = await fixture(t);
  const timings = [];
  await Promise.all(['parent-one', 'parent-two'].map(parentTaskId =>
    store.list({ parentTaskId }, { onLockTiming: timing => timings.push(timing) })));
  assert.equal(timings.length, 2);
  assert.ok(timings.every(timing => timing.coalesced === false));
});

test('a nested list does not wait on an outside list queued behind its own lock', async t => {
  const { root, store } = await fixture(t);
  const outside = new AsyncResource('outside-journal-lock');
  t.after(() => outside.emitDestroy());
  let queued;
  await withJournalLock(root, async () => {
    queued = outside.runInAsyncScope(() => store.list({ parentTaskId: 'parent-one' }));
    let timer;
    try {
      await Promise.race([store.list({ parentTaskId: 'parent-one' }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('nested list did not settle')), 2000); })]);
    } finally { clearTimeout(timer); }
  });
  await queued;
});

test('list timing records time waiting behind a held journal lock', async t => {
  const { root, store } = await fixture(t);
  let entered, release;
  const held = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const writer = withJournalLock(root, async () => { entered(); await gate; });
  await held;
  let timing;
  const listing = store.list({ parentTaskId: 'parent-one' }, { onLockTiming: value => { timing = value; } });
  await new Promise(resolve => setTimeout(resolve, 60));
  release();
  await writer;
  await listing;
  assert.ok(timing.queueWaitMs >= 30);
  assert.ok(timing.totalMs >= timing.queueWaitMs);
});

test('a busy list fails closed unless stale data is explicitly requested', async t => {
  const { root, store } = await fixture(t, { pollLockWaitMs: 40 });
  await store.list({ parentTaskId: 'parent-one' });
  let entered, release;
  const held = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const writer = withJournalLock(root, async () => { entered(); await gate; });
  await held;
  try {
    await assert.rejects(store.list({ parentTaskId: 'parent-one' }), { code: 'STORE_BUSY' });
    const stale = await store.list({ parentTaskId: 'parent-one' }, { allowStale: true });
    assert.equal(stale.poll.stale, 1);
    assert.equal(stale.poll.busy, 1);
  } finally { release(); }
  await writer;
});

test('list timing records only bounded lock metrics', async t => {
  const { root } = await fixture(t);
  assert.equal(recordRouteTiming(root, 'list', 'store-list', 35, {
    lockQueueMs: 20, lockSetupMs: 2, lockFlockMs: 3, lockBodyMs: 5,
    lockTotalMs: 32, lockQueueDepth: 2, listCoalesced: true, prompt: 'private text',
  }), true);
  const row = JSON.parse((await readFile(path.join(root, 'route-timings.jsonl'), 'utf8')).trim());
  assert.equal(row.lockQueueMs, 20);
  assert.equal(row.lockFlockMs, 3);
  assert.equal(row.lockBodyMs, 5);
  assert.equal(row.listCoalesced, true);
  assert.equal(Object.hasOwn(row, 'prompt'), false);
});


test("timed-out queued polls do not exhaust the writer queue", async t => {
  const { root } = await fixture(t);
  let release;
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const holder = withJournalLock(root, () => {
    signalStarted();
    return new Promise(resolve => { release = resolve; });
  });
  await started;
  for (let i = 0; i < 130; i += 1) {
    await assert.rejects(withJournalLock(root, () => { throw new Error("expired poll ran"); }, { waitMs: 1 }),
      error => error?.code === "STORE_BUSY");
  }
  const writer = withJournalLock(root, () => true).then(() => true, () => false);
  release();
  await holder;
  assert.equal(await writer, true);
});
