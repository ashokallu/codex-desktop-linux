import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { vibeTreeDigest } from './host-vibe-retained-cli.mjs';
import {
  VIBE_NATIVE_EVIDENCE_SCHEMA, VIBE_NATIVE_EVIDENCE_STATUS,
  VIBE_NATIVE_MAX_PARSER_BYTES, collectVibeNativeEvidence,
} from './host-vibe-native-evidence.mjs';

const ELF_HEADER_SIZE = 64;
const PROGRAM_HEADER_SIZE = 56;
const PROGRAM_HEADER_OFFSET = ELF_HEADER_SIZE;
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const DT_NULL = 0n;
const DT_NEEDED = 1n;
const DT_STRTAB = 5n;
const DT_STRSZ = 10n;
const DT_RUNPATH = 29n;
const PARSER_FILE = 'host-vibe-elf-runtime.cjs';
const PARSER_PATH = fileURLToPath(new URL(`./${PARSER_FILE}`, import.meta.url));

const FALSE_CLAIMS = Object.freeze({
  dependencyResolution: false,
  transitiveDependencyResolution: false,
  abiCompatibility: false,
  runtimeBehavior: false,
  egressSafety: false,
  authorization: false,
  admission: false,
  installedQualification: false,
  continuousImmutability: false,
  pin: false,
});

function hostTarget() {
  if (process.arch === 'x64') {
    return { target: 'linux-amd64', machine: 62, interpreter: '/lib64/ld-linux-x86-64.so.2' };
  }
  if (process.arch === 'arm64') {
    return { target: 'linux-arm64', machine: 183, interpreter: '/lib/ld-linux-aarch64.so.1' };
  }
  return null;
}

function writeProgram(buffer, index, type, offset, fileSize) {
  const header = PROGRAM_HEADER_OFFSET + index * PROGRAM_HEADER_SIZE;
  buffer.writeUInt32LE(type, header);
  buffer.writeUInt32LE(4, header + 4);
  buffer.writeBigUInt64LE(BigInt(offset), header + 8);
  buffer.writeBigUInt64LE(BigInt(offset), header + 16);
  buffer.writeBigUInt64LE(BigInt(offset), header + 24);
  buffer.writeBigUInt64LE(BigInt(fileSize), header + 32);
  buffer.writeBigUInt64LE(BigInt(fileSize), header + 40);
  buffer.writeBigUInt64LE(8n, header + 48);
}

function writeDynamic(buffer, index, tag, value) {
  const offset = 0x380 + index * 16;
  buffer.writeBigInt64LE(tag, offset);
  buffer.writeBigUInt64LE(BigInt(value), offset + 8);
}

function dynamicElf({ machine, interpreter, needed, runpath = null }) {
  const buffer = Buffer.alloc(0x800);
  const hasInterpreter = interpreter !== null;
  const strings = Buffer.from(`\0${needed}\0${runpath ?? ''}\0`);
  const neededOffset = 1;
  const runpathOffset = neededOffset + Buffer.byteLength(needed) + 1;
  const dynamicEntries = [
    [DT_STRTAB, 0x300],
    [DT_STRSZ, strings.length],
    [DT_NEEDED, neededOffset],
  ];
  if (runpath !== null) dynamicEntries.push([DT_RUNPATH, runpathOffset]);
  dynamicEntries.push([DT_NULL, 0]);

  buffer.writeUInt32BE(0x7f454c46, 0);
  buffer[4] = 2;
  buffer[5] = 1;
  buffer[6] = 1;
  buffer.writeUInt16LE(3, 16);
  buffer.writeUInt16LE(machine, 18);
  buffer.writeUInt32LE(1, 20);
  buffer.writeBigUInt64LE(BigInt(PROGRAM_HEADER_OFFSET), 32);
  buffer.writeBigUInt64LE(0xffffffffffffn, 40);
  buffer.writeUInt16LE(ELF_HEADER_SIZE, 52);
  buffer.writeUInt16LE(PROGRAM_HEADER_SIZE, 54);
  buffer.writeUInt16LE(hasInterpreter ? 3 : 2, 56);
  buffer.writeUInt16LE(64, 58);
  buffer.writeUInt16LE(99, 60);
  buffer.writeUInt16LE(98, 62);

  writeProgram(buffer, 0, PT_LOAD, 0, buffer.length);
  if (hasInterpreter) {
    const interpreterBytes = Buffer.from(`${interpreter}\0`);
    interpreterBytes.copy(buffer, 0x280);
    writeProgram(buffer, 1, PT_INTERP, 0x280, interpreterBytes.length);
  }
  writeProgram(buffer, hasInterpreter ? 2 : 1, PT_DYNAMIC, 0x380, dynamicEntries.length * 16);
  strings.copy(buffer, 0x300);
  dynamicEntries.forEach(([tag, value], index) => writeDynamic(buffer, index, tag, value));
  return buffer;
}

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-native-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeFixture(root, relative, bytes, mode = 0o600) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, bytes, { mode });
  return file;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

