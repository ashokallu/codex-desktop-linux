import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./read-bounded.mjs', import.meta.url));

test('reads selected lines and bytes without emitting unrelated content', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bounded-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'input');
  writeFileSync(file, 'before\n日本語\nafter\n');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, XDG_CACHE_HOME: dir } });
  assert.notEqual(run('whole', file).status, 0, 'an uninspected file must not be printed');
  const inspection = run('inspect', file);
  assert.deepEqual(JSON.parse(inspection.stdout), { bytes: String(Buffer.byteLength('before\n日本語\nafter\n')), lines: 3 });
  const lines = run('lines', file, '2', '2');
  assert.equal(lines.status, 0);
  assert.equal(lines.stdout, '日本語\n');
  const bytes = run('bytes', file, '0', '6');
  assert.equal(bytes.status, 0);
  assert.equal(bytes.stdout, 'before');
  assert.notEqual(run('lines', file, '4', '5').status, 0);
  writeFileSync(file, 'changed\n');
  const changed = run('whole', file);
  assert.notEqual(changed.status, 0);
  assert.equal(changed.stdout, '');
  assert.match(changed.stderr, /Inspect this unchanged file/);
  assert.equal(run('inspect', file).status, 0);
  assert.equal(run('whole', file).stdout, 'changed\n');
});

test('rejects oversized output before printing, including minified lines', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bounded-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'input');
  writeFileSync(file, `${'x'.repeat(1024)}\nshort\n`);
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, XDG_CACHE_HOME: dir } });
  assert.equal(run('inspect', file).status, 0);
  for (const args of [['whole', file], ['lines', file, '1', '1'], ['bytes', file, '0', '1025']]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /exceeds 1024 bytes/);
  }
  assert.equal(run('lines', file, '2', '2').stdout, 'short\n');
  assert.equal(Buffer.byteLength(run('bytes', file, '0', '1024').stdout), 1024);
});

test('refuses raw private evidence, including symlink aliases, while allowing inspection', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bounded-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const privateDir = path.join(dir, 'private');
  mkdirSync(privateDir);
  const file = path.join(privateDir, 'evidence');
  const alias = path.join(dir, 'alias');
  const publicFile = path.join(dir, 'public');
  writeFileSync(file, 'private evidence\n');
  writeFileSync(publicFile, 'public evidence\n');
  symlinkSync(file, alias);
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', env: { ...process.env, XDG_CACHE_HOME: dir, CODEX_BOUNDED_EXTRA_PRIVATE_DIR: privateDir },
  });
  assert.equal(run('inspect', file).status, 0);
  for (const args of [['whole', file], ['lines', file, '1', '1'], ['bytes', file, '0', '1'], ['whole', alias]]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /must be filtered inside the tool wrapper/);
  }
  assert.equal(run('inspect', publicFile).status, 0);
  assert.equal(run('whole', publicFile).stdout, 'public evidence\n');
});
