import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalHostDiagnosticsBroker } from './host-diagnostics-broker.mjs';

test('local broker binds and rechecks the host authority around collection', async () => {
  let generation = {};
  const phases = [];
  const broker = createLocalHostDiagnosticsBroker({
    authorize: ({ phase, binding }) => {
      phases.push(phase);
      return phase === 'request' ? { ok: true, binding: generation } : binding === generation;
    },
    collect: ({ operation, filters }) => ({ operation, filters, scope: 'host' }),
    pendingCollections: () => 0,
  });
  assert.deepEqual(await broker.request({ operation: 'process-inventory', filters: { limit: 2 } }),
    { ok: true, result: { operation: 'process-inventory', filters: { limit: 2 }, scope: 'host' } });
  assert.deepEqual(phases, ['request', 'response']);
  assert.deepEqual(await broker.request({ operation: 'read-arbitrary-file' }), { ok: false, reason: 'unknown-operation' });
  assert.deepEqual(await broker.close(), { closed: true, inFlight: 0, pendingCollections: 0 });
  assert.deepEqual(await broker.request({ operation: 'process-inventory' }), { ok: false, reason: 'broker-closed' });
});

test('local broker withholds data when the authority changes during collection', async () => {
  let generation = {}, begin, release;
  const entered = new Promise(resolve => { begin = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const broker = createLocalHostDiagnosticsBroker({
    authorize: ({ phase, binding }) => phase === 'request' ? { ok: true, binding: generation }
      : binding === generation ? true : { reason: 'owner-grant-changed' },
    collect: async () => { begin(); await held; return { privateFixture: 'withheld' }; },
    pendingCollections: () => 0,
  });
  const pending = broker.request({ operation: 'lifecycle-timing' });
  await entered; generation = {}; release();
  assert.deepEqual(await pending, { ok: false, reason: 'owner-grant-changed' });
  assert.equal((await broker.close()).closed, true);
});

test('local broker keeps timed-out work counted until it really settles', async () => {
  let begin, release, sourceSignal;
  const entered = new Promise(resolve => { begin = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const broker = createLocalHostDiagnosticsBroker({ limits: { maxInFlight: 1, requestTimeoutMs: 25, shutdownTimeoutMs: 25 },
    authorize: ({ phase }) => phase === 'request' ? { ok: true, binding: {} } : true,
    collect: async ({ signal }) => { sourceSignal = signal; begin(); await held; return { late: true }; },
    pendingCollections: () => 0,
  });
  const pending = broker.request({ operation: 'host-resource-summary' });
  await entered;
  assert.deepEqual(await pending, { ok: false, reason: 'request-timeout' });
  assert.equal(sourceSignal.aborted, true);
  assert.deepEqual(await broker.request({ operation: 'network-health' }), { ok: false, reason: 'broker-busy' });
  assert.deepEqual(await broker.close(), { closed: false, reason: 'cleanup-unconfirmed', inFlight: 1, pendingCollections: 0 });
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await broker.close(), { closed: true, inFlight: 0, pendingCollections: 0 });
});

test('local broker leaves time for host setup and a collector timeout result', { timeout: 7_000 }, async () => {
  const broker = createLocalHostDiagnosticsBroker({
    authorize: ({ phase }) => phase === 'request' ? { ok: true, binding: {} } : true,
    collect: async () => {
      // The outer deadline includes host setup in addition to the collector's
      // own two-second deadline.
      await new Promise(resolve => setTimeout(resolve, 3_200));
      return { status: 'partial', unavailable: [{ metric: 'process-inventory', reason: 'timeout' }] };
    },
    pendingCollections: () => 0,
  });
  const result = await broker.request({ operation: 'process-inventory' });
  assert.equal(result.ok, true);
  assert.equal(result.result.status, 'partial');
  assert.equal(result.result.unavailable[0].reason, 'timeout');
  assert.equal((await broker.close()).closed, true);
});

test('local broker cancellation and malformed input never release a result', async () => {
  let begin, release;
  const entered = new Promise(resolve => { begin = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const broker = createLocalHostDiagnosticsBroker({
    authorize: ({ phase }) => phase === 'request' ? { ok: true, binding: {} } : true,
    collect: async () => { begin(); await held; return { late: true }; },
    pendingCollections: () => 0,
  });
  assert.deepEqual(await broker.request({ operation: 'network-health', filters: { text: 'x'.repeat(9000) } }),
    { ok: false, reason: 'input-limit' });
  const controller = new AbortController();
  const pending = broker.request({ operation: 'network-health', signal: controller.signal });
  await entered; controller.abort();
  assert.deepEqual(await pending, { ok: false, reason: 'request-revoked' });
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal((await broker.close()).closed, true);
});

test('local broker does not confirm cleanup while collector workers remain', async () => {
  let pendingCollections = 1;
  const broker = createLocalHostDiagnosticsBroker({
    authorize: ({ phase }) => phase === 'request' ? { ok: true, binding: {} } : true,
    collect: () => ({}), pendingCollections: () => pendingCollections,
  });
  assert.deepEqual(await broker.close(), { closed: false, reason: 'cleanup-unconfirmed', inFlight: 0, pendingCollections: 1 });
  pendingCollections = 0;
  assert.deepEqual(await broker.close(), { closed: true, inFlight: 0, pendingCollections: 0 });
});

test('local broker refuses to start without a residual-work reporter', () => {
  assert.throws(() => createLocalHostDiagnosticsBroker({
    authorize: () => true,
    collect: () => ({}),
  }), /invalid local diagnostics broker/u);
});
