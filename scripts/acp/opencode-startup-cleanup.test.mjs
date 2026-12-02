import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { buildOpenCodeWorktreeSandboxArgs, createOpenCodeStartupCleanupRegistry, withOpenCodeSessionDirectory,
  removeOpenCodeSessionCredential, stopOpenCodeRuntime,
  waitForOpenCodeFileOpsReady } from "./opencode-adapter.mjs";

test('OpenCode writer discovers the per-launch file helper with a retained session home',
  { skip: !fs.existsSync('/usr/bin/bwrap') || !fs.existsSync('/usr/bin/python3') }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-fileops-session-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const run = path.join(root, 'run'), home = path.join(root, 'home'), workspace = path.join(root, 'workspace');
    for (const dir of [path.join(run, 'state'), path.join(home, 'state'), workspace]) fs.mkdirSync(dir, { recursive: true });
    const oldReady = JSON.stringify({ schema: 1, pid: 1, tools: ['move_file', 'remove_file'] });
    fs.writeFileSync(path.join(home, 'state', 'fileops-ready.json'), oldReady);
    fs.writeFileSync(path.join(workspace, 'example.txt'), 'fixture');
    const args = buildOpenCodeWorktreeSandboxArgs({ binary: '/usr/bin/true', runRoot: run, sessionHome: home,
      worktree: { path: workspace, wholeWorkingTree: true, allowedMounts: [] } });
    const sourceFor = destination => {
      const index = args.findIndex((arg, i) => arg === '--bind' && args[i + 2] === destination);
      return index < 0 ? null : args[index + 1];
    };
    assert.equal(sourceFor('/state'), path.join(home, 'state'), 'OpenCode session state remains durable');
    assert.equal(sourceFor('/fileops-state'), path.join(run, 'state'), 'file helper evidence is per launch');
    const helper = path.resolve('scripts/acp/opencode-fileops.py');
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'remove_file', arguments: { path: 'example.txt' } } },
    ].map(frame => JSON.stringify(frame)).join('\n') + '\n';
    const result = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--unshare-pid', '--unshare-net',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--bind', workspace, '/workspace',
      '--bind', sourceFor('/state'), '/state', '--bind', sourceFor('/fileops-state'), '/fileops-state',
      '--ro-bind', helper, '/helper.py', '--', '/usr/bin/python3', '-I', '-S', '/helper.py'],
    { input, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    const readyFile = path.join(run, 'state', 'fileops-ready.json');
    const proof = await waitForOpenCodeFileOpsReady({ readyFile, isClosed: () => false,
      timeoutMs: 100, pollMs: 10, inspectReady: async ready => ready });
    assert.deepEqual(proof.evidence.tools, ['move_file', 'remove_file']);
    assert.equal(fs.readFileSync(path.join(home, 'state', 'fileops-ready.json'), 'utf8'), oldReady,
      'retained evidence is neither mistaken for this launch nor overwritten');
    const events = JSON.parse(fs.readFileSync(path.join(run, 'state', 'fileops-events.json'), 'utf8'));
    assert.equal(events.events[0].status, 'complete');
    assert.equal(fs.existsSync(path.join(workspace, 'example.txt')), false);
  });

test('OpenCode accepts delayed file-operations discovery without scanning before readiness', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-fileops-ready-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const readyFile = path.join(root, 'ready.json');
  const expected = { discovered: true };
  let inspections = 0;
  const timer = setTimeout(() => fs.writeFileSync(readyFile, JSON.stringify({ schema: 1 })), 2_100);
  t.after(() => clearTimeout(timer));
  const result = await waitForOpenCodeFileOpsReady({ readyFile, isClosed: () => false,
    timeoutMs: 3_500, pollMs: 20, inspectReady: async ready => {
      inspections++;
      assert.equal(ready.schema, 1);
      return expected;
    } });
  assert.deepEqual(result, { readyFound: true, evidence: expected });
  assert.equal(inspections, 1, 'inspect the namespace only after a readiness record exists');
});

