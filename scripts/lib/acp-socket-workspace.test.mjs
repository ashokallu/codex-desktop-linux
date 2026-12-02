import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import {
  SOCKET_SUFFIXES, checkSocketPathBudget, checkSocketWorkspace,
  checkBackendSocketPathBudget, checkBackendSocketWorkspace, createSocketWorkspace,
} from '../../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';

// Bootstrap a short disk-backed fixture root even when the caller's TMPDIR is descriptive.
const testRoot = process.env.ACP_ADMISSION_TEST_ROOT;
const cacheRoot = testRoot || path.join(os.homedir(), '.cache/codex-desktop-dev');
const backendRoot = testRoot || path.join(os.homedir(), '.cache');
fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });

test('rejects descriptive and multi-byte TMPDIRs before runtime work', () => {
  assert.throws(() => checkSocketPathBudget('/cache/provider-activation-evidence/work/verification/tmp'), /TOO_LONG/);
  assert.throws(() => checkSocketPathBudget('/' + 'é'.repeat(25)), /TOO_LONG/);
  assert.throws(() => checkSocketPathBudget('relative'), /CANONICAL/);
  assert.throws(() => checkSocketPathBudget('/cache/../tmp'), /CANONICAL/);
  assert.equal(checkSocketPathBudget('/' + 'a'.repeat(49)).tmpdirBytes, 50);
  assert.throws(() => checkSocketPathBudget('/' + 'a'.repeat(50)), /TOO_LONG/);
});

test('backend workspace budget includes the controller-owned nested directory', t => {
  assert.equal(checkBackendSocketPathBudget('/' + 'a'.repeat(33)).backendTmpdirBytes, 47);
  assert.equal(checkBackendSocketPathBudget('/' + 'a'.repeat(33)).backendLongestSocketPathBytes, 100);
  assert.throws(() => checkBackendSocketPathBudget('/' + 'a'.repeat(34)), /TOO_LONG/);
  assert.throws(() => checkBackendSocketPathBudget('/' + 'é'.repeat(19)), /TOO_LONG/);
  const root = createSocketWorkspace(cacheRoot).tmpdir;
  t.after(() => fs.rmSync(root, { recursive: true }));
  const longRoot = path.join(root, 'backend-evidence');
  fs.mkdirSync(longRoot, { mode: 0o700 });
  assert.throws(() => createSocketWorkspace(longRoot, { backend: true }), /TOO_LONG/);
  assert.deepEqual(fs.readdirSync(longRoot), [], 'invalid roots create no workspace');

  const workspace = createSocketWorkspace(backendRoot, { backend: true });
  t.after(() => fs.rmSync(workspace.tmpdir, { recursive: true }));
  assert.deepEqual(checkBackendSocketWorkspace(workspace.tmpdir), workspace);
  assert.equal(workspace.backendTmpdirBytes, Buffer.byteLength(path.join(workspace.tmpdir, 'b-0123456789')));
  assert.ok(workspace.backendLongestSocketPathBytes <= 100);
});

test('creates a private disk-backed root and binds the longest projected Unix socket', async t => {
  const workspace = createSocketWorkspace(cacheRoot);
  t.after(() => fs.rmSync(workspace.tmpdir, { recursive: true }));
  assert.equal(fs.statSync(workspace.tmpdir).mode & 0o777, 0o700);
  assert.ok(workspace.longestSocketPathBytes <= 107);
  assert.deepEqual(checkSocketWorkspace(workspace.tmpdir), workspace);
  const suffix = [...SOCKET_SUFFIXES].sort((a, b) => Buffer.byteLength(b) - Buffer.byteLength(a))[0];
  const socket = workspace.tmpdir + suffix;
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  const server = net.createServer();
  try {
    server.listen(socket);
    await once(server, 'listening');
    assert.equal(fs.lstatSync(socket).isSocket(), true);
  } finally {
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('overlong cache roots create no generation and cannot use a symlink shortcut', t => {
  const root = createSocketWorkspace(cacheRoot).tmpdir;
  t.after(() => fs.rmSync(root, { recursive: true }));
  const longRoot = path.join(root, 'descriptive-evidence-directory');
  fs.mkdirSync(longRoot, { mode: 0o700 });
  assert.throws(() => createSocketWorkspace(longRoot), /TOO_LONG/);
  assert.deepEqual(fs.readdirSync(longRoot), []);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(longRoot, alias);
  assert.throws(() => createSocketWorkspace(alias), /CANONICAL/);
});

test('rejects unsafe permissions, aliases and RAM-backed shared roots', t => {
  const root = createSocketWorkspace(cacheRoot).tmpdir;
  t.after(() => fs.rmSync(root, { recursive: true }));
  fs.chmodSync(root, 0o755);
  assert.throws(() => checkSocketWorkspace(root), /PRIVATE_DIRECTORY/);
  fs.chmodSync(root, 0o700);
  assert.throws(() => createSocketWorkspace('/tmp'), /PRIVATE_DIRECTORY|DISK_REQUIRED/);
});

test('runtime skill mirrors expose the same socket workspace helper', () => {
  const relative = 'scripts/socket-workspace.mjs';
  const canonical = fs.readFileSync(new URL('../../.codex/skills/codex-desktop-custom-build/' + relative, import.meta.url));
  for (const runtime of ['.agents', '.claude'])
    assert.deepEqual(fs.readFileSync(new URL('../../' + runtime + '/skills/codex-desktop-custom-build/' + relative, import.meta.url)), canonical);
});