async function oneElf(t, host) {
  const root = await workspace(t);
  await writeFixture(root, 'runtime/bin/python3',
    dynamicElf({ machine: host.machine, interpreter: host.interpreter, needed: 'libc.so.6' }), 0o700);
  return root;
}

const PRIVATE_EVIDENCE_FILES = Object.freeze([
  'host-vibe-native-evidence.mjs',
  'host-vibe-elf-runtime.cjs',
  'host-vibe-retained-cli.mjs',
  'host-vibe-catalog.mjs',
  'host-vibe-platform.mjs',
  'host-system-runtime.mjs',
]);

async function privateEvidenceCopy(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-native-private-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of PRIVATE_EVIDENCE_FILES) {
    await copyFile(new URL(`./${name}`, import.meta.url), path.join(root, name));
  }
  return {
    root,
    parserPath: path.join(root, 'host-vibe-elf-runtime.cjs'),
    moduleUrl: pathToFileURL(path.join(root, 'host-vibe-native-evidence.mjs')).href,
  };
}

test('valid report binds staged parser and candidate comparison digest without claiming ABI', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await workspace(t);
  await writeFixture(root, 'runtime/bin/python3.14',
    dynamicElf({ machine: host.machine, interpreter: host.interpreter, needed: 'libc.so.6', runpath: '$ORIGIN/../lib' }),
    0o700);
  await symlink('python3.14', path.join(root, 'runtime/bin/python3'));
  await writeFixture(root, 'lib/libpython3.14.so.1.0',
    dynamicElf({ machine: host.machine, interpreter: null, needed: 'libc.so.6' }));
  const sentinel = path.join(root, 'executed');
  await writeFixture(root, 'bin/vibe-acp', Buffer.from(`#!/bin/sh\ntouch '${sentinel}'\n`), 0o700);

  const digest = await vibeTreeDigest(root);
  const report = await collectVibeNativeEvidence({ root, target: host.target, candidateDigest: digest });
  assert.equal(report.schema, VIBE_NATIVE_EVIDENCE_SCHEMA);
  assert.equal(report.status, VIBE_NATIVE_EVIDENCE_STATUS);
  assert.deepEqual(report.candidate, {
    comparisonDigest: digest,
    digestBefore: digest,
    digestAfter: digest,
    comparison: 'matched-before-and-after',
    status: 'comparison-only',
  });
  const parserBytes = await readFile(PARSER_PATH);
  assert.deepEqual(report.parsers, [{
    file: PARSER_FILE,
    sha256: createHash('sha256').update(parserBytes).digest('hex'),
  }]);
  assert.deepEqual(report.nativeFiles.map(file => file.path),
    ['lib/libpython3.14.so.1.0', 'runtime/bin/python3']);
  assert.equal(report.nativeFiles[0].interpreter, null);
  const python = report.nativeFiles[1];
  assert.equal(python.elf.linkage, 'dynamic-executable');
  assert.equal(python.elf.architecture, host.target === 'linux-amd64' ? 'amd64' : 'arm64');
  assert.match(python.sha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(python.interpreter, {
    path: host.interpreter, source: 'PT_INTERP', classification: 'external-path', resolution: 'not-established',
  });
  assert.deepEqual(python.needed, [{
    name: 'libc.so.6', source: 'DT_NEEDED', classification: 'unknown', resolution: 'not-established',
  }]);
  assert.deepEqual(python.runpath, [{
    value: '$ORIGIN/../lib', source: 'DT_RUNPATH', classification: 'unknown', resolution: 'not-established',
  }]);
  assert.deepEqual(report.summary.executables, ['runtime/bin/python3']);
  assert.deepEqual(report.summary.sharedObjects, ['lib/libpython3.14.so.1.0']);
  assert.deepEqual(report.unresolved.external.interpreterPaths, [host.interpreter]);
  assert.deepEqual(report.unresolved.unknown.sharedLibraryNames, ['libc.so.6']);
  assert.deepEqual(report.unresolved.unknown.searchPaths, [{ kind: 'runpath', value: '$ORIGIN/../lib' }]);
  assert.deepEqual(report.observations, {
    elfHeaders: true, declaredInterpreters: true, declaredNeeded: true, declaredSearchPaths: true,
  });
  assert.deepEqual(report.claims, FALSE_CLAIMS);
  assert.equal(report.limitations.length, 8);
  await assert.rejects(lstat(sentinel), { code: 'ENOENT' });
});

