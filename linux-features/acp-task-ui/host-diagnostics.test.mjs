import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

import {
  DIAGNOSTIC_LIMITS, DIAGNOSTIC_OPERATIONS, DIAGNOSTIC_STATUSES, HOST_DIAGNOSTICS_SCHEMA,
  createHostDiagnostics, validateFilters,
} from './host-diagnostics.mjs';

// A fake `/proc` with the real field layout. `comm` sits between the first `(`
// and the last `)`, so a name with spaces and parentheses parses correctly.
function writeProcEntry(procRoot, pid, { state = 'S', parentPid = 1, startTicks = 1000,
  comm = 'proc', userTicks = 10, systemTicks = 5, residentPages = 100 } = {}) {
  const directory = path.join(procRoot, String(pid));
  fs.mkdirSync(directory, { recursive: true });
  // Fields 3..52 of a real `/proc/<pid>/stat`, so the indices the parser reads
  // are the indices a real host produces.
  const tail = new Array(50).fill('0');
  tail[0] = state;
  tail[1] = String(parentPid);
  tail[11] = String(userTicks);
  tail[12] = String(systemTicks);
  tail[19] = String(startTicks);
  tail[21] = String(residentPages);
  fs.writeFileSync(path.join(directory, 'stat'), `${pid} (${comm}) ${tail.join(' ')}\n`);
}

function fixture(t, { scope = 'host' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-diag-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procRoot = path.join(root, 'proc');
  const runDir = path.join(root, 'run');
  fs.mkdirSync(procRoot);
  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(procRoot, 'meminfo'),
    'MemTotal:       16000000 kB\nMemAvailable:    8000000 kB\nSwapTotal:       2000000 kB\nSwapFree:        1000000 kB\n');
  fs.writeFileSync(path.join(procRoot, 'loadavg'), '0.50 0.40 0.30 1/200 4242\n');
  fs.writeFileSync(path.join(procRoot, 'stat'), 'cpu  100 0 50 1000 20 0 0 0 0 0\ncpu0 100 0 50 1000 20 0 0 0 0 0\n');
  fs.mkdirSync(path.join(procRoot, 'net'));
  fs.writeFileSync(path.join(procRoot, 'net/dev'),
    'Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n  eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0\n');
  writeProcEntry(procRoot, 100, { comm: 'codex-desktop', startTicks: 500 });
  writeProcEntry(procRoot, 101, { comm: 'child (acp) agent', startTicks: 600, parentPid: 100 });
  writeProcEntry(procRoot, 102, { comm: 'zombie', startTicks: 700, state: 'Z' });
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot, scope });
  return { root, procRoot, runDir, diagnostics };
}

const ALL = [...DIAGNOSTIC_OPERATIONS];
const grant = (diagnostics, overrides = {}) => diagnostics.grant({
  sessionId: 'sess-1', childId: 'child-1', taskId: 'task-1', categories: ALL,
  expiresAt: Date.now() + 60_000, ...overrides,
});

test('the operation and status vocabulary is fixed', () => {
  assert.equal(HOST_DIAGNOSTICS_SCHEMA, 1);
  assert.deepEqual([...DIAGNOSTIC_OPERATIONS], ['host-resource-summary', 'process-inventory',
    'lifecycle-timing', 'diagnostic-events', 'network-health']);
  assert.deepEqual([...DIAGNOSTIC_STATUSES],
    ['ok', 'partial', 'denied', 'unavailable', 'stale', 'timeout', 'revoked']);
  // A denial is never spelled as an empty success.
  assert.ok(!DIAGNOSTIC_STATUSES.includes('empty'));
});

test('a granted session gets a live, host-sourced, timestamped summary', async (t) => {
  const { diagnostics } = fixture(t);
  grant(diagnostics);
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  assert.equal(result.status, 'ok');
  assert.equal(result.scope, 'host');
  assert.equal(result.freshness, 'live');
  assert.equal(result.taskId, 'task-1');
  assert.equal(result.childId, 'child-1');
  assert.match(result.collectedAt, /^\d{4}-\d{2}-\d{2}T/u);
  assert.equal(result.data.memory.totalBytes, 16_000_000 * 1024);
  assert.equal(result.data.memory.availableBytes, 8_000_000 * 1024);
  assert.deepEqual(result.data.load, { one: 0.5, five: 0.4, fifteen: 0.3 });
  // busy = total - (idle + iowait) = 1170 - 1020
  assert.deepEqual(result.data.cpu, { busyTicks: 150, totalTicks: 1170 });
  assert.ok(result.data.filesystem.totalBytes > 0);
  assert.deepEqual(result.unavailable, []);
  assert.ok(Number.isSafeInteger(result.latencyMs));
});

test('a sandbox-only source is labelled, never passed off as the host', async (t) => {
  const { diagnostics } = fixture(t, { scope: 'sandbox' });
  grant(diagnostics);
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' });
  assert.equal(result.scope, 'sandbox');
  assert.equal(result.status, 'ok');
});

test('an unavailable metric is reported with its reason and never as zero', async (t) => {
  const { procRoot, diagnostics } = fixture(t);
  grant(diagnostics);
  fs.rmSync(path.join(procRoot, 'meminfo'));
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  assert.equal(result.status, 'partial');
  assert.equal(result.data.memory, undefined);
  assert.deepEqual(result.unavailable.find((entry) => entry.metric === 'memory'),
    { metric: 'memory', reason: 'unavailable' });
  // The other metrics still arrive.
  assert.ok(result.data.load);
});

test('a slow source is abandoned at its deadline and the rest still returns', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-diag-slow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procRoot = path.join(root, 'proc');
  const runDir = path.join(root, 'run');
  fs.mkdirSync(procRoot); fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(procRoot, 'loadavg'), '1.00 1.00 1.00 1/1 1\n');
  fs.writeFileSync(path.join(procRoot, 'stat'), 'cpu  1 0 1 10 0 0 0 0 0 0\n');
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot,
    sources: { memory: () => new Promise(() => {}) } });
  grant(diagnostics);
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.unavailable.find((entry) => entry.metric === 'memory'),
    { metric: 'memory', reason: 'timeout' });
  assert.ok(result.data.load, 'a slow source does not block the quick summary');
  assert.ok(result.latencyMs < DIAGNOSTIC_LIMITS.sourceDeadlineMs * 4);
  assert.equal(diagnostics.counters().timeouts, 1);
});

