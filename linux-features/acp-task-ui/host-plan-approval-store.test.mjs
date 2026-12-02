import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPlanApprovalStore } from './host-plan-approval-store.mjs';

function fixture(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-plan-preference-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  return { rootDir, open: () => createPlanApprovalStore({ rootDir }) };
}

test('task approval persists across clean host restarts until explicitly disabled', t => {
  const f = fixture(t), first = f.open();
  assert.equal(first.get('task'), false);
  assert.equal(first.set('task', true, first.revision('task'), 'a'.repeat(32)), true);
  assert.equal(first.close(), true);
  const second = f.open();
  assert.equal(second.get('task'), true);
  assert.equal(second.set('task', false), true);
  assert.equal(second.close(), true);
  const third = f.open();
  assert.equal(third.get('task'), false);
  assert.equal(third.close(), true);
});

test('failed revocation leaves a marker that prevents old approval returning after a crash', t => {
  const f = fixture(t), first = f.open();
  assert.equal(first.set('task', true, first.revision('task'), 'a'.repeat(32)), true);
  const dir = path.join(f.rootDir, 'plan-auto-approval');
  fs.chmodSync(dir, 0o500);
  try { assert.equal(first.set('task', false), false, 'fixture must refuse the durable write'); }
  finally { fs.chmodSync(dir, 0o700); }
  assert.equal(first.get('task'), false);
  assert.equal(first.close(), false);
  let deadPid = 99_999_999;
  while (true) { try { process.kill(deadPid, 0); deadPid--; } catch (error) { if (error.code === 'ESRCH') break; throw error; } }
  const marker = fs.readdirSync(dir).find(name => name.startsWith('.active-'));
  fs.renameSync(path.join(dir, marker), path.join(dir, `.active-${deadPid}-00000000-0000-4000-8000-000000000000`));
  const recovery = f.open();
  assert.equal(recovery.get('task'), false);
  assert.equal(recovery.close(), true);
  const later = f.open();
  assert.equal(later.get('task'), false);
  assert.equal(later.close(), true);
});

test('a cleanly closed overlapping host permits a fresh opt-in without restoring the old one', t => {
  const f = fixture(t), first = f.open();
  assert.equal(first.set('task', true, first.revision('task'), 'a'.repeat(32)), true);
  const second = f.open();
  assert.equal(first.get('task'), false);
  assert.equal(second.get('task'), false);
  assert.equal(second.close(), true);
  assert.equal(first.get('task'), false, 'overlap clears the old consent before reuse');
  assert.equal(first.set('task', true, first.revision('task'), 'b'.repeat(32)), true, 'the owner can explicitly opt in again');
  assert.equal(first.close(), true);
  const later = f.open();
  assert.equal(later.get('task'), true, 'the fresh choice survives a clean restart');
  assert.equal(later.close(), true);
});


test('a delayed enable cannot cross a disable, replay, or clean host restart', t => {
  const f = fixture(t), first = f.open();
  const beforeDisable = first.revision('task');
  assert.equal(first.set('task', false), true);
  assert.equal(first.set('task', true, beforeDisable, 'b'.repeat(32)), false, 'late enable is fenced');
  assert.equal(first.get('task'), false);
  const beforeEnable = first.revision('task');
  assert.equal(first.set('task', true, beforeEnable, 'c'.repeat(32)), true);
  assert.equal(first.set('task', true, beforeEnable, 'c'.repeat(32)), false, 'enable cannot be replayed');
  const beforeRestart = first.revision('task');
  assert.equal(first.close(), true);
  const second = f.open();
  assert.equal(second.get('task'), true, 'the owner choice survives a clean restart');
  assert.equal(second.set('task', true, beforeRestart, 'd'.repeat(32)), false, 'old-host revision is invalid');
  assert.equal(second.set('task', false), true);
  assert.equal(second.get('task'), false);
  assert.equal(second.close(), true);
});

