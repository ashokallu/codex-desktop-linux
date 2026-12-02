import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const fs = require('node:fs/promises');

async function waitFor(predicate) {
  for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.ok(predicate(), 'the concurrent digest checks should start');
}

test('concurrent runtime checks share one file read and verify every waiter', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'runtime-digest-'));
  const file = path.join(dir, 'runtime');
  const contents = 'verified runtime contents';
  await writeFile(file, contents);
  const originalOpen = fs.open, originalStat = fs.stat;
  let opens = 0, stats = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  fs.open = async (name, ...args) => {
    if (name === file) { opens++; await gate; }
    return originalOpen(name, ...args);
  };
  fs.stat = async (name, ...args) => {
    if (name === file) stats++;
    return originalStat(name, ...args);
  };
  syncBuiltinESMExports();
  try {
    const { systemFileDigest } = await import('./host-system-runtime.mjs?shared-read-test');
    const checks = Array.from({ length: 4 }, () => systemFileDigest(file));
    await waitFor(() => stats >= 4 && opens >= 1);
    await new Promise(resolve => setTimeout(resolve, 10));
    release();
    const values = await Promise.all(checks);
    const expected = createHash('sha256').update(contents).digest('hex');
    assert.equal(opens, 1, 'the same runtime should be opened only once while its digest is in flight');
    assert.ok(values.every(value => value === expected));
  } finally {
    release();
    fs.open = originalOpen; fs.stat = originalStat; syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a shared digest is refused if the named runtime changes before a waiter reads it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'runtime-digest-change-'));
  const file = path.join(dir, 'runtime');
  await writeFile(file, 'first version');
  const originalOpen = fs.open, originalStat = fs.stat;
  let opens = 0, stats = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  fs.open = async (name, ...args) => {
    if (name === file) { opens++; await gate; }
    return originalOpen(name, ...args);
  };
  fs.stat = async (name, ...args) => {
    if (name === file && ++stats === 5) await writeFile(file, 'a different, longer version');
    return originalStat(name, ...args);
  };
  syncBuiltinESMExports();
  try {
    const { systemFileDigest } = await import('./host-system-runtime.mjs?shared-change-test');
    const checks = [systemFileDigest(file), systemFileDigest(file)];
    await waitFor(() => stats >= 2 && opens >= 1);
    await new Promise(resolve => setTimeout(resolve, 10));
    release();
    const results = await Promise.allSettled(checks);
    assert.equal(opens, 1);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected' &&
      result.reason?.message === 'SYSTEM_EXECUTABLE_CHANGED_DURING_READ').length, 1);
  } finally {
    release();
    fs.open = originalOpen; fs.stat = originalStat; syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});
