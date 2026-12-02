import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('assignment verifier is carried into updater rebuilds without requiring a compiler', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-verifier-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = fileURLToPath(new URL('../../linux-features/acp-task-ui/agy-peercred/', import.meta.url));
  const feature = path.join(root, 'agy-peercred');
  fs.mkdirSync(feature, { mode: 0o700 });
  for (const name of ['build-verifier.mjs', 'verify.c'])
    fs.copyFileSync(path.join(source, name), path.join(feature, name));
  const script = path.join(feature, 'build-verifier.mjs');
  const compiled = path.join(root, 'compiled');
  const first = spawnSync(process.execPath, [script, compiled], { encoding: 'utf8',
    env: { ...process.env, ARCH: process.arch } });
  assert.equal(first.status, 0, first.stderr);
  const prebuilt = path.join(feature, 'prebuilt', 'agy-peercred-verify');
  fs.mkdirSync(path.dirname(prebuilt), { mode: 0o700 });
  fs.copyFileSync(compiled, prebuilt);
  fs.chmodSync(prebuilt, 0o755);
  const staged = path.join(root, 'staged');
  const second = spawnSync(process.execPath, [script, staged], { encoding: 'utf8',
    env: { ...process.env, ARCH: process.arch, PATH: root } });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(fs.readFileSync(staged), fs.readFileSync(compiled));
  assert.equal(fs.statSync(staged).mode & 0o777, 0o555);
  fs.writeFileSync(prebuilt, 'invalid executable');
  const invalid = path.join(root, 'invalid');
  const refused = spawnSync(process.execPath, [script, invalid], { encoding: 'utf8',
    env: { ...process.env, ARCH: process.arch, PATH: root } });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /invalid ELF architecture/);
  assert.equal(fs.existsSync(invalid), false);
});
