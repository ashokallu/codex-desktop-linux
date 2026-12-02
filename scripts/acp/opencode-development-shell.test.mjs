import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildOpenCodeWorktreeSandboxArgs } from './opencode-adapter.mjs';
import { startOpenCodeShellBroker } from './opencode-shell-broker.mjs';
import { createOpenCodePermissionController } from './opencode-tool-contract.mjs';
import { openCodeShellFixture, OPENCODE_SHELL_FILE, OPENCODE_SHELL_ARTIFACT, OPENCODE_CANCEL_MARKER, openCodeShellCommand } from './opencode-shell.fixture.mjs';

test('failed shell broker initialization closes its listener and removes only its owned socket', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-shell-init-'));
  const workspace = path.join(root, 'workspace'), socketPath = path.join(root, 'shell.sock');
  fs.mkdirSync(workspace);
  const chmod = fs.chmodSync;
  try {
    fs.chmodSync = (...args) => {
      if (typeof args[0] === 'string' && args[0].startsWith('/proc/self/fd/') && path.basename(args[0]) === 'socket')
        throw Error('synthetic chmod failure');
      return chmod(...args);
    };
    await assert.rejects(startOpenCodeShellBroker({ socketPath, workspace, gitPlaceholder: root }), /synthetic chmod failure/);
    assert.equal(fs.existsSync(socketPath), false);
    await new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      socket.once('connect', () => { socket.destroy(); reject(Error('failed broker still accepts clients')); });
      socket.once('error', error => { assert.equal(error.code, 'ENOENT'); resolve(); });
    });
  } finally { fs.chmodSync = chmod; fs.rmSync(root, { recursive: true, force: true }); }
});

