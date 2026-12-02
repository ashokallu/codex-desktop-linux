import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, ftruncateSync, mkdirSync, openSync, renameSync, watch }
  from 'node:fs';
import { createHash } from 'node:crypto';
import { access, chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile }
  from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { checkSocketWorkspace }
  from '../../../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';
import { GateVerificationError, MAX_GATE_BYTES, verifyAndStageGate } from './staging-verifier.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.join(HERE, 'gate.c');
const HOST_ARCHITECTURE = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

let root;
let staticGate;
let dynamicGate;
let sharedGate;
let destinationRoot;
let distributionRoot;

before(async () => {
  assert.ok(HOST_ARCHITECTURE, `unsupported test architecture: ${process.arch}`);
  assert.ok(process.env.TMPDIR, 'a checked private TMPDIR is required');
  const workspace = checkSocketWorkspace(process.env.TMPDIR);
  root = await mkdtemp(path.join(workspace.tmpdir, 'p01-verifier-'));
  await chmod(root, 0o700);
  destinationRoot = path.join(root, 'staged');
  await mkdir(destinationRoot, { mode: 0o700 });
  await chmod(destinationRoot, 0o700);
  distributionRoot = path.join(root, 'distribution-staged');
  await mkdir(distributionRoot, { mode: 0o755 });
  await chmod(distributionRoot, 0o755);
  staticGate = path.join(root, 'gate-static');
  dynamicGate = path.join(root, 'gate-dynamic');
  sharedGate = path.join(root, 'gate-dynamic-without-interpreter');

  const staticCompile = spawnSync('cc',
    ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-static', SOURCE, '-o', staticGate],
    { encoding: 'utf8', timeout: 15000 });
  assert.equal(staticCompile.status, 0, staticCompile.stderr || staticCompile.error?.message);

  const dynamicCompile = spawnSync('cc',
    ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', SOURCE, '-o', dynamicGate],
    { encoding: 'utf8', timeout: 15000 });
  assert.equal(dynamicCompile.status, 0, dynamicCompile.stderr || dynamicCompile.error?.message);
  const headers = spawnSync('readelf', ['-l', dynamicGate], { encoding: 'utf8', timeout: 5000 });
  assert.equal(headers.status, 0, headers.stderr || headers.error?.message);
  assert.match(headers.stdout, /\bINTERP\b/u, 'dynamic fixture must contain PT_INTERP');
  const sharedCompile = spawnSync('cc',
    ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-shared', '-fPIC',
      '-Wl,-e,main', SOURCE, '-o', sharedGate],
    { encoding: 'utf8', timeout: 15000 });
  assert.equal(sharedCompile.status, 0, sharedCompile.stderr || sharedCompile.error?.message);
  const sharedHeaders = spawnSync('readelf', ['-l', '-d', sharedGate], { encoding: 'utf8', timeout: 5000 });
  assert.equal(sharedHeaders.status, 0, sharedHeaders.stderr || sharedHeaders.error?.message);
  assert.doesNotMatch(sharedHeaders.stdout, /\bINTERP\b/u);
  assert.match(sharedHeaders.stdout, /\(NEEDED\)/u);
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function absent(file) {
  await assert.rejects(access(file), { code: 'ENOENT' });
}

function args(sourcePath, expectedSha256, destinationPath, expectedArchitecture = HOST_ARCHITECTURE) {
  return { sourcePath, expectedSha256, expectedArchitecture, destinationPath };
}

function runStagedGate(gatePath, marker) {
  const script = "require('node:fs').writeFileSync(process.argv[1], 'executed')";
  return spawnSync(gatePath, [process.execPath, '-e', script, marker], {
    input: Buffer.from([0x01]), encoding: 'utf8', timeout: 5000,
  });
}

async function expectGateError(promise, code) {
  await assert.rejects(promise, error => error instanceof GateVerificationError && error.code === code);
}

function watchDestination(directory, name, action) {
  let watcher;
  let fired = false;
  const promise = new Promise((resolve, reject) => {
    watcher = watch(directory, { persistent: true }, (_eventType, filename) => {
      if (fired || filename?.toString() !== name) return;
      fired = true;
      try {
        action();
        watcher.close();
        resolve();
      } catch (error) {
        watcher.close();
        reject(error);
      }
    });
    watcher.on('error', error => {
      watcher.close();
      reject(error);
    });
  });
  promise.catch(() => {});
  return { promise, close: () => watcher?.close() };
}

async function waitForWatcher(watcher) {
  let timer;
  try {
    await Promise.race([
      watcher.promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('destination watcher did not fire')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('stages the real static gate only after digest and ELF checks', async () => {
  const bytes = await readFile(staticGate);
  const digest = hash(bytes);
  const destination = path.join(destinationRoot, 'scope-gate');
  const evidence = await verifyAndStageGate(args(staticGate, digest, destination));

  assert.equal(evidence.state, 'comparison-only');
  assert.equal(evidence.routeEnabled, false);
  assert.equal(evidence.trustAnchor, false);
  assert.equal(evidence.authority.comparisonOnly, true);
  assert.equal(evidence.authority.routeEnabled, false);
  assert.equal(evidence.authority.trustAnchor, false);
  assert.equal(evidence.authority.installedBehaviorObserved, false);
  assert.equal(evidence.staging.mode, 'private');
  assert.equal(evidence.staging.fileMode, 0o500);
  assert.equal(evidence.staging.directoryPolicy, 'owner-only');
  assert.equal(evidence.digestComparison.equal, true);
  assert.equal(evidence.digestComparison.actual, digest);
  assert.equal(evidence.elf.class, 64);
  assert.equal(evidence.elf.data, 'little-endian');
  assert.equal(evidence.elf.architecture, HOST_ARCHITECTURE);
  assert.equal(evidence.elf.interpreterPresent, false);
  assert.equal(evidence.elf.dynamicSectionPresent, false);
  assert.ok(evidence.elf.programHeaderTable.count > 0);
  assert.equal(evidence.source.sha256, digest);
  assert.equal(evidence.source.changedContentCheck.beforeAfterEqual, true);
  assert.equal(evidence.destination.sha256, digest);
  assert.equal(evidence.destination.readbackMatchesSource, true);
  assert.equal(evidence.destination.mode, 0o500);
  assert.notEqual(evidence.source.inode, evidence.destination.inode);

  const staged = await readFile(destination);
  assert.deepEqual(staged, bytes);
  assert.equal(hash(staged), digest);
  const st = await lstat(destination, { bigint: true });
  assert.equal(st.mode & 0o7777n, 0o500n);
  assert.equal(st.nlink, 1n);
  assert.equal(st.uid, BigInt(process.getuid()));

  const marker = path.join(root, 'private-gate-executed');
  const execution = runStagedGate(destination, marker);
  assert.equal(execution.status, 0, execution.stderr || execution.error?.message);
  assert.equal(execution.stdout, 'ACP-SCOPE-GATE/1 READY\n');
  assert.equal(await readFile(marker, 'utf8'), 'executed');
});

test('stages a distribution gate as 0555 in a non-group/other-writable directory and executes it', async () => {
  const bytes = await readFile(staticGate);
  const digest = hash(bytes);
  const destination = path.join(distributionRoot, 'scope-gate');
  const evidence = await verifyAndStageGate({
    ...args(staticGate, digest, destination),
    stagingMode: 'distribution',
  });

  assert.equal(evidence.staging.mode, 'distribution');
  assert.equal(evidence.staging.fileMode, 0o555);
  assert.equal(evidence.staging.directoryPolicy, 'not-group-other-writable');
  assert.equal(evidence.authority.installedBehaviorObserved, false);
  assert.equal(evidence.destination.mode, 0o555);
  assert.equal(evidence.destination.directory.mode, 0o755);
  assert.equal(evidence.destination.readbackMatchesSource, true);

  const staged = await readFile(destination);
  assert.deepEqual(staged, bytes);
  const st = await lstat(destination, { bigint: true });
  assert.equal(st.mode & 0o7777n, 0o555n);
  assert.equal(st.nlink, 1n);
  assert.equal(st.uid, BigInt(process.getuid()));

  const marker = path.join(root, 'distribution-gate-executed');
  const execution = runStagedGate(destination, marker);
  assert.equal(execution.status, 0, execution.stderr || execution.error?.message);
  assert.equal(execution.stdout, 'ACP-SCOPE-GATE/1 READY\n');
  assert.equal(await readFile(marker, 'utf8'), 'executed');
});

async function stageHookFixture(name) {
  const builder = path.join(root, `${name}-builder`), app = path.join(root, `${name}-app`);
  await mkdir(builder, { mode: 0o700 });
  await mkdir(path.join(app, '.codex-linux/features/acp-task-ui'), { recursive: true, mode: 0o755 });
  const bytes = await readFile(staticGate);
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR,
    SCRIPT_DIR: builder, INSTALL_DIR: app, ARCH: process.arch === 'x64' ? 'x86_64' : 'aarch64',
    CODEX_HOST_SCOPE_GATE_SOURCE: staticGate };
  const output = path.join(app, '.codex-linux/features/acp-task-ui/host-scope-gate');
  const run = extra => spawnSync(process.execPath, [path.join(HERE, 'stage-gate.mjs')],
    { encoding: 'utf8', timeout: 5000, env: { ...env, ...extra } });
  return { builder, app, output, env, run, digest: hash(bytes) };
}

test('the build-time gate stage uses the recorded helper digest and a runnable distribution mode', async () => {
  const f = await stageHookFixture('hook-recorded');
  const metadata = JSON.stringify({ 'acp-scope-gate': { sha256: f.digest, sourceCommit: '1'.repeat(40) } });
  const result = f.run({ CODEX_NATIVE_HELPER_SOURCES: metadata });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal((await lstat(f.output)).mode & 0o777, 0o555);
  assert.equal(hash(await readFile(f.output)), f.digest);
  const marker = path.join(root, 'hook-recorded-executed');
  assert.equal(runStagedGate(f.output, marker).status, 0);
  assert.equal(await readFile(marker, 'utf8'), 'executed');
});

test('the build-time gate stage refuses missing, conflicting and malformed digest inputs', async () => {
  const f = await stageHookFixture('hook-invalid');
  const missing = f.run({});
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /ACP_SCOPE_GATE_EXPECTED_DIGEST_MISSING/u);
  const metadata = JSON.stringify({ 'acp-scope-gate': { sha256: f.digest, sourceCommit: '1'.repeat(40) } });
  const conflicting = f.run({ CODEX_NATIVE_HELPER_SOURCES: metadata,
    CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256: 'b'.repeat(64) });
  assert.notEqual(conflicting.status, 0);
  assert.match(conflicting.stderr, /ACP_SCOPE_GATE_EXPECTED_DIGEST_CONFLICT/u);
  const malformed = f.run({ CODEX_NATIVE_HELPER_SOURCES: JSON.stringify({ 'acp-scope-gate': { sha256: f.digest } }) });
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /ACP_SCOPE_GATE_METADATA_INVALID/u);
  const wrong = f.run({ CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256: 'c'.repeat(64) });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /GATE_DIGEST_MISMATCH/u);
  await absent(f.output);
});

test('the build-time gate stage can compare against update-builder source information', async () => {
  const f = await stageHookFixture('hook-builder');
  await mkdir(path.join(f.builder, '.codex-linux'), { mode: 0o700 });
  await writeFile(path.join(f.builder, '.codex-linux/source-info.json'), JSON.stringify({
    helperSources: { 'acp-scope-gate': { sha256: f.digest, sourceCommit: '2'.repeat(40) } },
  }), { mode: 0o600 });
  const result = f.run({});
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(hash(await readFile(f.output)), f.digest);
});

test('the gate stage reconciles environment and retained helper metadata', async () => {
  const envOther = JSON.stringify({ sigchld: { sha256: 'a'.repeat(64), sourceCommit: 'b'.repeat(40) } });
  const f = await stageHookFixture('hook-metadata-merge');
  await mkdir(path.join(f.builder, '.codex-linux'), { mode: 0o700 });
  const row = { sha256: f.digest, sourceCommit: '2'.repeat(40) };
  await writeFile(path.join(f.builder, '.codex-linux/source-info.json'), JSON.stringify({
    helperSources: { 'acp-scope-gate': row },
  }), { mode: 0o600 });
  const merged = f.run({ CODEX_NATIVE_HELPER_SOURCES: envOther });
  assert.equal(merged.status, 0, merged.stderr || merged.error?.message);
  assert.equal(hash(await readFile(f.output)), f.digest);

  const conflict = await stageHookFixture('hook-metadata-conflict');
  await mkdir(path.join(conflict.builder, '.codex-linux'), { mode: 0o700 });
  await writeFile(path.join(conflict.builder, '.codex-linux/source-info.json'), JSON.stringify({
    helperSources: { 'acp-scope-gate': row },
  }), { mode: 0o600 });
  const inconsistent = conflict.run({ CODEX_NATIVE_HELPER_SOURCES: JSON.stringify({
    'acp-scope-gate': { ...row, sourceCommit: '3'.repeat(40) },
  }) });
  assert.notEqual(inconsistent.status, 0);
  assert.match(inconsistent.stderr, /ACP_SCOPE_GATE_EXPECTED_DIGEST_CONFLICT/u);
  await absent(conflict.output);
});

test('the gate stage refuses metadata replaced during its read', async () => {
  const f = await stageHookFixture('hook-metadata-replaced');
  await mkdir(path.join(f.builder, '.codex-linux'), { mode: 0o700 });
  const metadataPath = path.join(f.builder, '.codex-linux/source-info.json');
  const row = { sha256: f.digest, sourceCommit: '2'.repeat(40) };
  await writeFile(metadataPath, JSON.stringify({ helperSources: { 'acp-scope-gate': row } }), { mode: 0o600 });
  const hook = path.join(f.builder, 'replace-metadata.cjs');
  await writeFile(hook, `const fs = require('node:fs');\n` +
    `const original = fs.readSync; let changed = false;\n` +
    `fs.readSync = function(fd, ...args) {\n` +
    `  let name; try { name = fs.readlinkSync('/proc/self/fd/' + fd); } catch {}\n` +
    `  if (!changed && name === process.env.TEST_METADATA_PATH) {\n` +
    `    changed = true; const dir = require('node:path').dirname(name);\n` +
    `    fs.renameSync(dir, dir + '.old'); fs.mkdirSync(dir, { mode: 0o700 });\n` +
    `    fs.writeFileSync(name, 'replacement', { mode: 0o600 });\n` +
    `  }\n  return original.call(this, fd, ...args);\n};\n` +
    `require('node:module').syncBuiltinESMExports();\n`, { mode: 0o600 });
  const result = f.run({ NODE_OPTIONS: `--require=${hook}`, TEST_METADATA_PATH: metadataPath });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ACP_SCOPE_GATE_METADATA_INVALID/u);
  assert.equal(await readFile(metadataPath, 'utf8'), 'replacement');
  await absent(f.output);
});

