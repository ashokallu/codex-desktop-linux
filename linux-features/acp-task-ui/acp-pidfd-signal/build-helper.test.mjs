// Coverage for the ACP pidfd helper staging build: the selected compiler and
// target architecture must be honored, and a verified prebuilt must be
// preferred. Uses a fake compiler that writes a synthetic ELF with a
// controllable e_machine, so no cross toolchain is required.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(new URL('./build-helper.mjs', import.meta.url));
const featureDir = path.dirname(scriptPath);
const prebuiltPath = path.join(featureDir, 'target', 'release', 'acp-pidfd-signal');

function elfFor(machine) {
  const b = Buffer.alloc(64);
  b[0] = 0x7f; b[1] = 0x45; b[2] = 0x4c; b[3] = 0x46;
  b[4] = 2; b[5] = 1; b[6] = 1;
  b.writeUInt16LE(machine, 18);
  return b;
}

// Fake compiler: `--version` succeeds; the build invocation writes an ELF
// whose e_machine comes from $FAKE_ELF_MACHINE (183=arm64, 62=x86_64).
// Unknown CC prefix arguments are ignored.
const FAKE_CC = `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "--version" ]; then echo "fake-cc version" >&2; exit 0; fi
done
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  prev="$a"
done
if [ -z "$out" ]; then echo "fake-cc: no -o" >&2; exit 2; fi
python3 -c "
import os, sys
m = int(os.environ.get('FAKE_ELF_MACHINE','62'))
b = bytearray(64)
b[0:4] = bytes([0x7f,0x45,0x4c,0x46])
b[4]=2; b[5]=1; b[6]=1
b[18]=m & 0xff; b[19]=(m>>8)&0xff
open(sys.argv[1],'wb').write(bytes(b))
" "$out"
exit 0
`;

async function makeFakeCc(dir, name = 'fake-cc') {
  const p = path.join(dir, name);
  await writeFile(p, FAKE_CC, { mode: 0o755 });
  await chmod(p, 0o755);
  return p;
}

function runHelper(outPath, env, script = scriptPath) {
  return spawnSync(process.execPath, [script, outPath], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function machineOf(bytes) {
  return bytes.readUInt16LE(18);
}

async function assertNoPrebuilt(t) {
  try {
    await lstat(prebuiltPath);
    t.skip('prebuilt pidfd helper already present; compiler tests would be masked');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

test('honors CC for arm64 and x86_64 with a fake compiler', async t => {
  await assertNoPrebuilt(t);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ph-arch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = await makeFakeCc(dir);
  for (const [arch, machine] of [['arm64', 183], ['x64', 62], ['aarch64', 183]]) {
    const out = path.join(dir, `out-${arch}`);
    const res = runHelper(out, { ARCH: arch, CC: fake, FAKE_ELF_MACHINE: String(machine) });
    assert.equal(res.status, 0, `${arch}: ${res.stderr}`);
    assert.equal(machineOf(await readFile(out)), machine);
  }
});

test('rejects conflicting target declarations but accepts equivalent architecture aliases', async t => {
  await assertNoPrebuilt(t);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ph-targets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = await makeFakeCc(dir);
  const conflict = runHelper(path.join(dir, 'conflict'), {
    ARCH: 'x64', TARGET_ARCH: 'arm64', CC: fake, FAKE_ELF_MACHINE: '62',
  });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /ARCH and TARGET_ARCH disagree/);
  const equivalent = runHelper(path.join(dir, 'equivalent'), {
    ARCH: 'aarch64', TARGET_ARCH: 'arm64', CC: fake, FAKE_ELF_MACHINE: '183',
  });
  assert.equal(equivalent.status, 0, equivalent.stderr);
  assert.equal(machineOf(await readFile(path.join(dir, 'equivalent'))), 183);
});

test('fails closed when the selected compiler produces the wrong architecture', async t => {
  await assertNoPrebuilt(t);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ph-wrong-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = await makeFakeCc(dir);
  const out = path.join(dir, 'out-wrong');
  // BUILD for arm64 but the fake emits x86_64: staging must fail.
  const res = runHelper(out, { ARCH: 'arm64', CC: fake, FAKE_ELF_MACHINE: '62' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /invalid ELF architecture/);
});

test('reports a missing selected compiler by name', async t => {
  await assertNoPrebuilt(t);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ph-missing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'out-missing');
  const res = runHelper(out, { ARCH: 'x64', CC: '/definitely/missing/fake-cc-xyz' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /pidfd helper toolchain unavailable: \/definitely\/missing\/fake-cc-xyz not found/);
});

test('prefers a verified prebuilt and validates its architecture', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ph-prebuilt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const copiedFeature = path.join(dir, 'fixture'), copiedScript = path.join(copiedFeature, 'build-helper.mjs');
  const fixturePrebuiltDir = path.join(copiedFeature, 'target', 'release');
  const fixturePrebuilt = path.join(fixturePrebuiltDir, 'acp-pidfd-signal');
  await mkdir(fixturePrebuiltDir, { recursive: true });
  await copyFile(scriptPath, copiedScript);
  await copyFile(path.join(featureDir, 'pidfd-signal.c'), path.join(copiedFeature, 'pidfd-signal.c'));
  const armElf = elfFor(183);
  await writeFile(fixturePrebuilt, armElf, { mode: 0o555 });
  await chmod(fixturePrebuilt, 0o555);
  const out = path.join(dir, 'out-prebuilt');
  // No usable compiler: staging must still succeed from the prebuilt.
  const res = runHelper(out, { ARCH: 'arm64', CC: '/definitely/missing/fake-cc-xyz' }, copiedScript);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(await readFile(out), armElf);
  // A prebuilt for the wrong architecture must fail closed.
  await rm(fixturePrebuilt);
  await writeFile(fixturePrebuilt, elfFor(62), { mode: 0o555 });
  await chmod(fixturePrebuilt, 0o555);
  const outWrong = path.join(dir, 'out-wrong-prebuilt');
  const wrong = runHelper(outWrong, { ARCH: 'arm64', CC: '/definitely/missing/fake-cc-xyz' }, copiedScript);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /invalid ELF architecture/);
});
