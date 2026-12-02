import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recordRouteTiming, recordTrustedHostRouteCheck } from './host-route-timing.mjs';

test('trusted-host route checks record bounded stage and deadline evidence', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-trusted-timing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const check = { agent: 'claude-code', trigger: 'startup', check: 1 };
  assert.equal(recordTrustedHostRouteCheck(root, {
    ...check, stage: 'begin', elapsedMs: 0, result: null, path: '/private/runtime/path',
  }), true);
  assert.equal(recordTrustedHostRouteCheck(root, {
    ...check, stage: 'wait-deadline', elapsedMs: 20_000, result: 'timeout',
  }), true);
  assert.equal(recordTrustedHostRouteCheck(root, {
    ...check, stage: 'settled', elapsedMs: 24_000, result: 'ready',
  }), true);
  const rows = (await readFile(path.join(root, 'trusted-host-route-timings.jsonl'), 'utf8'))
    .trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(row => [row.stage, row.elapsedMs, row.result]), [
    ['begin', 0, undefined], ['wait-deadline', 20_000, 'timeout'], ['settled', 24_000, 'ready'],
  ]);
  assert.ok(rows.every(row => !Object.hasOwn(row, 'path') && row.check === check.check));
});

test('attempt timings retain only bounded correlation fields', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-route-timing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const attemptId = `at_${'a'.repeat(32)}`;
  assert.equal(recordRouteTiming(root, 'send', 'attempt-child-bound', 123,
    { attemptId, agentKind: 'deepseek', childRef: 'b'.repeat(64), adapterPhase: 'protocol-initialize',
      hostCpuMs: 12.3, hostEventLoopActiveMs: 7.7, prompt: 'PRIVATE' }), true);
  assert.equal(recordRouteTiming(root, 'send', 'attempt-routing', 5,
    { attemptId: 'PRIVATE', agentKind: 'PRIVATE', childRef: 'PRIVATE' }), true);
  const rows = (await readFile(path.join(root, 'route-timings.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].attemptId, attemptId);
  assert.equal(rows[0].agentKind, 'deepseek');
  assert.equal(rows[0].childRef, 'b'.repeat(64));
  assert.equal(rows[0].adapterPhase, 'protocol-initialize');
  assert.equal(rows[0].hostCpuMs, 12);
  assert.equal(rows[0].hostEventLoopActiveMs, 8);
  assert.deepEqual(Object.keys(rows[1]).sort(), ['at', 'elapsedMs', 'route', 'stage'].sort());
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});

test('a full timing file keeps recording and marks the lost history', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-route-rollover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'route-timings.jsonl');
  await writeFile(file, 'x'.repeat(2 * 1024 * 1024), { mode: 0o600 });
  assert.equal(recordRouteTiming(root, 'send', 'receipt', 42), true);
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].event, 'timing-history-truncated');
  assert.equal(rows[1].stage, 'receipt');
  assert.equal(rows[1].elapsedMs, 42);
});

test('orphan reconciliation timings retain only a bounded numeric count', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-route-count-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(recordRouteTiming(root, 'list', 'orphan-reconciliation', 42,
    { orphanCount: 4, prompt: 'PRIVATE' }), true);
  assert.equal(recordRouteTiming(root, 'list', 'orphan-reconciliation', 5,
    { orphanCount: 'PRIVATE' }), true);
  assert.equal(recordRouteTiming(root, 'send', 'receipt', 2, { orphanCount: 9 }), true);
  const rows = (await readFile(path.join(root, 'route-timings.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].orphanCount, 4);
  assert.equal(rows[1].orphanCount, undefined);
  assert.equal(rows[2].orphanCount, undefined);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});

test('the list stage reports how long the poll waited for the root lock', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-route-poll-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(recordRouteTiming(root, 'list', 'store-list', 12,
    { reused: 1, scanned: 2, lockWaitMs: 900, lockBusy: 1, servedStale: 1, staleAgeMs: 4000,
      queueDepth: 3, prompt: 'PRIVATE' }), true);
  assert.equal(recordRouteTiming(root, 'send', 'receipt', 2, { lockWaitMs: 5 }), true);
  const rows = (await readFile(path.join(root, 'route-timings.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].lockWaitMs, 900);
  assert.equal(rows[0].lockBusy, 1);
  assert.equal(rows[0].servedStale, 1);
  assert.equal(rows[0].staleAgeMs, 4000);
  assert.equal(rows[0].queueDepth, 3);
  assert.equal(rows[1].lockWaitMs, undefined, 'only the list stage carries the poll lock counters');
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});
