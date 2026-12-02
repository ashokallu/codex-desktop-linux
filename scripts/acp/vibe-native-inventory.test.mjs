import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { VIBE_INTERPRETER_MANIFEST, VIBE_PRIVATE_CLI_VERSION, VIBE_RUNTIME_ENTRY,
  VIBE_RUNTIME_INTERPRETER, VIBE_RUNTIME_MANIFEST, VIBE_TREE_DIGEST_ALGORITHM,
  vibeCandidateRoot, vibeTreeDigest } from '../../linux-features/acp-task-ui/host-vibe-retained-cli.mjs';
import { inspectVibeCandidateNative, VIBE_NATIVE_MAX_FILE_BYTES } from './vibe-native-inventory.mjs';

async function candidate(t, { malformed = false } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-native-inventory-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = path.join(home, 'source');
  for (const directory of ['bin', 'runtime/bin', 'libexec']) {
    await mkdir(path.join(source, directory), { recursive: true, mode: 0o700 });
  }
  const executable = path.join(source, VIBE_RUNTIME_INTERPRETER);
  if (malformed) {
    // A header with the right machine but no program headers is enough for
    // the existing architecture-only candidate check, not for this inventory.
    const header = Buffer.alloc(64);
    header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
    header.writeUInt16LE(3, 16);
    header.writeUInt16LE(process.arch === 'x64' ? 62 : 183, 18);
    header.writeUInt32LE(1, 20);
    header.writeUInt16LE(64, 52);
    await writeFile(executable, header, { mode: 0o700 });
  } else {
    // Inspect this real ELF as bytes only; the fixture never executes it.
    await copyFile('/usr/bin/true', executable);
    await chmod(executable, 0o700);
  }
  await writeFile(path.join(source, VIBE_RUNTIME_ENTRY), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(path.join(source, 'libexec/vibe-bootstrap.py'), '# inert fixture\n');
  await writeFile(path.join(source, VIBE_INTERPRETER_MANIFEST), JSON.stringify({
    schema: 1, entry: VIBE_RUNTIME_INTERPRETER, executable: VIBE_RUNTIME_INTERPRETER, helpers: [],
  }));
  const digest = await vibeTreeDigest(source);
  await writeFile(path.join(source, VIBE_RUNTIME_MANIFEST), JSON.stringify({
    schema: 2, package: 'mistral-vibe', version: VIBE_PRIVATE_CLI_VERSION,
    entry: VIBE_RUNTIME_ENTRY, interpreter: VIBE_RUNTIME_INTERPRETER,
    closure: { algorithm: VIBE_TREE_DIGEST_ALGORITHM, sha256: digest },
  }));
  const root = vibeCandidateRoot(home, { digest });
  await mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
  await rename(source, root);
  return { home, root, digest, executable: path.join(root, VIBE_RUNTIME_INTERPRETER) };
}

test('the native inventory reports exact candidate ELF dependencies without claiming ABI compatibility', async t => {
  const fx = await candidate(t);
  const report = await inspectVibeCandidateNative({ home: fx.home, expected: fx.digest });
  assert.equal(report.status, 'candidate-metadata-only');
  assert.equal(report.candidateDigest, fx.digest);
  assert.equal(report.nativeFiles.length, 1);
  assert.equal(report.nativeFiles[0].path, VIBE_RUNTIME_INTERPRETER);
  assert.deepEqual(report.verified, { dependencyResolution: false, dynamicLoads: false,
    symbolVersions: false, abiCompatibility: false, productionPin: false });
  const readelf = spawnSync('/usr/bin/readelf', ['-W', '-d', fx.executable], { encoding: 'utf8' });
  assert.equal(readelf.status, 0, readelf.stderr || readelf.error?.message);
  const expectedNeeded = [...readelf.stdout.matchAll(/\(NEEDED\).*?\[([^\]]+)\]/gu)].map(match => match[1]);
  assert.ok(expectedNeeded.length > 0, 'the real ELF must exercise dynamic dependencies');
  assert.deepEqual(report.nativeFiles[0].needed, expectedNeeded);
  assert.ok(report.nativeFiles[0].interpreter?.startsWith('/'));
});

test('the native inventory refuses missing comparison identity and altered candidate bytes', async t => {
  const fx = await candidate(t);
  await assert.rejects(inspectVibeCandidateNative({ home: fx.home }), /VIBE_RETAINED_CLI_UNPINNED/u);
  await assert.rejects(inspectVibeCandidateNative({ home: 'relative-home', expected: fx.digest }), /VIBE_NATIVE_HOME_INVALID/u);
  await writeFile(fx.executable, Buffer.concat([await readFile(fx.executable), Buffer.from('changed')]));
  await assert.rejects(inspectVibeCandidateNative({ home: fx.home, expected: fx.digest }), /VIBE_RETAINED_CLI_DIGEST_MISMATCH/u);
});

