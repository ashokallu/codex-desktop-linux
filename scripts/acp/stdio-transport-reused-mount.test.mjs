import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as transport from './stdio-transport.mjs';
import { openAgentOutputFolder, withAgentOutputFolder } from '../../linux-features/acp-task-ui/host-output-folder.mjs';

// Reused-checkout authority: only the authorized checkout may be the writable
// /workspace. Argv shapes follow the bubblewrap 0.9.0 grammar confirmed by
// `bwrap --help` and by live probes of separator, destination and value rules.
//
// The checkout and the helper directories are real paths. A reused launch may
// carry helper binds beside the checkout, and the authority decides on the
// resolved source path.
const checkoutRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'acp-reused-checkout-')));
const helperRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'acp-reused-helper-')));
const target = path.join(checkoutRoot, 'checkout');
mkdirSync(target, { mode: 0o700 });
for (const name of ['sessions', 'config', 'data', 'cache', 'state', 'home', 'broker'])
  mkdirSync(path.join(helperRoot, name), { mode: 0o700 });
process.on('exit', () => {
  rmSync(checkoutRoot, { recursive: true, force: true });
  rmSync(helperRoot, { recursive: true, force: true });
});

const command = '/usr/bin/bwrap';

function validate(args) {
  return transport.withReusedMountAuthority({ target, assertCurrent() {} }, async () => {
    transport.assertReusedMountBeforeSpawn({ command, args });
  });
}

test('a caller cannot mint trusted proof from matching paths or a forged certificate', async () => {
  const cwd = process.env.TMPDIR || process.cwd();
  const options = { command: process.execPath, args: ['-e', 'process.exit(0)'], cwd,
    env: { PATH: '/usr/bin:/bin' } };
  await transport.withReusedMountAuthority({ target: cwd, assertCurrent() {} }, async () => {
    const issue = await transport.prepareReusedTrustedHostSpawn();
    assert.throws(() => issue({ certificate: {}, spawnTuple: options }), /ACP_REUSED_TRUSTED_HOST_PROOF_INVALID/);
    // The old host claim check alone must not exempt a transport from bubblewrap.
    transport.assertReusedTrustedHostBeforeSpawn({ cwd, cwdMode: 'workspace',
      targetMode: 'isolated-worktree', workspaceRoot: cwd });
    assert.throws(() => new transport.StdioJsonRpcTransport(options), /ACP_REUSED_MOUNT_ARGUMENTS_INVALID/);
    assert.throws(() => new transport.StdioJsonRpcTransport({ ...options, reusedTrustedHostProof: {} }),
      /ACP_REUSED_TRUSTED_HOST_PROOF_INVALID/);
  });
});

test('bubblewrap grammar: option values are consumed by arity and the separator is optional', () => {
  const parse = transport.parseBwrapArgv;
  assert.deepEqual(parse(['--setenv', '--', 'X', '--', '/bin/true']), {
    options: [{ flag: '--setenv', values: ['--', 'X'], index: 0 }], separator: 3, commandStart: 4 });
  assert.deepEqual(parse(['--bind', target, '/workspace', '/bin/true', '--bind']), {
    options: [{ flag: '--bind', values: [target, '/workspace'], index: 0 }], separator: -1, commandStart: 3 });
  assert.throws(() => parse(['--future-option', '--', '/bin/true']), /ACP_BWRAP_ARGV_INVALID/);
  assert.throws(() => parse(['--bind', target]), /ACP_BWRAP_ARGV_INVALID/);
});

test('an option value spelled as the separator cannot hide a writable workspace bind', async () => {
  await assert.rejects(validate(['--setenv', '--', 'X', '--bind', '/elsewhere', '/workspace', '--', '/bin/true']),
    /ACP_REUSED_MOUNT_TARGET_CHANGED/);
});

test('the authorized checkout is accepted when an option value is the separator', async () => {
  await validate(['--unshare-all', '--setenv', '--', 'X', '--bind', target, '/workspace', '--', '/bin/true']);
});

