// The effective mount table of a bubblewrap sandbox over its workspace.
//
// The argument list is not the table. A later mount at a destination hides
// what was under it, a --remount-ro seals the mount at its destination, and
// an entry the sandbox created cannot be reproduced by a bind. These tests
// pin the table the browser's development server mirrors, because a table
// that forgets a read-only overlay leaves the server able to write where the
// session cannot.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bwrapMountTable, parseBwrapArgv } from './bubblewrap-argv.mjs';

function table(args, root = '/workspace') {
  return bwrapMountTable(parseBwrapArgv([...args, '--', '/bin/true']).options, { root });
}

test('the table is the session mounts, in the order the session applies them', () => {
  const parsed = table([
    '--bind', '/work', '/workspace',
    '--ro-bind', '/work/.git', '/workspace/.git',
    '--bind', '/work/app', '/workspace/app',
    '--ro-bind', '/usr', '/usr',
  ]);
  assert.equal(parsed.base.source, '/work');
  assert.equal(parsed.base.mode, 'rw');
  assert.deepEqual(parsed.overlays.map((entry) => [entry.relative, entry.source, entry.mode]), [
    ['.git', '/work/.git', 'ro'],
    ['app', '/work/app', 'rw'],
  ]);
});

test('a later mount at a destination replaces the earlier one', () => {
  const parsed = table([
    '--bind', '/work', '/workspace',
    '--ro-bind', '/work/app', '/workspace/app',
    '--bind', '/work/other', '/workspace/app',
  ]);
  assert.deepEqual(parsed.overlays.map((entry) => [entry.relative, entry.source, entry.mode]), [
    ['app', '/work/other', 'rw'],
  ]);
  // A mount at an ancestor hides the mounts under it.
  const hidden = table([
    '--bind', '/work', '/workspace',
    '--ro-bind', '/work/app', '/workspace/app',
    '--ro-bind', '/work', '/workspace',
  ]);
  assert.deepEqual(hidden.overlays, []);
  assert.equal(hidden.base.source, '/work');
  assert.equal(hidden.base.mode, 'ro');
});

test('a --remount-ro seals the mount at its destination', () => {
  const sealed = table([
    '--bind', '/work', '/workspace',
    '--bind', '/work/app', '/workspace/app',
    '--remount-ro', '/workspace/app',
  ]);
  assert.deepEqual(sealed.overlays.map((entry) => [entry.relative, entry.mode]), [['app', 'ro']]);
  assert.equal(sealed.base.mode, 'rw');
  // Sealing the root leaves the mounts below it alone, which is what
  // bubblewrap does: "--remount-ro /" seals the root mount only.
  const rootSealed = table([
    '--bind', '/work', '/workspace',
    '--remount-ro', '/',
  ]);
  assert.equal(rootSealed.base.mode, 'rw');
  assert.deepEqual(rootSealed.overlays, []);
  // Sealing the workspace itself seals the workspace mount.
  const workspaceSealed = table([
    '--bind', '/work', '/workspace',
    '--remount-ro', '/workspace',
  ]);
  assert.equal(workspaceSealed.base.mode, 'ro');
  // A seal that precedes the bind it seals still seals it (failing closed).
  const preSealed = table([
    '--remount-ro', '/workspace/sub',
    '--bind', '/work', '/workspace',
    '--bind', '/work/sub', '/workspace/sub',
  ]);
  assert.equal(preSealed.overlays[0].mode, 'ro');
});

test('a mount the table cannot reproduce is refused rather than dropped', () => {
  for (const args of [
    ['--bind', '/work', '/workspace', '--dev-bind', '/dev/null', '/workspace/dev'],
    ['--bind', '/work', '/workspace', '--bind-fd', '3', '/workspace/fd'],
    ['--bind', '/work', '/workspace', '--ro-bind-data', '3', '/workspace/data'],
    ['--bind', '/work', '/workspace', '--bind-data', '3', '/workspace/data'],
  ]) {
    assert.throws(() => table(args), /ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE/, JSON.stringify(args));
  }
});

test('an entry the sandbox created inside the workspace is refused', () => {
  for (const args of [
    ['--bind', '/work', '/workspace', '--dir', '/workspace/sub'],
    ['--bind', '/work', '/workspace', '--symlink', '/outside/target', '/workspace/link'],
    ['--bind', '/work', '/workspace', '--file', '3', '/workspace/file'],
    ['--bind', '/work', '/workspace', '--tmpfs', '/workspace/tmp'],
  ]) {
    assert.throws(() => table(args), /ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE/, JSON.stringify(args));
  }
  // A symlink or file created outside the workspace is not refused.
  const outsideCreated = table([
    '--bind', '/work', '/workspace',
    '--symlink', '/workspace/link', '/tmp/link',
    '--file', '3', '/tmp/file',
  ]);
  assert.equal(outsideCreated.base.source, '/work');
  assert.deepEqual(outsideCreated.overlays, []);
  // Double-slash destination normalization.
  const normalized = table([
    '--bind', '/work', '//workspace',
    '--ro-bind', '/work/sub', '//workspace/sub',
  ]);
  assert.equal(normalized.base.source, '/work');
  assert.deepEqual(normalized.overlays.map((entry) => entry.relative), ['sub']);
  // An entry the session hides under a later mount is not part of the table.
  const hidden = table([
    '--bind', '/work', '/workspace',
    '--dir', '/workspace/sub',
    '--ro-bind', '/work/other', '/workspace/sub',
  ]);
  assert.deepEqual(hidden.overlays.map((entry) => entry.relative), ['sub']);
  // The same entry before the workspace mount is hidden by it.
  const before = table([
    '--dir', '/workspace',
    '--bind', '/work', '/workspace',
  ]);
  assert.equal(before.base.source, '/work');
  assert.deepEqual(before.overlays, []);
});

test('a mount the session asked for optionally is kept, and marked', () => {
  const parsed = table([
    '--bind', '/work', '/workspace',
    '--ro-bind-try', '/work/optional', '/workspace/optional',
  ]);
  assert.deepEqual(parsed.overlays.map((entry) => [entry.relative, entry.optional]), [['optional', true]]);
});

test('a table with no workspace mount has no base', () => {
  const parsed = table(['--ro-bind', '/usr', '/usr']);
  assert.equal(parsed.base, null);
  assert.deepEqual(parsed.overlays, []);
});