test('conditional disable preserves a newer enable while cancelling its own attempt', t => {
  const f = fixture(t), store = f.open();
  const start = store.revision('task'), first = '1'.repeat(32), other = '2'.repeat(32);
  assert.equal(store.set('task', true, start, first), true);
  assert.equal(store.set('task', true, start, other), false, 'the other renderer used an old revision');
  const staleCleanup = store.disable('task', start, other);
  assert.equal(staleCleanup.conflict, true);
  assert.equal(staleCleanup.enabled, true, 'cleanup cannot undo a different successful check');
  assert.equal(store.get('task'), true);
  assert.equal(store.disable('task', start, first).disabled, true, 'the matching pending enable can be revoked');
  const beforeNewCheck = store.revision('task');
  assert.equal(store.set('task', true, beforeNewCheck, other), true);
  assert.equal(store.disable('task', beforeNewCheck, null).conflict, true, 'a late uncheck cannot undo a later check');
  assert.equal(store.get('task'), true);
  assert.equal(store.disable('task', store.revision('task'), null).disabled, true);
  assert.equal(store.close(), true);
});

test('overlap recovery during a write cannot resurrect the earlier in-memory choices', t => {
  const f = fixture(t), first = f.open();
  assert.equal(first.set('old-task', true, first.revision('old-task'), '1'.repeat(32)), true);
  const revision = first.revision('new-task'), originalFsync = fs.fsyncSync;
  let overlapped = false;
  t.mock.method(fs, 'fsyncSync', function (fd) {
    if (!overlapped) {
      overlapped = true;
      const second = f.open();
      assert.equal(second.close(), true);
    }
    return originalFsync(fd);
  });
  assert.equal(first.set('new-task', true, revision, '2'.repeat(32)), false);
  assert.equal(first.get('old-task'), false);
  assert.equal(first.get('new-task'), false);
  assert.equal(first.set('old-task', true, first.revision('old-task'), '3'.repeat(32)), true);
  assert.equal(first.close(), true);
});

test('a host can recover after an overlapping host remains open through a write', t => {
  const f = fixture(t), first = f.open();
  assert.equal(first.set('task', true, first.revision('task'), '1'.repeat(32)), true);
  const before = first.snapshot('task'), revision = first.revision('other-task'), originalFsync = fs.fsyncSync;
  let second;
  t.mock.method(fs, 'fsyncSync', function (fd) {
    if (!second) { second = true; second = f.open(); }
    return originalFsync(fd);
  });
  assert.equal(first.set('other-task', true, revision, '2'.repeat(32)), false);
  assert.equal(first.isAvailable(), false);
  assert.equal(second.close(), true);
  const recovered = first.snapshot('task');
  assert.equal(recovered.enabled, false);
  assert.notEqual(recovered.generation, before.generation);
  assert.notEqual(recovered.revision, before.revision);
  assert.equal(first.set('task', true, recovered.revision, '3'.repeat(32)), true);
  assert.equal(first.close(), true);
});

test('a surviving host clears consent and removes a provably dead peer marker', t => {
  const f = fixture(t), first = f.open();
  assert.equal(first.set('task', true, first.revision('task'), '1'.repeat(32)), true);
  const before = first.snapshot('task'), dir = path.join(f.rootDir, 'plan-auto-approval');
  let deadPid = 99_999_999;
  while (true) { try { process.kill(deadPid, 0); deadPid--; } catch (error) { if (error.code === 'ESRCH') break; throw error; } }
  const marker = path.join(dir, `.active-${deadPid}-00000000-0000-4000-8000-000000000000`);
  fs.writeFileSync(marker, 'dead peer\n', { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(dir, '.overlap'), 'overlap\n', { flag: 'wx', mode: 0o600 });
  const recovered = first.snapshot('task');
  assert.equal(recovered.enabled, false); assert.notEqual(recovered.generation, before.generation);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(first.set('task', true, recovered.revision, '2'.repeat(32)), true);
  assert.equal(first.close(), true);
});