test('process rows carry identity and resource use, never arguments or environment', async (t) => {
  const { procRoot, diagnostics } = fixture(t);
  grant(diagnostics);
  // A real /proc has these; the service must not read them even when present.
  fs.writeFileSync(path.join(procRoot, '100', 'cmdline'), 'codex\0--token\0secret-value\0');
  fs.writeFileSync(path.join(procRoot, '100', 'environ'), 'API_KEY=secret-value\0');
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' });
  assert.equal(result.status, 'ok');
  const rows = result.data.processes;
  assert.deepEqual(rows.map((row) => row.pid), [100, 101, 102]);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(),
      ['comm', 'cpuTicks', 'parentPid', 'pid', 'residentBytes', 'startTicks', 'state', 'uid', 'zombie']);
  }
  assert.equal(rows[0].comm, 'codex-desktop');
  assert.equal(rows[1].comm, 'child (acp) agent', 'a name with spaces and parentheses survives');
  assert.equal(rows[0].residentBytes, 100 * 4096);
  assert.equal(rows[0].cpuTicks, 15);
  assert.equal(rows[2].zombie, true);
  assert.doesNotMatch(JSON.stringify(result), /secret-value/);
});

test('process identity reports matched, reused and unobserved cases distinctly', async (t) => {
  const { procRoot, diagnostics } = fixture(t);
  grant(diagnostics);
  const matched = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
    filters: { pids: [100, 101] }, expected: [{ pid: 100, startTicks: 500 }, { pid: 101, startTicks: 600 }] });
  assert.deepEqual(matched.data.expected.map((row) => row.state), ['matched', 'matched']);
  assert.deepEqual(matched.data.expectedIdentityEvidence,
    { fields: ['pid', 'startTicks'], bootBound: false, completeScope: false });
  // A PID that now carries different start ticks is a different process.
  const reused = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
    filters: { pids: [100] }, expected: [{ pid: 100, startTicks: 999 }] });
  assert.deepEqual(reused.data.expected,
    [{ pid: 100, state: 'reused', expectedStartTicks: 999, observedStartTicks: 500 }]);
  // Absence from this proc view is not complete process-scope evidence.
  const unobserved = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
    filters: { pids: [999] }, expected: [{ pid: 999, startTicks: 1 }] });
  assert.deepEqual(unobserved.data.expected, [{ pid: 999, state: 'unknown-not-observed' }]);
  assert.deepEqual(unobserved.data.processes, []);
  assert.equal(unobserved.status, 'partial');
  void procRoot;
});

test('an expected PID outside the requested filter is not reported as vanished', async t => {
  const { diagnostics } = fixture(t);
  grant(diagnostics);
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
    filters: { pids: [100] }, expected: [{ pid: 101, startTicks: 600 }] });
  assert.deepEqual(result.data.expected, [{ pid: 101, state: 'unknown-not-observed' }]);
  assert.equal(result.status, 'partial');
});

test('expected process identities require a bounded PID and start time', async t => {
  const { diagnostics } = fixture(t);
  grant(diagnostics);
  for (const expected of [[{ pid: 100 }], [{ pid: 100, startTicks: -1 }],
    Array.from({ length: DIAGNOSTIC_LIMITS.maxPidFilter + 1 }, (_, pid) => ({ pid: pid + 1, startTicks: 1 }))]) {
    const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
      filters: { pids: [100] }, expected });
    assert.equal(result.status, 'denied');
    assert.equal(result.reason, 'malformed-expected');
  }
});

test('a malformed process record is unknown rather than vanished', async t => {
  const { procRoot, diagnostics } = fixture(t);
  grant(diagnostics);
  fs.writeFileSync(path.join(procRoot, '101', 'stat'), 'not a process record\n');
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
    filters: { pids: [101] }, expected: [{ pid: 101, startTicks: 600 }] });
  assert.deepEqual(result.data.expected, [{ pid: 101, state: 'unknown-unreadable' }]);
  assert.equal(result.status, 'partial');
  assert.ok(result.unavailable.some(item => item.metric === 'process-inventory'));
});

test('a missing stat file with a remaining PID directory is not proof of exit', async t => {
  const { procRoot, diagnostics } = fixture(t);
  grant(diagnostics);
  fs.unlinkSync(path.join(procRoot, '101', 'stat'));
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
    filters: { pids: [101] }, expected: [{ pid: 101, startTicks: 600 }] });
  assert.deepEqual(result.data.expected, [{ pid: 101, state: 'unknown-unreadable' }]);
  assert.equal(result.status, 'partial');
});

test('an unreadable process record is unknown rather than vanished', async t => {
  const { procRoot, diagnostics } = fixture(t);
  grant(diagnostics);
  const file = path.join(procRoot, '101', 'stat');
  fs.chmodSync(file, 0);
  try { fs.readFileSync(file); return t.skip('the test account can read mode-000 files'); }
  catch (error) { assert.equal(error.code, 'EACCES'); }
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
    filters: { pids: [101] }, expected: [{ pid: 101, startTicks: 600 }] });
  assert.deepEqual(result.data.expected, [{ pid: 101, state: 'unknown-unreadable' }]);
  assert.equal(result.status, 'partial');
});

test('a request without a grant, with a wrong category or an expired grant is denied', async (t) => {
  const { diagnostics } = fixture(t);
  const noGrant = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' });
  assert.equal(noGrant.status, 'denied');
  assert.equal(noGrant.reason, 'no-grant');
  assert.equal(noGrant.data, null);
  grant(diagnostics, { categories: ['process-inventory'] });
  const wrong = await diagnostics.request({ sessionId: 'sess-1', operation: 'diagnostic-events' });
  assert.equal(wrong.status, 'denied');
  assert.equal(wrong.reason, 'category-not-granted');
  grant(diagnostics, { expiresAt: Date.now() - 1 });
  const expired = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' });
  assert.equal(expired.status, 'stale');
  assert.equal(expired.reason, 'grant-expired');
  assert.equal(diagnostics.counters().denied, 3);
});