test('the offline command emits the candidate-only report', async t => {
  const fx = await candidate(t);
  const script = fileURLToPath(new URL('./vibe-native-inventory.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--home', fx.home, '--expected', fx.digest],
    { encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'candidate-metadata-only');
  assert.equal(report.candidateDigest, fx.digest);
  assert.equal(report.verified.abiCompatibility, false);
  assert.equal(report.verified.productionPin, false);
});

test('a bounded candidate with an oversized dynamic table is refused', async t => {
  const fx = await candidate(t);
  const old = await readFile(fx.executable);
  const offset = Number(old.readBigUInt64LE(32)), entrySize = old.readUInt16LE(54), count = old.readUInt16LE(56);
  let dynamicHeader = null;
  for (let index = 0; index < count; index++) {
    const at = offset + index * entrySize;
    if (old.readUInt32LE(at) === 2) { dynamicHeader = at; break; }
  }
  assert.notEqual(dynamicHeader, null, 'the control ELF must have a dynamic segment');
  const dynamicOffset = Number(old.readBigUInt64LE(dynamicHeader + 8));
  const hostileSize = 17 * 1024;
  const bytes = Buffer.alloc(Math.max(old.length, dynamicOffset + hostileSize));
  old.copy(bytes);
  bytes.writeBigUInt64LE(BigInt(hostileSize), dynamicHeader + 32);
  await writeFile(fx.executable, bytes);
  const digest = await vibeTreeDigest(fx.root);
  const manifestPath = path.join(fx.root, VIBE_RUNTIME_MANIFEST);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.closure.sha256 = digest;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await rename(fx.root, vibeCandidateRoot(fx.home, { digest }));
  await assert.rejects(inspectVibeCandidateNative({ home: fx.home, expected: digest }), /VIBE_NATIVE_METADATA_INVALID/u);
});

test('a matching architecture header without program headers is not native dependency evidence', async t => {
  const fx = await candidate(t, { malformed: true });
  await assert.rejects(inspectVibeCandidateNative({ home: fx.home, expected: fx.digest }),
    /VIBE_NATIVE_METADATA_INVALID/u);
});

test('a native file above the bounded audit size is refused', async t => {
  const fx = await candidate(t);
  await truncate(fx.executable, VIBE_NATIVE_MAX_FILE_BYTES + 1);
  const digest = await vibeTreeDigest(fx.root);
  const manifestPath = path.join(fx.root, VIBE_RUNTIME_MANIFEST);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.closure.sha256 = digest;
  await writeFile(manifestPath, JSON.stringify(manifest));
  const root = vibeCandidateRoot(fx.home, { digest });
  await rename(fx.root, root);
  await assert.rejects(inspectVibeCandidateNative({ home: fx.home, expected: digest }), /VIBE_NATIVE_FILE_LIMIT/u);
});

for (const phase of ['tree', 'inventory']) {
  test(`Vibe ${phase} inspection refuses a file replaced by a FIFO without blocking`, async t => {
    const fx = await candidate(t);
    const retained = new URL('../../linux-features/acp-task-ui/host-vibe-retained-cli.mjs', import.meta.url).href;
    const inventory = new URL('./vibe-native-inventory.mjs', import.meta.url).href;
    const source = `import fs from 'node:fs';\n` +
      `import { spawnSync } from 'node:child_process';\n` +
      `import { vibeTreeDigest } from ${JSON.stringify(retained)};\n` +
      `import { inspectVibeCandidateNative } from ${JSON.stringify(inventory)};\n` +
      `const target = ${JSON.stringify(fx.executable)}; const phase = ${JSON.stringify(phase)};\n` +
      `const original = fs.promises.open; let changed = false;\n` +
      `fs.promises.open = async function(file, ...args) {\n` +
      `  let resolved; try { resolved = fs.realpathSync(file); } catch {}\n` +
      `  const selected = phase === 'tree' ? String(file).startsWith('/proc/self/fd/') : file === target;\n` +
      `  if (!changed && selected && resolved === target) {\n` +
      `    changed = true; fs.renameSync(target, target + '.old');\n` +
      `    if (spawnSync('/usr/bin/mkfifo', [target]).status !== 0) process.exit(8);\n` +
      `  }\n  return original.call(this, file, ...args);\n};\n` +
      `try { if (phase === 'tree') await vibeTreeDigest(${JSON.stringify(fx.root)});\n` +
      `  else await inspectVibeCandidateNative({ home: ${JSON.stringify(fx.home)}, expected: ${JSON.stringify(fx.digest)} });\n` +
      `  process.exit(9); } catch (error) { process.exit(changed && /VIBE_/.test(error.message) ? 0 : 7); }\n`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source],
      { encoding: 'utf8', timeout: 2000 });
    assert.equal(result.error?.code, undefined, 'inspection blocked when opening a FIFO');
    assert.equal(result.status, 0, result.stderr);
  });
}