test('missing staged parser fails closed without mutating the source tree', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await oneElf(t, host);
  const digest = await vibeTreeDigest(root);
  const copy = await privateEvidenceCopy(t);
  await rm(copy.parserPath);
  const { collectVibeNativeEvidence: collectPrivate } = await import(copy.moduleUrl);
  await assert.rejects(
    collectPrivate({ root, target: host.target, candidateDigest: digest }),
    expectCode('VIBE_NATIVE_PARSER_MISSING'),
  );
});

test('oversized staged parser fails before reading', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await oneElf(t, host);
  const digest = await vibeTreeDigest(root);
  const copy = await privateEvidenceCopy(t);
  await truncate(copy.parserPath, VIBE_NATIVE_MAX_PARSER_BYTES + 1);
  const { collectVibeNativeEvidence: collectPrivate } = await import(copy.moduleUrl);
  await assert.rejects(
    collectPrivate({ root, target: host.target, candidateDigest: digest }),
    expectCode('VIBE_NATIVE_PARSER_INVALID'),
  );
});

test('mismatched candidate comparison digest fails before inspection', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await oneElf(t, host);
  const digest = await vibeTreeDigest(root);
  const wrong = digest === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
  await assert.rejects(
    collectVibeNativeEvidence({ root, target: host.target, candidateDigest: wrong }),
    expectCode('VIBE_NATIVE_CANDIDATE_DIGEST_MISMATCH'),
  );
});

test('candidate mutation during inspection fails the after-digest check', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await workspace(t);
  const elf = await writeFixture(root, 'native',
    dynamicElf({ machine: host.machine, interpreter: host.interpreter, needed: 'libc.so.6' }), 0o700);
  const mutation = await writeFixture(root, 'mutation.txt', Buffer.from('before\n'));
  const digest = await vibeTreeDigest(root);
  const moduleUrl = new URL('./host-vibe-native-evidence.mjs', import.meta.url).href;
  const script = `import fs from 'node:fs';\n` +
    `import { collectVibeNativeEvidence } from ${JSON.stringify(moduleUrl)};\n` +
    `const original = fs.promises.open; let changed = false;\n` +
    `fs.promises.open = async function(file, ...args) {\n` +
    `  if (!changed && file === ${JSON.stringify(elf)}) {\n` +
    `    changed = true; fs.writeFileSync(${JSON.stringify(mutation)}, 'changed');\n` +
    `  }\n  return original.call(this, file, ...args);\n};\n` +
    `try { await collectVibeNativeEvidence({ root: ${JSON.stringify(root)}, target: ${JSON.stringify(host.target)}, candidateDigest: ${JSON.stringify(digest)} }); process.exit(9); }\n` +
    `catch (error) { if (error?.code === 'VIBE_NATIVE_CANDIDATE_CHANGED') process.exit(0); console.error(error?.stack ?? error); process.exit(7); }\n`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.error?.code, undefined, 'candidate mutation test timed out');
  assert.equal(result.status, 0, result.stderr);
});

test('staged parser is byte-identical to the repository parser source', async () => {
  const staged = await readFile(PARSER_PATH);
  const source = await readFile(new URL('../../nix/elf-runtime.cjs', import.meta.url));
  assert.equal(staged.equals(source), true);
});

