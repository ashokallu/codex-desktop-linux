import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import * as healthModule from './host-route-health.mjs';

const BOOT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOOT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const HASH = 'a'.repeat(64);
const tuple = (overrides = {}) => ({ agentKind: 'codex-acp', provider: 'openai', modelId: 'model',
  effortId: 'high', runtimeDigest: HASH, accessMode: 'read-only', targetId: 'checkout-one', ...overrides });

function fixture(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-health-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  let clock = { bootId: BOOT_A, monotonicMs: 1_000_000, wallMs: 1_700_000_000_000 };
  return { rootDir, now: () => ({ ...clock }), setClock: value => { clock = { ...clock, ...value }; } };
}

function store(f, extra = {}) {
  assert.equal(typeof healthModule.createDurableRouteHealthStore, 'function', 'durable store must be implemented');
  return healthModule.createDurableRouteHealthStore({ rootDir: f.rootDir, now: f.now, ...extra });
}

async function failTwice(instance, key) {
  await instance.record({ id: 'event-one', key, outcome: 'failed', failureClass: 'host-timeout' });
  await instance.record({ id: 'event-two', key, outcome: 'failed', failureClass: 'host-timeout' });
}

test('an exact cooldown survives a new store instance and leaves a sibling selectable', async t => {
  const f = fixture(t), first = store(f);
  const key = healthModule.routeKey(tuple()), sibling = healthModule.routeKey(tuple({ modelId: 'sibling' }));
  await failTwice(first, key);
  const view = await store(f).view();
  assert.equal(view.status, 'ready');
  assert.equal(view.snapshot(key).cooling, true);
  assert.equal(view.snapshot(sibling).state, 'unknown');
  const candidates = [
    { ...tuple(), key, rank: 1, runtimeReady: true, granted: true, capacity: 1,
      pauseDecision: { paused: false, reason: null } },
    { ...tuple({ modelId: 'sibling' }), key: sibling, rank: 2, runtimeReady: true, granted: true, capacity: 1,
      pauseDecision: { paused: false, reason: null } },
  ];
  assert.equal(healthModule.selectRoute({ candidates, health: view }).selectedKey, sibling);
  assert.equal(candidates[0].rank, 1);
  const paused = { ...candidates[1], pauseDecision: { paused: true, reason: 'owner-paused' } };
  const pausedSelection = healthModule.selectRoute({ candidates: [paused], health: view });
  assert.equal(pausedSelection.selected, null);
  assert.ok(pausedSelection.skipped[0].reasons.includes('paused:owner-paused'));
  f.setClock({ monotonicMs: 1_060_001, wallMs: 1_700_000_060_001 });
  assert.equal((await store(f).view()).snapshot(key).cooling, false);
});

test('wall-clock changes cannot expire a cooldown and an ambiguous boot holds it', async t => {
  const f = fixture(t), key = healthModule.routeKey(tuple()), instance = store(f);
  await failTwice(instance, key);
  f.setClock({ wallMs: 1_800_000_000_000, monotonicMs: 1_001_000 });
  assert.equal((await instance.view()).snapshot(key).cooling, true);
  f.setClock({ wallMs: 1_600_000_000_000, monotonicMs: 1_002_000 });
  assert.equal((await instance.view()).snapshot(key).cooling, true);
  f.setClock({ monotonicMs: 999_999 });
  assert.equal((await instance.view()).snapshot(key).holdReason, 'clock-ambiguous');
  f.setClock({ bootId: BOOT_B, monotonicMs: 2_000 });
  const view = await instance.view(), snapshot = view.snapshot(key);
  assert.equal(snapshot.cooling, true);
  assert.equal(snapshot.holdReason, 'clock-ambiguous');
  const selected = healthModule.selectRoute({ candidates: [{ ...tuple(), key, rank: 1, runtimeReady: true, granted: true,
    capacity: 1, pauseDecision: { paused: false, reason: null } }], health: view });
  assert.equal(selected.selected, null);
  assert.ok(selected.skipped[0].reasons.some(reason => reason.includes('clock-ambiguous')));
  await assert.rejects(instance.record({ id: 'event-three', key, outcome: 'completed' }), /clock|ambiguous/iu);
});

test('a corrupt store holds selection and is not silently overwritten', async t => {
  const f = fixture(t), key = healthModule.routeKey(tuple()), instance = store(f);
  await failTwice(instance, key);
  const file = path.join(f.rootDir, 'route-health.json');
  fs.writeFileSync(file, '{"schema":');
  const view = await instance.view();
  assert.equal(view.status, 'unavailable');
  assert.equal(view.reason, 'store-corrupt');
  assert.equal(view.snapshot(key).cooling, true);
  assert.equal(healthModule.selectRoute({ candidates: [{ ...tuple(), key, rank: 1, runtimeReady: true, granted: true,
    capacity: 1, pauseDecision: { paused: false, reason: null } }], health: view }).selected, null);
  await assert.rejects(instance.record({ id: 'event-three', key, outcome: 'completed' }), /corrupt|invalid/iu);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"schema":');
});

