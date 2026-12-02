import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkSocketWorkspace } from '../../../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';
import { verifyAndStageGate } from './staging-verifier.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
async function fixture(t) {
  assert.ok(process.env.TMPDIR, 'a checked private TMPDIR is required');
  const workspace = checkSocketWorkspace(process.env.TMPDIR);
  const root = await mkdtemp(path.join(workspace.tmpdir, 'gate-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await copyFile(path.join(here, 'build.sh'), path.join(root, 'build.sh'));
  await copyFile(path.join(here, 'gate.c'), path.join(root, 'gate.c'));
  return { root, run: (extraEnv = {}) => spawnSync('sh', [path.join(root, 'build.sh')],
    { encoding: 'utf8', timeout: 15000, env: { ...process.env, ...extraEnv } }) };
}

test('gate build refuses an existing output rather than replacing it', async (t) => {
  const f = await fixture(t);
  const first = f.run();
  assert.equal(first.status, 0, first.stderr || first.error?.message);
  const output = path.join(f.root, 'target/release/codex-acp-scope-gate');
  const before = createHash('sha256').update(await readFile(output)).digest('hex');
  const verifiedDir = path.join(f.root, 'verified');
  await mkdir(verifiedDir, { mode: 0o700 });
  const architecture = { x64: 'amd64', arm64: 'arm64' }[process.arch];
  assert.ok(architecture);
  const evidence = await verifyAndStageGate({ sourcePath: output, expectedSha256: before,
    expectedArchitecture: architecture, destinationPath: path.join(verifiedDir, 'gate') });
  assert.equal(evidence.elf.interpreterPresent, false);
  assert.equal(evidence.elf.dynamicSectionPresent, false);
  const second = f.run();
  assert.notEqual(second.status, 0);
  assert.equal(createHash('sha256').update(await readFile(output)).digest('hex'), before);
});

test('gate build refuses a symlinked output or output directory', async (t) => {
  const f = await fixture(t), release = path.join(f.root, 'target/release');
  await mkdir(release, { recursive: true });
  const sentinel = path.join(f.root, 'sentinel');
  await writeFile(sentinel, 'untouched');
  await symlink(sentinel, path.join(release, 'codex-acp-scope-gate'));
  assert.notEqual(f.run().status, 0);
  assert.equal(await readFile(sentinel, 'utf8'), 'untouched');
  assert.equal((await lstat(path.join(release, 'codex-acp-scope-gate'))).isSymbolicLink(), true);

  const other = await fixture(t), outside = path.join(other.root, 'outside');
  await mkdir(outside);
  await symlink(outside, path.join(other.root, 'target'));
  assert.notEqual(other.run().status, 0);
  await assert.rejects(lstat(path.join(outside, 'release')), { code: 'ENOENT' });
});

test('gate build preserves a destination introduced during compilation', async (t) => {
  const f = await fixture(t), bin = path.join(f.root, 'fake-bin');
  await mkdir(bin);
  const compiler = spawnSync('sh', ['-c', 'command -v cc'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(compiler.status, 0, compiler.stderr || compiler.error?.message);
  await writeFile(path.join(bin, 'cc'), '#!/bin/sh\n"$GATE_TEST_REAL_CC" "$@" || exit "$?"\nln -s "$GATE_TEST_SENTINEL" "$GATE_TEST_DEST"\n',
    { mode: 0o755 });
  const sentinel = path.join(f.root, 'sentinel'), destination = path.join(f.root, 'target/release/codex-acp-scope-gate');
  await writeFile(sentinel, 'untouched');
  const result = f.run({ PATH: `${bin}:${process.env.PATH}`, GATE_TEST_REAL_CC: compiler.stdout.trim(), GATE_TEST_SENTINEL: sentinel,
    GATE_TEST_DEST: destination });
  assert.notEqual(result.status, 0);
  assert.equal(await readFile(sentinel, 'utf8'), 'untouched');
  assert.equal((await lstat(destination)).isSymbolicLink(), true);
  assert.match(result.stderr, /candidate retained/u);
});
