// P01 provider-free feasibility fixture for the configured Codex Bubblewrap
// -> StdioJsonRpcTransport -> Desktop-owned gate helper -> fake ACP target
// seam. It owns no production authority: the gate helper stays source-only,
// no route is enabled, no admission or signature is touched, and no provider
// is contacted (the sandbox has --unshare-net and the target is a local fake).
//
// Run through run-guarded-command.js with a checked, private disk-backed
// TMPDIR. The test reports its binary and kernel observations to the guarded
// log; the command guard, not this fixture, supplies the execution receipt.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { access, chmod, copyFile, mkdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { checkSocketWorkspace } from '../../../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';
import { codexSandboxArgs as productionCodexSandboxArgs } from '../host-codex-runtime.mjs';
import { createChildTaskStore } from '../child-task-store-v2.mjs';
import { beginHeldWriterScope } from '../host-writer-scope.mjs';
import { parseProcStat } from '../host-writer-release-producer.mjs';
import { StdioJsonRpcTransport } from '../../../scripts/acp/stdio-transport.mjs';
import { resolveSystemExecutable } from '../host-system-runtime.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE_SOURCE = path.join(HERE, 'gate.c');
const FAKE_TARGET = path.join(HERE, 'fixtures', 'fake-acp-target.mjs');
const FAKE_DESCENDANT = path.join(HERE, 'fixtures', 'fake-detached-descendant.mjs');
// Match the production writer-gate mount while supplying a synthetic CLI.
function codexSandboxArgs(files, ...rest) {
  const args = productionCodexSandboxArgs({ codex: process.execPath, socat: '/usr/bin/socat', ...files }, ...rest);
  const mounts = ['--ro-bind', path.join(files.root, 'scope-gate'), '/opt/acp-writer-scope-gate'];
  if (existsSync(path.join(files.root, 'fixtures'))) {
    mounts.push('--ro-bind', path.join(files.root, 'fixtures'), '/opt/codex-acp/fixtures');
  }
  args.splice(args.indexOf('--'), 0, ...mounts);
  return args;
}

const READY = 'ACP-SCOPE-GATE/1 READY\n';
const SANDBOX_ENV = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };

// Exercise the Bubblewrap actually resolved from the user's installation.
const configuredPath = await resolveSystemExecutable('bwrap');

// Scratch stays inside the guard's declared TMPDIR role; a checked workspace
// alone is not evidence that the command itself ran through the guard.
assert.ok(process.env.TMPDIR, 'a checked private TMPDIR is required');
const inheritedRunTmpdir = checkSocketWorkspace(process.env.TMPDIR);
const scratch = mkdtempSync(path.join(inheritedRunTmpdir.tmpdir, 'p01-'));
const workspace = checkSocketWorkspace(scratch);
const scratchIdentity = lstatSync(scratch, { bigint: true });
let cleanupConfirmed = true;
const liveTransports = new Set();
const evidence = { inheritedRunTmpdir, guardWorkspace: workspace };

after(async () => {
  if (!cleanupConfirmed || liveTransports.size) throw Error('fixture process cleanup unconfirmed; scratch retained');
  const current = lstatSync(scratch, { bigint: true });
  if (!current.isDirectory() || current.isSymbolicLink() || current.uid !== BigInt(process.getuid()) ||
      current.dev !== scratchIdentity.dev || current.ino !== scratchIdentity.ino || realpathSync(scratch) !== scratch)
    throw Error('fixture scratch identity changed; scratch retained');
  await rm(scratch, { recursive: true });
});

async function reapFixture(transport) {
  try {
    transport.close();
    const result = await transport.reap();
    if (result.status !== 'CONFIRMED_EMPTY') throw Error('fixture transport cleanup unconfirmed');
    liveTransports.delete(transport);
  } catch (error) { cleanupConfirmed = false; throw error; }
}

const liveSha256 = existsSync(configuredPath)
  ? createHash('sha256').update(readFileSync(configuredPath)).digest('hex') : null;
