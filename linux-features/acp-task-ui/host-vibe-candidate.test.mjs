import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describeVibeCandidate, observedModelOptions } from './host-vibe-candidate.mjs';
import { normalizeVibeCatalog as normalizeWithCapabilities, VIBE_ACP_CLI_VERSION } from './host-vibe-catalog.mjs';
import { VIBE_FIXTURE_EFFORTS } from './host-vibe-effort.fixture.mjs';
const normalizeVibeCatalog = payload => normalizeWithCapabilities(payload, VIBE_FIXTURE_EFFORTS);

async function fixture(t, version = '9.0.0') {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-system-candidate-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, '.local/share/uv/tools/mistral-vibe');
  const bin = path.join(root, 'bin'), userBin = path.join(home, '.local/bin');
  await mkdir(bin, { recursive: true });
  await mkdir(userBin, { recursive: true });
  const python = path.join(bin, 'python');
  await writeFile(python, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const metadata = path.join(root, 'lib/python3.14/site-packages', `mistral_vibe-${version}.dist-info`);
  await mkdir(metadata, { recursive: true });
  await writeFile(path.join(metadata, 'METADATA'), `Version: ${version}\n`);
  const entry = path.join(bin, 'vibe-acp');
  await writeFile(entry, `#!${python}\n`, { mode: 0o755 });
  await symlink(entry, path.join(userBin, 'vibe-acp'));
  return { home, root, env: { PATH: '/usr/bin:/bin' } };
}

test('the installed feature stages the system Vibe discovery modules', async () => {
  const manifest = JSON.parse(await readFile(new URL('./feature.json', import.meta.url), 'utf8'));
  for (const name of ['host-vibe-system.mjs', 'host-system-runtime.mjs', 'host-vibe-candidate.mjs'])
    assert.ok(manifest.resources.some(row => row.source === name && row.mode === '0644'), name);
  const runtime = await readFile(new URL('./host-runtime.mjs', import.meta.url), 'utf8');
  assert.match(runtime, /kind: "vibe", label: "Mistral Vibe", module: "host-vibe-candidate\.mjs"/u);
});

test('a missing system Vibe command is shown as missing', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-system-empty-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const row = await describeVibeCandidate({ home, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(row.status, 'cli-missing');
  assert.match(row.reason, /System executable not found: vibe-acp/);
  assert.deepEqual(row.modelOptions, []);
});

test('a newer installed Vibe is shown as present with an advisory version difference', async t => {
  const f = await fixture(t), row = await describeVibeCandidate(f);
  assert.equal(row.status, 'not-ready');
  assert.equal(row.cliInstalledVersion, '9.0.0');
  assert.equal(row.components.cli.expectedVersion, VIBE_ACP_CLI_VERSION);
  assert.match(row.reason, /checking runtime readiness/);
  assert.deepEqual(row.modelOptions, []);
});

test('empty Vibe package files report an incomplete installation', async t => {
  const f = await fixture(t);
  const site = path.join(f.root, 'lib/python3.14/site-packages');
  const metadata = path.join(site, 'mistral_vibe-9.0.0.dist-info/METADATA');
  await writeFile(metadata, '');
  let row = await describeVibeCandidate(f);
  assert.equal(row.status, 'runtime-invalid');
  assert.match(row.reason, /incomplete.*Reinstall.*retry/i);
  await writeFile(metadata, 'Version: 9.0.0\n');
  await mkdir(path.join(site, 'vibe/acp'), { recursive: true });
  await writeFile(path.join(site, 'vibe/acp/entrypoint.py'), '');
  row = await describeVibeCandidate(f);
  assert.equal(row.status, 'runtime-invalid');
  assert.match(row.reason, /incomplete.*Reinstall.*retry/i);
});

test('observed Vibe catalog options are derived from the advertised models', () => {
  const models = normalizeVibeCatalog({ models: [{ id: 'future-model', label: 'Future model', aliases: [],
    capabilities: { function_calling: true }, parameters: { reasoning: ['none', 'high'] } }] }).models;
  const rows = observedModelOptions(models);
  assert.deepEqual(rows.map(row => row.id), ['future-model']);
  assert.ok(rows[0].effortOptions.some(row => row.id === 'high'));
});