test('a production-shaped argv with the authorized checkout still passes', async () => {
  await validate(['--unshare-all', '--die-with-parent', '--ro-bind', '/usr', '/usr', '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--symlink', 'usr/bin', '/bin', '--remount-ro', '/', '--bind', target, '/workspace',
    '--chdir', '/workspace', '--clearenv', '--setenv', 'PATH', '/usr/bin', '--', '/usr/bin/codex', 'acp']);
});

test('command arguments that look like mount options are not treated as mounts', async () => {
  await validate(['--bind', target, '/workspace', '--', '/bin/sh', '-c', 'true', '--bind', '/elsewhere', '/workspace', '--', '--bind']);
});

test('a command without a separator is parsed where bubblewrap starts the command', async () => {
  await validate(['--bind', target, '/workspace', '/bin/true', '--bind', '/elsewhere', '/workspace']);
});

test('a writable workspace bind is refused under every destination spelling bubblewrap accepts', async () => {
  for (const destination of ['//workspace', 'workspace', '/workspace/.', '/workspace/']) {
    await assert.rejects(validate(['--bind', '/elsewhere', destination, '--', '/bin/true']),
      /ACP_REUSED_MOUNT_TARGET_CHANGED/, `destination ${destination}`);
  }
});

test('a writable mount at the sandbox root is refused', async () => {
  await assert.rejects(validate(['--bind', '/elsewhere', '/', '--bind', target, '/workspace', '--', '/bin/true']),
    /ACP_REUSED_MOUNT_TARGET_CHANGED/);
});

test('a writable mount reached through a sandbox symlink is refused', async () => {
  await assert.rejects(validate(['--dir', '/workspace', '--symlink', '/workspace', '/alias',
    '--bind', target, '/alias', '--', '/bin/true']), /ACP_REUSED_MOUNT_TARGET_CHANGED/);
});

test('an unknown option or one that reads its options from a descriptor is refused', async () => {
  await assert.rejects(validate(['--future-option', 'x', '--bind', target, '/workspace', '--', '/bin/true']),
    /ACP_REUSED_MOUNT_ARGUMENTS_INVALID/);
  await assert.rejects(validate(['--args', '3', '--bind', target, '/workspace', '--', '/bin/true']),
    /ACP_REUSED_MOUNT_ARGUMENTS_INVALID/);
});

test('read-only discovery is refused and only the host output folder may sit beside the checkout', async t => {
  await assert.rejects(validate(['--ro-bind', target, '/workspace', '--', '/bin/true']),
    /ACP_REUSED_MOUNT_AUTHORITY_UNOBSERVED/);
  // A writable mount outside the workspace is only allowed for the host-owned
  // output folder, which the host identifies by the descriptor it reserved.
  await assert.rejects(validate(['--bind', target, '/workspace', '--bind-fd', '5', '/agent-output', '--', '/bin/true']),
    /ACP_REUSED_MOUNT_TARGET_CHANGED/);
  // A helper bind beside the checkout is a host mount, not another way into
  // the tracked tree.
  await validate(['--bind', target, '/workspace', '--bind', helperRoot, '/scratch', '--', '/bin/true']);
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), 'acp-reused-output-')));
  const binding = openAgentOutputFolder({ parentPath: parent, label: 'agent', assertGrant() {} });
  t.after(() => { binding.close(); rmSync(parent, { recursive: true, force: true }); });
  await withAgentOutputFolder(binding, async () => {
    // The descriptor the transport reserves for the output folder is the only
    // writable destination a reused launch may carry beside the checkout.
    await validate(['--bind', target, '/workspace', '--bind-fd', '3', '/agent-output', '--', '/bin/true']);
    await assert.rejects(validate(['--bind', target, '/workspace', '--bind-fd', '4', '/agent-output', '--', '/bin/true']),
      /ACP_REUSED_MOUNT_TARGET_CHANGED/);
  });
});

