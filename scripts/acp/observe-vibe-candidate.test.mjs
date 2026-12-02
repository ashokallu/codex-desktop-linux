import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { collectVibeCandidateObservation, observeVibeCandidate, parseArguments, vibeCandidateObservationArgs } from './observe-vibe-candidate.mjs';
import { VIBE_INTERPRETER_MANIFEST, VIBE_PRIVATE_CLI_VERSION, VIBE_RUNTIME_ENTRY,
  VIBE_RUNTIME_INTERPRETER, VIBE_RUNTIME_MANIFEST, VIBE_TREE_DIGEST_ALGORITHM,
  verifyVibeCandidate, vibeCandidateRoot, vibeTreeDigest } from '../../linux-features/acp-task-ui/host-vibe-retained-cli.mjs';

test('candidate observation launches the verified Vibe entry', () => {
  const args = vibeCandidateObservationArgs({ closure: { root: '/candidate', cli: '/candidate/bin/vibe-acp' },
    bridgeRoot: '/bridge-root', credentialFile: '/credential' });
  assert.equal(args.at(-1), '/candidate/bin/vibe-acp');
});

test('candidate observation requires an exact digest, credential source, private output and explicit operator flag', () => {
  const args = ['--candidate-sha256', 'a'.repeat(64), '--credential-source', 'vibe-home-env',
    '--output', '/private/observation.json', '--owner-approved'];
  assert.deepEqual(parseArguments(args), { expected: 'a'.repeat(64), credentialSource: 'vibe-home-env',
    output: '/private/observation.json' });
  assert.throws(() => parseArguments(args.slice(0, -1)), /VIBE_OBSERVATION_INPUT_INVALID/u);
  assert.throws(() => parseArguments([...args, '--credential-source', 'vibe-keyring']), /VIBE_OBSERVATION_INPUT_INVALID/u);
  assert.throws(() => parseArguments(args.map(value => value === '/private/observation.json' ? 'relative.json' : value)),
    /VIBE_OBSERVATION_INPUT_INVALID/u);
  assert.equal(parseArguments([...args, '--candidate-home', '/private/candidate']).candidateHome, '/private/candidate');
  assert.throws(() => parseArguments([...args, '--candidate-home', 'relative']), /VIBE_OBSERVATION_INPUT_INVALID/u);
});

test('caller-created transports cannot become candidate account evidence', async () => {
  await assert.rejects(collectVibeCandidateObservation({ transport: {}, core: {},
    projection: { matchesCatalogCacheKey: () => true }, credentialSource: 'vibe-home-env',
    credentialBindingDigest: 'a'.repeat(64), runtimeDigest: 'b'.repeat(64) }),
  /VIBE_ACCOUNT_OBSERVER_UNAVAILABLE/u);
});

// The observation path requires a short, private, disk-backed socket
// workspace. CI prepares one through TMPDIR; create the same shape here so the
// focused observation tests do not depend on the runner's environment.
async function privateSocketTmpdir(t) {
  const cache = path.join(os.homedir(), '.cache');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(path.join(cache, 'cdx-'));
  await chmod(root, 0o700);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  });
}