test('OpenCode file-operations discovery fails closed on absence, invalid identity, or closed transport', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-fileops-failure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const readyFile = path.join(root, 'ready.json');
  let inspections = 0;
  const options = { readyFile, isClosed: () => false, timeoutMs: 30, pollMs: 5,
    inspectReady: async () => { inspections++; return null; } };
  assert.deepEqual(await waitForOpenCodeFileOpsReady(options), { readyFound: false, evidence: null });
  assert.equal(inspections, 0);
  fs.writeFileSync(readyFile, JSON.stringify({ schema: 1 }));
  assert.deepEqual(await waitForOpenCodeFileOpsReady(options), { readyFound: true, evidence: null });
  assert.ok(inspections > 0);
  await assert.rejects(waitForOpenCodeFileOpsReady({ ...options, isClosed: () => true }), /transport closed/);
  await assert.rejects(waitForOpenCodeFileOpsReady({ ...options, inspectReady: async () => undefined }), /Invalid.*evidence/);
  let closed = false;
  await assert.rejects(waitForOpenCodeFileOpsReady({ ...options, isClosed: () => closed,
    inspectReady: async () => { closed = true; return { discovered: true }; } }), /transport closed/);
});

test('OpenCode joins shell jobs before closing their transport registry', async () => {
  const calls = [];
  const proxy = { async close() { calls.push('proxy'); return { closed: true }; } };
  const transport = { async reap() { calls.push('transport'); return { status: 'CONFIRMED_EMPTY' }; } };
  const shellBroker = { async close() { calls.push('shell'); return { closed: true }; } };
  await stopOpenCodeRuntime({ proxy, transport, shellBroker });
  assert.deepEqual(calls, ['proxy', 'shell', 'transport']);
  calls.length = 0;
  shellBroker.close = async () => { calls.push('shell'); throw Error('shell cleanup failed'); };
  await assert.rejects(stopOpenCodeRuntime({ proxy, transport, shellBroker }), /shell cleanup failed/);
  assert.deepEqual(calls, ['proxy', 'shell', 'transport'], 'transport cleanup still runs after shell failure');
});

test('OpenCode credential cleanup keeps the session database and rejects redirected parents', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-home-cleanup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = path.join(home, 'data/opencode'); fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'opencode.db'), 'session data');
  fs.writeFileSync(path.join(data, 'provider-api-key'), 'fixture');
  assert.equal(removeOpenCodeSessionCredential(home), true);
  assert.equal(fs.readFileSync(path.join(data, 'opencode.db'), 'utf8'), 'session data');
  assert.equal(fs.existsSync(path.join(data, 'provider-api-key')), false);
  const outside = path.join(home, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'provider-api-key'), 'keep');
  fs.rmSync(path.join(home, 'data'), { recursive: true });
  fs.symlinkSync(outside, path.join(home, 'data'));
  assert.equal(removeOpenCodeSessionCredential(home), false);
  assert.throws(() => withOpenCodeSessionDirectory(home, ['data', 'opencode'], () => {}, { create: true }));
  assert.equal(fs.readFileSync(path.join(outside, 'provider-api-key'), 'utf8'), 'keep');
  fs.unlinkSync(path.join(home, 'data'));
  assert.equal(removeOpenCodeSessionCredential(home), false, 'a moved parent does not prove removal');
});

test('OpenCode failed startup removes a durable credential before retrying cleanup', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-failed-cleanup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = path.join(home, 'data/opencode'); fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'provider-api-key'), 'fixture');
  fs.writeFileSync(path.join(data, 'opencode.db'), 'session data');
  let reaps = 0, rootPresent = true;
  const registry = createOpenCodeStartupCleanupRegistry({ rootExists: () => rootPresent,
    removeRoot: () => { rootPresent = false; return true; } });
  const entry = { sessionHome: home, runRootIdentity: { path: '/fixture-root' },
    transport: { close() {}, async reap() {
      reaps++;
      return reaps === 1 ? { status: 'UNCONFIRMED', remainingMembers: null }
        : { status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false };
    } } };
  registry.retain(entry);
  const first = await registry.cleanup(entry);
  assert.equal(first.credentialRemoved, false);
  assert.equal(first.runRootRemoved, false);
  assert.equal(fs.existsSync(path.join(data, 'provider-api-key')), true);
  assert.equal(fs.readFileSync(path.join(data, 'opencode.db'), 'utf8'), 'session data');
  const second = await registry.cleanup(entry);
  assert.equal(second.runRootRemoved, true);
  assert.equal(second.credentialRemoved, true);
  assert.equal(fs.existsSync(path.join(data, 'provider-api-key')), false);
  assert.equal((await registry.drain()).confirmedEmpty, true);
});

