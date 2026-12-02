import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

import { AGY_BROWSER_AUTH_MARKER, StdioJsonRpcTransport, assertModeledTrustedHostSpawnOptions,
  assertReusedMountBeforeSpawn, assertReusedTrustedHostBeforeSpawn,
  pidfdSignalGroup, pidfdSignalGroupMembers, withReusedMountAuthority } from "./stdio-transport.mjs";
import { openAgentOutputFolder, withAgentOutputFolder } from '../../linux-features/acp-task-ui/host-output-folder.mjs';

// The pidfd helper runs in its own process and reads /proc directly, so a
// mocked Node-side read of /proc/<pid>/stat is not shared with it. A test that
// needs the pidfd routes to be unavailable pins the interpreter off, so the
// cleanup path can only observe the mocked Node side.
async function withoutPidfdHelper(action) {
  const previous = process.env.CODEX_ACP_PIDFD_PYTHON;
  process.env.CODEX_ACP_PIDFD_PYTHON = '/nonexistent/codex-pidfd-python';
  try { return await action(); }
  finally {
    if (previous === undefined) delete process.env.CODEX_ACP_PIDFD_PYTHON;
    else process.env.CODEX_ACP_PIDFD_PYTHON = previous;
  }
}

test('cleanup retains the exact running executable identity after its file is replaced', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transport-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const command = path.join(root, 'owned-executable');
  fs.copyFileSync('/usr/bin/sleep', command); fs.chmodSync(command, 0o755);
  const transport = new StdioJsonRpcTransport({ command, args: ['60'],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [command] });
  try {
    await transport.ready();
    for (let i = 0; i < 50 && !transport.hasExactLiveIdentity(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(transport.hasExactLiveIdentity(), true);
    fs.unlinkSync(command);
    fs.copyFileSync('/usr/bin/sleep', command);
    assert.equal(transport.hasExactLiveIdentity(), true, 'the process still owns the original inode');
    const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 1000, killGraceMs: 1000 });
    assert.equal(result.status, 'CONFIRMED_EMPTY');
  } finally { transport.close(); await transport.reap({ exitGraceMs: 0, termGraceMs: 1000, killGraceMs: 1000 }); }
});

test('a same-path exec replacement cannot impersonate the originally selected executable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transport-exec-swap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const command = path.join(root, 'owned-executable');
  fs.copyFileSync('/usr/bin/dash', command); fs.chmodSync(command, 0o755);
  const transport = new StdioJsonRpcTransport({ command,
    args: ['-c', 'read input; exec "$REPLACEMENT" 60'],
    env: { PATH: '/usr/bin:/bin', REPLACEMENT: command }, expectedExecutables: [command] });
  let pid;
  try {
    await transport.ready();
    for (let i = 0; i < 100 && !transport.hasExactLiveIdentity(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(transport.hasExactLiveIdentity(), true);
    pid = transport.identity.pid;
    fs.unlinkSync(command);
    fs.copyFileSync('/usr/bin/sleep', command); fs.chmodSync(command, 0o755);
    transport.send({ jsonrpc: '2.0', method: 'fixture' });
    for (let i = 0; i < 100; i++) {
      if (fs.readlinkSync(`/proc/${pid}/exe`) === command) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(fs.readlinkSync(`/proc/${pid}/exe`), command);
    assert.equal(transport.hasExactLiveIdentity(), false);
  } finally {
    transport.close();
    if (pid) try { process.kill(-pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
});

for (const [siteName, siteIndex] of [
  ['site 1 before initial wait', 1],
  ['site 2 before SIGTERM', 2],
  ['site 3 before SIGKILL', 3],
]) {
  test(`cleanup does not signal a group after its leader disappears ${siteName}`, async t => {
    const script = `const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:child.pid}}));
      process.stdin.on('end',()=>{child.once('exit',()=>process.exit(0));child.kill('SIGTERM')});
      process.stdin.resume();`;
    await withoutPidfdHelper(async () => {
      const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
        env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
      const message = new Promise(resolve => transport.onMessage(resolve));
      try {
        await transport.ready();
        assert.ok(Number.isSafeInteger((await message).result.pid));
        const leader = transport.identity.pid;
        const originalRead = fs.readFileSync;
        const originalKill = process.kill;
        const signals = [];
        let leaderCheckCount = 0;
        t.mock.method(fs, 'readFileSync', (file, ...args) => {
          if (file === `/proc/${leader}/stat`) {
            const stack = new Error().stack ?? '';
            if (stack.includes('leaderStillBound')) {
              leaderCheckCount++;
              if (leaderCheckCount >= siteIndex) {
                throw Object.assign(Error('fixture leader disappeared'), { code: 'ENOENT' });
              }
            }
          }
          return originalRead(file, ...args);
        });
        t.mock.method(process, 'kill', (pid, signal) => {
          if (pid === -leader) { signals.push(signal); return true; }
          return originalKill(pid, signal);
        });
        syncBuiltinESMExports();
        try {
          const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 0, killGraceMs: 0 });
          assert.equal(result.status, 'UNPROVEN');
          if (siteIndex === 1 || siteIndex === 2) {
            assert.equal(result.terminationSignal, null, 'no termination signal was assigned');
            assert.equal(result.escalated, false, 'no escalation occurred');
          } else if (siteIndex === 3) {
            assert.equal(result.terminationSignal, 'SIGTERM', 'did not escalate to SIGKILL');
          }
          assert.deepEqual(signals, [], 'no group signal was sent after the leader was gone');
        } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
      } finally {
        transport.close();
        await transport.reap({ exitGraceMs: 2000, termGraceMs: 1000, killGraceMs: 1000 });
      }
    });
  });

  test(`leaderStillBound negative control: rebound leader at ${siteName} throws IDENTITY_MISMATCH`, async t => {
    const script = `const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:child.pid}}));
      process.stdin.on('end',()=>{child.once('exit',()=>process.exit(0));child.kill('SIGTERM')});
      process.stdin.resume();`;
    await withoutPidfdHelper(async () => {
      const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
        env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
      const message = new Promise(resolve => transport.onMessage(resolve));
      try {
        await transport.ready();
        assert.ok(Number.isSafeInteger((await message).result.pid));
        const leader = transport.identity.pid;
        const originalRead = fs.readFileSync;
        let leaderCheckCount = 0;
        t.mock.method(fs, 'readFileSync', (file, ...args) => {
          if (file === `/proc/${leader}/stat`) {
            const stack = new Error().stack ?? '';
            if (stack.includes('leaderStillBound')) {
              leaderCheckCount++;
              if (leaderCheckCount >= siteIndex) {
                const originalStat = originalRead(file, ...args);
                const close = originalStat.lastIndexOf(') ');
                if (close >= 0) {
                  const prefix = originalStat.slice(0, close + 2);
                  const fields = originalStat.slice(close + 2).trim().split(/\s+/);
                  fields[19] = String(Number(fields[19] || 0) + 99999);
                  return prefix + fields.join(' ') + '\n';
                }
              }
            }
          }
          return originalRead(file, ...args);
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(
            transport.reap({ exitGraceMs: 0, termGraceMs: 0, killGraceMs: 0 }),
            (err) => err.code === 'IDENTITY_MISMATCH' || err.message?.includes('identity changed'),
            `rebound leader at ${siteName} must throw IDENTITY_MISMATCH`
          );
        } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
      } finally {
        transport.close();
        await transport.reap({ exitGraceMs: 2000, termGraceMs: 1000, killGraceMs: 1000 });
      }
    });
  });
}

// The exited-child gate stops a reaped child from authorising any late bind or
// signal, and a leader that disappears must never unlock a numeric group
// signal. This is the negative control for that gate.
test('cleanup refuses to signal a group after the child reported its exit', async t => {
  const originalSpawn = childProcess.spawn;
  const originalKill = process.kill;
  let child = null;
  t.mock.method(childProcess, 'spawn', (...args) => {
    child = originalSpawn(...args);
    return child;
  });
  syncBuiltinESMExports();
  const transport = new StdioJsonRpcTransport({ command: '/usr/bin/sleep', args: ['60'],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: ['/usr/bin/sleep'] });
  const signals = [];
  try {
    await transport.ready();
    assert.equal(transport.hasExactLiveIdentity(), true);
    // Node sets the exit code synchronously once the child is reaped.
    child.exitCode = 0;
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid < 0) { signals.push([pid, signal]); return true; }
      return originalKill(pid, signal);
    });
    syncBuiltinESMExports();
    const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 0, killGraceMs: 0 });
    assert.equal(result.status, 'UNPROVEN');
    assert.deepEqual(signals, []);
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    transport.close();
    if (child?.pid) { try { originalKill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    await transport.reap({ exitGraceMs: 2000, termGraceMs: 1000, killGraceMs: 1000 });
  }
});

// Observe the child's stdout before constructing the transport, so awaiting a
// complete line proves the transport has already had an opportunity to parse it.
function transportWithObservedStdout(t, options) {
  let resolveLine;
  const firstLine = new Promise(resolve => { resolveLine = resolve; });
  const originalSpawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (...args) => {
    const child = originalSpawn(...args);
    let text = '';
    const observe = chunk => {
      text += chunk.toString('utf8');
      if (text.includes('\n')) { child.stdout.off('data', observe); resolveLine(); }
    };
    child.stdout.on('data', observe);
    return child;
  });
  syncBuiltinESMExports();
  try { return { transport: new StdioJsonRpcTransport(options), firstLine }; }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
}

test('reused workspace authorization is checked at the transport launch after asynchronous preflight', async () => {
  const target = '/fixture/reused-checkout';
  const options = { command: '/usr/bin/bwrap', args: ['--bind', target, '/workspace', '--', '/bin/true'], env: {} };
  let current = true;
  await assert.rejects(withReusedMountAuthority({ target, assertCurrent() {
    if (!current) throw Error('REVOKED_BEFORE_MOUNT');
  } }, async () => {
    await Promise.resolve();
    current = false;
    return new StdioJsonRpcTransport(options);
  }), /REVOKED_BEFORE_MOUNT/);
  await assert.rejects(withReusedMountAuthority({ target, assertCurrent() {
    throw Error('REVOKED_BEFORE_INFO_CAPTURE_SPAWN');
  } }, async () => new StdioJsonRpcTransport({ ...options, captureBubblewrapInfo: true })),
  /REVOKED_BEFORE_INFO_CAPTURE_SPAWN/);
  await assert.rejects(withReusedMountAuthority({ target, assertCurrent() {} }, async () => {}),
    /ACP_REUSED_MOUNT_AUTHORITY_UNOBSERVED/);
  await assert.rejects(withReusedMountAuthority({ target, assertCurrent() {} }, async () => {
    assertReusedMountBeforeSpawn({ ...options, args: ['--bind', '/different', '/workspace', '--'] });
  }), /ACP_REUSED_MOUNT_TARGET_CHANGED/);
  await assert.rejects(withReusedMountAuthority({ target, assertCurrent() {} }, async () => {
    assertReusedMountBeforeSpawn({ ...options, args: ['--bind', '/different', '/workspace/subdir', '--'] });
  }), /ACP_REUSED_MOUNT_TARGET_CHANGED/);
  await withReusedMountAuthority({ target, assertCurrent() {} }, async () => {
    await assert.rejects(withReusedMountAuthority({ target, assertCurrent() {} }, async () => {}),
      /ACP_REUSED_MOUNT_AUTHORITY_NESTED/);
    assertReusedMountBeforeSpawn({ ...options, args: ['--ro-bind', target, '/workspace', '--'] });
    const secondModuleInstance = await import('./stdio-transport.mjs?reused-mount-test');
    secondModuleInstance.assertReusedMountBeforeSpawn(options);
  });
  await Promise.all(['/fixture/first', '/fixture/second'].map(async concurrentTarget =>
    withReusedMountAuthority({ target: concurrentTarget, assertCurrent() {} }, async () => {
      await Promise.resolve();
      assertReusedMountBeforeSpawn({ ...options, args: ['--bind', concurrentTarget, '/workspace', '--'] });
    })));
});