const version = spawnSync(configuredPath, ['--version'], { encoding: 'utf8' });
const pkg = spawnSync('dpkg-query', ['-W', '-f=${Package} ${Version} ${Status}', 'bubblewrap'], { encoding: 'utf8' });
evidence.configured = {
  path: configuredPath,
  liveSha256,
  version: version.status === 0 ? version.stdout.trim() : `unavailable: ${version.stderr || version.error?.message}`,
  package: pkg.status === 0 ? pkg.stdout.trim() : `unavailable: ${pkg.stderr || pkg.error?.message}`,
  arch: process.arch,
  kernel: os.release(),
  bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
  unprivilegedUsernsClone: existsSync('/proc/sys/kernel/unprivileged_userns_clone')
    ? readFileSync('/proc/sys/kernel/unprivileged_userns_clone', 'utf8').trim() : null,
  maxUserNamespaces: readFileSync('/proc/sys/user/max_user_namespaces', 'utf8').trim(),
};

// Disposable compiler invocation for the test-only helper; not a product build.
const gateBinary = path.join(workspace.tmpdir, 'scope-gate');
const compile = spawnSync('cc',
  ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-static', GATE_SOURCE, '-o', gateBinary],
  { encoding: 'utf8', timeout: 15000 });
evidence.gateCompile = { ok: compile.status === 0 };
let gateSha256 = null;
if (compile.status !== 0) evidence.gateCompile.stderr = String(compile.stderr || compile.error?.message).slice(0, 2000);
else {
  gateSha256 = createHash('sha256').update(readFileSync(gateBinary)).digest('hex');
  const headers = spawnSync('readelf', ['-l', gateBinary], { encoding: 'utf8', timeout: 5000 });
  evidence.gateCompile.staticNoInterp = headers.status === 0 && !/\bINTERP\b/u.test(headers.stdout);
  evidence.gateSha256 = gateSha256;
}

function elfMachine(file) {
  const bytes = readFileSync(file);
  return bytes.length >= 20 && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
    bytes[4] === 2 && bytes[5] === 1 ? bytes.readUInt16LE(18) : null;
}
const expectedMachine = { x64: 62, arm64: 183 }[process.arch] ?? null;
evidence.configured.machine = liveSha256 ? elfMachine(configuredPath) : null;
evidence.gateCompile.machine = compile.status === 0 ? elfMachine(gateBinary) : null;

let chainHold = null;
if (!liveSha256) chainHold = `HOLD: configured executable ${configuredPath} is absent on this host`;
else if (expectedMachine === null) chainHold = `HOLD: unsupported test architecture ${process.arch}`;
else if (evidence.configured.machine !== expectedMachine) chainHold = 'HOLD: configured bubblewrap ELF architecture differs';
else if (compile.status !== 0) chainHold = `HOLD: disposable gate compile failed: ${evidence.gateCompile.stderr}`;
else if (!evidence.gateCompile.staticNoInterp) chainHold = 'HOLD: disposable gate compile is not a static no-INTERP executable';
else if (evidence.gateCompile.machine !== expectedMachine) chainHold = 'HOLD: disposable helper ELF architecture differs';
evidence.chainHold = chainHold;
const skipChain = chainHold || false;

async function absent(file) {
  await assert.rejects(access(file), { code: 'ENOENT' });
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw Error(`timed out waiting for ${label}`);
}

// Resolve only direct children of this fixture's observed namespace init. The
// final fixture process reparents there after its intermediate parent exits.
// This is a bounded point observation, not a complete process-scope scanner.
async function findReparentedChild(initPid, namespace, namespacePid) {
  const raw = await readFile(`/proc/${initPid}/task/${initPid}/children`, 'utf8');
  const children = raw.trim() ? raw.trim().split(/\s+/u) : [];
  if (children.length > 4096 || children.some(pid => !/^[1-9][0-9]*$/u.test(pid))) {
    throw Error('fixture init children are unreadable or exceed the bound');
  }
  for (const pid of children) {
    try {
      if (await readlink(`/proc/${pid}/ns/pid`) !== namespace) continue;
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const ids = /^NSpid:\s+([0-9\s]+)$/mu.exec(status)?.[1].trim().split(/\s+/u).map(Number);
      if (!ids || ids.at(-1) !== namespacePid) continue;
      const stat = parseProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
      if (!stat || stat.pid !== Number(pid) || await readlink(`/proc/${pid}/ns/pid`) !== namespace) {
        throw Error('fixture child identity changed during observation');
      }
      return stat;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') throw error;
    }
  }
  return null;
}

async function observedProcessGone(identity) {
  try {
    const current = parseProcStat(await readFile(`/proc/${identity.pid}/stat`, 'utf8'));
    if (!current) throw Error('fixture child identity is unreadable');
    return current.startTicks !== identity.startTicks;
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ESRCH') return true;
    throw error;
  }
}