test('a FIFO at the health-store path is rejected without blocking the journal', t => {
  const f = fixture(t), file = path.join(f.rootDir, 'route-health.json');
  const made = spawnSync('/usr/bin/mkfifo', [file], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const moduleUrl = new URL('./host-route-health.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { createDurableRouteHealthStore, routeKey } from ${JSON.stringify(moduleUrl)};
    const rootDir = process.argv[1];
    const store = createDurableRouteHealthStore({ rootDir });
    const key = routeKey({ agentKind: 'codex-acp', provider: 'openai', modelId: 'model',
      effortId: 'high', runtimeDigest: 'a'.repeat(64), accessMode: 'read-only', targetId: 'checkout-one' });
    const view = await store.view();
    assert.equal(view.status, 'unavailable');
    assert.equal(view.reason, 'store-corrupt');
    assert.equal(view.snapshot(key).holdReason, 'store-corrupt');
    await assert.rejects(store.record({ id: 'event-one', key, outcome: 'completed' }), /corrupt/u);
    process.stdout.write('rejected\\n');
  `;
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.rootDir],
    { encoding: 'utf8', timeout: 4000, maxBuffer: 64 * 1024 });
  assert.equal(probe.status, 0, `health store probe failed: ${probe.error?.code ?? probe.stderr}`);
  assert.equal(probe.stdout, 'rejected\n');
  assert.equal(fs.lstatSync(file).isFIFO(), true);
});

test('unsupported versions and a changed checksummed record hold with distinct reasons', async t => {
  const f = fixture(t), key = healthModule.routeKey(tuple()), instance = store(f);
  await failTwice(instance, key);
  const file = path.join(f.rootDir, 'route-health.json');
  const original = fs.readFileSync(file, 'utf8');
  const future = JSON.parse(original); future.schema = 99;
  fs.writeFileSync(file, JSON.stringify(future));
  const unsupported = await instance.view();
  assert.equal(unsupported.status, 'unavailable');
  assert.equal(unsupported.reason, 'store-version-unsupported');
  const changed = JSON.parse(original); changed.routes[0].failures = 0;
  fs.writeFileSync(file, JSON.stringify(changed));
  assert.equal((await instance.view()).reason, 'store-corrupt');
});

test('an unsafe root or too many pending publications fails closed', async t => {
  const f = fixture(t), key = healthModule.routeKey(tuple()), instance = store(f);
  fs.chmodSync(f.rootDir, 0o755);
  assert.equal((await instance.view()).status, 'unavailable');
  await assert.rejects(instance.record({ id: 'event-one', key, outcome: 'completed' }), /private root/iu);
  fs.chmodSync(f.rootDir, 0o700);
  for (let index = 0; index < 32; index += 1) fs.writeFileSync(path.join(f.rootDir, `.pending-test-${index}`), 'fixture');
  await assert.rejects(instance.record({ id: 'event-one', key, outcome: 'completed' }), /pending/iu);
  assert.equal(fs.readdirSync(f.rootDir).filter(name => name.startsWith('.pending-test-')).length, 32);
});

test('the default kernel clock can record in a disposable private store', async t => {
  const f = fixture(t), key = healthModule.routeKey(tuple());
  const instance = healthModule.createDurableRouteHealthStore({ rootDir: f.rootDir });
  await instance.record({ id: 'event-one', key, outcome: 'failed', failureClass: 'quota' });
  const view = await instance.view();
  assert.equal(view.status, 'ready');
  assert.equal(view.snapshot(key).attempts, 1);
});

test('concurrent retries of the same observation do not double count', async t => {
  const f = fixture(t), key = healthModule.routeKey(tuple()), first = store(f), second = store(f);
  await Promise.all([first.record({ id: 'same-event', key, outcome: 'failed', failureClass: 'quota' }),
    second.record({ id: 'same-event', key, outcome: 'failed', failureClass: 'quota' })]);
  assert.equal((await first.view()).snapshot(key).attempts, 1);
  await assert.rejects(second.record({ id: 'same-event', key, outcome: 'completed' }), /conflict/iu);
});

test('a recovery average from retained observations is not labeled as a lifetime average', async t => {
  const f = fixture(t), key = healthModule.routeKey(tuple()), instance = store(f);
  await instance.record({ id: 'old-event', key, outcome: 'completed', recoveryMs: 60_000 });
  for (let index = 0; index < 32; index += 1) {
    await instance.record({ id: `new-event-${index}`, key, outcome: 'completed', recoveryMs: 0 });
  }
  const snapshot = (await instance.view()).snapshot(key);
  assert.equal(snapshot.attempts, 33);
  assert.equal(snapshot.averageRecoveryMs, null);
  assert.equal(snapshot.recentAverageRecoveryMs, 0);
  assert.equal(snapshot.recentRecoverySamples, 32);
});

test('bounded retention evicts inactive observations but holds when all routes are cooling', async t => {
  const f = fixture(t), instance = store(f, { maxRoutes: 2 });
  for (const maxRoutes of [0, 513, NaN]) assert.throws(() => store(f, { maxRoutes }), /bounded/iu);
  const first = healthModule.routeKey(tuple()), second = healthModule.routeKey(tuple({ modelId: 'second' }));
  const third = healthModule.routeKey(tuple({ modelId: 'third' })), fourth = healthModule.routeKey(tuple({ modelId: 'fourth' }));
  await failTwice(instance, first);
  await instance.record({ id: 'second-one', key: second, outcome: 'completed' });
  await instance.record({ id: 'third-one', key: third, outcome: 'completed' });
  let view = await instance.view();
  assert.equal(view.snapshot(first).cooling, true);
  assert.equal(view.snapshot(second).state, 'unknown');
  assert.equal(view.snapshot(third).state, 'healthy');
  await instance.record({ id: 'third-two', key: third, outcome: 'failed', failureClass: 'quota' });
  await instance.record({ id: 'third-three', key: third, outcome: 'failed', failureClass: 'quota' });
  await assert.rejects(instance.record({ id: 'fourth-one', key: fourth, outcome: 'completed' }), /full/iu);
  view = await instance.view();
  assert.equal(view.snapshot(first).cooling, true);
  assert.equal(view.snapshot(third).cooling, true);
});

test('an interrupted publication preserves prior state and a published retry is idempotent', async t => {
  const f = fixture(t), key = healthModule.routeKey(tuple()), instance = store(f);
  await instance.record({ id: 'event-one', key, outcome: 'failed', failureClass: 'quota' });
  const beforeRename = store(f, { fault: async stage => { if (stage === 'file-synced') throw Error('synthetic-crash'); } });
  await assert.rejects(beforeRename.record({ id: 'event-two', key, outcome: 'failed', failureClass: 'quota' }), /synthetic-crash/u);
  assert.equal((await instance.view()).snapshot(key).attempts, 1);
  const afterRename = store(f, { fault: async stage => { if (stage === 'published') throw Error('synthetic-crash'); } });
  await assert.rejects(afterRename.record({ id: 'event-two', key, outcome: 'failed', failureClass: 'quota' }), /synthetic-crash/u);
  const retryStages = [];
  await store(f, { fault: async stage => { retryStages.push(stage); } })
    .record({ id: 'event-two', key, outcome: 'failed', failureClass: 'quota' });
  assert.ok(retryStages.includes('retry-directory-synced'));
  const snapshot = (await instance.view()).snapshot(key);
  assert.equal(snapshot.attempts, 2);
  assert.equal(snapshot.cooling, true);
});

test('a new boot can append to a route without an outstanding cooldown', async t => {
  const f = fixture(t), key = healthModule.routeKey(tuple()), instance = store(f);
  await instance.record({ id: 'event-one', key, outcome: 'completed' });
  f.setClock({ bootId: BOOT_B, monotonicMs: 2_000 });
  await instance.record({ id: 'event-two', key, outcome: 'completed' });
  const view = await store(f).view();
  assert.equal(view.status, 'ready');
  assert.equal(view.snapshot(key).attempts, 2);
  assert.equal(view.snapshot(key).state, 'healthy');
});

test('independent processes serialize updates to the same route', async t => {
  const f = fixture(t), key = healthModule.routeKey(tuple());
  store(f);
  const moduleUrl = new URL('./host-route-health.mjs', import.meta.url).href;
  const script = `import { createDurableRouteHealthStore } from ${JSON.stringify(moduleUrl)};
    const [rootDir, key, prefix] = process.argv.slice(1);
    const now = () => ({ bootId: ${JSON.stringify(BOOT_A)}, monotonicMs: 1000000, wallMs: 1700000000000 });
    const store = createDurableRouteHealthStore({ rootDir, now });
    for (let i = 0; i < 4; i++) await store.record({ id: prefix + i, key, outcome: 'failed', failureClass: 'quota' });`;
  const run = prefix => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.rootDir, key, prefix],
      { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: '/usr/bin:/bin', TMPDIR: process.env.TMPDIR } });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString().slice(0, 4096); });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(Error(`fixture exited ${code}: ${stderr}`)));
  });
  await Promise.all([run('a'), run('b')]);
  assert.equal((await store(f).view()).snapshot(key).attempts, 8);
});