test('the build-time gate stage refuses nonregular metadata and the wrong architecture', async () => {
  const f = await stageHookFixture('hook-fifo');
  const dir = path.join(f.builder, '.codex-linux');
  await mkdir(dir, { mode: 0o700 });
  const made = spawnSync('/usr/bin/mkfifo', [path.join(dir, 'source-info.json')], { timeout: 5000 });
  assert.equal(made.status, 0, made.stderr?.toString());
  const fifo = f.run({ CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256: f.digest });
  assert.notEqual(fifo.status, 0);
  assert.match(fifo.stderr, /ACP_SCOPE_GATE_METADATA_INVALID/u);
  await absent(f.output);

  const other = await stageHookFixture('hook-arch');
  const wrongArch = other.run({ CODEX_HOST_SCOPE_GATE_EXPECTED_SHA256: other.digest,
    ARCH: HOST_ARCHITECTURE === 'amd64' ? 'arm64' : 'amd64' });
  assert.notEqual(wrongArch.status, 0);
  assert.match(wrongArch.stderr, /GATE_ARCHITECTURE_MISMATCH/u);
  await absent(other.output);
});

test('rejects unsupported staging modes and unsafe distribution directories', async () => {
  const digest = hash(await readFile(staticGate));
  const destination = path.join(distributionRoot, 'unsafe-mode');
  for (const stagingMode of ['public', 'PRIVATE', 0o555, null, true]) {
    await expectGateError(verifyAndStageGate({
      ...args(staticGate, digest, destination),
      stagingMode,
    }), 'GATE_INPUT_INVALID');
    await absent(destination);
  }

  const nonCanonical = `${distributionRoot}/./non-canonical`;
  await expectGateError(verifyAndStageGate({
    ...args(staticGate, digest, nonCanonical),
    stagingMode: 'distribution',
  }), 'GATE_INPUT_INVALID');
  await absent(nonCanonical);

  for (const [name, mode] of [
    ['group-writable', 0o770],
    ['other-writable', 0o707],
    ['world-writable', 0o777],
    ['owner-unwritable', 0o555],
  ]) {
    const directory = path.join(root, name);
    await mkdir(directory, { mode });
    await chmod(directory, mode);
    const target = path.join(directory, 'scope-gate');
    await expectGateError(verifyAndStageGate({
      ...args(staticGate, digest, target),
      stagingMode: 'distribution',
    }), 'GATE_DESTINATION_UNSAFE');
    await absent(target);
  }

  const symlinkTarget = path.join(root, 'distribution-symlink-target');
  await mkdir(symlinkTarget, { mode: 0o755 });
  await chmod(symlinkTarget, 0o755);
  const symlinkPath = path.join(root, 'distribution-symlink');
  await symlink(symlinkTarget, symlinkPath);
  await expectGateError(verifyAndStageGate({
    ...args(staticGate, digest, path.join(symlinkPath, 'scope-gate')),
    stagingMode: 'distribution',
  }), 'GATE_DESTINATION_UNSAFE');
  await absent(path.join(symlinkPath, 'scope-gate'));
});