test('shell listener publishes through an unlinked alias and closes its descriptor', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-shell-alias-'));
  const workspace = path.join(root, 'workspace'), socketPath = path.join(root, 'shell.sock');
  fs.mkdirSync(workspace);
  const originalMkdtemp = fs.mkdtempSync, originalOpen = fs.openSync, originalClose = fs.closeSync;
  const aliasDirs = [], aliasFds = [], closedFds = new Set();
  let broker = null;
  try {
    fs.mkdtempSync = (prefix, ...args) => {
      const result = originalMkdtemp(prefix, ...args);
      if (path.basename(prefix) === '.socket-alias-') aliasDirs.push(result);
      return result;
    };
    fs.openSync = (file, flags, ...rest) => {
      const fd = originalOpen(file, flags, ...rest);
      if (typeof file === 'string' && path.basename(file).startsWith('.socket-alias-') &&
          typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) aliasFds.push(fd);
      return fd;
    };
    fs.closeSync = fd => {
      if (aliasFds.includes(fd)) closedFds.add(fd);
      return originalClose(fd);
    };
    broker = await startOpenCodeShellBroker({ socketPath, workspace, gitPlaceholder: root });
    assert.equal(aliasDirs.length, 1);
    assert.equal(aliasFds.length, 1);
    assert.equal(fs.existsSync(aliasDirs[0]), false);
    assert.throws(() => fs.writeFileSync(path.join(aliasDirs[0], 'socket'), 'recreated', { flag: 'wx' }),
      { code: 'ENOENT' });
    const socket = net.createConnection(socketPath);
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    const closed = new Promise(resolve => socket.once('close', resolve));
    socket.destroy();
    await closed;
    const result = await broker.close();
    broker = null;
    assert.equal(result.socketRemoved, true);
    assert.equal(fs.existsSync(socketPath), false);
    assert.equal(closedFds.size, 1);
    assert.throws(() => fs.fstatSync(aliasFds[0]), { code: 'EBADF' });
  } finally {
    if (broker) await broker.close();
    fs.mkdtempSync = originalMkdtemp; fs.openSync = originalOpen; fs.closeSync = originalClose;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shell startup publication collision preserves the public replacement and closes its listener', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-shell-public-collision-'));
  const workspace = path.join(root, 'workspace'), socketPath = path.join(root, 'shell.sock');
  fs.mkdirSync(workspace);
  const originalLink = fs.linkSync, originalListen = net.Server.prototype.listen, servers = [];
  try {
    net.Server.prototype.listen = function (...args) { servers.push(this); return originalListen.apply(this, args); };
    fs.linkSync = (source, target) => {
      if (target === socketPath) fs.writeFileSync(target, 'test-owned shell', { flag: 'wx' });
      return originalLink(source, target);
    };
    await assert.rejects(startOpenCodeShellBroker({ socketPath, workspace, gitPlaceholder: root }), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(socketPath, 'utf8'), 'test-owned shell');
    assert.equal(servers.filter(server => server.listening).length, 0);
  } finally {
    fs.linkSync = originalLink; net.Server.prototype.listen = originalListen;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shell startup publication collision preserves a replaced alias directory and closes its listener', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-shell-alias-replaced-'));
  const workspace = path.join(root, 'workspace'), socketPath = path.join(root, 'shell.sock');
  fs.mkdirSync(workspace);
  const originalMkdtemp = fs.mkdtempSync, originalUnlink = fs.unlinkSync, originalListen = net.Server.prototype.listen;
  const servers = [];
  let aliasDir = null, preserved = null, replacementMarker = null;
  try {
    net.Server.prototype.listen = function (...args) { servers.push(this); return originalListen.apply(this, args); };
    fs.mkdtempSync = (prefix, ...args) => {
      const result = originalMkdtemp(prefix, ...args);
      if (path.basename(prefix) === '.socket-alias-') aliasDir = result;
      return result;
    };
    fs.unlinkSync = file => {
      const result = originalUnlink(file);
      if (!preserved && typeof file === 'string' && file.startsWith('/proc/self/fd/') && path.basename(file) === 'socket') {
        preserved = `${aliasDir}.preserved`;
        fs.renameSync(aliasDir, preserved);
        fs.mkdirSync(aliasDir);
        replacementMarker = path.join(aliasDir, 'replacement');
        fs.writeFileSync(replacementMarker, 'test-owned replacement');
      }
      return result;
    };
    await assert.rejects(startOpenCodeShellBroker({ socketPath, workspace, gitPlaceholder: root }),
      /OPENCODE_SHELL_STARTUP_CLEANUP_UNCONFIRMED/u);
    assert.ok(preserved, 'the fixture must replace the alias directory before cleanup');
    assert.equal(fs.readFileSync(replacementMarker, 'utf8'), 'test-owned replacement');
    assert.equal(fs.existsSync(socketPath), false);
    assert.equal(servers.filter(server => server.listening).length, 0);
  } finally {
    fs.mkdtempSync = originalMkdtemp; fs.unlinkSync = originalUnlink; net.Server.prototype.listen = originalListen;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-shell-')), workspace = path.join(root, 'workspace'), runRoot = path.join(root, 'run');
  for (const dir of [workspace, ...['config', 'data', 'cache', 'state', 'bridge/dev-shell', 'workspace-git-placeholder/.git'].map(p => path.join(runRoot, p))]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(workspace, '.git')); fs.writeFileSync(path.join(workspace, '.git/HEAD'), 'host metadata must stay hidden');
  fs.writeFileSync(path.join(runRoot, 'data/provider-key'), 'synthetic-private-key');
  fs.copyFileSync(new URL('./opencode-development-shell.sh', import.meta.url), path.join(runRoot, 'bridge/dev-shell/bash'));
  fs.chmodSync(path.join(runRoot, 'bridge/dev-shell/bash'), 0o500);
  fs.copyFileSync(new URL('./opencode-shell-client.py', import.meta.url), path.join(runRoot, 'bridge/dev-shell/client.py'));
  const broker = await startOpenCodeShellBroker({ socketPath: path.join(runRoot, 'bridge/sh.sock'), workspace,
    gitPlaceholder: path.join(runRoot, 'workspace-git-placeholder/.git') });
  t.after(async () => { assert.equal((await broker.close()).remainingMembers, 0); fs.rmSync(root, { recursive: true, force: true }); });
  const args = buildOpenCodeWorktreeSandboxArgs({ binary: '/usr/bin/true', runRoot, worktree: { path: workspace, wholeWorkingTree: true, independentClone: true, allowedMounts: [] } });
  args.splice(args.indexOf('--') + 1, args.length, '/bridge/dev-shell/bash', '-c');
  let seq = 0;
  const allow = command => broker.allow({ jobId: 'job', sessionId: 'session', callId: String(++seq), command, timeout: 10000 });
  return { root, workspace, args, broker, allow, run: async cmd => { allow(cmd); return (await promisify(execFile)('/usr/bin/bwrap', [...args, cmd], { encoding: 'utf8', env: { ...process.env, SYNTHETIC_SECRET: 'do-not-inherit' }, timeout: 10000 })).stdout; } };
}
test('production approved broker runs Node validation/subprocesses without provider secrets, host paths or network', async t => {
  const f = await fixture(t), nonce = 'a'.repeat(32);
  fs.mkdirSync(path.join(f.workspace, 'output')); fs.writeFileSync(path.join(f.workspace, 'output/value.txt'), 'first\n');
  fs.writeFileSync(path.join(f.workspace, OPENCODE_SHELL_FILE), openCodeShellFixture({ nonce }));
  await f.run(openCodeShellCommand('first'));
  assert.match(fs.readFileSync(path.join(f.workspace, OPENCODE_SHELL_ARTIFACT), 'utf8'), /^[a-f0-9]{32}:SHELL:[a-f0-9]{32}\n$/);
  fs.writeFileSync(path.join(f.workspace, 'output/value.txt'), 'revised\n'); await f.run(openCodeShellCommand('followup'));
  assert.match(fs.readFileSync(path.join(f.workspace, OPENCODE_SHELL_ARTIFACT), 'utf8'), /:FOLLOWUP\n$/);
  await f.run("node -e 'const fs=require(\"fs\"),cp=require(\"child_process\"); for(const p of [\"/data/provider-key\",\"/config\",\"/bridge\",\"/opt/opencode\",\"/home/sandbox\"]) if(fs.existsSync(p)) throw Error(p); if(process.env.SYNTHETIC_SECRET||process.env.HTTPS_PROXY) throw Error(\"env\"); cp.execFileSync(process.execPath,[\"-e\",\"process.exit(0)\"]);'");
  await assert.rejects(f.run('printf changed > /workspace/.git/config'));
  const net = await f.run("node -e 'const s=require(\"net\").connect({host:\"1.1.1.1\",port:443}); s.on(\"connect\",()=>process.exit(1)); s.on(\"error\",()=>process.exit(0)); setTimeout(()=>process.exit(2),1000);'");
  assert.equal(net, '');
});
test('cancelling the outer shell reaps a real foreground subprocess', async t => {
  const f = await fixture(t), nonce = 'b'.repeat(32); fs.writeFileSync(path.join(f.workspace, OPENCODE_SHELL_FILE), openCodeShellFixture({ nonce }));
  f.allow(openCodeShellCommand('cancel'));
  const child = spawn('/usr/bin/bwrap', [...f.args, openCodeShellCommand('cancel')], { stdio: ['ignore', 'pipe', 'pipe'] });
  const done = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const marker = path.join(f.workspace, OPENCODE_CANCEL_MARKER);
  const activeMarker = new RegExp('^' + nonce + ':ACTIVE:[a-f0-9]{32}\\n$');
  try {
    // writeFile creates the path before its contents become observable.
    for (let i = 0; i < 200 && child.exitCode === null &&
      !(fs.existsSync(marker) && activeMarker.test(fs.readFileSync(marker, 'utf8'))); i++)
      await new Promise(r => setTimeout(r, 10));
    assert.match(fs.readFileSync(marker, 'utf8'), activeMarker);
    child.kill('SIGTERM'); const result = await done; assert.ok(result.signal || result.code !== 0);
    await f.broker.close();
    // Namespace PID 1 termination kills every remaining process. No
    // host process may retain the fixture cwd after close.
    const holders = fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).filter(p => { try { return fs.readlinkSync('/proc/' + p + '/cwd').startsWith(f.root); } catch { return false; } });
    assert.deepEqual(holders, []);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await done; }
});
test('socket requests cannot mint approval, replay it, or use an expired job', async t => {
  const f = await fixture(t), command = 'printf approved';
  const run = () => promisify(execFile)('/usr/bin/bwrap', [...f.args, command], { timeout: 10000 });
  await assert.rejects(run());
  f.broker.allow({ jobId: 'job', sessionId: 'session', callId: 'once', command });
  assert.equal((await run()).stdout, 'approved');
  await assert.rejects(run());
  assert.throws(() => f.broker.allow({ jobId: 'job', sessionId: 'session', callId: 'once', command }), /REPLAY/);
  let active = true;
  f.broker.allow({ jobId: 'job', sessionId: 'session', callId: 'expired', command, check: () => active }); active = false;
  await assert.rejects(run());
  const first = await f.broker.close(); assert.deepEqual(await f.broker.close(), first);
});

