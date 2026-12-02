import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLiveUsageCompanion, LIVE_USAGE_FILE } from './host-live-usage-companion.mjs';

const usage = (overrides = {}) => ({ input_tokens: 25, output_tokens: null,
  cache_read_input_tokens: 1024, cache_creation_input_tokens: 64, ...overrides });

test('a running request publishes the prompt side and never the completion count', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'live-companion-'));
  try {
    const live = createLiveUsageCompanion({ usageRoot: root });
    const counts = usage();
    const entry = live.begin(counts, 1000);
    await live.update(entry);
    const published = JSON.parse((await readFile(path.join(root, LIVE_USAGE_FILE), 'utf8')).trim());
    assert.equal(published.requests.length, 1, 'one running request is one live entry');
    assert.equal(published.requests[0].usage.input_tokens, 25);
    assert.equal(published.requests[0].usage.cache_read_input_tokens, 1024);
    assert.equal(published.requests[0].usage.cache_creation_input_tokens, 64);
    assert.equal(published.requests[0].usage.output_tokens, undefined,
      'the completion count stays with the settled record');
    assert.equal(Number.isSafeInteger(published.requests[0].elapsedMs), true);
    assert.equal(Number.isFinite(published.at), true);
    assert.equal(live.running, 1);
  } finally { await rm(root, { recursive: true }); }
});

test('the companion publishes the prompt side again when the provider reports more', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'live-companion-grow-'));
  try {
    const live = createLiveUsageCompanion({ usageRoot: root });
    const counts = usage({ input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null });
    const entry = live.begin(counts, 0);
    await live.update(entry);
    const first = JSON.parse((await readFile(path.join(root, LIVE_USAGE_FILE), 'utf8')).trim());
    assert.equal(first.requests[0].usage.input_tokens, null, 'an unknown count stays unknown');
    counts.input_tokens = 25; counts.cache_read_input_tokens = 1024;
    await live.update(entry);
    const second = JSON.parse((await readFile(path.join(root, LIVE_USAGE_FILE), 'utf8')).trim());
    assert.equal(second.requests[0].usage.input_tokens, 25, 'the reported prompt side replaces the unknown one');
    assert.equal(second.requests[0].usage.cache_read_input_tokens, 1024);
  } finally { await rm(root, { recursive: true }); }
});

test('the companion leaves the directory when the last request ends', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'live-companion-end-'));
  try {
    const live = createLiveUsageCompanion({ usageRoot: root });
    const first = live.begin(usage(), 0);
    const second = live.begin(usage(), 0);
    await live.update(first); await live.update(second);
    assert.equal(existsSync(path.join(root, LIVE_USAGE_FILE)), true);
    assert.equal(await live.end(first), true);
    assert.equal(existsSync(path.join(root, LIVE_USAGE_FILE)), true, 'a running request keeps the companion');
    assert.equal(await live.end(second), true);
    assert.equal(existsSync(path.join(root, LIVE_USAGE_FILE)), false, 'no running request leaves no companion');
    assert.equal(await live.end(second), false, 'a request is retired once');
    assert.equal(live.running, 0);
  } finally { await rm(root, { recursive: true }); }
});

test('a publish started for a running request never lands after the one that retired it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'live-companion-order-'));
  try {
    const live = createLiveUsageCompanion({ usageRoot: root });
    const counts = usage();
    const entry = live.begin(counts, 0);
    // A broker publishes from the stream's data handler without waiting for
    // the write, so several publishes can be in flight when the request ends.
    const updates = [];
    for (let index = 0; index < 20; index += 1) {
      counts.input_tokens = index + 1;
      updates.push(live.update(entry));
    }
    await live.end(entry);
    await Promise.all(updates);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(existsSync(path.join(root, LIVE_USAGE_FILE)), false,
      'the retired request does not come back through a late publish');
  } finally { await rm(root, { recursive: true }); }
});

test('a route with no usage root publishes nothing', async () => {
  const live = createLiveUsageCompanion({ usageRoot: null });
  const entry = live.begin(usage(), 0);
  await live.update(entry);
  assert.equal(live.running, 1, 'the request is still tracked');
  await live.end(entry);
  assert.equal(live.running, 0);
});

test('the companion never writes through a replaced path', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'live-companion-link-'));
  try {
    const victim = path.join(root, 'victim.txt');
    await writeFile(victim, 'original\n');
    const usageRoot = path.join(root, 'usage');
    await mkdir(usageRoot, { recursive: true });
    // The usage directory is host-owned, but the path inside it must still be
    // unusable when it is replaced with a link to a file the host must not
    // write. The companion replaces the link instead of following it.
    await symlink(victim, path.join(usageRoot, LIVE_USAGE_FILE));
    const live = createLiveUsageCompanion({ usageRoot });
    const entry = live.begin(usage(), 0);
    await live.update(entry);
    assert.equal(await readFile(victim, 'utf8'), 'original\n', 'the record never landed in the linked file');
    assert.equal(existsSync(path.join(usageRoot, LIVE_USAGE_FILE)), true);
    assert.equal((await readFile(path.join(usageRoot, LIVE_USAGE_FILE), 'utf8')).includes('input_tokens'), true,
      'the companion itself holds the record');
  } finally { await rm(root, { recursive: true }); }
});

test('a replaced usage directory cannot redirect the write', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'live-companion-dir-'));
  try {
    const elsewhere = path.join(root, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    const linked = path.join(root, 'usage');
    await symlink(elsewhere, linked);
    const live = createLiveUsageCompanion({ usageRoot: linked });
    const entry = live.begin(usage(), 0);
    await live.update(entry);
    assert.equal(existsSync(path.join(elsewhere, LIVE_USAGE_FILE)), false,
      'the companion never lands outside the usage directory');
  } finally { await rm(root, { recursive: true }); }
});

test('the companion refuses a usage root that is not an absolute canonical path', () => {
  assert.throws(() => createLiveUsageCompanion({ usageRoot: 'relative/usage' }), /absolute usage root/);
  assert.throws(() => createLiveUsageCompanion({ usageRoot: '/tmp/../tmp/live' }), /absolute usage root/);
  assert.throws(() => createLiveUsageCompanion({ usageRoot: 42 }), /absolute usage root/);
  assert.throws(() => createLiveUsageCompanion({ usageRoot: '/tmp/live', file: 'nested/live.json' }), /plain file name/);
  assert.throws(() => createLiveUsageCompanion({ usageRoot: '/tmp/live', file: '..' }), /plain file name/);
});