// Builds the real configured Codex sandbox argv around the gate helper and the
// fake ACP target, with a writable isolated-worktree mount so the marker file
// is observable on the host.
async function chainArgs(t, name) {
  const closure = path.join(workspace.tmpdir, `${name}-closure`);
  const project = path.join(workspace.tmpdir, `${name}-project`);
  const auth = path.join(workspace.tmpdir, `${name}-auth.json`);
  await mkdir(path.join(closure, 'fixtures'), { recursive: true });
  await mkdir(path.join(closure, 'node_modules'), { recursive: true });
  await mkdir(path.join(project, '.git'), { recursive: true });
  await copyFile(gateBinary, path.join(closure, 'scope-gate'));
  await chmod(path.join(closure, 'scope-gate'), 0o555);
  await copyFile(FAKE_TARGET, path.join(closure, 'fixtures', 'fake-acp-target.mjs'));
  await writeFile(auth, '{}');
  const args = codexSandboxArgs({ root: closure, node: process.execPath,
    codex: process.execPath, socat: '/usr/bin/socat', auth },
    ['/opt/acp-writer-scope-gate', '/opt/codex-adapter-node', '/opt/codex-acp/fixtures/fake-acp-target.mjs', '/workspace/target-ran'],
    null, { targetMode: 'isolated-worktree', target: project,
      worktree: { path: project, lifecycleState: 'active' } });
  return { args, closure, project, markerHost: path.join(project, 'target-ran') };
}

test('configured bwrap executable, kernel and guard workspace are identified from live state', (t) => {
  const c = evidence.configured;
  t.diagnostic(`configured executable: ${c.path}`);
  t.diagnostic(`live   sha256: ${c.liveSha256}`);
  t.diagnostic(`bwrap version: ${c.version}; package: ${c.package}`);
  t.diagnostic(`kernel: ${c.kernel} ${c.arch}; boot_id: ${c.bootId}`);
  t.diagnostic(`unprivileged_userns_clone=${c.unprivilegedUsernsClone} max_user_namespaces=${c.maxUserNamespaces}`);
  t.diagnostic(`guard workspace: ${JSON.stringify(evidence.guardWorkspace)}`);
  assert.ok(c.path.startsWith('/'), 'configured executable must be an absolute host path');
  assert.match(c.liveSha256 ?? '', /^[a-f0-9]{64}$/u, 'the live configured executable must be observable');
  assert.match(c.kernel, /^\d+\.\d+\.\d+/, 'a kernel release must be observable');
  assert.match(c.bootId, /^[a-f0-9-]{8,64}$/u, 'a boot id must be observable');
  assert.equal(evidence.guardWorkspace.diskBacked, true, 'fixture scratch TMPDIR must be disk-backed');
  assert.equal(evidence.guardWorkspace.privateDirectory, true, 'fixture scratch TMPDIR must be private');
  assert.ok(evidence.guardWorkspace.tmpdirBytes <= 50, 'guard path budget must hold');
  assert.equal(evidence.inheritedRunTmpdir.diskBacked, true, 'the run TMPDIR must be checked and disk-backed');
  if (chainHold) t.diagnostic(chainHold);
});