test("failed OpenCode launch retains an unproven process until retry proves empty", async () => {
  let rootPresent = true;
  let reaps = 0;
  let rootRemovals = 0;
  const registry = createOpenCodeStartupCleanupRegistry({
    rootExists: () => rootPresent,
    removeRoot: () => { rootRemovals += 1; rootPresent = false; return true; },
  });
  const entry = { runRootIdentity: { path: "/private-test-root" },
    transport: { close() {}, async reap() {
      reaps += 1;
      return reaps === 1
        ? { status: "UNCONFIRMED", remainingMembers: 1, escalated: false }
        : { status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: true };
    } },
    proxy: { async close() {
      return { closed: true, socketRemoved: true, remainingPeers: 0 };
    } },
  };
  registry.retain(entry);
  const first = await registry.cleanup(entry);
  assert.equal(first.runRootRemoved, false);
  assert.equal(rootRemovals, 0);
  assert.deepEqual(await registry.drain({ allowEscalated: false }), {
    confirmedEmpty: false, pendingStartups: 1,
  });
  assert.equal(rootRemovals, 0);
  assert.deepEqual(await registry.drain({ allowEscalated: true }), {
    confirmedEmpty: true, pendingStartups: 0,
  });
  assert.equal(rootRemovals, 1);
  assert.equal(rootPresent, false);
});

test("unreadable host services cannot hide an unknown isolated process", async (t) => {
  const originals = Object.fromEntries(["readdirSync", "readlinkSync", "lstatSync", "readFileSync"].map(name => [name, fs[name]]));
  let status = "NSpid:\t777\n", selfStatus = `NSpid:\t${process.pid}\n`;
  let target = "pid:[isolated]";
  t.mock.method(fs, "readdirSync", (file, ...args) => file === "/proc" ?
    (args[0]?.withFileTypes ? [{ name: "777" }] : ["777"]) : originals.readdirSync(file, ...args));
  t.mock.method(fs, "readlinkSync", (file, ...args) => {
    if (file === "/proc/self/ns/pid") return "pid:[host]";
    if (file === "/proc/777/ns/pid") throw Object.assign(new Error("protected service"), { code: "EACCES" });
    return originals.readlinkSync(file, ...args);
  });
  t.mock.method(fs, "lstatSync", (file, ...args) => file === "/proc/777" ? { uid: process.getuid() } : originals.lstatSync(file, ...args));
  t.mock.method(fs, "readFileSync", (file, ...args) => file === "/proc/777/status" ? status : file === "/proc/self/status" ? selfStatus : originals.readFileSync(file, ...args));
  syncBuiltinESMExports();
  try {
    const check = async () => {
      let removed = false;
      const registry = createOpenCodeStartupCleanupRegistry({ rootExists: () => !removed, removeRoot: () => { removed = true; return true; } });
      await registry.cleanup({ runRootIdentity: { path: "/owned-fixture" }, requiresPidNamespace: true, pidNamespace: target });
      return { removed, ...await registry.drain() };
    };
    assert.deepEqual(await check(), { removed: true, confirmedEmpty: true, pendingStartups: 0 });
    for (const ambiguous of ["NSpid:\t777\t1\n", "Name:\tprotected\n", "NSpid:\t778\n", "NSpid:\t777 extra\n"]) {
      status = ambiguous;
      assert.deepEqual(await check(), { removed: false, confirmedEmpty: false, pendingStartups: 1 });
    }
    status = "NSpid:\t777\n";
    target = "pid:[host]";
    assert.equal((await check()).removed, false);
    target = "pid:[isolated]";
    selfStatus = `NSpid:\t${process.pid}\t1\n`;
    assert.equal((await check()).removed, false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("namespace cleanup avoids implicit Dirent stats and tolerates an exited listed PID", async (t) => {
  const originalRead = fs.readdirSync, originalLink = fs.readlinkSync;
  let nameReads = 0;
  t.mock.method(fs, "readdirSync", (file, ...args) => {
    if (file !== "/proc") return originalRead(file, ...args);
    if (args[0]?.withFileTypes) throw Object.assign(new Error("implicit stat raced exit"), { code: "ENOENT" });
    nameReads += 1;
    return ["888"];
  });
  t.mock.method(fs, "readlinkSync", (file, ...args) => {
    if (file === "/proc/888/ns/pid") throw Object.assign(new Error("listed process exited"), { code: "ENOENT" });
    return originalLink(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    let removed = false;
    const registry = createOpenCodeStartupCleanupRegistry({
      rootExists: () => !removed, removeRoot: () => { removed = true; return true; },
    });
    await registry.cleanup({ runRootIdentity: { path: "/owned-exit-race-fixture" },
      requiresPidNamespace: true, pidNamespace: "pid:[isolated]" });
    assert.deepEqual(await registry.drain(), { confirmedEmpty: true, pendingStartups: 0 });
    assert.equal(removed, true);
    assert.ok(nameReads > 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});
