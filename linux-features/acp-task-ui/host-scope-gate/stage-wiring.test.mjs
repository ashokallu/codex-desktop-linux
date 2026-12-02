// Wiring proof for the declared P01 scope-gate stage output: feature.json
// declares exactly one stage output, stage.sh invokes the verified stage
// module, and that module stages the compiled candidate to the declared
// installed path only when every supplied digest agrees. All digests here are
// build comparison inputs, never signing, admission, or execution authority.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { checkSocketWorkspace } from '../../../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';
import { stageScopeGate } from './stage-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FEATURE_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(FEATURE_DIR, '../..');
const GATE_SOURCE = path.join(HERE, 'gate.c');
const HOST_ARCHITECTURE = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const HOST_ARCH_ENV = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const EXPECTED_TARGET = '.codex-linux/features/acp-task-ui/host-scope-gate';
const EXPECTED_MODE = '0555';

async function workspace(t) {
  assert.ok(HOST_ARCHITECTURE, `unsupported test architecture: ${process.arch}`);
  assert.ok(process.env.TMPDIR, 'a checked private TMPDIR is required');
  const checked = checkSocketWorkspace(process.env.TMPDIR);
  const root = await mkdtemp(path.join(checked.tmpdir, 'gate-wiring-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function compileCandidate(root) {
  const candidate = path.join(root, 'candidate-gate');
  const compiled = spawnSync('cc',
    ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-static', GATE_SOURCE, '-o', candidate],
    { encoding: 'utf8', timeout: 15000 });
  assert.equal(compiled.status, 0, compiled.stderr || compiled.error?.message);
  return candidate;
}

// Lay out a minimal SCRIPT_DIR whose default candidate path is the compiled
// gate, exactly where stage-gate.mjs looks for it.
async function scriptRoot(root, candidate) {
  const source = path.join(root, 'repo', 'linux-features/acp-task-ui/host-scope-gate/target/release/codex-acp-scope-gate');
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, await readFile(candidate));
  await chmod(source, 0o755);
  return path.join(root, 'repo');
}

// The installed feature directory already exists when the hook runs: the
// declarative resources are staged before the stage outputs are produced.
async function installDir(root) {
  const dir = path.join(root, 'install', '.codex-linux/features/acp-task-ui');
  await mkdir(dir, { recursive: true, mode: 0o755 });
  return path.join(root, 'install');
}

function baseEnv(root, scriptDir, extra = {}) {
  return {
    ...process.env,
    SCRIPT_DIR: scriptDir,
    INSTALL_DIR: path.join(root, 'install'),
    ARCH: HOST_ARCH_ENV,
    ...extra,
  };
}

test('the descriptor pins exactly one gate output and the hook invokes the stage module', async (t) => {
  const root = await workspace(t);
  const descriptor = JSON.parse(await readFile(path.join(FEATURE_DIR, 'feature.json'), 'utf8'));
  assert.deepEqual(descriptor.stageOutputs.filter(output => output.target === EXPECTED_TARGET),
    [{ target: EXPECTED_TARGET, mode: EXPECTED_MODE }]);
  assert.equal(descriptor.entrypoints?.stageHook, './stage.sh');
  const hook = await readFile(path.join(FEATURE_DIR, 'stage.sh'), 'utf8');
  assert.match(hook, /node "\$SCRIPT_DIR\/linux-features\/acp-task-ui\/host-scope-gate\/stage-gate\.mjs"/u);
  assert.ok(root);
});



test('stageScopeGate stages the compiled candidate to the declared output only on digest agreement', async (t) => {
  const root = await workspace(t);
  const candidate = await compileCandidate(root);
  const scriptDir = await scriptRoot(root, candidate);
  const digest = hash(await readFile(candidate));
  await installDir(root);
  const env = baseEnv(root, scriptDir, { CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256: digest });
  const result = await stageScopeGate(env);
  assert.equal(result.destination.path,
    path.join(root, 'install', EXPECTED_TARGET));
  assert.equal(result.staging.mode, 'distribution');
  assert.equal(result.staging.fileMode, 0o555);
  assert.equal(result.digestComparison.expected, digest);
  assert.equal(result.digestComparison.actual, digest);
  assert.equal(result.routeEnabled, false);
  assert.equal(result.trustAnchor, false);
  const staged = path.join(root, 'install', EXPECTED_TARGET);
  const info = await lstat(staged);
  assert.ok(info.isFile() && !info.isSymbolicLink());
  assert.equal(info.mode & 0o777, 0o555);
  assert.equal(hash(await readFile(staged)), digest);
});

test('stageScopeGate accepts the retained helperSources metadata row and refuses conflicts', async (t) => {
  const root = await workspace(t);
  const candidate = await compileCandidate(root);
  const scriptDir = await scriptRoot(root, candidate);
  const digest = hash(await readFile(candidate));
  const commit = 'a'.repeat(40);
  await installDir(root);
  const viaMetadata = baseEnv(root, scriptDir, {
    CODEX_NATIVE_HELPER_SOURCES: JSON.stringify({ 'acp-scope-gate': { sha256: digest, sourceCommit: commit } }),
  });
  const result = await stageScopeGate(viaMetadata);
  assert.equal(result.digestComparison.expected, digest);
  const conflicting = baseEnv(root, scriptDir, {
    CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256: 'b'.repeat(64),
    CODEX_NATIVE_HELPER_SOURCES: JSON.stringify({ 'acp-scope-gate': { sha256: digest, sourceCommit: commit } }),
  });
  await assert.rejects(stageScopeGate(conflicting), (error) =>
    error.message === 'ACP_SCOPE_GATE_EXPECTED_DIGEST_CONFLICT');
});

test('stageScopeGate fails closed on a wrong digest, a missing candidate, or no digest input', async (t) => {
  const root = await workspace(t);
  const candidate = await compileCandidate(root);
  const scriptDir = await scriptRoot(root, candidate);
  const digest = hash(await readFile(candidate));
  await installDir(root);
  await assert.rejects(
    stageScopeGate(baseEnv(root, scriptDir, { CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256: 'c'.repeat(64) })),
    (error) => error.name === 'GateVerificationError' && error.code === 'GATE_DIGEST_MISMATCH');
  await assert.rejects(
    stageScopeGate(baseEnv(root, path.join(root, 'empty-repo'))),
    (error) => error.message === 'ACP_SCOPE_GATE_EXPECTED_DIGEST_MISSING');
  const missingCandidate = baseEnv(root, scriptDir, { CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256: digest,
    CODEX_HOST_SCOPE_GATE_SOURCE: path.join(root, 'absent-gate') });
  await assert.rejects(stageScopeGate(missingCandidate), (error) =>
    error.name === 'GateVerificationError' && error.code === 'GATE_SOURCE_UNSAFE');
});