test('a trusted-host reused checkout is checked at spawn against its exact workspace claim', async () => {
  const target = '/fixture/reused-checkout';
  const good = { cwd: target, cwdMode: 'workspace', targetMode: 'isolated-worktree', workspaceRoot: target };
  const fixed = { ...good, cwd: '/fixture/adapter', cwdMode: 'fixed' };
  for (const invalid of [{ ...good, cwd: '/fixture/other' }, { ...good, workspaceRoot: '/fixture/other' },
    { ...fixed, workspaceRoot: undefined }, { ...fixed, workspaceRoot: '/fixture/other' },
    { ...fixed, cwdMode: 'unknown' }, { ...good, targetMode: 'read-only' }]) {
    await assert.rejects(withReusedMountAuthority({ target, assertCurrent() {} }, async () => {
      assertReusedTrustedHostBeforeSpawn(invalid);
    }), /ACP_REUSED_HOST_TARGET_CHANGED/);
  }
  await assert.rejects(withReusedMountAuthority({ target, assertCurrent() { throw Error('REVOKED'); } }, async () => {
    await Promise.resolve();
    assertReusedTrustedHostBeforeSpawn(good);
  }), /REVOKED/);
  await withReusedMountAuthority({ target, assertCurrent() {} }, async () => {
    assertReusedTrustedHostBeforeSpawn(good);
  });
  await withReusedMountAuthority({ target, assertCurrent() {} }, async () => {
    assertReusedTrustedHostBeforeSpawn(fixed);
  });
  await withReusedMountAuthority({ target, assertCurrent() {} }, async () => {
    assertReusedTrustedHostBeforeSpawn({ ...fixed, cwdMode: undefined });
  });
});

test('writer tracking rejects a user-writable bwrap alias', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwrap-alias-'));
  const binary = path.join(root, 'bubblewrap-1.2'), other = path.join(root, 'unrelated');
  const previousPath = process.env.PATH;
  fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(other, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.symlinkSync(binary, path.join(root, 'bwrap'));
  process.env.PATH = root + path.delimiter + (previousPath ?? '');
  t.after(() => { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    fs.rmSync(root, { recursive: true, force: true }); });
  const target = '/fixture/worktree';
  const args = ['--bind', target, '/workspace', '--', '/bin/true'];
  await assert.rejects(withReusedMountAuthority({ target, assertCurrent() {} }, async () => {
    assertReusedMountBeforeSpawn({ command: binary, args });
  }), /ACP_REUSED_MOUNT_TARGET_CHANGED/);
  await assert.rejects(withReusedMountAuthority({ target, assertCurrent() {} }, async () => {
    assertReusedMountBeforeSpawn({ command: other, args });
  }), /ACP_REUSED_MOUNT_TARGET_CHANGED/);
});

test('mount descriptor options reject writable, duplicate, malformed and non-bubblewrap use before spawning', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stdio-mount-fds-'));
  const file = path.join(root, 'file'); fs.writeFileSync(file, 'fixture');
  const fd = fs.openSync(file, 'r'), writable = fs.openSync(file, 'r+');
  t.after(() => { fs.closeSync(fd); fs.closeSync(writable); fs.rmSync(root, { recursive: true }); });
  const base = { command: '/usr/bin/bwrap', args: ['--ro-bind-fd', '3', '/workspace/file', '--', '/bin/true'], env: {} };
  for (const value of [[writable], [fd, fd], [2], [-1], ['3'], '3'])
    assert.throws(() => new StdioJsonRpcTransport({ ...base, readOnlyMountFds: value }), /readOnlyMountFds/);
  assert.throws(() => new StdioJsonRpcTransport({ ...base, command: '/bin/true', readOnlyMountFds: [fd] }), /readOnlyMountFds/);
  assert.throws(() => new StdioJsonRpcTransport({ ...base, args: ['--', '/bin/true', '--ro-bind-fd', '3', '/workspace/file'],
    readOnlyMountFds: [fd] }), /readOnlyMountFds/);
});

test('bubblewrap consumes read-only mount descriptors without leaking them to the protocol child', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stdio-mount-fds-'));
  const file = path.join(root, 'file'); fs.writeFileSync(file, 'fixture');
  const fd = fs.openSync(file, 'r');
  t.after(() => { fs.closeSync(fd); fs.rmSync(root, { recursive: true }); });
  const script = `const fs = require('fs'); const open = fs.readdirSync('/proc/self/fd').filter(name => Number(name) > 2)
    .map(name => { try { return fs.fstatSync(Number(name)); } catch { return null; } }).filter(Boolean);
    const target = fs.statSync('/workspace/file');
    const passed = fs.readFileSync('/workspace/file','utf8') === 'fixture' && !open.some(info => info.dev === target.dev && info.ino === target.ino);
    console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{passed}})); process.stdin.resume();`;
  const transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap',
    args: ['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net', '--proc', '/proc',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind', process.execPath, '/opt/node', '--ro-bind-fd', '3', '/workspace/file', '--', '/opt/node', '-e', script],
    env: { PATH: '/usr/bin:/bin' }, readOnlyMountFds: [fd] });
  const reply = new Promise(resolve => transport.onMessage(resolve));
  try {
    await transport.ready();
    assert.equal((await reply).result.passed, true);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('a read-only mount descriptor cannot traverse out of the workspace', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stdio-traversal-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { mode: 0o700 });
  const file = path.join(workspace, 'input'); fs.writeFileSync(file, 'fixture');
  const fd = fs.openSync(file, 'r');
  t.after(() => { fs.closeSync(fd); fs.rmSync(root, { recursive: true, force: true }); });
  const base = { command: '/usr/bin/bwrap', cwd: '/', env: { PATH: '/usr/bin:/bin' }, readOnlyMountFds: [fd] };
  // bubblewrap resolves the destination from the sandbox root, so a ".." in it
  // would land the mount outside the workspace the caller approved.
  for (const destination of ['/workspace/../etc', '/workspace/../../etc', '/workspace/a/../../etc', '/workspace/..']) {
    assert.throws(() => new StdioJsonRpcTransport({ ...base,
      args: ['--ro-bind-fd', '3', destination, '--', '/bin/true'] }),
      /readOnlyMountFds must be read-only, explicitly targeted mount descriptors/, destination);
  }
});

test('sandbox transport binds only the selected output directory without colliding with info or read-only descriptors', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stdio-output-'));
  const parent = path.join(root, 'outputs'), workspace = path.join(root, 'workspace');
  fs.mkdirSync(parent, { mode: 0o700 }); fs.mkdirSync(workspace, { mode: 0o700 });
  const file = path.join(workspace, 'input'); fs.writeFileSync(file, 'fixture');
  const fd = fs.openSync(file, 'r');
  const binding = openAgentOutputFolder({ parentPath: parent, label: 'agent', assertGrant() {} });
  t.after(() => { binding.close(); fs.closeSync(fd); fs.rmSync(root, { recursive: true, force: true }); });
  const script = `const fs=require('fs');fs.writeFileSync(process.env.ACP_OUTPUT_DIR+'/result','ok');
    console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{input:fs.readFileSync('/workspace/input','utf8')}}));process.stdin.resume();`;
  const options = { command: '/usr/bin/bwrap', args: ['--die-with-parent', '--unshare-user', '--unshare-pid',
    '--unshare-net', '--proc', '/proc', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--ro-bind', workspace, '/workspace', '--ro-bind-fd', '3', '/workspace/input',
    '--ro-bind', process.execPath, '/opt/node', '--', '/opt/node', '-e', script],
    env: { PATH: '/usr/bin:/bin' }, readOnlyMountFds: [fd], captureBubblewrapInfo: true };
  const transport = await withAgentOutputFolder(binding, async () => new StdioJsonRpcTransport(options));
  const reply = new Promise(resolve => transport.onMessage(resolve));
  try {
    await transport.ready();
    assert.equal((await reply).result.input, 'fixture');
    assert.equal(fs.readFileSync(path.join(binding.childPath, 'result'), 'utf8'), 'ok');
    assert.equal(binding.mounted, true);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
  await assert.rejects(withAgentOutputFolder(binding, async () => new StdioJsonRpcTransport({ ...options,
    args: ['--ro-bind', parent, '/workspace', '--', '/bin/true'], readOnlyMountFds: [] })), /ACP_OUTPUT_SIBLING_EXPOSED/);
});

test('bubblewrap info parsing is bounded and rejects ambiguous or malformed observations', async () => {
  const { parseBubblewrapInfo } = await import('./stdio-transport.mjs');
  assert.equal(typeof parseBubblewrapInfo, 'function');
  const valid = '{"child-pid":123,"mnt-namespace":11,"net-namespace":12,"pid-namespace":13}\n';
  assert.deepEqual(parseBubblewrapInfo(Buffer.from(valid)),
    { childPid: 123, mountNamespace: 11, networkNamespace: 12, pidNamespace: 13 });
  assert.deepEqual(parseBubblewrapInfo(
    Buffer.from('{"child-pid":123,"mnt-namespace":11,"pid-namespace":13}\n'),
    { allowSharedNetworkNamespace: true }),
  { childPid: 123, mountNamespace: 11, networkNamespace: null, pidNamespace: 13 });
  for (const text of ['{}', valid + '{}', valid.replace('123', '0'), valid.replace('123', '1.5'),
    valid.replace('123', '9007199254740992'), valid.replace('123', '-2'),
    valid.replace(',"net-namespace":12', ''),
    valid.replace('"child-pid":123', '"child-pid":123,"child-pid":124'),
    valid.replace('"child-pid":123', '"child-pid":123,"child\\u002dpid":124'), ' '.repeat(4097)]) {
    assert.throws(() => parseBubblewrapInfo(Buffer.from(text)), /ACP_BWRAP_INFO_INVALID/u);
  }
  for (const text of [valid.replace('"net-namespace":12', '"net-namespace":0'),
    valid.replace('"net-namespace":12', '"net-namespace":"shared"')]) {
    assert.throws(() => parseBubblewrapInfo(Buffer.from(text),
      { allowSharedNetworkNamespace: true }), /ACP_BWRAP_INFO_INVALID/u);
  }
  assert.throws(() => parseBubblewrapInfo(Buffer.from([0xff, 0x7b, 0x7d])), /ACP_BWRAP_INFO_INVALID/u);
});