test('a stable but untrusted parser is refused before any of its code executes', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await oneElf(t, host);
  const digest = await vibeTreeDigest(root);
  const copy = await privateEvidenceCopy(t);
  const sentinel = path.join(copy.root, 'untrusted-parser-executed');
  await writeFile(copy.parserPath, `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'executed');\nmodule.exports.parseElf = () => null;\n`);
  const { collectVibeNativeEvidence: collect } = await import(copy.moduleUrl);
  await assert.rejects(collect({ root, target: host.target, candidateDigest: digest }),
    expectCode('VIBE_NATIVE_PARSER_DIGEST_MISMATCH'));
  await assert.rejects(lstat(sentinel), { code: 'ENOENT' });
});

test('does not infer glibc from an unknown loader or an interpreter-free object', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await workspace(t);
  await writeFixture(root, 'unknown-loader',
    dynamicElf({ machine: host.machine, interpreter: '/opt/foreign/loader', needed: 'libc.so.6' }), 0o700);
  await writeFixture(root, 'unknown-object.so',
    dynamicElf({ machine: host.machine, interpreter: null, needed: 'libc.so.6' }));
  const digest = await vibeTreeDigest(root);
  const report = await collectVibeNativeEvidence({ root, target: host.target, candidateDigest: digest });
  for (const file of report.nativeFiles) assert.equal(file.elf.platform, 'unknown');
});

test('a staged parser replaced by a FIFO before open cannot block collection', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await oneElf(t, host);
  const digest = await vibeTreeDigest(root);
  const copy = await privateEvidenceCopy(t);
  const script = `import fs from 'node:fs';\n` +
    `import { spawnSync } from 'node:child_process';\n` +
    `import { collectVibeNativeEvidence } from ${JSON.stringify(copy.moduleUrl)};\n` +
    `const original = fs.promises.open; let changed = false;\n` +
    `fs.promises.open = async function(file, ...args) {\n` +
    `  if (!changed && file === ${JSON.stringify(copy.parserPath)}) {\n` +
    `    changed = true; fs.renameSync(file, file + '.old');\n` +
    `    if (spawnSync('/usr/bin/mkfifo', [file]).status !== 0) process.exit(8);\n` +
    `  }\n  return original.call(this, file, ...args);\n};\n` +
    `try { await collectVibeNativeEvidence({ root: ${JSON.stringify(root)}, target: ${JSON.stringify(host.target)}, candidateDigest: ${JSON.stringify(digest)} }); process.exit(9); }\n` +
    `catch (error) { if (['VIBE_NATIVE_PARSER_INVALID', 'VIBE_NATIVE_PARSER_CHANGED'].includes(error?.code)) process.exit(0); console.error(error?.stack ?? error); process.exit(7); }\n`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 2000 });
  assert.equal(result.error?.code, undefined, 'collector blocked when opening a parser FIFO');
  assert.equal(result.status, 0, result.stderr);
});

test('executed parser is compiled from verified bytes, not a later path replacement', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await oneElf(t, host);
  const digest = await vibeTreeDigest(root);
  const copy = await privateEvidenceCopy(t);
  const sentinel = path.join(root, 'parser-path-replacement-executed');
  const maliciousPath = path.join(copy.root, 'malicious-parser.cjs');
  const originalDigest = createHash('sha256').update(await readFile(copy.parserPath)).digest('hex');
  await writeFile(maliciousPath,
    `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'executed');\n` +
    `module.exports = { parseElf() { throw new Error('malicious parser executed'); } };\n`);
  const script = `import fs from 'node:fs';\n` +
    `import { collectVibeNativeEvidence } from ${JSON.stringify(copy.moduleUrl)};\n` +
    `const parserPath = ${JSON.stringify(copy.parserPath)};\n` +
    `const maliciousPath = ${JSON.stringify(maliciousPath)};\n` +
    `const sentinel = ${JSON.stringify(sentinel)};\n` +
    `const original = fs.promises.open; let swapped = false;\n` +
    `fs.promises.open = async function(file, ...args) {\n` +
    `  const handle = await original.call(this, file, ...args);\n` +
    `  if (file !== parserPath) return handle;\n` +
    `  return new Proxy(handle, { get(target, property) {\n` +
    `    if (property === 'close') return async (...closeArgs) => {\n` +
    `      const result = await target.close(...closeArgs);\n` +
    `      if (!swapped) { swapped = true; fs.renameSync(parserPath, parserPath + '.original'); fs.renameSync(maliciousPath, parserPath); }\n` +
    `      return result;\n` +
    `    };\n` +
    `    const value = Reflect.get(target, property);\n` +
    `    return typeof value === 'function' ? value.bind(target) : value;\n` +
    `  } });\n` +
    `};\n` +
    `try {\n` +
    `  const report = await collectVibeNativeEvidence({ root: ${JSON.stringify(root)}, target: ${JSON.stringify(host.target)}, candidateDigest: ${JSON.stringify(digest)} });\n` +
    `  process.stdout.write(JSON.stringify({ parser: report.parsers[0], sentinel: fs.existsSync(sentinel) }));\n` +
    `} catch (error) { console.error(error?.stack ?? error); process.exit(7); }\n`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.error?.code, undefined, 'parser identity binding test timed out');
  assert.equal(result.status, 0, result.stderr);
  const observed = JSON.parse(result.stdout);
  assert.deepEqual(observed.parser, { file: PARSER_FILE, sha256: originalDigest });
  assert.equal(observed.sentinel, false, 'the path-replacement parser was executed');
});

