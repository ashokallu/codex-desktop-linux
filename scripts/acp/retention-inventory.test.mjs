import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as retention from './retention-inventory.mjs';

const {
  KNOWN_ROOTS, RECLAIMABLE_CLASSES, RETENTION_CLASSES, assertNoLiveReferences,
  classifyPath, measurePath, previewReclamation,
} = retention;
// The module exports the real bound once the bounded reader exists; before
// that repair the failure-first run falls back to a size no bound accepts.
const MAX_MOUNT_TABLE_BYTES = typeof retention.MAX_MOUNT_TABLE_BYTES === 'number'
  ? retention.MAX_MOUNT_TABLE_BYTES : 4 * 1024 * 1024;

test('the classes are fixed and only scratch and cache are reclaimable', () => {
  assert.deepEqual([...RETENTION_CLASSES], ['signed-record', 'unique-work', 'active-runtime',
    'retained-worktree', 'rollback-artifact', 'build-scratch', 'cache']);
  assert.deepEqual([...RECLAIMABLE_CLASSES], ['build-scratch', 'cache']);
  // A rollback artifact and a retained worktree are never candidates.
  assert.equal(RECLAIMABLE_CLASSES.includes('rollback-artifact'), false);
  assert.equal(RECLAIMABLE_CLASSES.includes('retained-worktree'), false);
});

test('known roots classify to their owner and reason', () => {
  const cases = [
    ['/home/u/codex-desktop/dist/deb-root', 'build-scratch'],
    ['/home/u/codex-desktop/dist/codex-desktop_1.0_amd64.deb', 'build-scratch'],
    ['/home/u/codex-desktop/codex-app.backup-2026-10-09', 'rollback-artifact'],
    ['/home/u/codex-desktop/codex-app', 'build-scratch'],
    ['/home/u/codex-desktop/linux-features/acp-task-ui/target', 'build-scratch'],
    ['/home/u/.cache/codex-desktop-dev', 'cache'],
    ['/home/u/.local/share/codex-desktop/acp-agents', 'active-runtime'],
    ['/home/u/codex-desktop/tmp/worktrees/vibe', 'retained-worktree'],
    ['/home/u/codex-desktop/docs/agents/evidence', 'signed-record'],
  ];
  for (const [target, expected] of cases) {
    const classified = classifyPath(target, { home: '/home/u', repoRoot: '/home/u/codex-desktop' });
    assert.equal(classified.class, expected, target);
    assert.ok(classified.reason.length > 0, target);
  }
});

test('a path outside every known root is unclassified, not guessed', () => {
  const classified = classifyPath('/home/u/somewhere/else', { home: '/home/u' });
  assert.equal(classified.class, 'unclassified');
  assert.match(classified.reason, /outside every owned root/);
  assert.equal(classifyPath('relative/path', { home: '/home/u' }).class, 'unclassified');
  // A suffix alone is not ownership: the same directory name under an
  // unowned parent is not build output.
  const foreign = classifyPath('/home/u/Documents/important/target', { home: '/home/u' });
  assert.equal(foreign.class, 'unclassified');
  const otherUser = classifyPath('/home/other/codex-desktop/dist/deb-root', { home: '/home/u' });
  assert.equal(otherUser.class, 'unclassified');
});

test('similar output names in another project or a nested checkout are not ours', () => {
  const home = '/home/u', repoRoot = '/home/u/work/codex-desktop-linux';
  for (const target of [
    '/home/u/work/another-project/target',
    '/home/u/work/another-project/dist/deb-root',
    '/home/u/work/codex-desktop-linux/nested-project/target',
  ]) {
    assert.equal(classifyPath(target, { home, repoRoot }).class, 'unclassified', target);
  }
  const actualRepo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  assert.equal(classifyPath(path.join(actualRepo, 'target')).class, 'build-scratch');
});