test('bubblewrap info capture refuses conflicting descriptor arguments before spawn', () => {
  const base = { command: '/usr/bin/bwrap', args: ['--', '/bin/true'], env: {}, captureBubblewrapInfo: true };
  for (const options of [{ ...base, command: '/bin/true' }, { ...base, args: [] },
    { ...base, args: ['--info-fd', '3', '--', '/bin/true'] },
    { ...base, args: ['--info-fd=3', '--', '/bin/true'] }, { ...base, captureBubblewrapInfo: 'yes' }]) {
    assert.throws(() => new StdioJsonRpcTransport(options), /captureBubblewrapInfo/u);
  }
});

test('bubblewrap info capture rejects other or hidden FD consumers before spawning', t => {
  let spawns = 0;
  t.mock.method(childProcess, 'spawn', () => { spawns++; throw Error('UNEXPECTED_SPAWN'); });
  syncBuiltinESMExports();
  try {
    for (const args of [
      ['--sync-fd', '3', '--', '/bin/true'], ['--block-fd', '3', '--', '/bin/true'],
      ['--args', '3', '--', '/bin/true'], ['--file', '3', '/x', '--', '/bin/true'],
      ['--ro-bind-fd', '3', '/workspace/x', '--', '/bin/true'],
      ['--json-status-fd=3', '--', '/bin/true'],
    ]) {
      assert.throws(() => new StdioJsonRpcTransport({ command: '/usr/bin/bwrap', args, env: {},
        captureBubblewrapInfo: true }), /captureBubblewrapInfo/u);
    }
    assert.equal(spawns, 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('bubblewrap info uses a descriptor after the existing mount descriptors', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stdio-info-fd-'));
  const file = path.join(root, 'file'); fs.writeFileSync(file, 'fixture');
  const fd = fs.openSync(file, 'r');
  t.after(() => { fs.closeSync(fd); fs.rmSync(root, { recursive: true }); });
  const script = `const fs=require('fs');console.log(JSON.stringify({jsonrpc:'2.0',id:1,` +
    `result:{content:fs.readFileSync('/workspace/file','utf8')}}));process.stdin.resume()`;
  const transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap',
    args: ['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net', '--proc', '/proc',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind', process.execPath, '/opt/node', '--ro-bind-fd', '3', '/workspace/file', '--', '/opt/node', '-e', script],
    env: { PATH: '/usr/bin:/bin' }, readOnlyMountFds: [fd], captureBubblewrapInfo: true });
  const reply = new Promise(resolve => transport.onMessage(resolve));
  try {
    await transport.ready();
    assert.equal(typeof transport.readBubblewrapInfo, 'function');
    const info = await transport.readBubblewrapInfo({ timeoutMs: 2000 });
    assert.equal(info.pidNamespace, fs.statSync(`/proc/${info.childPid}/ns/pid`).ino);
    assert.notEqual(info.pidNamespace, fs.statSync('/proc/self/ns/pid').ino);
    assert.equal((await reply).result.content, 'fixture');
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('bubblewrap info streams refuse malformed data, overflow and timeout', async t => {
  const originalSpawn = childProcess.spawn;
  for (const [script, expected] of [
    ["require('fs').writeSync(3,'{}');require('fs').closeSync(3);process.stdin.resume()", /ACP_BWRAP_INFO_INVALID/u],
    ["require('fs').writeSync(3,'x'.repeat(4097));require('fs').closeSync(3);process.stdin.resume()", /ACP_BWRAP_INFO_INVALID/u],
    ['process.stdin.resume()', /ACP_BWRAP_INFO_TIMEOUT/u],
  ]) {
    t.mock.method(childProcess, 'spawn', (_command, _args, options) =>
      originalSpawn(process.execPath, ['-e', script], options));
    syncBuiltinESMExports();
    let transport;
    try {
      transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap', args: ['--', '/bin/true'],
        env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath], captureBubblewrapInfo: true });
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    try {
      await transport.ready();
      await assert.rejects(transport.readBubblewrapInfo({ timeoutMs: 150 }), expected);
      await assert.rejects(transport.readBubblewrapInfo({ timeoutMs: 0 }), /timeout/u);
    } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
  }
});

function gateTransportWithScript(t, script) {
  const originalSpawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (_command, _args, options) =>
    originalSpawn(process.execPath, ['-e', script], options));
  syncBuiltinESMExports();
  try {
    return new StdioJsonRpcTransport({ command: '/usr/bin/bwrap', args: ['--', '/fixture/helper'],
      env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
      captureBubblewrapInfo: true, observeScopeGate: true });
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
}

function authorizedGateActor(controls, afterWrite = async () => {}) {
  return {
    prepare: async () => ({ prepared: true }),
    release: async () => {
      const writeCompleted = await controls.writeRelease();
      await afterWrite();
      return { ok: writeCompleted, writeCompleted, intentRecorded: true,
        noExecutionProven: false, authoritative: false };
    },
    retire: async () => ({ ok: true, retired: true, intentRecorded: true,
      closeCompleted: false, noExecutionProven: false, authoritative: false }),
  };
}

test('scope gate preparation rejects invalid launch options before spawning', () => {
  const base = { command: '/usr/bin/bwrap', args: ['--', '/absolute/helper'], env: {}, observeScopeGate: true };
  for (const options of [base, { ...base, captureBubblewrapInfo: true, command: '/bin/true' },
    { ...base, captureBubblewrapInfo: true, args: ['--', 'relative-helper'] },
    { ...base, captureBubblewrapInfo: true, observeScopeGate: 'yes' }]) {
    assert.throws(() => new StdioJsonRpcTransport(options), /observeScopeGate/u);
  }
});

test('held scope gate consumes only its bounded ready frame and blocks ACP writes', async t => {
  const originalSpawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (_command, _args, options) => originalSpawn(process.execPath, ['-e',
    `process.stdout.write('ACP-SCOPE-');setTimeout(()=>process.stdout.write('GATE/1 READY\\n'),10);process.stdin.resume()`], options));
  syncBuiltinESMExports();
  let transport;
  try {
    transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap', args: ['--', '/fixture/helper'],
      env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
      captureBubblewrapInfo: true, observeScopeGate: true });
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  let delivered = 0;
  transport.onMessage(() => { delivered++; });
  try {
    await transport.ready();
    assert.throws(() => transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' }), /ACP_SCOPE_GATE_HELD/u);
    assert.deepEqual(await transport.readScopeGateReady({ timeoutMs: 2000 }), { readyFrameObserved: true });
    assert.throws(() => transport.send({ jsonrpc: '2.0', id: 2, method: 'initialize' }), /ACP_SCOPE_GATE_HELD/u);
    assert.equal(delivered, 0, 'the helper frame must not reach the ACP parser');
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('held scope gate closes on malformed, premature or missing output', async t => {
  const originalSpawn = childProcess.spawn;
  for (const [script, expected] of [
    ["process.stdout.write('not-a-gate\\n');process.stdin.resume()", /ACP_SCOPE_GATE_INVALID/u],
    ["process.stdout.write('ACP-SCOPE-GATE/1 READY\\n{}\\n');process.stdin.resume()", /ACP_SCOPE_GATE_INVALID/u],
    ["process.stdout.write('ACP-SCOPE-');process.stdin.resume()", /ACP_SCOPE_GATE_TIMEOUT/u],
  ]) {
    t.mock.method(childProcess, 'spawn', (_command, _args, options) => originalSpawn(process.execPath, ['-e', script], options));
    syncBuiltinESMExports();
    let transport;
    try {
      transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap', args: ['--', '/fixture/helper'],
        env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
        captureBubblewrapInfo: true, observeScopeGate: true });
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    const messages = [];
    transport.onMessage(message => messages.push(message));
    try {
      await transport.ready();
      await assert.rejects(transport.readScopeGateReady({ timeoutMs: 150 }), expected);
      assert.throws(() => transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' }), /ACP_SCOPE_GATE_HELD/u);
      assert.deepEqual(messages, []);
    } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
  }
});

test('a second scope-gate frame after readiness closes the held transport', async t => {
  const originalSpawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (_command, _args, options) => originalSpawn(process.execPath, ['-e',
    `process.stdout.write('ACP-SCOPE-GATE/1 READY\\n');` +
    `setTimeout(()=>process.stdout.write('ACP-SCOPE-GATE/1 READY\\n'),30);process.stdin.resume()`], options));
  syncBuiltinESMExports();
  let transport;
  try {
    transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap', args: ['--', '/fixture/helper'],
      env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
      captureBubblewrapInfo: true, observeScopeGate: true });
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  const closed = new Promise(resolve => transport.onClose(resolve));
  const messages = [];
  transport.onMessage(message => messages.push(message));
  try {
    await transport.ready();
    assert.deepEqual(await transport.readScopeGateReady({ timeoutMs: 2000 }), { readyFrameObserved: true });
    assert.equal((await closed).reason, 'scope-gate-unexpected-output');
    assert.deepEqual(messages, []);
    await assert.rejects(transport.readScopeGateReady(), /ACP_SCOPE_GATE_CLOSED/u);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('READY plus premature bytes in one chunk fails closed before parser handoff', async t => {
  const frame = { jsonrpc: '2.0', id: 11, result: { leaked: true } };
  const payload = 'ACP-SCOPE-GATE/1 READY\n' + JSON.stringify(frame) + '\n';
  const transport = gateTransportWithScript(t,
    `require('fs').writeSync(1, ${JSON.stringify(payload)});process.stdin.resume()`);
  const messages = [];
  transport.onMessage(message => messages.push(message));
  const closed = new Promise(resolve => transport.onClose(resolve));
  try {
    await transport.ready();
    await assert.rejects(transport.readScopeGateReady({ timeoutMs: 2000 }), /ACP_SCOPE_GATE_INVALID/u);
    assert.equal((await closed).reason, 'scope-gate-unexpected-output');
    assert.deepEqual(messages, []);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('premature bytes after READY fail closed before the control write', async t => {
  const frame = { jsonrpc: '2.0', id: 12, result: { leaked: true } };
  const transport = gateTransportWithScript(t,
    `process.stdout.write('ACP-SCOPE-GATE/1 READY\\n');` +
    `setTimeout(()=>process.stdout.write(${JSON.stringify(JSON.stringify(frame) + '\n')}),40);` +
    `process.stdin.resume()`);
  const messages = [];
  transport.onMessage(message => messages.push(message));
  const closed = new Promise(resolve => transport.onClose(resolve));
  try {
    await transport.ready();
    assert.deepEqual(await transport.readScopeGateReady({ timeoutMs: 2000 }), { readyFrameObserved: true });
    assert.equal((await closed).reason, 'scope-gate-unexpected-output');
    assert.deepEqual(messages, []);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('split READY and actor-authorized immediate output are delivered exactly once', { timeout: 5000 }, async t => {
  const frame = { jsonrpc: '2.0', id: 13, result: { ok: true } };
  const transport = gateTransportWithScript(t,
    `process.stdout.write('ACP-SCOPE-');` +
    `setTimeout(()=>process.stdout.write('GATE/1 READY\\n'),10);` +
    `process.stdin.once('data',()=>{process.stdout.write(${JSON.stringify(JSON.stringify(frame) + '\n')});` +
    `process.stdin.resume();});process.stdin.resume()`);
  const messages = [];
  let announceOutput;
  const outputSeen = new Promise(resolve => { announceOutput = resolve; });
  transport.onMessage(message => { messages.push(message); if (message.id === frame.id) announceOutput(); });
  try {
    await transport.ready();
    assert.deepEqual(await transport.readScopeGateReady({ timeoutMs: 2000 }), { readyFrameObserved: true });
    transport.attachScopeGateActor(controls => authorizedGateActor(controls, () => outputSeen));
    await transport.prepareScopeGate();
    const released = await transport.releaseScopeGate();
    assert.equal(released.writeCompleted, true);
    assert.deepEqual(messages, [frame]);
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(messages, [frame]);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('duplicate READY after the control write is rejected before ACP delivery', { timeout: 5000 }, async t => {
  const transport = gateTransportWithScript(t,
    `process.stdout.write('ACP-SCOPE-GATE/1 READY\\n');` +
    `process.stdin.once('data',()=>{process.stdout.write('ACP-SCOPE-GATE/1 READY\\n');` +
    `process.stdin.resume();});process.stdin.resume()`);
  const messages = [];
  transport.onMessage(message => messages.push(message));
  const closed = new Promise(resolve => transport.onClose(resolve));
  try {
    await transport.ready();
    await transport.readScopeGateReady({ timeoutMs: 2000 });
    transport.attachScopeGateActor(controls => authorizedGateActor(controls));
    await transport.prepareScopeGate();
    const released = await transport.releaseScopeGate();
    assert.equal(released.writeCompleted, true);
    assert.equal((await closed).reason, 'unexpected-scope-gate-frame');
    assert.deepEqual(messages, []);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('gated cancellation suppresses stdout after the ready frame', async t => {
  const frame = { jsonrpc: '2.0', id: 14, result: { leaked: true } };
  const transport = gateTransportWithScript(t,
    `process.stdout.write('ACP-SCOPE-GATE/1 READY\\n');` +
    `process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(JSON.stringify(frame) + '\n')}));` +
    `process.stdin.resume()`);
  const messages = [];
  transport.onMessage(message => messages.push(message));
  const closed = new Promise(resolve => transport.onClose(resolve));
  try {
    await transport.ready();
    await transport.readScopeGateReady({ timeoutMs: 2000 });
    transport.close();
    assert.equal((await closed).reason, 'process-exit');
    assert.deepEqual(messages, []);
    await assert.rejects(transport.readScopeGateReady(), /ACP_SCOPE_GATE_CLOSED/u);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('cancelling a waiting gate rejects readiness and suppresses the ready frame', async t => {
  const transport = gateTransportWithScript(t,
    `process.stdout.write('ACP-SCOPE-');` +
    `process.stdin.on('end',()=>process.stdout.write('GATE/1 READY\\n{}'));` +
    `process.stdin.resume()`);
  const messages = [];
  transport.onMessage(message => messages.push(message));
  const closed = new Promise(resolve => transport.onClose(resolve));
  const ready = transport.readScopeGateReady({ timeoutMs: 2000 });
  try {
    await transport.ready();
    transport.close();
    await assert.rejects(ready, /ACP_SCOPE_GATE_CLOSED/u);
    assert.equal((await closed).reason, 'process-exit');
    assert.deepEqual(messages, []);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('scope gate preserves mount descriptors and places the info pipe after them', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stdio-gate-mount-'));
  const file = path.join(root, 'file'); fs.writeFileSync(file, 'fixture');
  const fd = fs.openSync(file, 'r');
  t.after(() => { fs.closeSync(fd); fs.rmSync(root, { recursive: true, force: true }); });
  const originalSpawn = childProcess.spawn;
  let observedStdio;
  t.mock.method(childProcess, 'spawn', (_command, _args, options) => {
    observedStdio = options.stdio;
    return originalSpawn(process.execPath, ['-e',
      `process.stdout.write('ACP-SCOPE-GATE/1 READY\\n');process.stdin.resume()`], options);
  });
  syncBuiltinESMExports();
  let transport;
  try {
    transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap',
      args: ['--ro-bind-fd', '3', '/workspace/file', '--', '/fixture/helper'],
      env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
      readOnlyMountFds: [fd], captureBubblewrapInfo: true, observeScopeGate: true });
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  try {
    assert.deepEqual(observedStdio, ['pipe', 'pipe', 'pipe', fd, 'pipe']);
    await transport.ready();
    assert.deepEqual(await transport.readScopeGateReady({ timeoutMs: 2000 }), { readyFrameObserved: true });
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('ungated transport delivers stdout without a control write', async () => {
  const frame = { jsonrpc: '2.0', id: 15, result: { ok: true } };
  const transport = new StdioJsonRpcTransport({ command: process.execPath,
    args: ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify(frame) + '\n')});process.stdin.resume()`],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
  const message = new Promise(resolve => transport.onMessage(resolve));
  try {
    await transport.ready();
    assert.deepEqual(await message, frame);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

test('stdout frames emitted before a handler attaches remain available after an early exit', async () => {
  const frames = [
    { jsonrpc: '2.0', method: 'fixture/early', params: { sequence: 1 } },
    { jsonrpc: '2.0', method: 'fixture/early', params: { sequence: 2 } },
  ];
  const payload = frames.map(frame => JSON.stringify(frame)).join('\n') + '\n';
  const transport = new StdioJsonRpcTransport({ command: process.execPath,
    args: ['-e', `process.stdout.write(${JSON.stringify(payload)})`],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
  try {
    const detail = await new Promise(resolve => transport.onClose(resolve));
    assert.equal(detail.reason, 'process-exit');
    const received = [];
    transport.onMessage(frame => received.push(frame));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(received, frames);
  } finally { transport.close(); await transport.reap(); }
});

test('queued early stdout precedes later frames when the handler attaches to a live child', async t => {
  const frames = [1, 2, 3].map(sequence => ({ jsonrpc: '2.0', method: 'fixture/order', params: { sequence } }));
  const initial = frames.slice(0, 2).map(frame => JSON.stringify(frame)).join('\n') + '\n';
  const later = JSON.stringify(frames[2]) + '\n';
  const { transport, firstLine } = transportWithObservedStdout(t, { command: process.execPath,
    args: ['-e', `process.stdout.write(${JSON.stringify(initial)}); process.stdin.once('data',()=>process.stdout.write(${JSON.stringify(later)})); process.stdin.resume()`],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
  let timer;
  try {
    await transport.ready();
    await firstLine;
    const received = [];
    const all = new Promise(resolve => transport.onMessage(frame => {
      received.push(frame); if (received.length === frames.length) resolve(received);
    }));
    transport.send({ jsonrpc: '2.0', id: 1, method: 'fixture/continue' });
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); });
    assert.deepEqual(await Promise.race([all, timeout]), frames);
  } finally {
    clearTimeout(timer);
    transport.close();
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
  }
});

test('an early-frame handler error closes the transport without exposing the error', async t => {
  const { transport, firstLine } = transportWithObservedStdout(t, { command: process.execPath,
    args: ['-e', `process.stdout.write('{"jsonrpc":"2.0","method":"fixture/early"}\\n'); process.stdin.resume()`],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
  try {
    await transport.ready();
    await firstLine;
    const closed = new Promise(resolve => transport.onClose(resolve));
    transport.onMessage(() => { throw Error('private fixture error'); });
    const detail = await closed;
    assert.equal(detail.reason, 'message-handler-error');
    assert.doesNotMatch(JSON.stringify(detail), /private fixture error/);
  } finally { transport.close(); assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY'); }
});

for (const [name, script, maxFrameBytes] of [
  ['count', `const frame=JSON.stringify({jsonrpc:'2.0',method:'fixture/early'})+'\\n';process.stdout.write(frame.repeat(257));process.stdin.resume()`],
  ['bytes', `const frame=JSON.stringify({jsonrpc:'2.0',method:'fixture/early',params:{text:'x'.repeat(700000)}})+'\\n';process.stdout.write(frame.repeat(4));process.stdin.resume()`],
  ['absolute bytes', `const frame=JSON.stringify({jsonrpc:'2.0',method:'fixture/early',params:{text:'x'.repeat(1048400)}})+'\\n';process.stdout.write(frame.repeat(17));process.stdin.resume()`, 64 * 1024 * 1024],
]) {
  test(`early stdout buffering fails closed at its ${name} limit`, async () => {
    const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
      env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
      ...(maxFrameBytes ? { maxFrameBytes } : {}) });
    let timer;
    try {
      const closed = new Promise(resolve => transport.onClose(resolve));
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 5000); });
      assert.equal((await Promise.race([closed, timeout]))?.reason, 'early-frame-overflow');
    } finally {
      clearTimeout(timer);
      transport.close();
      assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
    }
  });
}

test("stdio reaping enumerates process names without implicit Dirent stats", async (t) => {
  const transport = new StdioJsonRpcTransport({
    command: process.execPath, args: ["-e", "process.stdin.resume()"],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath],
  });
  const originalRead = fs.readdirSync;
  let nameReads = 0;
  try {
    await transport.ready();
    transport.close();
    t.mock.method(fs, "readdirSync", (file, ...args) => {
      if (file === "/proc") {
        if (args[0]?.withFileTypes) throw Object.assign(new Error("implicit stat raced exit"), { code: "ENOENT" });
        nameReads += 1;
      }
      return originalRead(file, ...args);
    });
    syncBuiltinESMExports();
    const cleanup = await transport.reap();
    assert.equal(cleanup.status, "CONFIRMED_EMPTY");
    assert.equal(cleanup.remainingMembers, 0);
    assert.ok(nameReads > 0);
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    transport.close(); await transport.reap();
  }
});

test("prompt local-write observation is allowlisted, bounded, and bound at send time", async () => {
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
    env: { PATH: "/usr/bin:/bin" },
    expectedExecutables: [process.execPath],
  });
  const first = [];
  const second = [];
  try {
    await transport.ready();
    let resolveWrite;
    const written = new Promise((resolve) => { resolveWrite = resolve; });
    transport.onLocalWrite((event) => { first.push(event); resolveWrite(); });
    transport.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { secret: "must-not-appear" } });
    transport.send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { secret: "must-not-appear" } });
    transport.onLocalWrite((event) => second.push(event));
    await written;
    assert.equal(first.length, 1);
    assert.equal(second.length, 0);
    assert.deepEqual(Object.keys(first[0]).sort(), ["completed", "method", "observedAt", "requestId"]);
    assert.deepEqual({ method: first[0].method, requestId: first[0].requestId, completed: first[0].completed },
      { method: "session/prompt", requestId: 2, completed: true });
    assert.ok(Number.isFinite(Date.parse(first[0].observedAt)));
    assert.doesNotMatch(JSON.stringify(first[0]), /secret|must-not-appear/);
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("failed spawn keeps a handle and confirms empty without an unhandled child error", async () => {
  const transport = new StdioJsonRpcTransport({
    command: "/definitely-missing-codex-acp-transport",
    args: [], env: { PATH: "/usr/bin:/bin" },
  });
  await assert.rejects(transport.ready(), /did not bind an exact process-group identity/);
  transport.close();
  const cleanup = await transport.reap();
  assert.equal(cleanup.status, "CONFIRMED_EMPTY");
  assert.equal(cleanup.remainingMembers, 0);
});

test("opt-in sensitive stderr is bound to one live child and never appears in diagnostics", async () => {
  const fixture = "private-oauth-fixture-not-a-credential";
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", `process.stderr.write(${JSON.stringify(fixture)}); process.stdin.resume()`],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath],
    captureSensitiveStderr: true,
  });
  const observed = [];
  try {
    await transport.ready();
    assert.equal(transport.hasExactLiveIdentity(), true);
    const delivery = new Promise((resolve) => {
      transport.onSensitiveStderr((chunk) => { observed.push(chunk.toString("utf8")); resolve(); });
    });
    await delivery;
    assert.deepEqual(observed, [fixture]);
    assert.deepEqual(Object.keys(transport.diagnostics).sort(),
      ["stderrBytes", "stderrOverflow", "stdoutNoiseBytes", "stdoutNoiseLines"]);
    assert.doesNotMatch(JSON.stringify(transport.diagnostics), /private-oauth-fixture/);
    assert.throws(() => transport.onSensitiveStderr(() => {}), /observer is unavailable/);
  } finally {
    transport.clearSensitiveStderr();
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("sensitive stderr observer failures report only a closed reason", async () => {
  const fixture = "private-oauth-fixture-not-a-credential";
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", `process.stderr.write(${JSON.stringify(fixture)}); process.stdin.resume()`],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath],
    captureSensitiveStderr: true,
  });
  try {
    await transport.ready();
    const closed = new Promise((resolve) => transport.onClose(resolve));
    transport.onSensitiveStderr(() => { throw new Error(`unsafe ${fixture}`); });
    const detail = await closed;
    assert.equal(detail.reason, "stderr-observer-error");
    assert.doesNotMatch(JSON.stringify(detail), /private-oauth-fixture|unsafe/);
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("AGY's one plain stdout auth line is separated from adjacent JSON-RPC frames", async () => {
  const prefix = "Open the following link to authenticate the ACP server: ";
  const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=opaque-fixture";
  const frame = { jsonrpc: "2.0", id: 7, result: { protocolVersion: 1 } };
  const payload = `${prefix}${authUrl}\n${JSON.stringify(frame)}\n`;
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", `process.stdin.once("data", () => process.stdout.write(${JSON.stringify(payload)})); process.stdin.resume()`],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath],
    captureAgyAuthStdout: true,
  });
  const auth = [];
  const rpc = [];
  try {
    await transport.ready();
    const delivered = new Promise((resolve) => {
      transport.onAgyAuthStdout((line) => { auth.push(line.toString("utf8")); resolve(); });
    });
    const rpcDelivered = new Promise((resolve) => {
      transport.onMessage((message) => { rpc.push(message); resolve(); });
    });
    transport.send({ jsonrpc: "2.0", id: 7, method: "initialize" });
    await delivered;
    await rpcDelivered;
    assert.deepEqual(auth, [`${prefix}${authUrl}`]);
    // The auth line must not be sent through the JSON-RPC message handler.
    assert.deepEqual(rpc, [frame]);
    assert.doesNotMatch(JSON.stringify(transport.diagnostics), /accounts\.google\.com|opaque-fixture/);
    assert.throws(() => transport.onAgyAuthStdout(() => {}), /observer is unavailable/);
  } finally {
    transport.clearAgyAuthStdout();
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("duplicate AGY auth stdout lines fail closed without leaking URL into close details", async () => {
  const line = "Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?state=private-fixture\n";
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", `process.stdout.write(${JSON.stringify(line + line)}); process.stdin.resume()`],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath],
    captureAgyAuthStdout: true,
  });
  try {
    const closed = new Promise((resolve) => transport.onClose(resolve));
    const detail = await closed;
    assert.equal(detail.reason, "stdout-auth-invalid");
    assert.doesNotMatch(JSON.stringify(detail), /accounts\.google\.com|private-fixture/);
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("AGY controlled BROWSER stderr marker reports one URL and ignores other stderr", async () => {
  const url = "https://accounts.google.com/o/oauth2/v2/auth?state=synthetic-marker-fixture";
  const stderr = `ordinary diagnostic\n${AGY_BROWSER_AUTH_MARKER}${JSON.stringify(url)}\n`;
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", `process.stderr.write(${JSON.stringify(stderr)}); process.stdin.resume()`],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath],
    captureAgyBrowserStderr: true,
  });
  try {
    await transport.ready();
    const observed = await new Promise((resolve) => transport.onAgyBrowserStderr(resolve));
    assert.equal(observed, url);
    assert.doesNotMatch(JSON.stringify(transport.diagnostics), /accounts\.google\.com|synthetic-marker/);
    assert.throws(() => transport.onAgyBrowserStderr(() => {}), /observer is unavailable/);
  } finally {
    transport.clearAgyBrowserStderr();
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("malformed AGY browser marker fails without exposing stderr content", async () => {
  const stderr = `${AGY_BROWSER_AUTH_MARKER}not-json-private-fixture\n`;
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", `process.stderr.write(${JSON.stringify(stderr)}); process.stdin.resume()`],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath],
    captureAgyBrowserStderr: true,
  });
  try {
    const detail = await new Promise((resolve) => transport.onClose(resolve));
    assert.equal(detail.reason, "stderr-auth-invalid");
    assert.doesNotMatch(JSON.stringify(detail), /not-json-private|AGY_BROWSER_AUTH/);
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("a response written immediately before the child exits is still delivered", async () => {
  const frame = { jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } };
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", `process.stdin.once("data", () => { process.stdout.write(${JSON.stringify(JSON.stringify(frame) + "\n")}); process.exit(0); }); process.stdin.resume()`],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath],
  });
  const messages = [];
  try {
    await transport.ready();
    const closed = new Promise((resolve) => transport.onClose(resolve));
    transport.onMessage((message) => messages.push(message));
    transport.send({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: {} });
    const detail = await closed;
    assert.deepEqual(messages, [frame]);
    assert.equal(detail.reason, "process-exit");
    assert.equal(detail.code, 0);
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("non-JSON stdout lines are skipped and counted while JSON-RPC frames keep flowing", async () => {
  const frame = { jsonrpc: "2.0", id: 2, result: {} };
  const payload = `Warning: something deprecated\n{not json\n${JSON.stringify(frame)}\n`;
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", `process.stdin.once("data", () => process.stdout.write(${JSON.stringify(payload)})); process.stdin.resume()`],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath],
  });
  const messages = [];
  try {
    await transport.ready();
    const delivered = new Promise((resolve) => transport.onMessage((message) => { messages.push(message); resolve(); }));
    transport.send({ jsonrpc: "2.0", id: 2, method: "initialize" });
    await delivered;
    assert.deepEqual(messages, [frame]);
    assert.equal(transport.closed, false);
    assert.equal(transport.diagnostics.stdoutNoiseLines, 2);
    assert.equal(transport.diagnostics.stdoutNoiseBytes, "Warning: something deprecated".length + "{not json".length);
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test('unexpected scope-gate frames cannot be discarded as stdout noise', async () => {
  for (const reserved of ['ACP-SCOPE-GATE/1 READY', 'ACP-SCOPE-GATE/1 READY\nACP-SCOPE-GATE/1 READY',
    'ACP-SCOPE-GATE/2 MALFORMED']) {
    const payload = `${reserved}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} })}\n`;
    const transport = new StdioJsonRpcTransport({ command: process.execPath,
      args: ['-e', `process.stdout.write(${JSON.stringify(payload)}, () => process.exit(0))`],
      env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
    const messages = [];
    try {
      transport.onMessage(message => messages.push(message));
      const detail = await new Promise(resolve => transport.onClose(resolve));
      assert.equal(detail.reason, 'unexpected-scope-gate-frame');
      assert.deepEqual(messages, []);
    } finally {
      transport.close();
      assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
    }
  }
});

test('a scope-gate frame after ACP traffic closes the ordinary parser', async () => {
  const frame = { jsonrpc: '2.0', id: 4, result: {} };
  const script = `process.stdout.write(${JSON.stringify(JSON.stringify(frame) + '\n')});
    process.stdin.once('data', () => process.stdout.write('ACP-SCOPE-GATE/1 READY\\n', () => process.exit(0)));
    process.stdin.resume();`;
  const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
  try {
    await transport.ready();
    const closed = new Promise(resolve => transport.onClose(resolve));
    const first = await new Promise(resolve => transport.onMessage(resolve));
    assert.deepEqual(first, frame);
    transport.send({ jsonrpc: '2.0', id: 5, method: 'initialize' });
    assert.equal((await closed).reason, 'unexpected-scope-gate-frame');
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
  }
});

test('a scope-gate protocol fault suppresses later stdout chunks', async () => {
  const frame = { jsonrpc: '2.0', id: 9, result: {} };
  const script = `process.stdout.write('ACP-SCOPE-GATE/1 READY\\n');
    setTimeout(() => process.stdout.write(${JSON.stringify(JSON.stringify(frame) + '\n')}, () => process.exit(0)), 30);`;
  const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
  const messages = [];
  try {
    transport.onMessage(message => messages.push(message));
    const detail = await new Promise(resolve => transport.onClose(resolve));
    assert.equal(detail.reason, 'unexpected-scope-gate-frame');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(messages, []);
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
  }
});

test('a scope-gate prefix split across stdout chunks is rejected', async () => {
  const script = `process.stdout.write('ACP-SCOPE-');
    setTimeout(() => process.stdout.write('GATE/1 READY\\n', () => process.exit(0)), 20);`;
  const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
  try {
    const detail = await new Promise(resolve => transport.onClose(resolve));
    assert.equal(detail.reason, 'unexpected-scope-gate-frame');
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
  }
});

test("sustained stdout noise beyond its budget closes the transport with a distinct reason", async () => {
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", `process.stdin.once("data", () => process.stdout.write("x".repeat(600) + "\\n" + "y".repeat(600) + "\\n")); process.stdin.resume()`],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath], maxStdoutNoiseBytes: 1024,
  });
  try {
    await transport.ready();
    const closed = new Promise((resolve) => transport.onClose(resolve));
    transport.send({ jsonrpc: "2.0", id: 3, method: "initialize" });
    assert.equal((await closed).reason, "stdout-noise-overflow");
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("an oversized outbound frame is refused with a typed code and leaves the transport open", async () => {
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath], maxFrameBytes: 1024,
  });
  try {
    await transport.ready();
    assert.throws(() => transport.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { text: "p".repeat(2048) } }),
      (error) => error.code === "FRAME_TOO_LARGE");
    assert.equal(transport.closed, false);
    transport.send({ jsonrpc: "2.0", id: 5, method: "session/cancel" });
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("stderr beyond its budget no longer closes a marker-observed AGY transport", async () => {
  const frame = { jsonrpc: "2.0", id: 6, result: {} };
  const transport = new StdioJsonRpcTransport({
    command: process.execPath,
    args: ["-e", `process.stderr.write("log line\\n".repeat(400)); process.stdin.once("data", () => process.stdout.write(${JSON.stringify(JSON.stringify(frame) + "\n")})); process.stdin.resume()`],
    env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath],
    captureAgyBrowserStderr: true, maxStderrBytes: 1024,
  });
  const messages = [];
  try {
    await transport.ready();
    const delivered = new Promise((resolve) => transport.onMessage((message) => { messages.push(message); resolve(); }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    transport.send({ jsonrpc: "2.0", id: 6, method: "initialize" });
    await delivered;
    assert.deepEqual(messages, [frame]);
    assert.equal(transport.closed, false);
    assert.equal(transport.diagnostics.stderrOverflow, true);
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  }
});

test("output mount sources stay pinned after a symlink changes", async (t) => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { pinOutputMountSources } = await import("./stdio-transport.mjs");
  if (!fs.existsSync("/usr/bin/bwrap")) { t.skip("bubblewrap is unavailable"); return; }
  const probe = spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--", "/usr/bin/true"], { stdio: "ignore" });
  if (probe.status !== 0) { t.skip("bubblewrap cannot launch in this environment"); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-output-pin-"));
  const safe = path.join(root, "safe"), other = path.join(root, "other"), link = path.join(root, "selected");
  fs.mkdirSync(safe); fs.mkdirSync(other);
  fs.writeFileSync(path.join(safe, "proof"), "approved");
  fs.writeFileSync(path.join(other, "proof"), "unapproved");
  fs.symlinkSync(safe, link);
  let pinned;
  try {
    const args = ["--ro-bind", link, "/tmp", "--", "/bin/sh", "-c", "cat /tmp/proof; test ! -e /proc/self/fd/3"];
    pinned = pinOutputMountSources(args, [], { assertMountsSafe(_args, fds) {
      assert.equal(fs.realpathSync(`/proc/self/fd/${fds[0]}`), fs.realpathSync(safe));
    } });
    fs.unlinkSync(link); fs.symlinkSync(other, link);
    const run = spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", ...pinned.rewrite(args, 3)],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", ...pinned.fds] });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, "approved");
  } finally { pinned?.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("output mount pinning closes failed checks and omits missing optional sources", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { pinOutputMountSources } = await import("./stdio-transport.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-output-pin-"));
  const safe = path.join(root, "safe"), missing = path.join(root, "missing");
  fs.mkdirSync(safe);
  try {
    assert.throws(() => pinOutputMountSources(["--bind", "relative", "/tmp", "--", "/bin/true"], [], { assertMountsSafe() {} }), /ACP_OUTPUT_MOUNTS_INVALID/);
    assert.throws(() => pinOutputMountSources(["--dev-bind", root, "/tmp", "--", "/bin/true"], [], { assertMountsSafe() {} }), /ACP_OUTPUT_DEVICE_MOUNT_UNSAFE/);
    assert.throws(() => pinOutputMountSources(["--dev-bind", "/proc", "/tmp", "--", "/bin/true"], [], { assertMountsSafe() {} }), /ACP_OUTPUT_DEVICE_MOUNT_UNSAFE/);
    if (fs.existsSync("/dev/stdin")) assert.throws(() => pinOutputMountSources(["--dev-bind", "/dev/stdin", "/tmp", "--", "/bin/true"], [], { assertMountsSafe() {} }), /ACP_OUTPUT_DEVICE_MOUNT_UNSAFE/);
    let opened;
    assert.throws(() => pinOutputMountSources(["--ro-bind", safe, "/tmp", "--", "/bin/true"], [],
      { assertMountsSafe(_args, fds) { opened = fds[0]; throw new Error("refused"); } }), /refused/);
    assert.throws(() => fs.fstatSync(opened), { code: "EBADF" });
    const args = ["--ro-bind-try", missing, "/tmp", "--", "/bin/true"];
    const pinned = pinOutputMountSources(args, [], { assertMountsSafe() {} });
    try {
      fs.mkdirSync(missing);
      assert.deepEqual(pinned.rewrite(args, 3), ["--", "/bin/true"]);
    } finally { pinned.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("pinned writable mounts work and root-controlled device mounts keep device access", async (t) => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { pinOutputMountSources } = await import("./stdio-transport.mjs");
  if (!fs.existsSync("/usr/bin/bwrap")) { t.skip("bubblewrap is unavailable"); return; }
  const probe = spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--", "/usr/bin/true"], { stdio: "ignore" });
  if (probe.status !== 0) { t.skip("bubblewrap cannot launch in this environment"); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-output-pin-"));
  try {
    const writable = ["--bind", root, "/tmp", "--", "/bin/sh", "-c", "printf ok >/tmp/result; test ! -e /proc/self/fd/3"];
    const pinned = pinOutputMountSources(writable, [], { assertMountsSafe() {} });
    try {
      const run = spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", ...pinned.rewrite(writable, 3)],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", ...pinned.fds] });
      assert.equal(run.status, 0);
      assert.equal(fs.readFileSync(path.join(root, "result"), "utf8"), "ok");
    } finally { pinned.close(); }
    if (process.getuid?.() === 0) { t.skip("device check requires an unprivileged user"); return; }
    const device = ["--dev-bind", "/dev/null", "/etc/hosts", "--", "/bin/sh", "-c", "printf ok >/etc/hosts"];
    const checked = pinOutputMountSources(device, [], { assertMountsSafe() {} });
    try {
      const run = spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", ...checked.rewrite(device, 3)],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", ...checked.fds] });
      assert.equal(run.status, 0);
    } finally { checked.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a reaped unbound child is never rebound to a reused process id", async () => {
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const { StdioJsonRpcTransport } = await import("./stdio-transport.mjs");
  const read = fs.readFileSync, readlink = fs.readlinkSync;
  let childPid = null, exited = false, lateReads = 0;
  fs.readFileSync = function(file, ...args) {
    const match = typeof file === "string" ? /^\/proc\/(\d+)\/stat$/.exec(file) : null;
    if (match && (childPid === null || childPid === match[1])) {
      childPid = match[1];
      if (!exited) throw Object.assign(new Error("unavailable"), { code: "ENOENT" });
      lateReads++;
      const fields = Array(20).fill("0"); fields[0] = "S"; fields[2] = childPid; fields[19] = "1";
      return `${childPid} (fixture) ${fields.join(" ")}\n`;
    }
    return read.call(this, file, ...args);
  };
  fs.readlinkSync = function(file, ...args) {
    if (exited && childPid && file === `/proc/${childPid}/exe`) return "/bin/sh";
    return readlink.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  let transport;
  try {
    transport = new StdioJsonRpcTransport({ command: "/bin/sh", args: ["-c", "exit 0"], env: {} });
    await new Promise(resolve => transport.onClose(resolve));
    exited = true;
    await transport.reap({ exitGraceMs: 0, termGraceMs: 0, killGraceMs: 0 });
    assert.ok(childPid);
    assert.equal(lateReads, 0);
  } finally {
    transport?.close();
    fs.readFileSync = read; fs.readlinkSync = readlink;
    syncBuiltinESMExports();
  }
});

// A reaped child's process id is released by the kernel and can be taken by a
// new process that leads its own process group. The transport must not bind,
// attribute or signal such a group as its own.
function withReusedProcessGroupFixture(t, run) {
  const originalRead = fs.readFileSync;
  const originalReadlink = fs.readlinkSync;
  const state = { childPid: null, reusedReads: [] };
  const statFixture = (pid, processGroupId, startTicks) => {
    const fields = Array(20).fill("0");
    fields[0] = "S"; fields[2] = String(processGroupId); fields[19] = String(startTicks);
    return `${pid} (fixture) ${fields.join(" ")}\n`;
  };
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    const match = typeof file === "string" ? /^\/proc\/(\d+)\/stat$/.exec(file) : null;
    if (match && (state.childPid === null || state.childPid === match[1])) {
      state.childPid = match[1];
      try { originalRead.call(this, file, ...args); }
      catch (error) {
        // The real entry is gone once Node reaps the child. The number now
        // belongs to a new process that leads a process group of its own.
        state.reusedReads.push(match[1]);
        return statFixture(state.childPid, state.childPid, 4242);
      }
      // The child has not yet led a group of its own.
      return statFixture(state.childPid, 1, 11);
    }
    return originalRead.call(this, file, ...args);
  });
  t.mock.method(fs, 'readlinkSync', function (file, ...args) {
    if (state.childPid && file === `/proc/${state.childPid}/exe`) return "/bin/sh";
    return originalReadlink.call(this, file, ...args);
  });
  syncBuiltinESMExports();
  return run(state);
}

// The child leaves a background process on its stdout pipe, so the transport
// observes the reaped child before its close detail arrives.
const reusedGroupScript = `const {spawn}=require('node:child_process');
  spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{stdio:['ignore','inherit','ignore']});
  process.exit(0);`;

function killReusedGroupFixture(state) {
  if (!state.childPid) return;
  try { process.kill(-Number(state.childPid), "SIGKILL"); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
}

test("a reaped child never binds a reused process group", async t => {
  await withReusedProcessGroupFixture(t, async state => {
    let transport;
    try {
      transport = new StdioJsonRpcTransport({ command: process.execPath, args: ["-e", reusedGroupScript],
        env: { PATH: "/usr/bin:/bin" } });
      await assert.rejects(transport.ready(), /did not bind an exact process-group identity/);
      assert.equal(transport.identity, undefined);
      assert.deepEqual(state.reusedReads, []);
    } finally {
      transport?.close();
      killReusedGroupFixture(state);
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});

test("a reaped child never signals a reused process group", async t => {
  await withReusedProcessGroupFixture(t, async state => {
    const originalKill = process.kill;
    const signals = [];
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid < 0) signals.push([pid, signal]);
      return originalKill(pid, signal);
    });
    let transport;
    try {
      transport = new StdioJsonRpcTransport({ command: process.execPath, args: ["-e", reusedGroupScript],
        env: { PATH: "/usr/bin:/bin" } });
      await new Promise(resolve => transport.onClose(resolve));
      const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 0, killGraceMs: 0 });
      assert.equal(transport.identity, undefined);
      assert.deepEqual(signals, []);
      assert.equal(result.status, 'UNPROVEN');
    } finally {
      transport?.close();
      t.mock.restoreAll();
      syncBuiltinESMExports();
      killReusedGroupFixture(state);
    }
  });
});

test("a reported child exit invalidates a previously bound live identity", async (t) => {
  const { EventEmitter } = await import("node:events");
  const executable = fs.realpathSync(process.execPath);
  const executableStat = fs.statSync(executable, { bigint: true });
  const fakePid = 987654321;
  const fields = Array(20).fill("0");
  fields[0] = "S";
  fields[2] = String(fakePid);
  fields[19] = "123456";
  const fakeChild = new EventEmitter();
  fakeChild.pid = fakePid;
  fakeChild.exitCode = null;
  fakeChild.signalCode = null;
  fakeChild.stdin = new EventEmitter();
  fakeChild.stdin.end = () => {};
  fakeChild.stdout = new EventEmitter();
  fakeChild.stderr = new EventEmitter();
  const originalRead = fs.readFileSync;
  const originalReadlink = fs.readlinkSync;
  const originalStat = fs.statSync;
  t.mock.method(childProcess, "spawn", () => fakeChild);
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "/proc/" + fakePid + "/stat"
    ? fakePid + " (fixture) " + fields.join(" ") : originalRead.call(fs, file, ...args));
  t.mock.method(fs, "readlinkSync", (file, ...args) => file === "/proc/" + fakePid + "/exe"
    ? executable : originalReadlink.call(fs, file, ...args));
  t.mock.method(fs, "statSync", (file, ...args) => file === "/proc/" + fakePid + "/exe"
    ? executableStat : originalStat.call(fs, file, ...args));
  syncBuiltinESMExports();
  let transport;
  try {
    transport = new StdioJsonRpcTransport({ command: executable, args: [], cwd: process.cwd(), env: {} });
    assert.equal(transport.hasExactLiveIdentity(), true);
    fakeChild.exitCode = 0;
    assert.equal(transport.hasExactLiveIdentity(), false);
    await assert.rejects(transport.ready(), /child-reaped/);
  } finally {
    transport?.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("a dead process state is not a live identity", async (t) => {
  const { EventEmitter } = await import("node:events");
  const executable = fs.realpathSync(process.execPath);
  const executableStat = fs.statSync(executable, { bigint: true });
  const originalRead = fs.readFileSync;
  const originalReadlink = fs.readlinkSync;
  const originalStat = fs.statSync;
  const originalSpawn = childProcess.spawn;
  for (const state of ["Z", "X", "x"]) {
    const fakePid = 987654321;
    const fields = Array(20).fill("0");
    fields[0] = state;
    fields[2] = String(fakePid);
    fields[19] = "123456";
    const fakeChild = new EventEmitter();
    fakeChild.pid = fakePid;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    fakeChild.stdin = new EventEmitter();
    fakeChild.stdin.end = () => {};
    fakeChild.stdout = new EventEmitter();
    fakeChild.stderr = new EventEmitter();
    t.mock.method(childProcess, "spawn", () => fakeChild);
    t.mock.method(fs, "readFileSync", (file, ...args) => file === "/proc/" + fakePid + "/stat"
      ? fakePid + " (fixture) " + fields.join(" ") : originalRead.call(fs, file, ...args));
    t.mock.method(fs, "readlinkSync", (file, ...args) => file === "/proc/" + fakePid + "/exe"
      ? executable : originalReadlink.call(fs, file, ...args));
    t.mock.method(fs, "statSync", (file, ...args) => file === "/proc/" + fakePid + "/exe"
      ? executableStat : originalStat.call(fs, file, ...args));
    syncBuiltinESMExports();
    let transport;
    try {
      transport = new StdioJsonRpcTransport({ command: executable, args: [], cwd: process.cwd(), env: {} });
      assert.equal(transport.identity, undefined, state);
      assert.equal(transport.hasExactLiveIdentity(), false, state);
      await assert.rejects(transport.ready({ timeoutMs: 100 }), /did not bind an exact process-group identity/, state);
    } finally {
      transport?.close();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
  assert.equal(typeof originalSpawn, "function");
});

test("a cached transport refuses readiness when the live identity is gone", async (t) => {
  const { EventEmitter } = await import("node:events");
  const executable = fs.realpathSync(process.execPath);
  const executableStat = fs.statSync(executable, { bigint: true });
  const originalRead = fs.readFileSync;
  const originalReadlink = fs.readlinkSync;
  const originalStat = fs.statSync;
  const fakePid = 987654322;
  const fields = Array(20).fill("0");
  fields[0] = "S";
  fields[2] = String(fakePid);
  fields[19] = "123456";
  const fakeChild = new EventEmitter();
  fakeChild.pid = fakePid;
  fakeChild.exitCode = null;
  fakeChild.signalCode = null;
  fakeChild.stdin = new EventEmitter();
  fakeChild.stdin.end = () => {};
  fakeChild.stdout = new EventEmitter();
  fakeChild.stderr = new EventEmitter();
  t.mock.method(childProcess, "spawn", () => fakeChild);
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "/proc/" + fakePid + "/stat"
    ? fakePid + " (fixture) " + fields.join(" ") : originalRead.call(fs, file, ...args));
  t.mock.method(fs, "readlinkSync", (file, ...args) => file === "/proc/" + fakePid + "/exe"
    ? executable : originalReadlink.call(fs, file, ...args));
  t.mock.method(fs, "statSync", (file, ...args) => file === "/proc/" + fakePid + "/exe"
    ? executableStat : originalStat.call(fs, file, ...args));
  syncBuiltinESMExports();
  let transport;
  try {
    transport = new StdioJsonRpcTransport({ command: executable, args: [], cwd: process.cwd(), env: {} });
    assert.equal(transport.hasExactLiveIdentity(), true);
    // A healthy second readiness call still succeeds.
    assert.equal(await transport.ready(), transport);
    // The number now names another process: the cached identity no longer holds.
    fields[19] = "999999";
    await assert.rejects(transport.ready({ timeoutMs: 100 }), /identity-mismatch/);
  } finally {
    transport?.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("the spawn options handed to spawn are the modelled object", async (t) => {
  const originalSpawn = childProcess.spawn;
  let received = null;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    received = options;
    return originalSpawn(command, args, options);
  });
  syncBuiltinESMExports();
  const transport = new StdioJsonRpcTransport({ command: '/usr/bin/sleep', args: ['30'],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: ['/usr/bin/sleep'] });
  try {
    assert.deepEqual(Object.keys(received).sort(), ['cwd', 'detached', 'env', 'stdio']);
    assert.equal(received.detached, true);
    assert.equal(Object.isFrozen(received), true);
    assert.doesNotThrow(() => assertModeledTrustedHostSpawnOptions(received));
    // An unexpected key on the real spawn options is refused.
    assert.throws(() => assertModeledTrustedHostSpawnOptions({ ...received, shell: true }),
      /ACP_REUSED_TRUSTED_HOST_SPAWN_OPTIONS_UNMODELED/);
    // A real launch whose spawn options carry an unmodelled value is refused
    // before the child is started.
    assert.throws(() => new StdioJsonRpcTransport({ command: '/usr/bin/sleep', args: ['30'],
      cwd: 'relative', env: { PATH: '/usr/bin:/bin' }, expectedExecutables: ['/usr/bin/sleep'] }),
      /ACP_REUSED_TRUSTED_HOST_SPAWN_OPTIONS_UNMODELED/);
  } finally {
    transport.close();
    await transport.reap({ exitGraceMs: 0, termGraceMs: 1000, killGraceMs: 1000 });
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
});

test("a device mount is limited to a device below /dev", async (t) => {
  const { pinOutputMountSources } = await import("./stdio-transport.mjs");
  const regular = ['/etc/hostname', '/etc/passwd'].find(candidate => fs.existsSync(candidate));
  assert.ok(regular, 'the host has a root-owned regular file to refuse');
  // A protected regular file is not a device and cannot be mounted as one.
  assert.throws(() => pinOutputMountSources(['--dev-bind', regular, '/tmp', '--', '/bin/true'], [],
    { assertMountsSafe() {} }), /ACP_OUTPUT_DEVICE_MOUNT_UNSAFE/);
  // A root session cannot use a device mount at all.
  t.mock.method(process, 'getuid', () => 0);
  assert.throws(() => pinOutputMountSources(['--dev-bind', '/dev/null', '/tmp', '--', '/bin/true'], [],
    { assertMountsSafe() {} }), /ACP_OUTPUT_DEVICE_MOUNT_UNSAFE/);
});

test("a reused checkout replaced between the authority check and the pin is refused", async (t) => {
  if (!fs.existsSync('/usr/bin/bwrap')) { t.skip('bubblewrap is unavailable'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-reused-pin-'));
  const checkout = path.join(root, 'checkout'), parent = path.join(root, 'outputs');
  fs.mkdirSync(checkout); fs.mkdirSync(parent);
  fs.writeFileSync(path.join(checkout, 'fixture'), 'approved');
  const binding = openAgentOutputFolder({ parentPath: parent, label: 'agent', assertGrant() {} });
  t.after(() => { binding.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let swapped = false;
  const authority = {
    target: checkout,
    assertCurrent() {
      if (swapped) return;
      swapped = true;
      // The checkout is replaced by another directory at the same path.
      fs.renameSync(checkout, `${checkout}-moved`);
      fs.mkdirSync(checkout);
    },
  };
  await assert.rejects(withReusedMountAuthority(authority, async () => withAgentOutputFolder(binding, async () =>
    new StdioJsonRpcTransport({ command: '/usr/bin/bwrap',
      args: ['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net', '--proc', '/proc',
        '--ro-bind', '/usr', '/usr', '--bind', checkout, '/workspace', '--', '/bin/true'],
      env: { PATH: '/usr/bin:/bin' } }))), /ACP_REUSED_MOUNT_TARGET_CHANGED/);
});

test("a reused launch without an output folder pins the checkout and starts", async (t) => {
  if (!fs.existsSync('/usr/bin/bwrap')) { t.skip('bubblewrap is unavailable'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-reused-pin-bare-ok-'));
  const checkout = path.join(root, 'checkout');
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, 'fixture'), 'approved');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let checks = 0;
  const transport = await withReusedMountAuthority({ target: checkout, assertCurrent() { checks++; } }, async () =>
    new StdioJsonRpcTransport({ command: '/usr/bin/bwrap',
      args: ['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net', '--proc', '/proc',
        '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--bind', checkout, '/workspace',
        '--', '/bin/sleep', '30'],
      env: { PATH: '/usr/bin:/bin' } }));
  try {
    await transport.ready();
    assert.ok(checks >= 1);
    assert.equal(transport.hasExactLiveIdentity(), true);
  } finally {
    transport.close();
    await transport.reap({ exitGraceMs: 0, termGraceMs: 1000, killGraceMs: 1000 });
  }
});

test("a reused checkout replaced between the authority check and the spawn is refused without an output folder", async (t) => {
  if (!fs.existsSync('/usr/bin/bwrap')) { t.skip('bubblewrap is unavailable'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-reused-pin-bare-'));
  const checkout = path.join(root, 'checkout');
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, 'fixture'), 'approved');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let swapped = false;
  const authority = {
    target: checkout,
    assertCurrent() {
      if (swapped) return;
      swapped = true;
      // The checkout is replaced by another directory at the same path.
      fs.renameSync(checkout, `${checkout}-moved`);
      fs.mkdirSync(checkout);
    },
  };
  // Without an output folder there is no ordinary mount pinning, so the
  // checkout is pinned on its own and the replacement is refused.
  await assert.rejects(withReusedMountAuthority(authority, async () =>
    new StdioJsonRpcTransport({ command: '/usr/bin/bwrap',
      args: ['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net', '--proc', '/proc',
        '--ro-bind', '/usr', '/usr', '--bind', checkout, '/workspace', '--', '/bin/true'],
      env: { PATH: '/usr/bin:/bin' } })), /ACP_REUSED_MOUNT_TARGET_CHANGED/);
});

// The native helper is the kernel handle for a host without a Python
// interpreter. It is built from the tracked source here, so no generated
// binary is ever committed.
function buildPidfdHelper(t) {
  const source = path.resolve(fileURLToPath(new URL(
    '../../linux-features/acp-task-ui/acp-pidfd-signal/pidfd-signal.c', import.meta.url)));
  if (!fs.existsSync(source)) return null;
  const probe = childProcess.spawnSync('cc', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return null;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-pidfd-helper-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binary = path.join(root, 'acp-pidfd-signal');
  const build = childProcess.spawnSync('cc',
    ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', source, '-o', binary], { encoding: 'utf8' });
  if (build.status !== 0) return null;
  const bytes = fs.readFileSync(binary);
  return { path: binary, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

// A group whose leader is still alive is signalled through the native helper,
// so the kernel resolves the group and a recycled group id is never a target.
test("a process group is terminated through the native pidfd helper", async (t) => {
  const helper = buildPidfdHelper(t);
  if (!helper) { t.skip('no C compiler for the native helper'); return; }
  const originalKill = process.kill;
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0) { signals.push([pid, signal]); return true; }
    return originalKill(pid, signal);
  });
  syncBuiltinESMExports();
  const script = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:child.pid}}));
    process.stdin.resume();`;
  // The interpreter route is pinned off for the whole launch, so the native
  // helper is the only route that can terminate the group.
  await withoutPidfdHelper(async () => {
    const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
      env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
      pidfdSignalHelper: helper });
    const message = new Promise(resolve => transport.onMessage(resolve));
    try {
      await transport.ready();
      const member = (await message).result.pid;
      assert.ok(Number.isSafeInteger(member));
      const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 2000, killGraceMs: 1000 });
      assert.deepEqual(signals, [], 'the group was signalled through the helper, not a numeric group');
      assert.equal(result.status, 'CONFIRMED_EMPTY');
      let alive = true;
      for (let attempt = 0; attempt < 40 && alive; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 50));
        try { originalKill(member, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
      }
      assert.equal(alive, false, 'the member of the group is gone with the leader');
    } finally {
      transport.close();
      t.mock.restoreAll(); syncBuiltinESMExports();
    }
  });
});

// A host whose native helper cannot use the pidfd route keeps the cleanup: the
// interpreter route is asked next, and the group is still terminated.
test("a native helper that cannot use the pidfd route falls back to the interpreter route", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-pidfd-stand-in-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, 'consulted');
  const standIn = path.join(root, 'acp-pidfd-signal');
  fs.writeFileSync(standIn, `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 11\n`, { mode: 0o755 });
  const helper = { path: standIn,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(standIn)).digest('hex') };
  const originalKill = process.kill;
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0) { signals.push([pid, signal]); return true; }
    return originalKill(pid, signal);
  });
  syncBuiltinESMExports();
  const script = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:child.pid}}));
    process.stdin.resume();`;
  const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
    pidfdSignalHelper: helper });
  const message = new Promise(resolve => transport.onMessage(resolve));
  try {
    await transport.ready();
    const member = (await message).result.pid;
    const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 2000, killGraceMs: 1000 });
    assert.equal(fs.existsSync(marker), true, 'the native helper was consulted');
    assert.deepEqual(signals, [], 'the group was not signalled numerically');
    assert.equal(result.status, 'CONFIRMED_EMPTY');
    let alive = true;
    for (let attempt = 0; attempt < 40 && alive; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      try { originalKill(member, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    }
    assert.equal(alive, false, 'the member of the group is gone with the leader');
  } finally {
    transport.close();
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
});

// A helper that is not the file it was verified as is not run. The cleanup
// keeps working through the next route.
test("a native helper whose digest does not match is refused", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-pidfd-tampered-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, 'consulted');
  const standIn = path.join(root, 'acp-pidfd-signal');
  fs.writeFileSync(standIn, `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });
  const originalKill = process.kill;
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0) { signals.push([pid, signal]); return true; }
    return originalKill(pid, signal);
  });
  syncBuiltinESMExports();
  const script = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:child.pid}}));
    process.stdin.resume();`;
  const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
    pidfdSignalHelper: { path: standIn, sha256: 'a'.repeat(64) } });
  const message = new Promise(resolve => transport.onMessage(resolve));
  try {
    await transport.ready();
    const member = (await message).result.pid;
    const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 2000, killGraceMs: 1000 });
    assert.equal(fs.existsSync(marker), false, 'the unverified helper was not run');
    assert.deepEqual(signals, [], 'the group was not signalled numerically');
    assert.equal(result.status, 'CONFIRMED_EMPTY');
    let alive = true;
    for (let attempt = 0; attempt < 40 && alive; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      try { originalKill(member, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    }
    assert.equal(alive, false, 'the member of the group is gone with the leader');
  } finally {
    transport.close();
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
});

test("a process group is terminated through a pidfd instead of a numeric group signal", async (t) => {
  const originalKill = process.kill;
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0) { signals.push([pid, signal]); return true; }
    return originalKill(pid, signal);
  });
  syncBuiltinESMExports();
  const script = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:child.pid}}));
    process.stdin.resume();`;
  const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
    env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
  const message = new Promise(resolve => transport.onMessage(resolve));
  try {
    await transport.ready();
    const member = (await message).result.pid;
    assert.ok(Number.isSafeInteger(member));
    const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 2000, killGraceMs: 1000 });
    assert.deepEqual(signals, [], 'the group was signalled through a pidfd, not a numeric group');
    assert.equal(result.status, 'CONFIRMED_EMPTY');
    let alive = true;
    for (let attempt = 0; attempt < 40 && alive; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      try { originalKill(member, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    }
    assert.equal(alive, false, 'the member of the group is gone with the leader');
  } finally {
    transport.close();
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
});

