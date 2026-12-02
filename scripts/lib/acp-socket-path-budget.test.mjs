import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSocketPathBudget, checkSocketWorkspace, createSocketWorkspace } from
  '../../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';

test('missing and non-string workspace paths fail with the actionable canonical-path error', () => {
  for (const value of [undefined, null, '', 1]) {
    for (const check of [checkSocketPathBudget, checkSocketWorkspace, createSocketWorkspace]) {
      assert.throws(() => check(value), /SOCKET_TMPDIR_CANONICAL_PATH_REQUIRED/);
    }
  }
});

test('shared temporary trees are refused before a workspace is created', () => {
  for (const dir of ['/tmp/not-created', '/var/tmp/not-created', '/dev/shm/not-created']) {
    assert.throws(() => checkSocketWorkspace(dir), /SOCKET_TMPDIR_DISK_REQUIRED/);
    assert.throws(() => createSocketWorkspace(dir), /SOCKET_TMPDIR_DISK_REQUIRED/);
  }
});
