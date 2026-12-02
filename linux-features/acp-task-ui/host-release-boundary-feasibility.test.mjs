// Provider-free P02a experiments. These tests characterize candidates; they
// do not provide a production fence or authorize checkout handoff.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

import { captureRetainedWorktreeStateDigest, createReviewWindowTracker,
  inspectMainCheckoutReviewSnapshot } from './host-checkout-reuse.mjs';
import { inventoryCheckout } from './host-output-inventory.mjs';

const PYTHON = '/usr/bin/python3';
const original = 'original\n';
const actorProgram = String.raw`
import mmap, os, sys
with open(sys.argv[1], 'r+b', buffering=0) as file:
    mapping = mmap.mmap(file.fileno(), 0)
    print('ready', flush=True)
    for command in sys.stdin:
        command = command.strip()
        if command == 'fd':
            file.seek(0)
            file.write(b'fd-change')
            os.fsync(file.fileno())
        elif command == 'mmap':
            mapping[:] = b'mm-change'
            mapping.flush()
        else:
            raise RuntimeError('unexpected fixture command')
        print('done', flush=True)
    mapping.close()
`;
const lockProgram = String.raw`
import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
print('locked', flush=True)
sys.stdin.read()
os.close(fd)
`;
const tryLockProgram = String.raw`
import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_RDWR)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(73)
`;

function git(root, args, overrides = {}) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_COUNT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS']) delete env[key];
  Object.assign(env, overrides);
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env }).trim();
}

async function fixture(t) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'release-boundary-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, 'checkout');
  await mkdir(path.join(root, 'dir'), { recursive: true });
  await writeFile(path.join(root, '.gitignore'), 'ignored.dat\n');
  await writeFile(path.join(root, 'dir/tracked.txt'), original);
  await writeFile(path.join(root, 'ignored.dat'), 'ignored-before\n');
  git(root, ['init', '-q']);
  git(root, ['add', '.gitignore', 'dir/tracked.txt']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']);
  const info = await stat(root, { bigint: true });
  const worktree = { baseHead: git(root, ['rev-parse', 'HEAD']), rootIdentity: `${info.dev}:${info.ino}` };
  return { scratch, root, worktree, target: path.join(root, 'dir/tracked.txt'),
    digest: () => captureRetainedWorktreeStateDigest(root, worktree, inventoryCheckout) };
}