// Without any pidfd route the transport must refuse the numeric group signal.
// An orphaned member is reported as unproven instead of risking a signal to a
// group that a recycled id now names.
test("a host without any pidfd route refuses the numeric group signal and reports the residual", async (t) => {
  await withoutPidfdHelper(async () => {
    const originalKill = process.kill;
    const numericSignals = [];
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid < 0) { numericSignals.push([pid, signal]); return true; }
      return originalKill(pid, signal);
    });
    syncBuiltinESMExports();
    const script = `const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:child.pid}}));
      process.stdin.resume();`;
    const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
      env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath] });
    const message = new Promise(resolve => transport.onMessage(resolve));
    let leader = null, member = null;
    try {
      await transport.ready();
      leader = transport.identity.pid;
      member = (await message).result.pid;
      assert.equal(pidfdSignalGroup(leader, transport.identity.startTicks, 'SIGTERM'), 'unsupported');
      assert.equal(pidfdSignalGroupMembers(leader, 'SIGTERM'), 'unsupported');
      const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 100, killGraceMs: 100 });
      assert.deepEqual(numericSignals, [], 'no numeric group signal was sent');
      assert.equal(result.status, 'UNPROVEN');
      assert.ok(result.remainingMembers >= 1, 'the residual is reported, not hidden');
    } finally {
      transport.close();
      t.mock.restoreAll(); syncBuiltinESMExports();
      if (member !== null) { try { originalKill(member, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      if (leader !== null) { try { originalKill(-leader, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    }
  });
});

// A helper that answers "unsupported" to both the group and the per-member
// route (no pidfd support, or a helper that is not the expected program) must
// not unlock the numeric group signal either.
test("a helper that cannot use any pidfd route does not fall back to a numeric group signal", async (t) => {
  await withoutPidfdHelper(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-pidfd-unsupported-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const marker = path.join(root, 'consulted');
    const standIn = path.join(root, 'acp-pidfd-signal');
    fs.writeFileSync(standIn, `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 11\n`, { mode: 0o755 });
    const helper = { path: standIn,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(standIn)).digest('hex') };
    const originalKill = process.kill;
    const numericSignals = [];
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid < 0) { numericSignals.push([pid, signal]); return true; }
      return originalKill(pid, signal);
    });
    syncBuiltinESMExports();
    const script = `const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:child.pid}}));
      process.stdin.resume();`;
    const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
      env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
      pidfdSignalHelper: helper });
    const message = new Promise(resolve => transport.onMessage(resolve));
    let leader = null, member = null;
    try {
      await transport.ready();
      leader = transport.identity.pid;
      member = (await message).result.pid;
      const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 100, killGraceMs: 100 });
      assert.equal(fs.existsSync(marker), true, 'the declared helper was consulted');
      assert.deepEqual(numericSignals, [], 'no numeric group signal was sent');
      assert.equal(result.status, 'UNPROVEN');
    } finally {
      transport.close();
      t.mock.restoreAll(); syncBuiltinESMExports();
      if (member !== null) { try { originalKill(member, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      if (leader !== null) { try { originalKill(-leader, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    }
  });
});

// A kernel before 6.9 rejects PIDFD_SIGNAL_PROCESS_GROUP with EINVAL. The
// stand-in answers the three-argument group call the way that kernel does and
// delegates the four-argument process call to the real helper, so the fallback
// must terminate every member through identity-bound pidfds, not a numeric
// group signal.
test("a kernel without the process-group pidfd flag signals verified members instead", async (t) => {
  const helper = buildPidfdHelper(t);
  if (!helper) { t.skip('no C compiler for the native helper'); return; }
  await withoutPidfdHelper(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-pidfd-old-kernel-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const standIn = path.join(root, 'acp-pidfd-signal');
    fs.writeFileSync(standIn,
      `#!/bin/sh\nif [ "$#" -eq 3 ]; then exit 11; fi\nexec ${JSON.stringify(helper.path)} "$@"\n`,
      { mode: 0o755 });
    const wrapper = { path: standIn,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(standIn)).digest('hex') };
    const originalKill = process.kill;
    const numericSignals = [];
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid < 0) { numericSignals.push([pid, signal]); return true; }
      return originalKill(pid, signal);
    });
    syncBuiltinESMExports();
    const script = `const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:child.pid}}));
      process.stdin.resume();`;
    const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ['-e', script],
      env: { PATH: '/usr/bin:/bin' }, expectedExecutables: [process.execPath],
      pidfdSignalHelper: wrapper });
    const message = new Promise(resolve => transport.onMessage(resolve));
    try {
      await transport.ready();
      const member = (await message).result.pid;
      const result = await transport.reap({ exitGraceMs: 0, termGraceMs: 2000, killGraceMs: 1000 });
      assert.deepEqual(numericSignals, [], 'the group was signalled through per-member pidfds');
      assert.equal(result.status, 'CONFIRMED_EMPTY');
      let alive = true;
      for (let attempt = 0; attempt < 40 && alive; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 50));
        try { originalKill(member, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
      }
      assert.equal(alive, false, 'the member of the group is gone with the leader');
    } finally {
      transport.close();
      t.mock.restoreAll(); syncBuiltinESMExports();
    }
  });
});