test('rejects a supported ELF for the wrong target architecture', async () => {
  const bytes = Buffer.from(await readFile(staticGate));
  bytes.writeUInt16LE(HOST_ARCHITECTURE === 'amd64' ? 183 : 62, 18);
  const source = path.join(root, 'wrong-architecture-gate');
  await writeFile(source, bytes, { mode: 0o500 });
  await chmod(source, 0o500);
  const destination = path.join(destinationRoot, 'wrong-architecture');
  await expectGateError(verifyAndStageGate(args(source, hash(bytes), destination)),
    'GATE_ARCHITECTURE_MISMATCH');
  await absent(destination);
});

test('rejects an unsupported ELF machine', async () => {
  const bytes = Buffer.from(await readFile(staticGate));
  bytes.writeUInt16LE(40, 18);
  const source = path.join(root, 'unsupported-architecture-gate');
  await writeFile(source, bytes, { mode: 0o500 });
  await chmod(source, 0o500);
  const destination = path.join(destinationRoot, 'unsupported-architecture');
  await expectGateError(verifyAndStageGate(args(source, hash(bytes), destination)),
    'GATE_ELF_ARCHITECTURE_UNSUPPORTED');
  await absent(destination);
});

test('rejects non-64-bit and non-little-endian ELF files', async () => {
  for (const [name, mutate, code] of [
    ['class', bytes => { bytes[4] = 1; }, 'GATE_ELF_CLASS_UNSUPPORTED'],
    ['data', bytes => { bytes[5] = 2; }, 'GATE_ELF_DATA_UNSUPPORTED'],
  ]) {
    const bytes = Buffer.from(await readFile(staticGate));
    mutate(bytes);
    const source = path.join(root, `bad-${name}-gate`);
    await writeFile(source, bytes, { mode: 0o500 });
    await chmod(source, 0o500);
    const destination = path.join(destinationRoot, `bad-${name}`);
    await expectGateError(verifyAndStageGate(args(source, hash(bytes), destination)), code);
    await absent(destination);
  }
});