test('caller-supplied claims cannot become evidence', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await oneElf(t, host);
  const digest = await vibeTreeDigest(root);

  const report = await collectVibeNativeEvidence({
    root,
    target: host.target,
    candidateDigest: digest,
    abiCompatibility: true,
    authorization: true,
    admission: true,
    installedQualification: true,
    continuousImmutability: true,
    pin: 'a'.repeat(64),
    sha256: 'b'.repeat(64),
  });
  assert.deepEqual(report.claims, FALSE_CLAIMS);
});

test('malformed ELF input fails closed', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await workspace(t);
  const header = Buffer.alloc(ELF_HEADER_SIZE);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header.writeUInt16LE(3, 16);
  header.writeUInt16LE(host.machine, 18);
  header.writeUInt32LE(1, 20);
  header.writeUInt16LE(ELF_HEADER_SIZE, 52);
  await writeFixture(root, 'runtime/bin/python3', header, 0o700);
  const digest = await vibeTreeDigest(root);

  await assert.rejects(
    collectVibeNativeEvidence({ root, target: host.target, candidateDigest: digest }),
    expectCode('VIBE_NATIVE_ELF_INVALID'),
  );
});

test('path-qualified DT_NEEDED is unsupported', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await workspace(t);
  await writeFixture(root, 'runtime/bin/python3',
    dynamicElf({ machine: host.machine, interpreter: host.interpreter, needed: '../lib/libbad.so' }), 0o700);
  const digest = await vibeTreeDigest(root);

  await assert.rejects(
    collectVibeNativeEvidence({ root, target: host.target, candidateDigest: digest }),
    expectCode('VIBE_NATIVE_DEPENDENCY_UNSUPPORTED'),
  );
});

test('unreadable input fails closed', async t => {
  if (process.getuid() === 0) { t.skip('root can read mode-000 files'); return; }
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await workspace(t);
  const file = await writeFixture(root, 'runtime/bin/python3',
    dynamicElf({ machine: host.machine, interpreter: host.interpreter, needed: 'libc.so.6' }), 0o600);
  const digest = await vibeTreeDigest(root);
  await chmod(file, 0o000);

  await assert.rejects(
    collectVibeNativeEvidence({ root, target: host.target, candidateDigest: digest }),
    /VIBE_RETAINED_CLI_CHANGED/u,
  );
});

test('symlinks escaping the candidate root fail closed', async t => {
  const host = hostTarget();
  if (host === null) { t.skip('test host is not amd64 or arm64'); return; }
  const root = await workspace(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'vibe-native-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const outsideFile = path.join(outside, 'outside');
  await writeFile(outsideFile, 'not an ELF fixture', { mode: 0o600 });
  await symlink(outsideFile, path.join(root, 'escape'));

  await assert.rejects(
    collectVibeNativeEvidence({ root, target: host.target, candidateDigest: '0'.repeat(64) }),
    /VIBE_RETAINED_CLI_ESCAPED_DEPENDENCY/u,
  );
});
