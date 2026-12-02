import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGrokCleanupObligations } from './host-grok-cleanup.mjs';

test('the cleanup module is staged with the Grok runtime', async () => {
  const manifest = JSON.parse(await readFile(new URL('./feature.json', import.meta.url), 'utf8'));
  for (const name of ['host-grok-cleanup.mjs', 'host-credential-cleanup.mjs']) {
    assert.ok(manifest.resources.some(row => row.source === name &&
      row.target === `.codex-linux/features/acp-task-ui/${name}`));
  }
});

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'grok-cleanup-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homesRoot = path.join(root, 'session-homes');
  const home = path.join(homesRoot, 'child');
  const run = path.join(root, 'codex-desktop-acp-grok-fixture');
  await mkdir(path.join(home, 'grok-home'), { recursive: true, mode: 0o700 });
  await mkdir(run, { mode: 0o700 });
  let boot = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', owner = '123';
  const manager = createGrokCleanupObligations({ homesRoot, readBootId: async () => boot,
    readProcessStart: async () => owner });
  const mark = await manager.begin(home, run);
  const credential = path.join(home, 'grok-home/auth.json');
  const temp = `${credential}.host.tmp`;
  await writeFile(credential, 'fixture login', { mode: 0o600 });
  await writeFile(temp, 'fixture staging copy', { mode: 0o600 });
  return { manager, mark, root, home, run, credential, temp,
    ownerGone: () => { owner = null; }, reboot: () => { boot = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'; } };
}

test('dead pre-spawn owner leaves a recoverable credential cleanup obligation', async t => {
  const f = await fixture(t);
  assert.equal((await f.manager.recoverAll()).pending, 1, 'a live owner keeps its obligation');
  f.ownerGone();
  assert.equal((await f.manager.recoverAll()).pending, 0);
  await assert.rejects(readFile(f.credential), { code: 'ENOENT' });
  await assert.rejects(readFile(f.temp), { code: 'ENOENT' });
  await assert.rejects(lstat(f.run), { code: 'ENOENT' });
});

test('uncertain spawned process remains held until reboot proves it is gone', async t => {
  const f = await fixture(t);
  await f.mark.advance('spawn-possible');
  f.ownerGone();
  assert.equal((await f.manager.recoverAll()).pending, 1);
  assert.equal(await readFile(f.credential, 'utf8'), 'fixture login');
  f.reboot();
  assert.equal((await f.manager.recoverAll()).pending, 0);
  await assert.rejects(readFile(f.credential), { code: 'ENOENT' });
});

test('confirmed cleanup can be recovered after owner death and never follows a replacement home', async t => {
  const f = await fixture(t);
  await f.mark.advance('confirmed-empty');
  f.ownerGone();
  await rename(f.home, f.home + '-original');
  await mkdir(path.join(f.home, 'grok-home'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(f.home, 'grok-home/auth.json'), 'replacement', { mode: 0o600 });
  assert.equal((await f.manager.recoverAll()).pending, 1);
  assert.equal(await readFile(path.join(f.home, 'grok-home/auth.json'), 'utf8'), 'replacement');
  await rm(f.home, { recursive: true });
  await rename(f.home + '-original', f.home);
  assert.equal((await f.manager.recoverAll()).pending, 0);
});

test('settlement requires both credential files and the launch directory to be gone', async t => {
  const f = await fixture(t);
  await f.mark.advance('confirmed-empty');
  await assert.rejects(f.mark.settle(), /FILES_REMAIN/);
  await rm(f.credential); await rm(f.temp); await rm(f.run, { recursive: true });
  await f.mark.settle();
  assert.equal((await f.manager.recoverAll()).pending, 0);
});