test('rejects a dynamically linked gate with PT_INTERP', async () => {
  const bytes = await readFile(dynamicGate);
  const destination = path.join(destinationRoot, 'dynamic-gate');
  await expectGateError(verifyAndStageGate(args(dynamicGate, hash(bytes), destination)),
    'GATE_ELF_INTERPRETER_PRESENT');
  await absent(destination);
});

test('rejects a gate with dynamic dependencies even without PT_INTERP', async () => {
  const bytes = await readFile(sharedGate);
  const destination = path.join(destinationRoot, 'shared-gate');
  await expectGateError(verifyAndStageGate(args(sharedGate, hash(bytes), destination)),
    'GATE_ELF_DYNAMIC_SECTION_PRESENT');
  await absent(destination);
});

test('rejects an ELF with no executable load segment', async () => {
  const bytes = await readFile(staticGate);
  const offset = Number(bytes.readBigUInt64LE(32));
  const size = bytes.readUInt16LE(54), count = bytes.readUInt16LE(56);
  let changed = 0;
  for (let index = 0; index < count; index += 1) {
    const entry = offset + index * size;
    if (bytes.readUInt32LE(entry) === 1 && (bytes.readUInt32LE(entry + 4) & 1) !== 0) {
      bytes.writeUInt32LE(0, entry);
      changed += 1;
    }
  }
  assert.ok(changed > 0, 'the real gate fixture must have an executable load segment');
  const source = path.join(root, 'gate-no-executable-segment');
  const destination = path.join(destinationRoot, 'gate-no-executable-segment');
  await writeFile(source, bytes, { mode: 0o700, flag: 'wx' });
  await expectGateError(verifyAndStageGate(args(source, hash(bytes), destination)), 'GATE_ELF_INVALID');
  await absent(destination);
});