test('revocation before and during collection both refuse the response', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-diag-revoke-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procRoot = path.join(root, 'proc');
  const runDir = path.join(root, 'run');
  fs.mkdirSync(procRoot); fs.mkdirSync(runDir);
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot });
  grant(diagnostics);
  diagnostics.revoke('sess-1');
  const afterRevoke = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' });
  assert.equal(afterRevoke.status, 'denied');
  assert.equal(afterRevoke.reason, 'no-grant');

  // A grant revoked while the sources are being read cannot produce an answer.
  const slow = createHostDiagnostics({ rootDir: runDir, procRoot,
    sources: { memory: () => new Promise((resolve) => setTimeout(() => resolve({ totalBytes: 1 }), 20)) } });
  grant(slow);
  const pending = slow.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  slow.revoke('sess-1');
  const revoked = await pending;
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.reason, 'grant-replaced-during-collection');
  assert.equal(revoked.data, null);
  assert.equal(slow.counters().revoked, 1);
});

test('a revoke and regrant during a request cannot release the old response', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-diag-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procRoot = path.join(root, 'proc'), runDir = path.join(root, 'run');
  fs.mkdirSync(procRoot); fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(procRoot, 'loadavg'), '1.0 1.0 1.0 1/1 1\n');
  fs.writeFileSync(path.join(procRoot, 'stat'), 'cpu  1 0 1 10 0 0 0 0 0 0\n');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot,
    sources: { memory: () => gate.then(() => ({ totalBytes: 1 })) } });
  grant(diagnostics);
  const pending = diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  // Revoke and regrant the same session id for a different category while the
  // source is still pending. A `has()` check would pass here.
  diagnostics.revoke('sess-1');
  diagnostics.grant({ sessionId: 'sess-1', childId: 'child-1', taskId: 'task-1',
    categories: ['process-inventory'], expiresAt: Date.now() + 60_000 });
  release();
  const result = await pending;
  assert.equal(result.status, 'revoked', 'the replaced grant must not release the old response');
  assert.equal(result.reason, 'grant-replaced-during-collection');
  assert.equal(result.data, null);
});

test('a grant that expires during a request cannot release the response', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-diag-expiry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procRoot = path.join(root, 'proc'), runDir = path.join(root, 'run');
  fs.mkdirSync(procRoot); fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(procRoot, 'loadavg'), '1.0 1.0 1.0 1/1 1\n');
  fs.writeFileSync(path.join(procRoot, 'stat'), 'cpu  1 0 1 10 0 0 0 0 0 0\n');
  let clock = 1_000_000, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot, now: () => clock,
    sources: { memory: () => gate.then(() => ({ totalBytes: 1 })) } });
  diagnostics.grant({ sessionId: 'sess-1', childId: 'child-1', taskId: 'task-1',
    categories: ['host-resource-summary'], expiresAt: clock + 10_000 });
  const pending = diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  clock += 20_000;  // past expiry, mid-flight
  release();
  const result = await pending;
  assert.equal(result.status, 'revoked');
  assert.equal(result.reason, 'grant-expired-during-collection');
  assert.equal(result.data, null);
});

test('cancellation before collection is refused and never collected', async (t) => {
  const { diagnostics } = fixture(t);
  grant(diagnostics);
  const controller = new AbortController();
  controller.abort();
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
    signal: controller.signal });
  assert.equal(result.status, 'revoked');
  assert.equal(result.reason, 'cancelled-before-collection');
});

test('cancellation reaches the active source and prevents later sources from starting', async (t) => {
  const { runDir, procRoot } = fixture(t);
  let begin, release, sourceSignal;
  let laterStarted = false;
  const started = new Promise((resolve) => { begin = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot, sources: {
    memory: (signal) => { sourceSignal = signal; begin(); return blocked; },
    load: () => { laterStarted = true; return {}; },
  } });
  grant(diagnostics);
  const controller = new AbortController();
  const pending = diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary',
    signal: controller.signal });
  await started;
  try {
    controller.abort();
    assert.equal(sourceSignal?.aborted, true, 'the active source must receive cancellation');
    const result = await pending;
    assert.equal(result.status, 'revoked');
    assert.equal(result.reason, 'cancelled-during-collection');
    assert.equal(laterStarted, false, 'cancellation must not start another source');
  } finally {
    release({ totalBytes: 1 });
    await pending;
  }
});

test('cancelled requests retain concurrency capacity until uncooperative sources settle', async (t) => {
  const { runDir, procRoot } = fixture(t);
  const releases = [];
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot, sources: {
    memory: () => new Promise((resolve) => { releases.push(resolve); }),
  } });
  grant(diagnostics);
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary',
    signal: firstController.signal });
  const second = diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary',
    signal: secondController.signal });
  assert.equal(releases.length, 2);
  try {
    firstController.abort();
    secondController.abort();
    const results = await Promise.all([first, second]);
    assert.ok(results.every((result) => result.status === 'revoked'));
    const refused = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' });
    assert.equal(refused.reason, 'concurrency-limit', 'unfinished sources still consume capacity');
    releases[0]({ totalBytes: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    const recovered = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' });
    assert.equal(recovered.status, 'ok', 'capacity returns after the source really settles');
  } finally {
    for (const release of releases) release({ totalBytes: 1 });
    await Promise.all([first, second]);
  }
});

