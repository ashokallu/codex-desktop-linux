import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { describeDeepSeekCandidate } from './host-deepseek-candidate.mjs';
import { DEEPSEEK_CLI_VERSION } from './host-deepseek-runtime.mjs';

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'deepseek-candidate-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, cliRoot: path.join(home, '.local/share/dsh/node_modules/@deepseek-ai/dsh'),
    env: { PATH: '/usr/bin:/bin' } };
}

async function install(f, name, version) {
  await mkdir(path.join(f.cliRoot, 'lib'), { recursive: true });
  await mkdir(path.join(f.home, '.local/bin'), { recursive: true });
  await writeFile(path.join(f.cliRoot, 'package.json'), JSON.stringify({ name, version }));
  await writeFile(path.join(f.cliRoot, 'lib/bin.js'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await symlink(path.join(f.cliRoot, 'lib/bin.js'), path.join(f.home, '.local/bin/dsh'));
}

test('missing system DeepSeek CLI is reported as missing', async t => {
  const f = await fixture(t), row = await describeDeepSeekCandidate(f);
  assert.equal(row.status, 'cli-missing');
  assert.equal(row.components.cli.expectedVersion, DEEPSEEK_CLI_VERSION);
  assert.equal(row.cliInstalledVersion, null);
  assert.deepEqual(row.modelOptions, []);
});

test('DeepSeek discovery follows the installed package and reports version drift without blocking', async t => {
  const f = await fixture(t);
  await install(f, '@deepseek-ai/dsh', '99.0.0');
  const row = await describeDeepSeekCandidate(f);
  assert.equal(row.status, 'not-ready');
  assert.equal(row.cliInstalledVersion, '99.0.0');
  assert.equal(row.components.cli.expectedVersion, DEEPSEEK_CLI_VERSION);
  assert.match(row.reason, /checking runtime readiness/);
});

test('a different system package cannot claim the DeepSeek identity', async t => {
  const f = await fixture(t);
  await install(f, 'not-deepseek', '1.0.0');
  const row = await describeDeepSeekCandidate(f);
  assert.equal(row.status, 'cli-missing');
  assert.match(row.reason, /installation layout is unsupported/);
});