test('rejects out-of-bounds program-header tables and segments', async () => {
  const original = await readFile(staticGate);
  const cases = [
    ['table', bytes => { bytes.writeBigUInt64LE(BigInt(bytes.length), 32); }],
    ['segment', bytes => {
      const first = Number(bytes.readBigUInt64LE(32));
      bytes.writeBigUInt64LE(BigInt(bytes.length), first + 8);
      bytes.writeBigUInt64LE(1n, first + 32);
    }],
  ];
  for (const [name, mutate] of cases) {
    const bytes = Buffer.from(original);
    mutate(bytes);
    const source = path.join(root, `bounds-${name}-gate`);
    await writeFile(source, bytes, { mode: 0o500 });
    await chmod(source, 0o500);
    const destination = path.join(destinationRoot, `bounds-${name}`);
    await expectGateError(verifyAndStageGate(args(source, hash(bytes), destination)),
      'GATE_ELF_PROGRAM_HEADERS_INVALID');
    await absent(destination);
  }
});

test('rejects tampered bytes before creating the destination', async () => {
  const original = await readFile(staticGate);
  const expected = hash(original);
  const tampered = Buffer.from(original);
  tampered[tampered.length - 1] ^= 0x01;
  const source = path.join(root, 'tampered-gate');
  await writeFile(source, tampered, { mode: 0o500 });
  await chmod(source, 0o500);
  const destination = path.join(destinationRoot, 'tampered');
  await expectGateError(verifyAndStageGate(args(source, expected, destination)),
    'GATE_DIGEST_MISMATCH');
  await absent(destination);
});