test('a source timeout signals that source and retains its slot until it settles', async (t) => {
  const { runDir, procRoot } = fixture(t);
  const releases = [], signals = [];
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot, sources: {
    memory: (signal) => { signals.push(signal); return new Promise((resolve) => { releases.push(resolve); }); },
  } });
  grant(diagnostics);
  const first = diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  let second;
  try {
    const result = await first;
    assert.equal(result.status, 'partial');
    assert.ok(result.unavailable.some((item) => item.metric === 'memory' && item.reason === 'timeout'));
    assert.equal(signals[0]?.aborted, true, 'the timed-out source receives cancellation');
    second = diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
    assert.equal((await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' })).reason,
      'concurrency-limit');
    releases[0]({ totalBytes: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' })).status, 'ok');
  } finally {
    for (const release of releases) release({ totalBytes: 1 });
    await first;
    if (second) await second;
  }
});

test('replacing a session grant cancels only the work under the old generation', async (t) => {
  const { runDir, procRoot } = fixture(t);
  let begin, release, sourceSignal;
  const started = new Promise((resolve) => { begin = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot, sources: {
    memory: (signal) => { sourceSignal = signal; begin(); return blocked; },
  } });
  grant(diagnostics);
  const old = diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  await started;
  try {
    grant(diagnostics, { categories: ['process-inventory'] });
    assert.equal(sourceSignal?.aborted, true);
    assert.equal((await old).reason, 'grant-replaced-during-collection');
    assert.equal((await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' })).status, 'ok');
  } finally {
    release({ totalBytes: 1 });
    await old;
  }
});

test('malformed input is refused before any collector runs', async (t) => {
  const { diagnostics } = fixture(t);
  grant(diagnostics);
  for (const [request, reason] of [
    [{ sessionId: 'bad session', operation: 'process-inventory' }, 'malformed-request'],
    [{ sessionId: 'sess-1', operation: 'read-any-file' }, 'denied'],
    [{ sessionId: 'sess-1', operation: 'process-inventory', filters: { path: '/etc/shadow' } }, 'unknown-filter:path'],
    [{ sessionId: 'sess-1', operation: 'process-inventory', filters: { pids: [0] } }, 'malformed-filters:pids'],
    [{ sessionId: 'sess-1', operation: 'process-inventory', filters: { pids: Array.from({ length: 65 }, (_, i) => i + 1) } },
      'malformed-filters:pids'],
    [{ sessionId: 'sess-1', operation: 'diagnostic-events', filters: { component: 'secrets' } },
      'malformed-filters:component'],
    [{ sessionId: 'sess-1', operation: 'lifecycle-timing', filters: { key: '../../etc/passwd' } },
      'malformed-filters:key'],
    [{ sessionId: 'sess-1', operation: 'diagnostic-events', filters: { sinceMs: -1 } },
      'malformed-filters:sinceMs'],
    [{ sessionId: 'sess-1', operation: 'process-inventory', filters: 'pids=1' }, 'malformed-filters'],
  ]) {
    const result = await diagnostics.request(request);
    assert.equal(result.status, 'denied', JSON.stringify(request));
    if (reason !== 'denied') assert.equal(result.reason, reason, JSON.stringify(request));
    assert.equal(result.data, null);
  }
});

test('filter validation is an allowlist, not a sanitiser', () => {
  assert.deepEqual(validateFilters('process-inventory', { pids: [3, 1, 3] }).value, { pids: [1, 3] });
  assert.equal(validateFilters('host-resource-summary', { pids: [1] }).reason, 'unknown-filter:pids');
  assert.equal(validateFilters('network-health', { host: 'example.com' }).reason, 'unknown-filter:host');
  assert.equal(validateFilters('unknown-operation', {}).reason, 'unknown-operation');
  assert.deepEqual(validateFilters('process-inventory', undefined).value, {});
  // A limit above the cap is clamped, not trusted.
  assert.equal(validateFilters('process-inventory', { limit: 100000 }).value.limit, DIAGNOSTIC_LIMITS.maxProcesses);
});

test('concurrency is bounded and a third simultaneous request is refused', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-diag-conc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procRoot = path.join(root, 'proc');
  const runDir = path.join(root, 'run');
  fs.mkdirSync(procRoot); fs.mkdirSync(runDir);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot,
    sources: { memory: () => gate.then(() => ({ totalBytes: 1 })) } });
  grant(diagnostics);
  const first = diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  const second = diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  const third = await diagnostics.request({ sessionId: 'sess-1', operation: 'host-resource-summary' });
  assert.equal(third.status, 'denied');
  assert.equal(third.reason, 'concurrency-limit');
  release();
  await Promise.all([first, second]);
  assert.equal(diagnostics.counters().denied, 1);
});

test('events keep typed identifiers and drop free-form text', async (t) => {
  const { runDir, diagnostics } = fixture(t);
  grant(diagnostics);
  fs.writeFileSync(path.join(runDir, 'grant-diagnostics.jsonl'), [
    JSON.stringify({ at: new Date().toISOString(), type: 'grant-commit', conversationId: 'task-1', outcome: 'granted', sessionId: 'sess-1' }),
    JSON.stringify({ at: new Date().toISOString(), type: 'dispatch-settled', conversationId: 'task-1', outcome: 'denied', message: 'secret prompt text' }),
    'not json at all',
    JSON.stringify({ at: new Date().toISOString(), type: 'grant-commit', conversationId: 'task-1', nested: { secret: 'x' } }),
  ].join('\n') + '\n');
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'diagnostic-events',
    filters: { component: 'grant' } });
  assert.equal(result.status, 'ok');
  assert.equal(result.data.events.length, 2);
  assert.equal(result.data.events[0].outcome, 'granted');
  // The free-form message and the nested object are omitted, not redacted.
  assert.doesNotMatch(JSON.stringify(result), /secret prompt text/);
  assert.doesNotMatch(JSON.stringify(result), /nested/);
  const dispatch = await diagnostics.request({ sessionId: 'sess-1', operation: 'diagnostic-events',
    filters: { component: 'dispatch' } });
  assert.equal(dispatch.data.events.length, 1);
  assert.equal(dispatch.data.events[0].message, undefined);
});