// The interpreter route has the same per-member fallback. Call it directly so
// both routes are exercised against a real process group even on a kernel that
// supports the group flag.
test("the interpreter route signals verified group members one pidfd at a time", async (t) => {
  const script = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    console.log(child.pid);
    setInterval(()=>{},1000);`;
  const leader = childProcess.spawn(process.execPath, ['-e', script],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let member = null;
  try {
    member = await new Promise((resolve, reject) => {
      let buffered = '';
      leader.stdout.on('data', chunk => {
        buffered += String(chunk);
        const line = buffered.split('\n')[0].trim();
        if (/^\d+$/u.test(line)) resolve(Number(line));
      });
      leader.once('error', reject);
    });
    assert.ok(Number.isSafeInteger(member));
    const outcome = pidfdSignalGroupMembers(leader.pid, 'SIGTERM');
    if (outcome === 'unsupported') { t.skip('no pidfd interpreter route on this host'); return; }
    assert.equal(outcome, 'sent');
    let alive = true;
    for (let attempt = 0; attempt < 40 && alive; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      try { process.kill(member, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    }
    assert.equal(alive, false, 'the member of the group was signalled through its pidfd');
  } finally {
    try { process.kill(-leader.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
});

test("the pidfd helper refuses a leader whose start time does not match", async (t) => {
  const child = childProcess.spawn('/usr/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
  try {
    const raw = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8');
    const fields = raw.slice(raw.lastIndexOf(') ') + 2).trim().split(/\s+/);
    assert.equal(pidfdSignalGroup(child.pid, '1', 'SIGTERM'), 'mismatch');
    assert.doesNotThrow(() => process.kill(child.pid, 0), 'the process was not signalled');
  } finally {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
});
