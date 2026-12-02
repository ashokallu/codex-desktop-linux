import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import workerThreads from 'node:worker_threads';
import { createHostDiagnostics, DIAGNOSTIC_OPERATIONS } from './host-diagnostics.mjs';

async function stalledCollector(t, mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostics-worker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const proc = path.join(root, 'proc'), run = path.join(root, 'run');
  fs.mkdirSync(proc); fs.mkdirSync(run);
  const fifo = path.join(proc, 'meminfo');
  const made = spawnSync('/usr/bin/mkfifo', [fifo], { encoding: 'utf8' });
  if (made.error?.code === 'ENOENT') {
    fs.rmSync(root, { recursive: true, force: true });
    t.skip('mkfifo is unavailable'); return;
  }
  assert.equal(made.status, 0, made.stderr);
  const script = `
    const { createHostDiagnostics } = await import(process.argv[1]);
    const diagnostics = createHostDiagnostics({ rootDir: process.argv[2], procRoot: process.argv[3],
      isolateCollectors: true });
    diagnostics.grant({ sessionId: 'session', childId: 'child', taskId: 'task',
      categories: ['host-resource-summary'], expiresAt: Date.now() + 60000 });
    let beats = 0, finish = false;
    const heartbeat = setInterval(() => { beats++; }, 20);
    const cleanup = setInterval(() => {
      if (finish && diagnostics.pendingCollections() === 0) {
        clearInterval(heartbeat); clearInterval(cleanup); process.disconnect();
      }
    }, 20);
    process.on('message', message => { if (message === 'finish') finish = true; });
    if (process.argv[4] === 'revoke') setTimeout(() => diagnostics.revoke('session'), 200);
    const result = await diagnostics.request({ sessionId: 'session', operation: 'host-resource-summary' });
    process.send({ status: result.status, reason: result.reason, data: result.data,
      unavailable: result.unavailable, beats });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script,
    new URL('./host-diagnostics.mjs', import.meta.url).href, run, proc, mode],
  { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { PATH: '/usr/bin:/bin', TMPDIR: os.tmpdir() } });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(0, 1024); });
  const exited = once(child, 'exit');
  const response = new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('error', reject);
    child.once('exit', () => reject(Error(`fixture exited before its result: ${stderr}`)));
  });
  let observed;
  try {
    observed = await Promise.race([response, delay(4000, null, { ref: false }).then(() => null)]);
  } finally {
    // Unblock even the pre-fix synchronous reader before reaping the child.
    // If termination already closed its read end, there is no FIFO reader.
    try {
      const writer = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
      try { fs.writeSync(writer, 'MemTotal: 1 kB\n'); } finally { fs.closeSync(writer); }
    } catch (error) { if (error.code !== 'ENXIO') throw error; }
    if (child.connected) child.send('finish');
    const ended = await Promise.race([exited.then(() => true), delay(5000, null, { ref: false }).then(() => false)]);
    if (!ended) { child.kill('SIGKILL'); await exited; }
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.ok(observed, 'the host did not return while the filesystem read was stalled');
  assert.ok(observed.beats >= (mode === 'revoke' ? 3 : 10), 'the host event loop must remain responsive');
  return observed;
}

test('an isolated collector keeps the host responsive when a filesystem read stalls', async (t) => {
  const observed = await stalledCollector(t, 'timeout');
  if (!observed) return;
  assert.equal(observed.status, 'partial');
  assert.equal(observed.data, null);
  assert.ok(observed.unavailable.some(entry => entry.reason === 'timeout'));
});

test('revoking a stalled isolated collection returns no data', async (t) => {
  const observed = await stalledCollector(t, 'revoke');
  if (!observed) return;
  assert.equal(observed.status, 'revoked');
  assert.equal(observed.data, null);
});

test('isolated collectors preserve the five diagnostic result shapes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostics-parity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const proc = path.join(root, 'proc'), run = path.join(root, 'run');
  fs.mkdirSync(proc); fs.mkdirSync(run); fs.mkdirSync(path.join(proc, 'net'));
  fs.writeFileSync(path.join(proc, 'meminfo'), 'MemTotal: 1000 kB\nMemAvailable: 500 kB\n');
  fs.writeFileSync(path.join(proc, 'loadavg'), '0.50 0.40 0.30 1/2 99\n');
  fs.writeFileSync(path.join(proc, 'stat'), 'cpu 100 0 50 1000 20 0 0 0 0 0\n');
  fs.writeFileSync(path.join(proc, 'net/dev'), 'header\nheader\n eth0: 100 0 0 0 0 0 0 0 200 0 0 0 0 0 0 0\n');
  const processDir = path.join(proc, '42'); fs.mkdirSync(processDir);
  const fields = new Array(50).fill('0'); fields[0] = 'S'; fields[1] = '1'; fields[19] = '123';
  fs.writeFileSync(path.join(processDir, 'stat'), `42 (fixture) ${fields.join(' ')}\n`);
  const at = '2026-01-01T00:00:00.000Z';
  fs.writeFileSync(path.join(run, 'startup-timings.jsonl'), JSON.stringify({ at, key: 'child', phase: 'child-created' }) + '\n');
  fs.writeFileSync(path.join(run, 'grant-diagnostics.jsonl'), JSON.stringify({ at, conversationId: 'task', type: 'grant-commit' }) + '\n');
  const local = createHostDiagnostics({ rootDir: run, procRoot: proc });
  const isolated = createHostDiagnostics({ rootDir: run, procRoot: proc, isolateCollectors: true });
  for (const diagnostics of [local, isolated]) diagnostics.grant({ sessionId: 'session', childId: 'child', taskId: 'task',
    categories: [...DIAGNOSTIC_OPERATIONS], expiresAt: Date.now() + 60_000 });
  for (const operation of DIAGNOSTIC_OPERATIONS) {
    const request = { sessionId: 'session', operation,
      ...(operation === 'process-inventory' ? { filters: { pids: [42] }, expected: [{ pid: 42, startTicks: 123 }] } : {}) };
    const expected = await local.request(request);
    const actual = await isolated.request(request);
    assert.equal(actual.status, expected.status, operation);
    assert.deepEqual(actual.unavailable, expected.unavailable, operation);
    assert.equal(actual.truncated, expected.truncated, operation);
    if (operation === 'host-resource-summary') {
      assert.deepEqual({ ...actual.data, filesystem: undefined }, { ...expected.data, filesystem: undefined });
      assert.equal(actual.data.filesystem.totalBytes, expected.data.filesystem.totalBytes);
      assert.equal(actual.data.filesystem.mount, expected.data.filesystem.mount);
    } else assert.deepEqual(actual.data, expected.data, operation);
  }
  assert.equal(isolated.pendingCollections(), 0);
  assert.throws(() => createHostDiagnostics({ rootDir: run, isolateCollectors: true, sources: { memory() {} } }),
    /cannot use injected sources/u);
});

test('a worker that cannot load is reported as unavailable', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostics-worker-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const moduleCopy = path.join(root, 'collector.mjs');
  fs.copyFileSync(new URL('./host-diagnostics.mjs', import.meta.url), moduleCopy);
  const { createHostDiagnostics: createCopy } = await import(pathToFileURL(moduleCopy).href);
  const diagnostics = createCopy({ rootDir: root, isolateCollectors: true });
  diagnostics.grant({ sessionId: 'session', childId: 'child', taskId: 'task',
    categories: ['process-inventory'], expiresAt: Date.now() + 60_000 });
  fs.unlinkSync(moduleCopy);
  const result = await diagnostics.request({ sessionId: 'session', operation: 'process-inventory' });
  assert.equal(result.status, 'partial');
  assert.equal(result.data, null);
  assert.deepEqual(result.unavailable, [{ metric: 'process-inventory', reason: 'unavailable' }]);
  assert.equal(diagnostics.pendingCollections(), 0);
});

test('a worker that has not exited remains counted after termination is requested', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostics-worker-unconfirmed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const originalWorker = workerThreads.Worker;
  let worker;
  class UnconfirmedWorker extends EventEmitter {
    constructor() { super(); worker = this; this.terminated = false; }
    terminate() { this.terminated = true; return Promise.resolve(1); }
  }
  workerThreads.Worker = UnconfirmedWorker;
  syncBuiltinESMExports();
  try {
    const diagnostics = createHostDiagnostics({ rootDir: root, isolateCollectors: true });
    diagnostics.grant({ sessionId: 'session', childId: 'child', taskId: 'task',
      categories: ['process-inventory'], expiresAt: Date.now() + 60_000 });
    const controller = new AbortController();
    const pending = diagnostics.request({ sessionId: 'session', operation: 'process-inventory', signal: controller.signal });
    controller.abort();
    const result = await pending;
    assert.equal(result.status, 'revoked');
    assert.equal(result.data, null);
    assert.equal(worker.terminated, true);
    assert.equal(diagnostics.pendingCollections(), 1, 'termination is not proof of exit');
    worker.emit('exit', 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(diagnostics.pendingCollections(), 0);
  } finally {
    worker?.emit('exit', 1);
    workerThreads.Worker = originalWorker;
    syncBuiltinESMExports();
  }
});