test('a one-word message and a secret-shaped field are dropped by name, not by shape', async (t) => {
  const { runDir, diagnostics } = fixture(t);
  grant(diagnostics);
  fs.writeFileSync(path.join(runDir, 'grant-diagnostics.jsonl'), JSON.stringify({
    at: new Date().toISOString(), type: 'grant-commit', conversationId: 'task-1', outcome: 'granted',
    childId: 'child-1',
    // A single word passes the identifier regex, so value-shape filtering kept it.
    message: 'secret',
    // An unknown field whose value looks like a digest.
    leak: 'a'.repeat(64),
    apiKey: 'sk-live-abcdef',
  }) + '\n');
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'diagnostic-events' });
  const row = result.data.events[0];
  assert.equal(row.message, undefined, 'a one-word message must not survive');
  assert.equal(row.leak, undefined, 'an unknown field must not survive whatever its value looks like');
  assert.equal(row.apiKey, undefined);
  assert.equal(row.outcome, 'granted', 'allowlisted fields still arrive');
  assert.doesNotMatch(JSON.stringify(result), /secret|sk-live|a{64}/);
});

test('events and timing from another child or task are not returned', async (t) => {
  const { runDir, diagnostics } = fixture(t);
  grant(diagnostics);
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(runDir, 'grant-diagnostics.jsonl'), [
    JSON.stringify({ at: now, type: 'grant-commit', conversationId: 'task-1', childId: 'child-1', turnId: 'turn-1', intentId: 'intent-1' }),
    // Another task's row, in the producer's real shape: no childId, no taskId.
    JSON.stringify({ at: now, type: 'grant-commit', conversationId: 'task-OTHER', turnId: 'turn-B', intentId: 'intent-B' }),
    // A row whose task cannot be established at all.
    JSON.stringify({ at: now, type: 'grant-commit', turnId: 'turn-X', intentId: 'intent-X' }),
  ].join('\n') + '\n');
  const events = await diagnostics.request({ sessionId: 'sess-1', operation: 'diagnostic-events' });
  assert.equal(events.data.events.length, 1, 'only the granted task');
  assert.equal(events.data.events[0].turnId, 'turn-1');
  assert.equal(events.data.unscopedRows, 1, 'an unscoped row is counted, not projected');
  assert.doesNotMatch(JSON.stringify(events), /turn-B|intent-B|turn-X|intent-X/);

  // A row with only `threadId` still names this task: `grantIdentity` requires
  // conversationId === threadId, and real revocations and dispatch refusals
  // carry the thread alone. Dropping those would hide the useful evidence.
  fs.writeFileSync(path.join(runDir, 'grant-diagnostics.jsonl'), [
    JSON.stringify({ at: now, type: 'grant-revoke', threadId: 'task-1', turnId: 'turn-1' }),
    JSON.stringify({ at: now, type: 'dispatch-refused', threadId: 'task-1', turnId: 'turn-2' }),
    JSON.stringify({ at: now, type: 'grant-revoke', threadId: 'task-OTHER', turnId: 'turn-B' }),
  ].join('\n') + '\n');
  const threaded = await diagnostics.request({ sessionId: 'sess-1', operation: 'diagnostic-events' });
  assert.equal(threaded.data.events.length, 2, 'thread-only rows for this task are kept');
  assert.deepEqual(threaded.data.events.map((row) => row.turnId), ['turn-1', 'turn-2']);
  assert.equal(threaded.data.unscopedRows, 0);
  assert.doesNotMatch(JSON.stringify(threaded), /turn-B/);

  // Every producer type must map onto a component, or a filtered request hides
  // the refusals an investigator most needs.
  fs.writeFileSync(path.join(runDir, 'grant-diagnostics.jsonl'), [
    JSON.stringify({ at: now, type: 'grant-refused', threadId: 'task-1', turnId: 'turn-1' }),
    JSON.stringify({ at: now, type: 'dispatch-refused', threadId: 'task-1', turnId: 'turn-2' }),
    JSON.stringify({ at: now, type: 'grant-commit', threadId: 'task-1', turnId: 'turn-3' }),
  ].join('\n') + '\n');
  const grantOnly = await diagnostics.request({ sessionId: 'sess-1', operation: 'diagnostic-events',
    filters: { component: 'grant' } });
  assert.deepEqual(grantOnly.data.events.map((row) => row.turnId), ['turn-1', 'turn-3'],
    'a grant refusal survives a grant filter');
  const dispatchOnly = await diagnostics.request({ sessionId: 'sess-1', operation: 'diagnostic-events',
    filters: { component: 'dispatch' } });
  assert.deepEqual(dispatchOnly.data.events.map((row) => row.turnId), ['turn-2'],
    'a dispatch refusal survives a dispatch filter');

  fs.writeFileSync(path.join(runDir, 'startup-timings.jsonl'), [
    { at: now, key: 'child-1', phase: 'child-created' },
    { at: now, key: 'child-OTHER', phase: 'child-created' },
  ].map(JSON.stringify).join('\n') + '\n');
  const timing = await diagnostics.request({ sessionId: 'sess-1', operation: 'lifecycle-timing' });
  assert.equal(timing.data.stages.length, 1, 'another child\'s stages are not returned');
  assert.equal(timing.data.stages[0].key, 'child-1');
  assert.equal(timing.data.key, 'child-1');
});

test('a large diagnostic file is read from a bounded tail, not parsed whole', async (t) => {
  const { runDir, diagnostics } = fixture(t);
  grant(diagnostics);
  const now = new Date().toISOString();
  // 4 MiB of rows for another child, then one row for the granted child last.
  const filler = Array.from({ length: 40_000 }, () => JSON.stringify({
    at: now, type: 'grant-commit', conversationId: 'task-OTHER' })).join('\n');
  fs.writeFileSync(path.join(runDir, 'grant-diagnostics.jsonl'),
    filler + '\n' + JSON.stringify({ at: now, type: 'grant-commit', conversationId: 'task-1', childId: 'child-1' }) + '\n');
  assert.ok(fs.statSync(path.join(runDir, 'grant-diagnostics.jsonl')).size > 2 * 1024 * 1024);
  const started = Date.now();
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'diagnostic-events' });
  // The tail window is 512 KiB, so the whole 4 MiB file is never parsed.
  assert.ok(Date.now() - started < 2000, 'a large file must not stall the request');
  assert.equal(result.status, 'ok');
  assert.ok(result.data.events.length > 0);
  assert.ok(result.data.events.every((row) => row.childId === 'child-1'));
  // The tail window omitted bytes, so the result must say so.
  assert.equal(result.truncated, true, 'an omitted tail is reported, not hidden');
});