test('rejects source bytes changed after the expected digest was recorded', async () => {
  const original = await readFile(staticGate);
  const expected = hash(original);
  const source = path.join(root, 'changed-source-gate');
  await writeFile(source, original, { mode: 0o500 });
  await chmod(source, 0o500);
  await chmod(source, 0o600);
  await writeFile(source, await readFile(dynamicGate));
  await chmod(source, 0o500);
  const destination = path.join(destinationRoot, 'changed-source');
  await expectGateError(verifyAndStageGate(args(source, expected, destination)),
    'GATE_DIGEST_MISMATCH');
  await absent(destination);
});

test('rejects symlinked, hard-linked, writable and non-regular sources', async () => {
  const digest = hash(await readFile(staticGate));

  const linked = path.join(root, 'source-link');
  await symlink(staticGate, linked);
  await expectGateError(verifyAndStageGate(args(linked, digest, path.join(destinationRoot, 'link'))),
    'GATE_SOURCE_UNSAFE');

  const hardSource = path.join(root, 'hard-source');
  await copyFile(staticGate, hardSource);
  await chmod(hardSource, 0o500);
  await link(hardSource, path.join(root, 'hard-link'));
  await expectGateError(verifyAndStageGate(args(hardSource, digest, path.join(destinationRoot, 'hard'))),
    'GATE_SOURCE_UNSAFE');

  const writable = path.join(root, 'writable-source');
  await copyFile(staticGate, writable);
  await chmod(writable, 0o777);
  await expectGateError(verifyAndStageGate(args(writable, digest, path.join(destinationRoot, 'writable'))),
    'GATE_SOURCE_UNSAFE');

  const fifo = path.join(root, 'fifo-source');
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr || made.error?.message);
  await expectGateError(verifyAndStageGate(args(fifo, digest, path.join(destinationRoot, 'fifo'))),
    'GATE_SOURCE_UNSAFE');
});