test('measurement walks a real directory and reports bytes and entries', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-'));
  try {
    await mkdir(path.join(root, 'nested'), { recursive: true });
    await writeFile(path.join(root, 'a.txt'), 'a'.repeat(100));
    await writeFile(path.join(root, 'nested', 'b.txt'), 'b'.repeat(250));
    const measured = await measurePath(root);
    assert.equal(measured.bytes, 350);
    assert.equal(measured.entries, 2);
    assert.equal(measured.missing, false);
    const missing = await measurePath(path.join(root, 'gone'));
    assert.equal(missing.missing, true);
    assert.equal(missing.bytes, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a preview refuses everything it cannot attribute and deletes nothing', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-'));
  try {
    const repo = path.join(root, 'codex-desktop');
    await mkdir(path.join(repo, 'codex-app'), { recursive: true });
    await writeFile(path.join(repo, 'codex-app', 'out.bin'), 'x'.repeat(64));
    await mkdir(path.join(repo, 'codex-app.backup-1'), { recursive: true });
    await writeFile(path.join(repo, 'codex-app.backup-1', 'keep.bin'), 'y'.repeat(32));
    const preview = await previewReclamation({
      home: root, repoRoot: repo,
      targets: [path.join(repo, 'codex-app'), path.join(repo, 'codex-app.backup-1'),
        path.join(repo, 'unknown-dir')],
    });
    assert.equal(preview.deletes, false);
    assert.equal(preview.requiresOwnerProcedure, 'docs/disk-reclamation.md');
    assert.deepEqual(preview.candidates.map((entry) => entry.class), ['build-scratch']);
    const refusals = preview.refused.map((entry) => entry.refusal).sort();
    assert.deepEqual(refusals, ['rollback-artifact', 'unclassified']);
    // The rollback artifact is refused even though it is smaller and looks
    // exactly like the scratch directory.
    assert.equal(preview.refused.find((entry) => entry.refusal === 'rollback-artifact').bytes, 32);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the policy budget refuses a candidate that would exceed it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-'));
  try {
    const repo = path.join(root, 'codex-desktop');
    await mkdir(path.join(repo, 'codex-app'), { recursive: true });
    await writeFile(path.join(repo, 'codex-app', 'out.bin'), 'x'.repeat(1024));
    const preview = await previewReclamation({ home: root, repoRoot: repo, targets: [path.join(repo, 'codex-app')],
      policy: { maxBytes: 100 } });
    assert.equal(preview.candidates.length, 0);
    assert.equal(preview.refused[0].refusal, 'over-policy-budget');
    assert.equal(preview.candidateBytes, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a live reference blocks a candidate even when its class is reclaimable', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-'));
  try {
    const repo = path.join(root, 'codex-desktop');
    await mkdir(path.join(repo, 'codex-app'), { recursive: true });
    await writeFile(path.join(repo, 'codex-app', 'out.bin'), 'x'.repeat(16));
    const preview = await previewReclamation({
      home: root, repoRoot: repo,
      targets: [path.join(repo, 'codex-app')],
      liveAudit: async (paths) => ({ ok: false, reason: 'live-reference',
        references: [{ pid: 4242, fd: 'cwd', path: paths[0], target: paths[0] }] }),
    });
    assert.equal(preview.candidates.length, 0);
    assert.equal(preview.refused[0].refusal, 'live-reference');
    assert.equal(preview.candidateBytes, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the live audit reads this host and finds the test process working directory', async () => {
  const audit = await assertNoLiveReferences({ targets: [process.cwd()] });
  assert.equal(audit.ok, false);
  assert.ok(audit.checked > 0);
  assert.ok(audit.references.some((reference) => reference.fd === 'cwd' && reference.pid === process.pid));
});

test('the live audit never reports a clean result it could not prove', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-'));
  try {
    const audit = await assertNoLiveReferences({ targets: [root] });
    if (audit.ok) {
      assert.deepEqual(audit.references, []);
    } else {
      // A host where some descriptor directories are unreadable cannot prove
      // absence; that is reported rather than rounded to a clean audit.
      assert.equal(audit.reason, 'observation-incomplete');
      assert.ok(audit.unreadable > 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an audit that cannot prove absence refuses every candidate', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-'));
  try {
    const repo = path.join(root, 'codex-desktop');
    await mkdir(path.join(repo, 'codex-app'), { recursive: true });
    await writeFile(path.join(repo, 'codex-app', 'out.bin'), 'x'.repeat(16));
    const preview = await previewReclamation({
      home: root, repoRoot: repo, targets: [path.join(repo, 'codex-app')],
      liveAudit: async () => ({ ok: false, reason: 'observation-incomplete', references: [], unreadable: 3 }),
    });
    assert.equal(preview.candidates.length, 0);
    assert.equal(preview.refused[0].refusal, 'audit-unproven');
    assert.equal(preview.candidateBytes, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an unavailable process table fails closed rather than proving absence', async () => {
  const audit = await assertNoLiveReferences({ targets: ['/tmp'], procRoot: '/proc-does-not-exist' });
  assert.equal(audit.ok, false);
  assert.equal(audit.reason, 'proc-unavailable');
});

test('the live audit preserves spaces in mapped paths and bounds map input', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-maps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = path.join(root, 'proc');
  await mkdir(path.join(proc, '123', 'fd'), { recursive: true });
  await symlink('/', path.join(proc, '123', 'cwd'));
  await symlink('/bin/echo', path.join(proc, '123', 'exe'));
  await writeFile(path.join(proc, 'mounts'), 'proc /proc proc rw 0 0\n');
  const candidate = path.join(root, 'candidate with spaces');
  await writeFile(path.join(proc, '123', 'maps'), `1000-2000 r--p 00000000 00:00 1 ${candidate}/mapped file.so\n`);
  const audit = await assertNoLiveReferences({ targets: [candidate], procRoot: proc });
  assert.equal(audit.ok, false);
  assert.equal(audit.reason, 'live-reference');
  assert.ok(audit.references.some((entry) => entry.fd === 'map' && entry.path === `${candidate}/mapped file.so`));
  await writeFile(path.join(proc, '123', 'maps'), 'x'.repeat(8 * 1024 * 1024 + 1));
  const oversized = await assertNoLiveReferences({ targets: [candidate], procRoot: proc });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.reason, 'observation-incomplete');
});

test('every known root has an owner and a reason a maintainer can read', () => {
  for (const root of KNOWN_ROOTS) {
    assert.ok(RETENTION_CLASSES.includes(root.class));
    assert.ok(typeof root.owner === 'string' && root.owner.length > 0);
    assert.ok(typeof root.reason === 'string' && root.reason.length > 10);
  }
});

// --- Mount-table audit (P10). Synthetic /proc fixtures only: nothing is
// mounted here and no real user retention data is read or touched. ---

async function makeSyntheticProc(root, mounts) {
  const proc = path.join(root, 'proc');
  await mkdir(path.join(proc, '123', 'fd'), { recursive: true });
  await symlink('/', path.join(proc, '123', 'cwd'));
  await symlink('/bin/echo', path.join(proc, '123', 'exe'));
  await writeFile(path.join(proc, '123', 'maps'), '');
  if (mounts !== null) await writeFile(path.join(proc, 'mounts'), mounts);
  return proc;
}

test('an exact mount point is a live mount reference', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = await makeSyntheticProc(root, 'tmpfs /mnt/cand tmpfs rw 0 0\n');
  const audit = await assertNoLiveReferences({ targets: ['/mnt/cand'], procRoot: proc });
  assert.equal(audit.ok, false);
  assert.equal(audit.reason, 'live-reference');
  assert.deepEqual(audit.references.find((entry) => entry.fd === 'mount'),
    { pid: null, fd: 'mount', path: '/mnt/cand', target: '/mnt/cand' });
});

test('a mount nested beneath a candidate is a live reference', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = await makeSyntheticProc(root, 'tmpfs /mnt/cand/sub tmpfs rw 0 0\n');
  const audit = await assertNoLiveReferences({ targets: ['/mnt/cand'], procRoot: proc });
  assert.equal(audit.ok, false);
  assert.equal(audit.reason, 'live-reference');
  assert.deepEqual(audit.references.find((entry) => entry.fd === 'mount'),
    { pid: null, fd: 'mount', path: '/mnt/cand/sub', target: '/mnt/cand' });
});