test('diagnostic log collectors do not follow symlinks', async (t) => {
  const { root, runDir, diagnostics } = fixture(t);
  grant(diagnostics);
  const target = path.join(root, 'other.jsonl');
  fs.writeFileSync(target, JSON.stringify({ at: new Date().toISOString(),
    key: 'child-1', phase: 'child-created', conversationId: 'task-1', type: 'grant-commit' }) + '\n');
  for (const [file, operation] of [['startup-timings.jsonl', 'lifecycle-timing'],
    ['grant-diagnostics.jsonl', 'diagnostic-events']]) {
    fs.symlinkSync(target, path.join(runDir, file));
    const result = await diagnostics.request({ sessionId: 'sess-1', operation });
    assert.equal(result.status, 'partial');
    assert.equal(result.data, null);
    assert.deepEqual(result.unavailable, [{ metric: operation, reason: 'unavailable' }]);
  }
});

test('a FIFO diagnostic log cannot block the host collector', async (t) => {
  const { runDir, procRoot } = fixture(t);
  const fifo = path.join(runDir, 'startup-timings.jsonl');
  const made = spawnSync('/usr/bin/mkfifo', [fifo], { encoding: 'utf8' });
  if (made.error?.code === 'ENOENT') { t.skip('mkfifo is unavailable'); return; }
  assert.equal(made.status, 0, made.stderr);
  // Run the synchronous collector in a child so the pre-fix blocking open can
  // be terminated and reaped by execFile's timeout without stalling this suite.
  const script = `
    const { createHostDiagnostics } = await import(process.argv[1]);
    const diagnostics = createHostDiagnostics({ rootDir: process.argv[2], procRoot: process.argv[3] });
    diagnostics.grant({ sessionId: 'sess-1', childId: 'child-1', taskId: 'task-1',
      categories: ['lifecycle-timing'], expiresAt: Date.now() + 60000 });
    const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'lifecycle-timing' });
    process.stdout.write(JSON.stringify({ status: result.status, data: result.data,
      unavailable: result.unavailable }));
  `;
  const { stdout } = await execFileAsync(process.execPath,
    ['--input-type=module', '-e', script, new URL('./host-diagnostics.mjs', import.meta.url).href, runDir, procRoot],
    { timeout: 1500, maxBuffer: 4096, env: { PATH: '/usr/bin:/bin', TMPDIR: os.tmpdir() } });
  assert.deepEqual(JSON.parse(stdout), { status: 'partial', data: null,
    unavailable: [{ metric: 'lifecycle-timing', reason: 'unavailable' }] });
});

test('a replaced or incompletely read diagnostic log is unavailable', async (t) => {
  for (const scenario of ['replaced', 'short-read']) {
    const { runDir, diagnostics } = fixture(t);
    grant(diagnostics);
    const file = path.join(runDir, 'startup-timings.jsonl');
    const row = JSON.stringify({ at: new Date().toISOString(), key: 'child-1', phase: 'child-created' }) + '\n';
    fs.writeFileSync(file, row);
    const identity = fs.statSync(file);
    const originalRead = fs.readSync;
    let targetReads = 0;
    fs.readSync = function (fd, buffer, offset, length, position) {
      const current = fs.fstatSync(fd);
      if (current.dev !== identity.dev || current.ino !== identity.ino) {
        return originalRead.call(this, fd, buffer, offset, length, position);
      }
      targetReads += 1;
      if (scenario === 'short-read') {
        if (targetReads > 1) return 0;
        return originalRead.call(this, fd, buffer, offset, Math.min(8, length), position);
      }
      const count = originalRead.call(this, fd, buffer, offset, length, position);
      fs.renameSync(file, file + '.old');
      fs.writeFileSync(file, row);
      return count;
    };
    let result;
    try { result = await diagnostics.request({ sessionId: 'sess-1', operation: 'lifecycle-timing' }); }
    finally { fs.readSync = originalRead; }
    assert.ok(targetReads > 0, `${scenario} exercised the intended file`);
    assert.equal(result.status, 'partial', scenario);
    assert.equal(result.data, null, scenario);
    assert.deepEqual(result.unavailable, [{ metric: 'lifecycle-timing', reason: 'unavailable' }], scenario);
  }
});

test('expired grants do not accumulate in the host', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-diag-grants-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procRoot = path.join(root, 'proc'), runDir = path.join(root, 'run');
  fs.mkdirSync(procRoot); fs.mkdirSync(runDir);
  fs.mkdirSync(path.join(procRoot, 'net'));
  fs.writeFileSync(path.join(procRoot, 'net/dev'), 'Inter-|   Receive |  Transmit\n face |bytes|bytes\n  eth0: 1 1 0 0 0 0 0 0 2 2 0 0 0 0 0 0\n');
  let clock = 1_000_000;
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot, now: () => clock });
  for (let index = 0; index < 50; index += 1) {
    diagnostics.grant({ sessionId: `sess-${index}`, childId: 'child-1', taskId: 'task-1',
      categories: ['network-health'], expiresAt: clock + 10 });
  }
  // Advance past every expiry, then make one request from a live grant.
  clock += 100;
  diagnostics.grant({ sessionId: 'live', childId: 'child-1', taskId: 'task-1',
    categories: ['network-health'], expiresAt: clock + 10_000 });
  const result = await diagnostics.request({ sessionId: 'live', operation: 'network-health' });
  assert.equal(result.status, 'ok');
  for (let index = 0; index < 50; index += 1) {
    assert.equal(diagnostics.grantFor(`sess-${index}`), null, 'an expired grant is pruned');
  }
  assert.ok(diagnostics.grantFor('live'), 'the live grant survives');
});