test('held gate strips the ready frame, proves pre-release nonexecution, then releases into immediate fake ACP output', { skip: skipChain, timeout: 30000 }, async (t) => {
  const { args, closure, project, markerHost } = await chainArgs(t, 'chain');
  evidence.sandboxFlags = {
    disableUserns: args.includes('--disable-userns'),
    unsharePid: args.includes('--unshare-pid'),
    unshareNet: args.includes('--unshare-net'),
    dieWithParent: args.includes('--die-with-parent'),
  };
  t.diagnostic(`sandbox flags: ${JSON.stringify(evidence.sandboxFlags)}`);
  const transport = new StdioJsonRpcTransport({ command: configuredPath, args,
    env: { ...SANDBOX_ENV }, captureBubblewrapInfo: true, observeScopeGate: true });
  liveTransports.add(transport);
  const frames = [];
  let announce;
  const closed = new Promise((resolve) => { announce = resolve; });
  transport.onMessage((frame) => frames.push(frame));
  transport.onClose(announce);
  try {
    await transport.ready({ timeoutMs: 5000 });
    assert.equal(transport.identity.executable, await realpath(configuredPath),
      'the transport child must be the configured bubblewrap binary');
    const [readyObserved, info] = await Promise.all([
      transport.readScopeGateReady({ timeoutMs: 5000 }),
      transport.readBubblewrapInfo({ timeoutMs: 5000 }),
    ]);
    // Observation, not proof: the bounded helper view binds digest/inode/ns.
    assert.deepEqual(readyObserved, { readyFrameObserved: true });
    assert.ok(Number.isInteger(info.childPid) && info.childPid >= 2, 'bubblewrap must report a child pid');
    assert.ok([info.pidNamespace, info.mountNamespace, info.networkNamespace].every((n) => Number.isInteger(n) && n >= 1));
    // Pre-release nonexecution through the real transport seam.
    await absent(markerHost);
    assert.throws(() => transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' }), /ACP_SCOPE_GATE_HELD/u);
    await delay(150);
    assert.deepEqual(frames, [], 'the ready frame must be consumed by the gate, never delivered to the ACP parser');
    await absent(markerHost);

    // Use the existing journal-backed actor, with a synthetic current grant.
    // It remains non-authoritative until the production owner binds the grant
    // and the canonical cross-process scope.
    const stateRoot = path.join(workspace.tmpdir, 'chain-state');
    const store = createChildTaskStore({ rootDir: stateRoot });
    const { childId } = await store.create({ parentTaskId: 'fixture-parent', agentKind: 'codex-acp',
      targetMode: 'isolated-worktree', target: project, actor: 'codex', text: 'Inspect fixture' });
    const scope = await beginHeldWriterScope({
      transport,
      rootDir: stateRoot,
      childId,
      creatorChildId: childId,
      parentTaskId: 'fixture-parent',
      ownerEpoch: 1,
      targetMode: 'isolated-worktree',
      targetPath: project,
      worktree: { path: project, lifecycleState: 'active' },
      grantGenerationId: 'grant_fixture',
      isCurrent: () => true,
      helperPath: path.join(closure, 'scope-gate'),
      helperSha256: gateSha256,
      timeoutMs: 5000,
    });
    const generation = scope.snapshot();
    assert.equal(generation.namespaceInitPid, info.childPid);
    assert.equal(generation.namespaceInode, String(info.pidNamespace));
    assert.equal(generation.helperSha256, gateSha256);
    assert.ok(generation.helperNamespacePid > 1);
    t.diagnostic(`held scope: leader ${generation.leaderPid}; ns-init ${generation.namespaceInitPid}; ` +
      `helper ${generation.helperPid}; ns inode ${generation.namespaceInode}`);
    const released = await scope.release();
    assert.equal(released.ok, true);
    assert.equal(released.writeCompleted, true);
    assert.equal(released.intentRecorded, true);
    assert.equal(released.noExecutionProven, false, 'a release must never claim no-execution');
    assert.equal(released.authoritative, false, 'a fixture result is not host authority');
    assert.equal((await store.readScopeGate({ childId, gateId: generation.gateId })).intentRecorded, true);

    // Immediate fake ACP output after release: delivered exactly once, ready
    // frame stripped, target proven to run in the reported PID namespace.
    await waitFor(() => frames.length >= 1, 5000, 'immediate fake ACP frame');
    assert.equal(frames[0].jsonrpc, '2.0');
    assert.equal(frames[0].method, 'fixture/immediate');
    assert.equal(frames[0].params.ns, `pid:[${info.pidNamespace}]`,
      'the target must report the bubblewrap-reported PID namespace');
    assert.ok(!JSON.stringify(frames).includes('ACP-SCOPE-GATE'), 'no gate frame may reach the parser');
    await waitFor(async () => {
      try { return (await readFile(markerHost, 'utf8')) === 'executed'; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }, 5000, 'target marker');

    // stdin handoff: the gate consumed exactly one byte, so the target's first
    // stdin byte is the JSON frame, not a leaked gate byte.
    transport.send({ jsonrpc: '2.0', id: 7, method: 'fixture/ping' });
    await waitFor(() => frames.some((f) => f.id === 7), 5000, 'echo response');
    const echo = frames.find((f) => f.id === 7);
    assert.equal(echo.result.echo, 'fixture/ping');
    assert.equal(echo.result.firstByte, 0x7b, 'first target stdin byte must be "{", not the gate byte');
    assert.equal(frames.filter((f) => f.id === -1).length, 0, 'the target never saw a malformed first line');
    assert.equal(frames.length, 2, 'immediate frame plus echo, exactly once each');

    transport.close();
    const detail = await closed;
    assert.equal(detail.reason, 'process-exit');
    assert.equal(detail.code, 0, 'the fake target exits cleanly on stdin EOF after release');
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
    const lifecycle = await scope.observe();
    assert.equal(lifecycle.closed, true);
    assert.equal(lifecycle.completeScope, false);
    assert.equal(lifecycle.authoritative, false);
  } finally {
    await reapFixture(transport);
  }
});

test('a double-forked setsid child is observed gone after the namespace init exits',
  { skip: skipChain, timeout: 35000 }, async (t) => {
    const { args, closure, project } = await chainArgs(t, 'detached-child');
    await copyFile(FAKE_DESCENDANT, path.join(closure, 'fixtures', 'fake-detached-descendant.mjs'));
    const separator = args.indexOf('--');
    assert.ok(separator >= 0);
    args.splice(separator + 3, 2, '/opt/codex-acp/fixtures/fake-detached-descendant.mjs',
      '/workspace/detached-child.json');
    const marker = path.join(project, 'detached-child.json');
    const transport = new StdioJsonRpcTransport({ command: configuredPath, args,
      env: { ...SANDBOX_ENV }, captureBubblewrapInfo: true, observeScopeGate: true });
    liveTransports.add(transport);
    const frames = [];
    let announce;
    const closed = new Promise(resolve => { announce = resolve; });
    transport.onMessage(frame => frames.push(frame));
    transport.onClose(announce);
    let childIdentity = null;
    try {
      await transport.ready({ timeoutMs: 5000 });
      const [, info] = await Promise.all([
        transport.readScopeGateReady({ timeoutMs: 5000 }),
        transport.readBubblewrapInfo({ timeoutMs: 5000 }),
      ]);
      const namespace = `pid:[${info.pidNamespace}]`;
      const initIdentity = parseProcStat(await readFile(`/proc/${info.childPid}/stat`, 'utf8'));
      const initStatus = await readFile(`/proc/${info.childPid}/status`, 'utf8');
      const initNspids = /^NSpid:\s+([0-9\s]+)$/mu.exec(initStatus)?.[1].trim().split(/\s+/u).map(Number);
      assert.ok(initIdentity && initIdentity.pid === info.childPid);
      assert.equal(await readlink(`/proc/${info.childPid}/ns/pid`), namespace);
      assert.equal(initNspids?.at(-1), 1, 'the reported process must be the namespace init');
      await absent(marker);
      const stateRoot = path.join(workspace.tmpdir, 'detached-state');
      const store = createChildTaskStore({ rootDir: stateRoot });
      const { childId } = await store.create({ parentTaskId: 'fixture-parent', agentKind: 'codex-acp',
        targetMode: 'isolated-worktree', target: project, actor: 'codex', text: 'Inspect fixture' });
      const scope = await beginHeldWriterScope({
        transport,
        rootDir: stateRoot,
        childId,
        creatorChildId: childId,
        parentTaskId: 'fixture-parent',
        ownerEpoch: 1,
        targetMode: 'isolated-worktree',
        targetPath: project,
        worktree: { path: project, lifecycleState: 'active' },
        grantGenerationId: 'grant_fixture',
        isCurrent: () => true,
        helperPath: path.join(closure, 'scope-gate'),
        helperSha256: gateSha256,
        timeoutMs: 5000,
      });
      assert.equal((await scope.release()).ok, true);
      await waitFor(() => frames.some(frame => frame.method === 'fixture/parent'), 5000, 'fixture parent');
      const parent = frames.find(frame => frame.method === 'fixture/parent');
      assert.deepEqual(parent.params.nestedAttempts.map(attempt => attempt.kind), ['pid', 'user-pid']);
      for (const attempt of parent.params.nestedAttempts) {
        assert.ok(Number.isInteger(attempt.status) && attempt.signal === null && attempt.errorCode === null,
          `${attempt.kind} namespace probe did not complete`);
        if (attempt.status !== 0) {
          assert.match(attempt.stderr, /Operation not permitted|Permission denied|No space left on device/u,
            `${attempt.kind} namespace probe failed for an unclassified reason`);
        }
        t.diagnostic(`${attempt.kind} nested namespace attempt: ${attempt.status === 0 ? 'succeeded' : 'denied'}; ` +
          'complete nested-scope observation remains unproven');
      }
      let descendant;
      await waitFor(async () => {
        try { descendant = JSON.parse(await readFile(marker, 'utf8')); return true; }
        catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return false; throw error; }
      }, 5000, 'detached descendant marker');
      assert.equal(parent.params.namespace, namespace);
      assert.equal(descendant.namespace, namespace);
      assert.equal(descendant.ppid, 1, 'the final child must be reparented to the namespace init');
      assert.equal(descendant.pgrp, descendant.pid, 'the final child must have its own process group');
      assert.equal(descendant.session, descendant.pid, 'the final child must have its own session');
      await waitFor(async () => {
        childIdentity = await findReparentedChild(info.childPid, namespace, descendant.pid);
        return childIdentity !== null;
      }, 5000, 'host identity for detached descendant');
      t.diagnostic('Observed the detached, double-forked child as a direct child of the reported namespace init.');
      transport.close();
      const detail = await closed;
      assert.equal(detail.reason, 'process-exit');
      assert.equal(detail.code, 0);
      await waitFor(() => observedProcessGone(initIdentity), 5000, 'observed namespace init exit');
      await waitFor(() => observedProcessGone(childIdentity), 5000, 'observed descendant exit');
      t.diagnostic('The observed child identity disappeared after namespace-init exit; this is not a complete scope proof.');
    } finally {
      await reapFixture(transport);
      if (childIdentity) {
        try { await waitFor(() => observedProcessGone(childIdentity), 20000, 'fixture descendant cleanup'); }
        catch (error) { cleanupConfirmed = false; throw error; }
      }
    }
  });

test('pre-release EOF through the real transport never executes the target', { skip: skipChain, timeout: 30000 }, async (t) => {
  const { args, markerHost } = await chainArgs(t, 'eof');
  const transport = new StdioJsonRpcTransport({ command: configuredPath, args,
    env: { ...SANDBOX_ENV }, captureBubblewrapInfo: true, observeScopeGate: true });
  liveTransports.add(transport);
  const frames = [];
  let announce;
  const closed = new Promise((resolve) => { announce = resolve; });
  transport.onMessage((frame) => frames.push(frame));
  transport.onClose(announce);
  try {
    await transport.ready({ timeoutMs: 5000 });
    await transport.readScopeGateReady({ timeoutMs: 5000 });
    await transport.readBubblewrapInfo({ timeoutMs: 5000 });
    await absent(markerHost);
    assert.throws(() => transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' }), /ACP_SCOPE_GATE_HELD/u);
    transport.close(); // stdin EOF reaches the held helper
    const detail = await closed;
    assert.equal(detail.reason, 'process-exit');
    assert.equal(detail.code, 65, 'EOF before the release byte must exit 65 without exec');
    assert.deepEqual(frames, [], 'no gate frame and no target output may reach the parser');
    await absent(markerHost);
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
  } finally {
    await reapFixture(transport);
  }
});

test('EOF and a wrong release byte through the configured bwrap never execute the target', { skip: skipChain, timeout: 30000 }, async (t) => {
  // The transport intentionally exposes no wrong-byte writer, so the raw
  // process seam is exercised directly with the exact configured binary and
  // sandbox argv; the transport-level EOF case is covered above.
  const { args, markerHost } = await chainArgs(t, 'wrongbyte');
  for (const input of [Buffer.alloc(0), Buffer.from([0x02])]) {
    const result = spawnSync(configuredPath, args, { env: { ...SANDBOX_ENV }, input, encoding: 'utf8', timeout: 10000 });
    if (result.error || result.signal) cleanupConfirmed = false;
    assert.equal(result.status, 65, result.stderr || result.error?.message);
    assert.equal(result.stdout, READY, 'only the bounded ready frame may appear on stdout');
    await absent(markerHost);
  }
  t.diagnostic('EOF and 0x02 both exited 65 with only the ready frame and no marker');
});

test('the same sandbox can execute the fake target without the gate', { skip: skipChain, timeout: 30000 }, async () => {
  const { args, markerHost } = await chainArgs(null, 'positive-control');
  const separator = args.indexOf('--');
  assert.ok(separator >= 0);
  args.splice(separator + 1, 4, '/opt/codex-adapter-node', '/opt/codex-acp/fixtures/fake-acp-target.mjs', '/workspace/target-ran');
  const input = `${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'fixture/ping' })}\n`;
  const result = spawnSync(configuredPath, args, { env: { ...SANDBOX_ENV }, input, encoding: 'utf8', timeout: 10000 });
  if (result.error || result.signal) cleanupConfirmed = false;
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(await readFile(markerHost, 'utf8'), 'executed');
  const frames = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(frames[0].method, 'fixture/immediate');
  assert.equal(frames[1].id, 7);
});