test('a mount whose kernel-escaped path contains a space matches the decoded candidate', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const candidate = '/mnt/cand with space';
  // \040 is the kernel's octal escape for a literal space in a mounts field.
  const proc = await makeSyntheticProc(root, 'tmpfs /mnt/cand\\040with\\040space tmpfs rw 0 0\n');
  const audit = await assertNoLiveReferences({ targets: [candidate], procRoot: proc });
  assert.equal(audit.ok, false);
  assert.equal(audit.reason, 'live-reference');
  assert.deepEqual(audit.references.find((entry) => entry.fd === 'mount'),
    { pid: null, fd: 'mount', path: candidate, target: candidate });
});

test('overlapping candidates are each reported as separately affected', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = await makeSyntheticProc(root,
    'tmpfs /mnt/a/b/c tmpfs rw 0 0\n' + 'tmpfs /mnt/other tmpfs rw 0 0\n');
  const audit = await assertNoLiveReferences({ targets: ['/mnt/a', '/mnt/a/b'], procRoot: proc });
  assert.equal(audit.ok, false);
  const mounts = audit.references.filter((entry) => entry.fd === 'mount');
  assert.equal(mounts.length, 2);
  assert.deepEqual(mounts.map((entry) => entry.target).sort(), ['/mnt/a', '/mnt/a/b']);
  assert.ok(mounts.every((entry) => entry.path === '/mnt/a/b/c'));
});