test('lifecycle timing is scoped to the authorized key and reports missing records', async (t) => {
  const { runDir, diagnostics } = fixture(t);
  grant(diagnostics);
  const missing = await diagnostics.request({ sessionId: 'sess-1', operation: 'lifecycle-timing' });
  assert.equal(missing.status, 'partial');
  assert.deepEqual(missing.unavailable, [{ metric: 'lifecycle-timing', reason: 'no-records' }]);
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(runDir, 'startup-timings.jsonl'), [
    { at: now, key: 'child-1', phase: 'child-created' },
    { at: now, key: 'child-1', phase: 'session-create' },
    { at: now, key: 'child-2', phase: 'child-created' },
  ].map(JSON.stringify).join('\n') + '\n');
  const scoped = await diagnostics.request({ sessionId: 'sess-1', operation: 'lifecycle-timing',
    filters: { key: 'child-1' } });
  assert.equal(scoped.status, 'ok');
  assert.deepEqual(scoped.data.stages.map((row) => row.phase), ['child-created', 'session-create']);
  const summary = await diagnostics.request({ sessionId: 'sess-1', operation: 'lifecycle-timing',
    filters: { key: 'child-1', detail: 'summary' } });
  assert.equal(summary.status, 'ok');
  assert.equal(summary.data.phase, 'session-create');
  assert.equal(summary.data.elapsedMs, 0);
  assert.equal(summary.data.stages, undefined);
});

test('lifecycle timing joins only the granted child startup attempt', async t => {
  const { runDir, diagnostics } = fixture(t);
  grant(diagnostics);
  const at = new Date().toISOString();
  const ours = `at_${'a'.repeat(32)}`, other = `at_${'b'.repeat(32)}`;
  const ref = value => createHash('sha256').update(value).digest('hex');
  fs.writeFileSync(path.join(runDir, 'startup-timings.jsonl'),
    JSON.stringify({ at, key: 'child-1', phase: 'child-created' }) + '\n');
  const rows = [
    { at, route: 'send', stage: 'attempt-grant-check', elapsedMs: 100, attemptId: ours },
    { at, route: 'send', stage: 'attempt-child-bound', elapsedMs: 200, attemptId: ours, childRef: ref('child-1') },
    { at, route: 'send', stage: 'adapter-phase', elapsedMs: 300, attemptId: ours, childRef: ref('child-1'),
      adapterPhase: 'protocol-initialize', hostCpuMs: 10, hostEventLoopActiveMs: 8, prompt: 'PRIVATE_PROMPT' },
    { at, route: 'send', stage: 'adapter-phase', elapsedMs: 4, childRef: ref('child-1'), adapterPhase: 'session-open' },
    { at, route: 'send', stage: 'adapter-phase', elapsedMs: 5, childRef: ref('child-1'), adapterPhase: 'review-identity' },
    { at, route: 'send', stage: 'attempt-child-bound', elapsedMs: 50, attemptId: other, childRef: ref('child-2') },
    { at, route: 'send', stage: 'attempt-routing', elapsedMs: 50, attemptId: other, agentKind: 'PRIVATE_AGENT' },
    { at, route: 'send', stage: 'adapter-phase', elapsedMs: 1, attemptId: ours, childRef: ref('child-2') },
  ];
  fs.writeFileSync(path.join(runDir, 'route-timings.jsonl'), rows.map(JSON.stringify).join('\n') + '\n');
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'lifecycle-timing' });
  assert.equal(result.status, 'ok');
  assert.equal(result.data.routeTimingStatus, 'available');
  assert.deepEqual(result.data.routeStages.map(row => row.stage),
    ['attempt-grant-check', 'attempt-child-bound', 'adapter-phase', 'adapter-phase', 'adapter-phase']);
  assert.equal(result.data.routeStages[2].adapterPhase, 'protocol-initialize');
  assert.equal(result.data.routeStages[4].adapterPhase, 'review-identity');
  assert.equal(result.data.routeStages[2].hostCpuMs, 10);
  assert.doesNotMatch(JSON.stringify(result.data), /PRIVATE|child-2/);
  const summary = await diagnostics.request({ sessionId: 'sess-1', operation: 'lifecycle-timing',
    filters: { detail: 'summary' } });
  assert.equal(summary.data.routeStages, undefined);
  fs.appendFileSync(path.join(runDir, 'route-timings.jsonl'),
    JSON.stringify({ at, event: 'timing-history-truncated' }) + '\n');
  const truncated = await diagnostics.request({ sessionId: 'sess-1', operation: 'lifecycle-timing' });
  assert.equal(truncated.truncated, true);
});

test('network health reports counters and never payloads', async (t) => {
  const { diagnostics } = fixture(t);
  grant(diagnostics);
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'network-health' });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.data.interfaces.eth0, { receivedBytes: 1000, sentBytes: 2000 });
});

test('truncation is reported rather than silently dropping rows', async (t) => {
  const { procRoot, diagnostics } = fixture(t);
  grant(diagnostics);
  for (let pid = 200; pid < 260; pid += 1) writeProcEntry(procRoot, pid, { startTicks: pid });
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
    filters: { limit: 5 } });
  assert.equal(result.data.processes.length, 5);
  assert.equal(result.truncated, true);
  assert.equal(result.status, 'ok');
  assert.equal(diagnostics.counters().truncated, 0, 'a filtered selection is not an output-limit truncation');
});

test('an oversized result is bounded and says so', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-diag-big-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procRoot = path.join(root, 'proc');
  const runDir = path.join(root, 'run');
  fs.mkdirSync(procRoot); fs.mkdirSync(runDir);
  for (let pid = 300; pid < 340; pid += 1) writeProcEntry(procRoot, pid, { startTicks: pid, comm: 'x'.repeat(60) });
  // A deployment may set a smaller budget; it can never exceed the hard cap.
  const diagnostics = createHostDiagnostics({ rootDir: runDir, procRoot, maxBytes: 1024 });
  grant(diagnostics);
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' });
  assert.equal(result.truncated, true);
  assert.equal(result.data, null);
  assert.ok(result.unavailable.some((entry) => entry.reason === 'output-limit'));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 1024 + 512);
  assert.equal(diagnostics.counters().truncated, 1);
  assert.throws(() => createHostDiagnostics({ rootDir: runDir, procRoot, maxBytes: DIAGNOSTIC_LIMITS.maxBytes + 1 }),
    /output budget/);
});