test('an incompatible candidate is rejected before the credential source is accessed', async t => {
  await privateSocketTmpdir(t);
  const candidateHome = await mkdtemp(path.join(os.tmpdir(), 'v-'));
  t.after(() => rm(candidateHome, { recursive: true, force: true }));
  const home = path.join(candidateHome, 'owner');
  await mkdir(home, { mode: 0o700 });
  const source = path.join(candidateHome, 'candidate');
  for (const directory of ['bin', 'runtime/bin', 'libexec']) {
    await mkdir(path.join(source, directory), { recursive: true, mode: 0o700 });
  }
  // A syntactically valid architecture header is not an executable program.
  // The fake home has no credential, so reaching the credential reader would
  // return VIBE_CREDENTIAL_NOT_CONFIGURED instead of the platform failure.
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  elf.writeUInt16LE(3, 16); elf.writeUInt16LE(process.arch === 'x64' ? 62 : 183, 18);
  elf.writeUInt32LE(1, 20); elf.writeUInt16LE(64, 52);
  await writeFile(path.join(source, VIBE_RUNTIME_INTERPRETER), elf, { mode: 0o700 });
  await writeFile(path.join(source, VIBE_RUNTIME_ENTRY), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(path.join(source, 'libexec/vibe-bootstrap.py'), '# fixture\n');
  await writeFile(path.join(source, VIBE_INTERPRETER_MANIFEST), JSON.stringify({ schema: 1,
    entry: VIBE_RUNTIME_INTERPRETER, executable: VIBE_RUNTIME_INTERPRETER, helpers: [] }));
  const expected = await vibeTreeDigest(source);
  await writeFile(path.join(source, VIBE_RUNTIME_MANIFEST), JSON.stringify({ schema: 2,
    package: 'mistral-vibe', version: VIBE_PRIVATE_CLI_VERSION, entry: VIBE_RUNTIME_ENTRY,
    interpreter: VIBE_RUNTIME_INTERPRETER, closure: { algorithm: VIBE_TREE_DIGEST_ALGORITHM, sha256: expected } }));
  const candidate = vibeCandidateRoot(candidateHome, { digest: expected });
  await mkdir(path.dirname(candidate), { recursive: true, mode: 0o700 });
  await rename(source, candidate);
  await assert.rejects(observeVibeCandidate({ home, candidateHome, expected, credentialSource: 'vibe-home-env' }),
    /VIBE_PLATFORM_DEPENDENCY_UNAVAILABLE/u);
});

test('a private prepared candidate is observed separately from the owner credential home', async t => {
  await privateSocketTmpdir(t);
  const run = await mkdtemp(path.join(os.tmpdir(), 'v-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  const candidateHome = path.join(run, 'c'), home = path.join(run, 'o'), source = path.join(run, 's');
  await mkdir(candidateHome, { mode: 0o700 });
  await mkdir(home, { mode: 0o700 });
  for (const directory of ['bin', 'runtime/bin', 'libexec'])
    await mkdir(path.join(source, directory), { recursive: true, mode: 0o700 });
  await copyFile('/usr/bin/true', path.join(source, VIBE_RUNTIME_INTERPRETER));
  await writeFile(path.join(source, VIBE_RUNTIME_ENTRY), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(path.join(source, 'libexec/vibe-bootstrap.py'), '# fixture\n');
  await writeFile(path.join(source, VIBE_INTERPRETER_MANIFEST), JSON.stringify({ schema: 1,
    entry: VIBE_RUNTIME_INTERPRETER, executable: VIBE_RUNTIME_INTERPRETER, helpers: [] }));
  const expected = await vibeTreeDigest(source);
  await writeFile(path.join(source, VIBE_RUNTIME_MANIFEST), JSON.stringify({ schema: 2,
    package: 'mistral-vibe', version: VIBE_PRIVATE_CLI_VERSION, entry: VIBE_RUNTIME_ENTRY,
    interpreter: VIBE_RUNTIME_INTERPRETER, closure: { algorithm: VIBE_TREE_DIGEST_ALGORITHM, sha256: expected } }));
  const script = fileURLToPath(new URL('./prepare-vibe-candidate.mjs', import.meta.url));
  const args = [script, '--candidate-home', candidateHome, '--source', source, '--candidate-sha256', expected];
  const runPreparation = () => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 15_000,
    env: { TMPDIR: process.env.TMPDIR, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  const prepared = runPreparation();
  assert.equal(prepared.status, 0, prepared.stderr || prepared.error?.message);
  const row = JSON.parse(prepared.stdout);
  assert.equal(row.status, 'candidate-prepared');
  assert.equal(row.sha256, expected);
  assert.equal(row.productionPin, false);
  assert.equal(row.admitted, false);
  assert.equal((await verifyVibeCandidate({ home: candidateHome, expected })).sha256, expected);
  assert.equal(JSON.parse(runPreparation().stdout).status, 'candidate-retained');
  const badArgs = [...args.slice(0, -1), 'f'.repeat(64)];
  const mismatched = spawnSync(process.execPath, badArgs, { encoding: 'utf8', timeout: 15_000,
    env: { TMPDIR: process.env.TMPDIR, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  assert.notEqual(mismatched.status, 0);
  assert.match(mismatched.stderr, /VIBE_RETAINED_CLI_SOURCE_DIGEST_MISMATCH/u);
  await chmod(candidateHome, 0o755);
  const unsafeHome = runPreparation();
  assert.notEqual(unsafeHome.status, 0);
  assert.match(unsafeHome.stderr, /SOCKET_TMPDIR_PRIVATE_DIRECTORY_REQUIRED/u);
  await chmod(candidateHome, 0o700);

  // The real credential home is a separate, empty fixture. A decoy credential
  // under candidateHome must not be selected by the observation command.
  await mkdir(path.join(candidateHome, '.vibe'), { mode: 0o700 });
  await writeFile(path.join(candidateHome, '.vibe', '.env'), 'MISTRAL_API_KEY=synthetic-only\n', { mode: 0o600 });
  const oidc = process.env.VIBE_CLI_OIDC_ENABLED;
  delete process.env.VIBE_CLI_OIDC_ENABLED;
  try {
    await assert.rejects(observeVibeCandidate({ home, candidateHome, expected, credentialSource: 'vibe-home-env' }),
      /VIBE_CREDENTIAL_NOT_CONFIGURED/u);
  } finally {
    if (oidc === undefined) delete process.env.VIBE_CLI_OIDC_ENABLED;
    else process.env.VIBE_CLI_OIDC_ENABLED = oidc;
  }
});
