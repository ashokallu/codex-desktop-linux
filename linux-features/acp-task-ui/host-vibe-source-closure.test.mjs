// The Vibe source digest must cover every module the adapter, runtime and trusted
// route load, so changing any of them changes the runtime identity. These checks
// compare the static import closure and the core modules named by the Vibe code
// with VIBE_SOURCE_FILES, and confirm that editing a hashed module moves the digest.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, copyFile, appendFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { VIBE_SOURCE_FILES, vibeSourceDigest } from './host-vibe-runtime.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const ROOTS = ['host-vibe-adapter.mjs', 'host-vibe-runtime.mjs', 'host-vibe-trusted.mjs'];
const IMPORT = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]/gu;
const CORE_REFERENCE = /path\.join\(coreDir,\s*'([^']+)'\)/gu;

// Every feature module reachable from the roots through static relative imports.
function featureClosure() {
  const seen = new Set();
  const queue = [...ROOTS];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(path.join(featureDir, file), 'utf8').matchAll(IMPORT)) {
      const target = match[1] ?? match[2];
      if (target?.startsWith('./')) queue.push(target.slice(2));
    }
  }
  return seen;
}

test('every feature module the Vibe adapter, runtime and trusted route load is hashed by the source digest', () => {
  const closure = featureClosure();
  // Known transitive members prove the walk followed the imports rather than the roots alone.
  for (const file of ['host-usage-tokens.mjs', 'host-trusted-host-launch.mjs', 'host-writer-release.mjs']) {
    assert.ok(closure.has(file), `${file} is reached through the static imports`);
  }
  const listed = new Set(VIBE_SOURCE_FILES.feature);
  const missing = [...closure].filter(file => !listed.has(file)).sort();
  assert.deepEqual(missing, [], 'these modules are loaded but not listed in VIBE_SOURCE_FILES.feature');
});

test('the core modules the Vibe modules load are hashed by the source digest', () => {
  const names = new Set();
  for (const file of featureClosure()) {
    for (const match of readFileSync(path.join(featureDir, file), 'utf8').matchAll(CORE_REFERENCE)) names.add(match[1]);
  }
  const listed = new Set(VIBE_SOURCE_FILES.core);
  assert.ok(names.size > 0, 'the core references are found');
  assert.deepEqual([...names].filter(name => !listed.has(name)).sort(), []);
});

test('the Vibe modules import nothing statically from outside the feature directory', () => {
  const outside = [];
  for (const file of featureClosure()) {
    for (const match of readFileSync(path.join(featureDir, file), 'utf8').matchAll(IMPORT)) {
      const target = match[1] ?? match[2];
      if (target?.startsWith('../')) outside.push(`${file} -> ${target}`);
    }
  }
  assert.deepEqual(outside, []);
});

test('changing any hashed Vibe module changes the source digest', async t => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'vibe-source-digest-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const feature = path.join(scratch, 'feature');
  const core = path.join(scratch, 'core');
  for (const dir of [feature, core]) await mkdir(dir, { recursive: true });
  for (const file of VIBE_SOURCE_FILES.feature) await copyFile(path.join(featureDir, file), path.join(feature, file));
  for (const file of VIBE_SOURCE_FILES.core) {
    await mkdir(path.dirname(path.join(core, file)), { recursive: true });
    await copyFile(path.join(coreDir, file), path.join(core, file));
  }
  const baseline = await vibeSourceDigest({ featureDir: feature, coreDir: core });
  assert.equal(await vibeSourceDigest({ featureDir: feature, coreDir: core }), baseline, 'the digest is stable');
  // The trusted module and the modules it now loads each move the digest.
  for (const file of ['host-vibe-trusted.mjs', 'host-trusted-host-launch.mjs', 'host-usage-tokens.mjs']) {
    await appendFile(path.join(feature, file), '\n// digest probe\n');
    assert.notEqual(await vibeSourceDigest({ featureDir: feature, coreDir: core }), baseline,
      `${file} is part of the hashed closure`);
    await copyFile(path.join(featureDir, file), path.join(feature, file));
  }
});