test('production-shaped helper binds beside the checkout are accepted', async () => {
  const helper = name => path.join(helperRoot, name);
  // Codex: the child's own session artifact home, bound beside the checkout.
  await validate(['--unshare-all', '--die-with-parent', '--ro-bind', '/usr', '/usr', '--proc', '/proc',
    '--dev', '/dev', '--tmpfs', '/tmp', '--bind', helper('sessions'), '/sandbox-home/.codex/sessions',
    '--bind', target, '/workspace', '--chdir', '/workspace', '--', '/usr/bin/codex', 'acp']);
  // OpenCode: config, data, cache, state and the file-operation evidence.
  await validate(['--unshare-all', '--die-with-parent', '--ro-bind', '/usr', '/usr', '--proc', '/proc',
    '--dev', '/dev', '--dir', '/sandbox-home', '--ro-bind', '/usr/bin/opencode', '/opt/opencode',
    '--bind', target, '/workspace', '--bind', helper('config'), '/config', '--bind', helper('data'), '/data',
    '--bind', helper('cache'), '/cache', '--bind', helper('state'), '/state',
    '--bind', helper('state'), '/fileops-state', '--chdir', '/workspace', '--', '/opt/opencode', 'acp']);
  // Qwen and Pi: the sandbox home and the broker directory.
  await validate(['--unshare-all', '--die-with-parent', '--ro-bind', '/usr', '/usr', '--proc', '/proc',
    '--dev', '/dev', '--bind', helper('home'), '/sandbox-home', '--bind', helper('broker'), '/sandbox-broker',
    '--bind', target, '/workspace', '--chdir', '/workspace', '--', '/usr/bin/qwen', 'acp']);
});

test('a writable bind that can reach the tracked checkout is refused', async () => {
  // The checkout itself, an ancestor of it, and a directory inside it all
  // expose the tracked tree to a reused writer.
  await assert.rejects(validate(['--bind', target, '/workspace', '--bind', target, '/scratch', '--', '/bin/true']),
    /ACP_REUSED_MOUNT_TARGET_CHANGED/, 'the checkout itself');
  await assert.rejects(validate(['--bind', target, '/workspace', '--bind', checkoutRoot, '/scratch', '--', '/bin/true']),
    /ACP_REUSED_MOUNT_TARGET_CHANGED/, 'an ancestor of the checkout');
  const inside = path.join(target, 'inside');
  mkdirSync(inside, { mode: 0o700 });
  await assert.rejects(validate(['--bind', target, '/workspace', '--bind', inside, '/scratch', '--', '/bin/true']),
    /ACP_REUSED_MOUNT_TARGET_CHANGED/, 'a directory inside the checkout');
  // A source that cannot be resolved is refused: nothing proves what it names.
  await assert.rejects(validate(['--bind', target, '/workspace', '--bind', path.join(helperRoot, 'missing'),
    '/scratch', '--', '/bin/true']), /ACP_REUSED_MOUNT_TARGET_CHANGED/, 'an unresolvable source');

  // An unresolvable --bind-try source is skipped rather than refused.
  await validate(['--bind', target, '/workspace', '--bind-try', path.join(helperRoot, 'missing-try'),
    '/scratch', '--', '/bin/true']);

  // A writable helper source that is a hardlink to a checkout file is refused.
  const trackedFile = path.join(target, 'tracked.txt');
  writeFileSync(trackedFile, 'tracked content', { mode: 0o600 });
  const hardlinkHelper = path.join(helperRoot, 'aliased-tracked.txt');
  linkSync(trackedFile, hardlinkHelper);
  await assert.rejects(validate(['--bind', target, '/workspace', '--bind', hardlinkHelper,
    '/scratch', '--', '/bin/true']), /ACP_REUSED_MOUNT_TARGET_CHANGED/, 'a hardlink to a checkout file');
});