test('live references cover every overlapping and independently mapped candidate', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-reference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = await makeSyntheticProc(root, 'proc /proc proc rw 0 0\n');
  await symlink('/mnt/a/b/open-file', path.join(proc, '123', 'fd', '5'));
  await writeFile(path.join(proc, '123', 'maps'),
    '1000-2000 r--p 00000000 00:00 1 /mnt/a/b/first.so\n' +
    '2000-3000 r--p 00000000 00:00 2 /mnt/other/second.so\n');
  const audit = await assertNoLiveReferences({ targets: ['/mnt/a', '/mnt/a/b', '/mnt/other'], procRoot: proc });
  assert.equal(audit.ok, false);
  for (const target of ['/mnt/a', '/mnt/a/b']) {
    assert.ok(audit.references.some(entry => entry.fd === '5' && entry.target === target), target);
    assert.ok(audit.references.some(entry => entry.fd === 'map' && entry.target === target), target);
  }
  assert.ok(audit.references.some(entry => entry.fd === 'map' && entry.target === '/mnt/other'));
});

test('ambiguous proc path encodings hold every possible matching target', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-path-ambiguity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = await makeSyntheticProc(root, 'proc /proc proc rw 0 0\n');
  const newline = '/mnt/name\npart';
  const literal = '/mnt/name\\012part';
  const suffix = '/mnt/name (deleted)';
  await symlink(suffix, path.join(proc, '123', 'fd', '5'));
  await writeFile(path.join(proc, '123', 'maps'),
    '1000-2000 r--p 00000000 00:00 1 /mnt/name\\012part/file.so\n' +
    `2000-3000 r--p 00000000 00:00 2 ${suffix}\n`);
  const audit = await assertNoLiveReferences({ targets: [newline, literal, suffix], procRoot: proc });
  assert.equal(audit.ok, false);
  for (const target of [newline, literal, suffix])
    assert.ok(audit.references.some(entry => entry.fd === 'map' && entry.target === target), target);
  assert.ok(audit.references.some(entry => entry.fd === '5' && entry.target === suffix));
});

test('a truncated, malformed or non-UTF-8 process map holds the audit', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-map-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = await makeSyntheticProc(root, 'proc /proc proc rw 0 0\n');
  for (const maps of [
    '1000-2000 r--p 00000000 00:00 1 /mnt/candidate/file',
    'not a process map\n',
    Buffer.from([0xff, 0x0a]),
  ]) {
    await writeFile(path.join(proc, '123', 'maps'), maps);
    const audit = await assertNoLiveReferences({ targets: ['/mnt/candidate'], procRoot: proc });
    assert.equal(audit.ok, false);
    assert.equal(audit.reason, 'observation-incomplete');
  }
});

test('a complete real process map remains readable by the audit', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-real-map-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = await makeSyntheticProc(root, 'proc /proc proc rw 0 0\n');
  await writeFile(path.join(proc, '123', 'maps'), await readFile('/proc/self/maps'));
  const audit = await assertNoLiveReferences({ targets: ['/never-created-retention-target'], procRoot: proc });
  assert.equal(audit.ok, true);
  assert.equal(audit.unreadable, 0);
});

test('a similarly prefixed sibling is not blocked: path components are the boundary', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = await makeSyntheticProc(root, 'tmpfs /mnt/abc tmpfs rw 0 0\n');
  const audit = await assertNoLiveReferences({ targets: ['/mnt/ab'], procRoot: proc });
  assert.equal(audit.ok, true);
  assert.equal(audit.reason, null);
  assert.deepEqual(audit.references, []);
});

