import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileHash, recordStagedHelpers, requiredHelpers } from './build-workflow.mjs';

test('record staged release helpers binds all eight paths to the attested source and checks pinned inputs', t => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'rosterloom-record-'));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const profile = JSON.parse(fs.readFileSync(new URL('../../linux-features/features.release.json', import.meta.url)));
  const specs = requiredHelpers(profile.enabled);
  const sourceCommit = 'a'.repeat(40);
  assert.equal(specs.length, 8);
  for (const { id, staged } of specs) {
    const file = path.join(app, staged);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, id, { mode: 0o755 });
  }
  const hash = id => fileHash(path.join(app, specs.find(spec => spec.id === id).staged));
  const prior = { gate: { sourceCommit, sha256: hash('acp-scope-gate') }, cliSha256: hash('structured-decisions') };
  const rows = recordStagedHelpers(app, profile.enabled, sourceCommit, prior);
  assert.deepEqual(Object.keys(rows).sort(), specs.map(spec => spec.id).sort());
  for (const spec of specs) assert.deepEqual(rows[spec.id], { sourceCommit, sha256: hash(spec.id) });
  assert.throws(() => recordStagedHelpers(app, profile.enabled, sourceCommit, { ...prior, cliSha256: '' }),
    /BUILD_HELPER_HASH_MISMATCH:structured-decisions/);
  assert.throws(() => recordStagedHelpers(app, profile.enabled, sourceCommit, { ...prior, gate: null }),
    /BUILD_HELPER_HASH_MISMATCH:acp-scope-gate/);
});

test('source-pinned CLI rejects the wrong compiler before cloning source', async t => {
  const { spawnSync } = await import('node:child_process');
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'rosterloom-rust-'));
  t.after(() => fs.rmSync(stage, { recursive: true, force: true }));
  const marker = path.join(stage, 'git-called');
  fs.writeFileSync(path.join(stage, 'rustc'), '#!/bin/sh\necho "rustc 1.97.0 (fixture)"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(stage, 'git'), '#!/bin/sh\n: > "$FIXTURE_GIT_MARKER"\nexit 99\n', { mode: 0o755 });
  const source = new URL('../../linux-features/structured-user-decisions/build-source.sh', import.meta.url);
  const { fileURLToPath } = await import('node:url');
  const result = spawnSync('bash', [fileURLToPath(source)], {
    env: { ...process.env, PATH: stage + path.delimiter + process.env.PATH, FIXTURE_GIT_MARKER: marker },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires Rust 1\.99\.1/);
  assert.equal(fs.existsSync(marker), false);
});