async function startProcess(t, program, arg, expected) {
  const child = spawn(PYTHON, ['-c', program, arg], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString().slice(0, 1024); });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function line() {
    let timer;
    try {
      const result = await Promise.race([lines.next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('fixture process response timed out')), 5000);
      })]);
      assert.equal(result.done, false, `fixture process ended early: ${stderr}`);
      return result.value;
    } finally { clearTimeout(timer); }
  }
  t.after(async () => {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  assert.equal(await line(), expected);
  return { child, exited, line, async send(command) { child.stdin.write(`${command}\n`); assert.equal(await line(), 'done'); } };
}

test('a held advisory lock does not fence pre-opened writable descriptors or mappings', async t => {
  const fx = await fixture(t);
  const directory = await open(fx.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  t.after(() => directory.close());
  const bound = await directory.stat({ bigint: true });
  const actor = await startProcess(t, actorProgram, fx.target, 'ready');
  const lockPath = path.join(fx.scratch, 'authority.lock');
  await startProcess(t, lockProgram, lockPath, 'locked');
  const contender = spawnSync(PYTHON, ['-c', tryLockProgram, lockPath], { timeout: 5000 });
  assert.equal(contender.status, 73, contender.stderr?.toString());
  assert.equal(`${bound.dev}:${bound.ino}`, fx.worktree.rootIdentity);

  const observed = await fx.digest();
  assert.equal(await fx.digest(), observed, 'the undisturbed checkout is the positive observation control');
  await actor.send('fd');
  // This is a synthetic transaction barrier, not a production ledger commit.
  await writeFile(path.join(fx.scratch, 'transaction.json'), JSON.stringify({ observed }), { flag: 'wx' });
  assert.notEqual(await fx.digest(), observed, 'a pre-opened writable FD changed the post-scan checkout');
  await writeFile(fx.target, original);
  assert.equal(await fx.digest(), observed);
  await actor.send('mmap');
  assert.notEqual(await fx.digest(), observed, 'a pre-existing writable mapping changed the checkout');
});

test('equal retained-state endpoints do not exclude alias, rename or ignored-file changes', async t => {
  const fx = await fixture(t);
  const lockPath = path.join(fx.scratch, 'authority.lock');
  await startProcess(t, lockProgram, lockPath, 'locked');
  const before = await fx.digest();
  const alias = path.join(fx.scratch, 'tracked-alias');
  await link(fx.target, alias);
  await writeFile(alias, 'fd-change');
  assert.notEqual(await fx.digest(), before);
  await writeFile(alias, original);
  assert.equal(await fx.digest(), before);
  await rename(fx.target, `${fx.target}.renamed`);
  await rename(`${fx.target}.renamed`, fx.target);
  assert.equal(await fx.digest(), before);
  await rename(path.join(fx.root, 'dir'), path.join(fx.root, 'renamed'));
  await rename(path.join(fx.root, 'renamed'), path.join(fx.root, 'dir'));
  assert.equal(await fx.digest(), before);
  const ignored = path.join(fx.root, 'ignored.dat');
  const ignoredBefore = await readFile(ignored);
  await writeFile(ignored, 'ignored-after\n');
  assert.notEqual(await fx.digest(), before);
  await writeFile(ignored, ignoredBefore);
  assert.equal(await fx.digest(), before);
});

test('an ignored edit is invisible to review endpoints and the real tracker remains unverifiable', async t => {
  const fx = await fixture(t);
  const tracker = createReviewWindowTracker({ rootDir: path.join(fx.scratch, 'host-state') });
  const first = await inspectMainCheckoutReviewSnapshot(fx.root);
  const phases = [];
  await tracker.captureReviewWindow('fixture-child', { targetMode: 'read-only', projectRoot: fx.root }, fx.root,
    phase => { phases.push(phase); throw Error('diagnostics unavailable'); });
  assert.deepEqual(phases, ['review-snapshot-begin', 'review-identity-begin', 'review-persist-begin']);
  await writeFile(path.join(fx.root, 'ignored.dat'), 'ignored-after\n');
  assert.deepEqual(await inspectMainCheckoutReviewSnapshot(fx.root), first);
  const result = await tracker.verifyReviewWindow({ childId: 'fixture-child', targetMode: 'read-only' });
  assert.equal(result.status, 'unverifiable');
  assert.equal(result.stable, false);
  assert.equal(result.reason, 'continuous-review-monitor-unavailable');
});

test('failed checkout capture records the attempted phases without changing its verdict', async t => {
  const fx = await fixture(t);
  const tracker = createReviewWindowTracker({ rootDir: path.join(fx.scratch, 'host-state') });
  const phases = [];
  const result = await tracker.captureReviewWindow('failed-child',
    { targetMode: 'read-only', projectRoot: path.join(fx.scratch, 'missing') }, null,
    phase => phases.push(phase));
  assert.deepEqual(phases, ['review-snapshot-begin', 'review-persist-begin']);
  assert.equal(result.status, 'unverifiable');
  assert.equal(result.reason, 'review-checkout-unverifiable');
});

test('review snapshot ignores an agent-selected git executable', async t => {
  const fx = await fixture(t);
  const expected = await inspectMainCheckoutReviewSnapshot(fx.root);
  const bin = path.join(fx.scratch, 'bin');
  const marker = path.join(fx.scratch, 'fake-git-ran');
  await mkdir(bin);
  await writeFile(path.join(bin, 'git'), '#!/bin/sh\n: > "$ACP_FIXTURE_GIT_MARKER"\nexit 87\n');
  await chmod(path.join(bin, 'git'), 0o755);
  const previousPath = process.env.PATH;
  const previousMarker = process.env.ACP_FIXTURE_GIT_MARKER;
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  process.env.ACP_FIXTURE_GIT_MARKER = marker;
  try {
    assert.deepEqual(await inspectMainCheckoutReviewSnapshot(fx.root), expected);
    await assert.rejects(stat(marker), { code: 'ENOENT' });
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousMarker === undefined) delete process.env.ACP_FIXTURE_GIT_MARKER;
    else process.env.ACP_FIXTURE_GIT_MARKER = previousMarker;
  }
});

test('review snapshot ignores an agent-selected git index', async t => {
  const fx = await fixture(t);
  const expected = await inspectMainCheckoutReviewSnapshot(fx.root);
  const alternateIndex = path.join(fx.scratch, 'alternate-index');
  git(fx.root, ['read-tree', '--empty'], { GIT_INDEX_FILE: alternateIndex });
  const previousIndex = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = alternateIndex;
  try {
    assert.deepEqual(await inspectMainCheckoutReviewSnapshot(fx.root), expected);
  } finally {
    if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = previousIndex;
  }
});

test('review snapshot preserves binary content and rejects undecodable names', async t => {
  const fx = await fixture(t);
  const untracked = path.join(fx.root, 'binary.dat');
  await writeFile(untracked, Buffer.from([0, 0xff, 0xfe, 1]));
  const before = await inspectMainCheckoutReviewSnapshot(fx.root);
  await writeFile(untracked, Buffer.from([0, 0xff, 0xfe, 2]));
  const after = await inspectMainCheckoutReviewSnapshot(fx.root);
  assert.notEqual(before.contentSha256, after.contentSha256);
  const undecodable = Buffer.concat([Buffer.from(`${fx.root}/`), Buffer.from([0xff, 0xfe])]);
  await writeFile(undecodable, 'fixture');
  await assert.rejects(inspectMainCheckoutReviewSnapshot(fx.root), /non-UTF8 untracked name/);
});

test('review snapshot fails closed on executable repository configuration', async t => {
  const fx = await fixture(t);
  git(fx.root, ['config', '--local', 'include.path', '/dev/null']);
  await assert.rejects(inspectMainCheckoutReviewSnapshot(fx.root), { code: 'UNSAFE_GIT_CONFIG' });
});

test('review snapshot checks configuration of a parent checkout', async t => {
  const fx = await fixture(t);
  await inspectMainCheckoutReviewSnapshot(path.join(fx.root, 'dir'));
  git(fx.root, ['config', '--local', 'include.path', '/dev/null']);
  await assert.rejects(inspectMainCheckoutReviewSnapshot(path.join(fx.root, 'dir')), { code: 'UNSAFE_GIT_CONFIG' });
});

test('an open target identity detects replacement but does not prevent it', async t => {
  const fx = await fixture(t);
  const directory = await open(fx.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  t.after(() => directory.close());
  const before = await directory.stat({ bigint: true });
  await rename(fx.root, path.join(fx.scratch, 'old-checkout'));
  await mkdir(fx.root);
  const stillOpen = await directory.stat({ bigint: true });
  const replacement = await stat(fx.root, { bigint: true });
  assert.equal(`${stillOpen.dev}:${stillOpen.ino}`, `${before.dev}:${before.ino}`);
  assert.notEqual(`${replacement.dev}:${replacement.ino}`, `${before.dev}:${before.ino}`);
});

test('lock-owner death releases the lock while a previously mapped writer survives', async t => {
  const fx = await fixture(t);
  const actor = await startProcess(t, actorProgram, fx.target, 'ready');
  const lockPath = path.join(fx.scratch, 'authority.lock');
  const owner = await startProcess(t, lockProgram, lockPath, 'locked');
  const before = await fx.digest();
  owner.child.kill('SIGKILL');
  assert.equal((await owner.exited).signal, 'SIGKILL');
  const contender = spawnSync(PYTHON, ['-c', tryLockProgram, lockPath], { timeout: 5000 });
  assert.equal(contender.status, 0, contender.stderr?.toString());
  await actor.send('mmap');
  assert.notEqual(await fx.digest(), before);
});