test('the access log records the category and status, never the output', async (t) => {
  const { diagnostics } = fixture(t);
  grant(diagnostics);
  await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory' });
  await diagnostics.request({ sessionId: 'sess-2', operation: 'process-inventory' });
  const log = diagnostics.accessLog();
  assert.equal(log.length, 2);
  assert.deepEqual(Object.keys(log[0]).sort(), ['at', 'operation', 'reason', 'sessionId', 'status']);
  assert.equal(log[0].operation, 'process-inventory');
  assert.equal(log[0].status, 'ok');
  assert.equal(log[1].status, 'denied');
  assert.doesNotMatch(JSON.stringify(log), /codex-desktop|residentBytes/);
});

test('the access log is bounded', async (t) => {
  const { diagnostics } = fixture(t);
  grant(diagnostics);
  for (let index = 0; index < DIAGNOSTIC_LIMITS.maxAccessRows + 20; index += 1) {
    await diagnostics.request({ sessionId: 'sess-1', operation: 'network-health' });
  }
  assert.equal(diagnostics.accessLog().length, DIAGNOSTIC_LIMITS.maxAccessRows);
});

test('grants are host state: the caller cannot widen its own scope', async (t) => {
  const { diagnostics } = fixture(t);
  assert.throws(() => diagnostics.grant({ sessionId: 'bad id', childId: 'c', taskId: 't',
    categories: ALL, expiresAt: 1 }), /malformed/);
  assert.throws(() => diagnostics.grant({ sessionId: 's', childId: 'c', taskId: 't',
    categories: ['read-any-file'], expiresAt: 1 }), /known operations/);
  assert.throws(() => diagnostics.grant({ sessionId: 's', childId: 'c', taskId: 't',
    categories: [], expiresAt: 1 }), /known operations/);
  assert.throws(() => diagnostics.grant({ sessionId: 's', childId: 'c', taskId: 't',
    categories: ALL, expiresAt: 'later' }), /expiry/);
  grant(diagnostics);
  // A request that names another task still resolves to the granted one.
  const result = await diagnostics.request({ sessionId: 'sess-1', operation: 'process-inventory',
    taskId: 'task-999', childId: 'child-999', categories: ['host-resource-summary'] });
  assert.equal(result.taskId, 'task-1');
  assert.equal(result.childId, 'child-1');
  assert.equal(result.operation, 'process-inventory');
});

test('the module cannot write, spawn, signal or open a socket', async () => {
  // The read-only boundary is the module's shape. If it ever imports a process
  // or write API, this fails before the boundary can be argued about.
  const source = await readFile(new URL('./host-diagnostics.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /node:child_process/u);
  assert.doesNotMatch(source, /node:net|node:dgram|node:http|node:https/u);
  assert.doesNotMatch(source, /\bspawn\(|\bexecFile?\(|\bfork\(/u);
  assert.doesNotMatch(source, /process\.kill|\bkill\(/u);
  assert.doesNotMatch(source, /writeFile|appendFile|createWriteStream|openSync\([^)]*O_WRONLY/u);
  assert.doesNotMatch(source, /\.write\(/u);
  // Only read APIs and statfs are used.
  assert.match(source, /readFileSync|statSync|statfsSync|readdirSync/u);
});

test('the module belongs to the installed resource closure', async () => {
  const manifest = JSON.parse(await readFile(new URL('./feature.json', import.meta.url), 'utf8'));
  assert.ok(manifest.resources.some((row) => row.source === 'host-diagnostics.mjs' &&
    row.target === '.codex-linux/features/acp-task-ui/host-diagnostics.mjs'));
});



test('the generated tool sends the host filter names, not the wire names', () => {
  // The schema advertises `since_ms`; the host validator expects `sinceMs`. A
  // serializer that copies the object unchanged always fails the filter.
  const tools = require('./host-agent-tools.js');
  const source = tools.toolRuntimeSource({ requestAsset: 'request.js', requestExportName: 'post', routes: {} });
  assert.match(source, /out\.sinceMs=f\.since_ms/u);
  // Unknown filter fields are refused rather than forwarded.
  assert.match(source, /filters contains an unsupported field/u);
});

test('the grant action cannot mint its own authority', async () => {
  const service = await readFile(new URL('./host-child-task-service.mjs', import.meta.url), 'utf8');
  // The model can call this tool, so it must not accept its own categories as
  // permission. The handler refuses until a host-owned authority exists.
  assert.match(service, /code: "diagnostics_owner_grant_required"/u);
  assert.doesNotMatch(service, /hostDiagnostics\.grant\(\{ sessionId: identity\.key, childId: identity\.childId, taskId,\s*\n\s*categories, expiresAt/u);
});

test('diagnostic authority comes from the owner grant, not a tool call', async () => {
  const service = await readFile(new URL('./host-child-task-service.mjs', import.meta.url), 'utf8');
  // The owner's committed selection carries the categories.
  assert.match(service, /diagnostics: Object\.freeze\(\[\.\.\.new Set\(requestedDiagnostics\)\]\)/u);
  // The resolver returns the trusted grant and its categories; the handler reads
  // them from there, not from caller arguments.
  assert.match(service, /diagnostics: Object\.freeze\(\[\.\.\.\(grant\.diagnostics \?\? \[\]\)\]\)/u);
  assert.match(service, /const granted = selected\.diagnostics \?\? \[\];/u);
  // The model cannot mint one: the grant action refuses unconditionally.
  assert.match(service, /host diagnostics are granted by the owner's ACP selection, not by a tool call/u);
  // A per-request grant is created from the owner grant and removed afterwards,
  // so nothing durable accumulates for the model to reuse.
  assert.match(service, /hostDiagnostics\.revoke\(leaseId\)/u);
  // Each request gets its own lease so concurrent reads cannot replace or
  // revoke each other's temporary grant.
  assert.match(service, /const leaseId = randomUUID\(\)/u);
  // The owner grant is rechecked after the await: a revocation, supersession or
  // expiry during collection must not release the evidence.
  assert.match(service, /const after = turnGrants\.get\(selected\.grantKey\);/u);
  assert.match(service, /owner-grant-changed-during-collection/u);
  assert.doesNotMatch(service, /const hostDiagnosticsGrants = new Map\(\)/u);
});