test('rejects non-private or existing destinations without overwriting', async () => {
  const digest = hash(await readFile(staticGate));
  const publicDirectory = path.join(root, 'public');
  await mkdir(publicDirectory, { mode: 0o755 });
  await chmod(publicDirectory, 0o755);
  await expectGateError(verifyAndStageGate(args(staticGate, digest,
    path.join(publicDirectory, 'scope-gate'))), 'GATE_DESTINATION_UNSAFE');

  const existing = path.join(destinationRoot, 'existing-gate');
  await writeFile(existing, 'preserve', { mode: 0o500 });
  await chmod(existing, 0o500);
  await expectGateError(verifyAndStageGate(args(staticGate, digest, existing)),
    'GATE_DESTINATION_EXISTS');
  assert.equal(await readFile(existing, 'utf8'), 'preserve');
});

test('requires an exact digest and a supported target architecture', async () => {
  const digest = hash(await readFile(staticGate));
  const destination = path.join(destinationRoot, 'invalid-input');
  await expectGateError(verifyAndStageGate({
    sourcePath: staticGate,
    expectedSha256: digest.toUpperCase(),
    expectedArchitecture: HOST_ARCHITECTURE,
    destinationPath: destination,
  }), 'GATE_INPUT_INVALID');
  await expectGateError(verifyAndStageGate({
    sourcePath: staticGate,
    expectedSha256: digest,
    expectedArchitecture: 'x64',
    destinationPath: destination,
  }), 'GATE_INPUT_INVALID');
  await absent(destination);
});

test('rejects an oversized destination before readback allocation', { timeout: 15000 }, async () => {
  const original = await readFile(staticGate);
  const bytes = Buffer.alloc(MAX_GATE_BYTES, 0);
  original.copy(bytes);
  const source = path.join(root, 'bounded-destination-source');
  await writeFile(source, bytes, { mode: 0o500 });
  await chmod(source, 0o500);
  const destination = path.join(destinationRoot, 'bounded-destination');
  const watcher = watchDestination(destinationRoot, path.basename(destination), () => {
    chmodSync(destination, 0o600);
    const fd = openSync(destination, 'r+');
    try {
      ftruncateSync(fd, MAX_GATE_BYTES + 1);
    } finally {
      closeSync(fd);
    }
    chmodSync(destination, 0o500);
  });
  try {
    await assert.rejects(verifyAndStageGate(args(source, hash(bytes), destination)), error => {
      assert.ok(error instanceof GateVerificationError);
      assert.equal(error.code, 'GATE_DESTINATION_CHANGED');
      assert.equal(error.evidence?.maxBytes, MAX_GATE_BYTES);
      assert.equal(error.cleanup?.state, 'unconfirmed');
      return true;
    });
    await waitForWatcher(watcher);
    assert.equal((await lstat(destination, { bigint: true })).size, BigInt(MAX_GATE_BYTES + 1));
  } finally {
    watcher.close();
  }
});

test('anchors destination operations to the opened directory and preserves a displaced candidate',
  { timeout: 15000 }, async () => {
    const original = await readFile(staticGate);
    const bytes = Buffer.alloc(MAX_GATE_BYTES, 0);
    original.copy(bytes);
    const source = path.join(root, 'replaced-directory-source');
    await writeFile(source, bytes, { mode: 0o500 });
    await chmod(source, 0o500);
    const destination = path.join(destinationRoot, 'replaced-directory-destination');
    const displacedRoot = path.join(root, 'displaced-destination-directory');
    const watcher = watchDestination(destinationRoot, path.basename(destination), () => {
      renameSync(destinationRoot, displacedRoot);
      mkdirSync(destinationRoot, { mode: 0o700 });
      chmodSync(destinationRoot, 0o700);
      renameSync(path.join(displacedRoot, path.basename(destination)), destination);
    });
    let error;
    try {
      await assert.rejects(verifyAndStageGate(args(source, hash(bytes), destination)), candidate => {
        error = candidate;
        assert.ok(candidate instanceof GateVerificationError);
        assert.equal(candidate.code, 'GATE_DESTINATION_CHANGED');
        return true;
      });
      await waitForWatcher(watcher);
      assert.equal(error.cleanup?.state, 'unconfirmed');
      assert.deepEqual(await readFile(destination), bytes);
    } finally {
      watcher.close();
    }
  });