test('a zero-timeout OpenCode request runs through the bounded shell broker', async t => {
  const f = await fixture(t), command = 'printf bounded';
  const owner = { jobId: 'job', sessionId: 'session', phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const tool = { sessionUpdate: 'tool_call', toolCallId: 'zero-timeout', kind: 'execute',
    status: 'pending', rawInput: { command, cwd: '/workspace', timeout: 0 }, locations: [] };
  const controller = createOpenCodePermissionController(f.workspace, f.broker);
  controller.observe(tool, owner);
  assert.equal(controller.decide({ sessionId: 'session', toolCall: tool,
    options: [{ optionId: 'once', kind: 'allow_once' }] }, owner), 'once');
  const result = await promisify(execFile)('/usr/bin/bwrap', [...f.args, command], { timeout: 10000 });
  assert.equal(result.stdout, 'bounded');
  assert.equal(f.broker.snapshot().pending, 0);
});
// Sends one shell request to the broker socket and folds its frames into a reply.
async function shellReply(socketPath, request) {
  const frames = await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath), rows = []; let buffer = '';
    socket.setEncoding('utf8');
    socket.once('error', reject);
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', chunk => {
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        rows.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1);
      }
    });
    socket.once('close', () => resolve(rows));
  });
  return frames.reduce((reply, row) => {
    if (typeof row.stdout === 'string') reply.stdout += Buffer.from(row.stdout, 'base64').toString('utf8');
    if (Number.isInteger(row.exit)) reply.exit = row.exit;
    if (typeof row.reason === 'string') reply.reason = row.reason;
    return reply;
  }, { stdout: '', exit: null, reason: null });
}
test('shell cwd admits the sandbox /tmp root, refuses unsafe spellings, and reports a missing directory', async t => {
  const f = await fixture(t), socketPath = path.join(f.root, 'run/bridge/sh.sock');
  let seq = 0;
  const permit = (command, cwd) => f.broker.allow({ jobId: 'job', sessionId: 'session', callId: `cwd-${++seq}`, command, cwd });
  for (const cwd of ['/workspace', '/workspace/output', '/tmp', '/tmp/work']) permit('true', cwd);
  for (const cwd of ['/', '/etc', '/tmpx', '/tmp/', '/tmp/../workspace', '/tmp//work', '/tmp/./work', '/workspace/', '/tmp/.git', '/tmp/a\nb'])
    assert.throws(() => permit('true', cwd), { message: 'OPENCODE_SHELL_CWD_INVALID' });
  permit('pwd', '/tmp');
  assert.deepEqual(await shellReply(socketPath, { command: 'pwd', cwd: '/tmp' }), { stdout: '/tmp\n', exit: 0, reason: null });
  permit('printf never', '/workspace/missing');
  assert.deepEqual(await shellReply(socketPath, { command: 'printf never', cwd: '/workspace/missing' }),
    { stdout: '', exit: 126, reason: 'shell-cwd-missing' });
});
test('scratch-backed shell /tmp enters the bound scratch and refuses a missing or linked directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-shell-scratch-'));
  const workspace = path.join(root, 'workspace'), gitPlaceholder = path.join(root, 'git');
  const scratchDir = path.join(root, 'scratch'), socketPath = path.join(root, 'shell.sock');
  let broker = null;
  try {
    fs.mkdirSync(workspace); fs.mkdirSync(gitPlaceholder);
    fs.mkdirSync(scratchDir, { mode: 0o700 }); fs.mkdirSync(path.join(scratchDir, 'work'));
    fs.symlinkSync(workspace, path.join(scratchDir, 'linked'));
    broker = await startOpenCodeShellBroker({ socketPath, workspace, gitPlaceholder, scratchDir });
    let seq = 0;
    const permit = (command, cwd) => broker.allow({ jobId: 'job', sessionId: 'session', callId: `scratch-${++seq}`, command, cwd });
    permit('pwd', '/tmp/work');
    assert.deepEqual(await shellReply(socketPath, { command: 'pwd', cwd: '/tmp/work' }), { stdout: '/tmp/work\n', exit: 0, reason: null });
    permit('printf never', '/tmp/missing');
    assert.deepEqual(await shellReply(socketPath, { command: 'printf never', cwd: '/tmp/missing' }),
      { stdout: '', exit: 126, reason: 'shell-cwd-missing' });
    permit('printf never', '/tmp/linked');
    assert.deepEqual(await shellReply(socketPath, { command: 'printf never', cwd: '/tmp/linked' }),
      { stdout: '', exit: 126, reason: 'shell-cwd-changed' });
  } finally {
    if (broker) await broker.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('OpenCode native shell enters the sandbox /tmp root only after approval, and the bridge and broker refuse a /tmp descendant', async t => {
  const f = await fixture(t), controller = createOpenCodePermissionController(f.workspace, f.broker);
  const owner = { jobId: 'job', sessionId: 'session', phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const socketPath = path.join(f.root, 'run/bridge/sh.sock');
  // Run argv in the OpenCode sandbox with its working directory set to `directory`.
  const enter = (directory, argv) => {
    const args = f.args.slice(0, -2);
    args[args.indexOf('--chdir') + 1] = directory;
    return promisify(execFile)('/usr/bin/bwrap', [...args, ...argv], { encoding: 'utf8', timeout: 10000 });
  };
  const tmpRoot = { sessionUpdate: 'tool_call', toolCallId: 'tmp-root', kind: 'execute', status: 'pending',
    rawInput: { command: 'pwd', cwd: '/tmp' }, locations: [] };
  controller.observe(tmpRoot, owner);
  assert.equal(controller.decide({ sessionId: 'session', toolCall: tmpRoot,
    options: [{ optionId: 'once', kind: 'allow_once' }] }, owner), 'once');
  assert.equal((await enter('/tmp', ['/bridge/dev-shell/bash', '-c', 'pwd'])).stdout, '/tmp\n');
  // The bridge refuses a descendant before it contacts the broker, so the permit is never consumed.
  f.broker.allow({ jobId: 'job', sessionId: 'session', callId: 'descendant', command: 'pwd', cwd: '/tmp/acp-descendant' });
  await assert.rejects(enter('/tmp', ['/bin/sh', '-c', 'mkdir /tmp/acp-descendant && cd /tmp/acp-descendant && exec /bridge/dev-shell/bash -c pwd']), { code: 126 });
  assert.equal(f.broker.snapshot().pending, 1);
  // A direct broker request for the descendant is reported missing without starting a sandbox.
  assert.deepEqual(await shellReply(socketPath, { command: 'pwd', cwd: '/tmp/acp-descendant' }),
    { stdout: '', exit: 126, reason: 'shell-cwd-missing' });
});
// The broker checks the mount set before it awaits the system resolver, and
// bubblewrap resolves a path source when it starts. The sources are pinned
// before that await, so a same-UID swap in the gap cannot change which
// directory the sandbox mounts.
test('a shell mount source swapped between the mount check and the spawn is mounted from the pinned inode', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-shell-swap-'));
  const workspace = path.join(root, 'workspace'), gitPlaceholder = path.join(root, 'git');
  const socketPath = path.join(root, 'shell.sock');
  let broker = null;
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.mkdirSync(workspace); fs.mkdirSync(gitPlaceholder);
    fs.writeFileSync(path.join(gitPlaceholder, 'marker'), 'original');
    const checks = [];
    const outputFolder = {
      mountPoint: '/agent-output', fd, childPath: root,
      assertCurrent() {},
      assertMountsSafe() { checks.push(true); },
    };
    broker = await startOpenCodeShellBroker({ socketPath, workspace, gitPlaceholder, outputFolder });
    let calls = 0;
    broker.allow({ jobId: 'job', sessionId: 'session', callId: 'swap', command: 'cat /workspace/.git/marker',
      cwd: '/workspace', check: () => {
        calls += 1;
        // The third check runs after the await that resolves the system
        // bubblewrap, so the swap lands in the gap between the check and the
        // spawn.
        if (calls === 3) {
          fs.renameSync(gitPlaceholder, `${gitPlaceholder}-moved`);
          fs.mkdirSync(gitPlaceholder);
        }
        return true;
      } });
    const reply = await shellReply(socketPath, { command: 'cat /workspace/.git/marker', cwd: '/workspace' });
    assert.equal(reply.stdout, 'original', 'the sandbox mounted the pinned directory');
    assert.equal(reply.exit, 0);
    assert.equal(checks.length, 1, 'the mount set is checked once, before the await');
  } finally {
    if (broker) await broker.close();
    fs.closeSync(fd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