test('a valid mount table with no matching mount is a proven clear case', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = await makeSyntheticProc(root, 'proc /proc proc rw 0 0\ntmpfs /tmp tmpfs rw 0 0\n');
  const audit = await assertNoLiveReferences({ targets: ['/mnt/free'], procRoot: proc });
  assert.equal(audit.ok, true);
  assert.equal(audit.reason, null);
  assert.deepEqual(audit.references, []);
});

test('malformed mount data holds instead of claiming absence', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cases = [
    'garbage\n',
    'tmpfs  tmpfs rw 0 0\n',
    'tmpfs /mnt/unrelated\n',
    'tmpfs relative tmpfs rw 0 0\n',
    'tmpfs /mnt/ba\\999d tmpfs rw 0 0\n',
    'tmpfs /mnt/ba\\777d tmpfs rw 0 0\n',
    'tmpfs /mnt/ba\\000d tmpfs rw 0 0\n',
    'tmpfs /mnt/unrelated tmpfs rw not-a-number 0\n',
  ];
  for (const [index, mounts] of cases.entries()) {
    const proc = await makeSyntheticProc(path.join(root, String(index)), mounts);
    const audit = await assertNoLiveReferences({ targets: ['/mnt/free'], procRoot: proc });
    assert.equal(audit.ok, false, JSON.stringify(mounts));
    assert.equal(audit.reason, 'mount-table-malformed', JSON.stringify(mounts));
  }
});

test('mount data with invalid UTF-8 holds instead of claiming absence', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mounts = Buffer.concat([Buffer.from('tmpfs /mnt/'), Buffer.from([0xff]),
    Buffer.from(' tmpfs rw 0 0\n')]);
  const proc = await makeSyntheticProc(root, mounts);
  const audit = await assertNoLiveReferences({ targets: ['/mnt/free'], procRoot: proc });
  assert.equal(audit.ok, false);
  assert.equal(audit.reason, 'mount-table-malformed');
});

test('truncated mount data holds instead of claiming absence', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cases = ['tmpfs /mnt/cand tmpfs rw 0 0', ''];
  for (const [index, mounts] of cases.entries()) {
    const proc = await makeSyntheticProc(path.join(root, String(index)), mounts);
    const audit = await assertNoLiveReferences({ targets: ['/mnt/free'], procRoot: proc });
    assert.equal(audit.ok, false, JSON.stringify(mounts));
    assert.equal(audit.reason, 'mount-table-truncated', JSON.stringify(mounts));
  }
});

test('unreadable mount data holds instead of claiming absence', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proc = await makeSyntheticProc(root, null);
  const audit = await assertNoLiveReferences({ targets: ['/mnt/free'], procRoot: proc });
  assert.equal(audit.ok, false);
  assert.equal(audit.reason, 'mount-table-unreadable');
});

test('over-limit mount data holds instead of being silently truncated', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const line = 'tmpfs /mnt/x tmpfs rw 0 0\n';
  const mounts = line.repeat(Math.ceil((MAX_MOUNT_TABLE_BYTES + 1) / line.length));
  const proc = await makeSyntheticProc(root, mounts);
  const audit = await assertNoLiveReferences({ targets: ['/mnt/free'], procRoot: proc });
  assert.equal(audit.ok, false);
  assert.equal(audit.reason, 'mount-table-over-limit');
});

test('a preview refuses a mounted candidate as mount-point and deletes nothing', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'retention-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'codex-desktop');
  await mkdir(path.join(repo, 'codex-app'), { recursive: true });
  await writeFile(path.join(repo, 'codex-app', 'out.bin'), 'x'.repeat(16));
  const proc = await makeSyntheticProc(root, `tmpfs ${path.join(repo, 'codex-app')} tmpfs rw 0 0\n`);
  const preview = await previewReclamation({
    home: root, repoRoot: repo,
    targets: [path.join(repo, 'codex-app')],
    liveAudit: (paths) => assertNoLiveReferences({ targets: paths, procRoot: proc }),
  });
  assert.equal(preview.deletes, false);
  assert.equal(preview.candidates.length, 0);
  assert.equal(preview.refused[0].refusal, 'mount-point');
  assert.equal(preview.candidateBytes, 0);
});
