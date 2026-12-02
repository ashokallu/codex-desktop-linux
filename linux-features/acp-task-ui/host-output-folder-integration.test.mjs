import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createReuseFixture } from './host-isolated-worktree-reuse.fixture.mjs';
import { openAgentOutputFolder, OUTPUT_MOUNT } from './host-output-folder.mjs';

// The fixture root is created under a directory this run creates itself, so teardown
// can remove everything the fixture leaves behind, including host state written after
// the fixture's own root removal. Nothing outside that directory is ever removed.
const fixtureParent = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'), 'tmp', 'worktrees');
let ownedFixtureRoot = null;
let inheritedFixtureRoot;
before(async () => {
  await mkdir(fixtureParent, { recursive: true });
  ownedFixtureRoot = await mkdtemp(path.join(fixtureParent, 'output-folder-fixtures-'));
  inheritedFixtureRoot = process.env.ACP_REUSE_TEST_ROOT;
  process.env.ACP_REUSE_TEST_ROOT = ownedFixtureRoot;
});
after(async () => {
  if (inheritedFixtureRoot === undefined) delete process.env.ACP_REUSE_TEST_ROOT;
  else process.env.ACP_REUSE_TEST_ROOT = inheritedFixtureRoot;
  if (ownedFixtureRoot !== null && ownedFixtureRoot.startsWith(`${fixtureParent}${path.sep}`)) {
    await rm(ownedFixtureRoot, { recursive: true, force: true });
  }
});

test('a granted isolated workhorse gets only its own durable output folder', async t => {
  const fx = await createReuseFixture(t, { readAcpControlState: () => ({ enabled: true, generation: 1 }) });
  const parent = path.join(fx.source, 'tmp', 'reviews');
  await mkdir(path.join(parent, 'other-reviewer'), { recursive: true });
  await writeFile(path.join(parent, 'other-reviewer', 'private.txt'), 'other review');
  const selection = { ...fx.selection, agentConfigs: fx.selection.agentConfigs.map(config =>
    config.kind === 'muse' ? { ...config, outputFolder: { path: parent } } : config) };
  const prepared = await fx.host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await fx.host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn',
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);

  let binding, calls = 0;
  fx.sessionHooks.museCreate = async request => {
    binding = process[Symbol.for('codex-desktop.acp.output-folder.v1')]?.getStore();
    assert.ok(binding, 'the host passes a pinned binding to the sandbox transport');
    const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64', '--ro-bind', request.target, '/workspace', '--tmpfs', '/tmp',
      '--', '/bin/sh', '-c', 'test ! -e /workspace/tmp/reviews/other-reviewer/private.txt && echo review > /agent-output/result.txt'];
    binding.assertMountsSafe(args);
    args.splice(args.indexOf('--'), 0, '--dir', '/agent-output', '--bind-fd', '3', '/agent-output');
    const result = spawnSync('/usr/bin/bwrap', args, { stdio: ['ignore', 'pipe', 'pipe', binding.fd], timeout: 10000 });
    assert.equal(result.status, 0, result.stderr?.toString());
    binding.markMounted();
  };
  fx.sessionHooks.museSend = async () => ({ messages: [{ actor: 'agent', messageId: `reply-${++calls}`, text: 'done' }],
    turnComplete: true, sessionClosed: false, cleanupComplete: false, sessionRetained: true, nextJobId: `job-${calls}` });
  const sent = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'review' });
  assert.equal(sent.ok, true, JSON.stringify(sent.body));
  const childId = sent.body.childId;
  const child = (await fx.host.read({ conversationId: 'parent', childId })).json.child;
  assert.equal(child.outputFolder.parentPath, parent);
  assert.equal(await readFile(path.join(parent, child.outputFolder.name, 'result.txt'), 'utf8'), 'review\n');
  assert.equal(await readFile(path.join(parent, 'other-reviewer', 'private.txt'), 'utf8'), 'other review');
  assert.doesNotThrow(() => binding.assertCurrent());
  const follow = await fx.invokeNativeSend({ childId, agentKind: 'muse', modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'continue' });
  assert.equal(follow.ok, true, JSON.stringify(follow.body));
  assert.equal(calls, 2);

  const withoutOutput = await fx.host.prepareGrant(fx.selection);
  assert.equal(withoutOutput.ok, true, withoutOutput.error);
  assert.equal((await fx.host.grantCommit({ ...fx.selection, threadId: 'parent', turnId: 'turn',
    intentId: withoutOutput.json.intentId })).ok, true);
  assert.throws(() => binding.assertCurrent(), /ACP_OUTPUT_GRANT_UNAVAILABLE/);
  const refused = await fx.invokeNativeSend({ childId, agentKind: 'muse', modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'do not dispatch' });
  assert.equal(refused.ok, false);
  assert.equal(calls, 2);
});

test('folder validation checks existing directories without creating anything', async t => {
  const fx = await createReuseFixture(t);
  const missing = path.join(fx.source, 'absent');
  assert.equal((await fx.host.validateFolder({ kind: 'workspace', path: fx.source })).json?.valid, true);
  assert.equal((await fx.host.validateFolder({ kind: 'report', path: path.dirname(fx.source) })).json?.valid, true);
  assert.equal((await fx.host.validateFolder({ kind: 'workspace', path: missing })).ok, false);
  assert.equal((await fx.host.validateFolder({ kind: 'report', path: missing })).ok, false);
  assert.equal(existsSync(missing), false);
});

test('a sandboxed read-only checkout can write only to its separate report folder', async t => {
  const fx = await createReuseFixture(t, { readAcpControlState: () => ({ enabled: true, generation: 1 }) });
  const parent = path.join(path.dirname(fx.source), 'reports');
  await mkdir(path.join(parent, 'sibling'), { recursive: true });
  const selection = { ...fx.selection, councilPreferences: undefined, agentConfigs: fx.selection.agentConfigs.map(config =>
    config.kind === 'muse' ? { ...config, targetMode: 'read-only', outputFolder: { path: parent } } : config) };
  const prepared = await fx.host.prepareGrant(selection);
  if (!prepared.ok) throw Error('grant prepare refused: ' + prepared.error);
  const committed = await fx.host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn',
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true);

  fx.sessionHooks.museCreate = async request => {
    assert.ok(request.target === fx.source, "the adapter starts in the project checkout");
    assert.ok(request.worktree == null, "the adapter has no isolated worktree");
    const binding = process[Symbol.for('codex-desktop.acp.output-folder.v1')]?.getStore();
    assert.ok(binding);
    const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64', '--ro-bind', request.target, '/workspace',
      '--', '/bin/sh', '-c', 'test ! -e /agent-output/sibling && ! touch /workspace/unwanted && echo review > /agent-output/result.txt'];
    binding.assertMountsSafe(args);
    args.splice(args.indexOf('--'), 0, '--dir', '/agent-output', '--bind-fd', '3', '/agent-output');
    const result = spawnSync('/usr/bin/bwrap', args, { stdio: ['ignore', 'pipe', 'pipe', binding.fd], timeout: 10000 });
    assert.ok(result.status === 0, "the sandbox writes only its report");
    binding.markMounted();
  };
  const sent = await fx.host.codexSend({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'read-only-report', agentKind: 'muse', modelId: fx.museSeat.model,
    effortId: 'high', targetMode: 'read-only', message: 'review' });
  if (!sent.ok) throw Error('read-only send refused: ' + sent.error);
  const child = (await fx.host.read({ conversationId: 'parent', childId: sent.json.childId })).json.child;
  assert.equal(child.targetMode, 'read-only');
  assert.equal(existsSync(path.join(fx.source, 'unwanted')), false);
  assert.equal(await readFile(path.join(parent, child.outputFolder.name, 'result.txt'), 'utf8'), 'review\n');
});

test('an adapter that does not establish the output mount receives no prompt', async t => {
  const fx = await createReuseFixture(t, { readAcpControlState: () => ({ enabled: true, generation: 1 }) });
  const parent = path.join(fx.source, 'tmp', 'reviews');
  await mkdir(parent, { recursive: true });
  const selection = { ...fx.selection, agentConfigs: fx.selection.agentConfigs.map(config =>
    config.kind === 'muse' ? { ...config, outputFolder: { path: parent } } : config) };
  const prepared = await fx.host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await fx.host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn',
    intentId: prepared.json.intentId })).ok, true);
  let prompts = 0;
  fx.sessionHooks.museSend = async () => { prompts++; return { turnComplete: true }; };
  const result = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'must not be sent' });
  assert.equal(result.ok, false);
  assert.equal(prompts, 0);
});

const MODULE_URL = new URL('./host-output-folder.mjs', import.meta.url).href;
const SANDBOX_BASE = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent'];
const SYSTEM_BINDS = ['--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
  '--ro-bind-try', '/lib64', '/lib64'];
// Runs in a fresh Node process: no bindings, descriptors or storage survive from the first host.
const RESTART_SCRIPT = `
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { openAgentOutputFolder, withAgentOutputFolder, OUTPUT_MOUNT } from ${JSON.stringify(MODULE_URL)};
const input = JSON.parse(await readFile(process.env.OUTPUT_RESTART_INPUT, 'utf8'));
let binding;
try {
  binding = openAgentOutputFolder({ parentPath: input.record.parentPath, existing: input.record, assertGrant() {} });
} catch (error) {
  console.log(JSON.stringify({ opened: false, code: error.code }));
  process.exit(0);
}
const args = [...${JSON.stringify(SANDBOX_BASE)}, ...${JSON.stringify(SYSTEM_BINDS)},
  '--ro-bind', input.workspace, '/workspace', '--tmpfs', '/tmp', '--', '/bin/sh', '-c', input.script];
binding.assertMountsSafe(args);
args.splice(args.indexOf('--'), 0, '--dir', OUTPUT_MOUNT, '--bind-fd', '3', OUTPUT_MOUNT);
const result = withAgentOutputFolder(binding, () =>
  spawnSync('/usr/bin/bwrap', args, { stdio: ['ignore', 'pipe', 'pipe', binding.fd], timeout: 10000 }));
binding.markMounted();
console.log(JSON.stringify({ opened: true, record: binding.record, status: result.status,
  stderr: String(result.stderr).slice(0, 300) }));
binding.close();
`;

async function sandboxFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parent = path.join(root, 'outputs'), workspace = path.join(root, 'workspace');
  await mkdir(parent, { mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  const script = path.join(root, 'restart.mjs'), input = path.join(root, 'restart-input.json');
  await writeFile(script, RESTART_SCRIPT);
  return { root, parent, workspace, script, input };
}

// Same argv order as production: validate the caller's arguments, then add the descriptor-backed output mount.
function runSandbox(binding, workspace, command) {
  const args = [...SANDBOX_BASE, ...SYSTEM_BINDS, '--ro-bind', workspace, '/workspace', '--tmpfs', '/tmp',
    '--', '/bin/sh', '-c', command];
  binding.assertMountsSafe(args);
  args.splice(args.indexOf('--'), 0, '--dir', OUTPUT_MOUNT, '--bind-fd', '3', OUTPUT_MOUNT);
  return spawnSync('/usr/bin/bwrap', args, { stdio: ['ignore', 'pipe', 'pipe', binding.fd], timeout: 10000 });
}

// A host restart is a new process that knows only the durable record written to disk.
async function restartHost(f, record, command) {
  await writeFile(f.input, JSON.stringify({ record, workspace: f.workspace, script: command }));
  const run = spawnSync(process.execPath, [f.script], { encoding: 'utf8', timeout: 60000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', OUTPUT_RESTART_INPUT: f.input } });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
}

test('a restarted host reopens the recorded folder, appends to it, and keeps the sibling out of the sandbox', async t => {
  const f = await sandboxFixture(t);
  const first = openAgentOutputFolder({ parentPath: f.parent, label: 'reviewer-a', assertGrant() {} });
  const sibling = openAgentOutputFolder({ parentPath: f.parent, label: 'reviewer-b', assertGrant() {} });
  t.after(() => { first.close(); sibling.close(); });
  await writeFile(path.join(sibling.childPath, 'private.txt'), 'sibling');
  const hidden = `test ! -e ${sibling.childPath}/private.txt`;
  const firstRun = runSandbox(first, f.workspace, `echo first > /agent-output/review.txt && ${hidden}`);
  assert.equal(firstRun.status, 0, firstRun.stderr?.toString());
  first.markMounted();
  const record = JSON.parse(JSON.stringify(first.record));
  first.close();

  const restarted = await restartHost(f, record, `echo second >> /agent-output/review.txt && ${hidden}`);
  assert.equal(restarted.opened, true, JSON.stringify(restarted));
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.deepEqual(restarted.record, record);
  assert.equal(await readFile(path.join(first.childPath, 'review.txt'), 'utf8'), 'first\nsecond\n');
  assert.deepEqual((await readdir(f.parent)).sort(), [first.name, sibling.name].sort());
  assert.equal(await readFile(path.join(sibling.childPath, 'private.txt'), 'utf8'), 'sibling');
});

test('a restarted host refuses a recorded folder replaced by a link or a swapped sibling without writing', async t => {
  const f = await sandboxFixture(t);
  const recorded = openAgentOutputFolder({ parentPath: f.parent, label: 'reviewer-a', assertGrant() {} });
  const sibling = openAgentOutputFolder({ parentPath: f.parent, label: 'reviewer-b', assertGrant() {} });
  t.after(() => { recorded.close(); sibling.close(); });
  await writeFile(path.join(sibling.childPath, 'private.txt'), 'sibling');
  const record = JSON.parse(JSON.stringify(recorded.record));
  recorded.close();

  // A link to the sibling takes the recorded name; the original folder is moved aside.
  await rename(recorded.childPath, path.join(f.root, 'moved-recorded'));
  await symlink(sibling.childPath, recorded.childPath);
  const linked = await restartHost(f, record, 'echo planted > /agent-output/review.txt');
  assert.deepEqual({ opened: linked.opened, code: linked.code }, { opened: false, code: 'ACP_OUTPUT_IDENTITY_CHANGED' });
  assert.equal((await lstat(recorded.childPath)).isSymbolicLink(), true);
  assert.equal(existsSync(path.join(sibling.childPath, 'review.txt')), false);

  // The sibling's real directory is renamed into the recorded name: same path, different identity.
  await rm(recorded.childPath);
  await rename(sibling.childPath, recorded.childPath);
  const swapped = await restartHost(f, record, 'echo planted > /agent-output/review.txt');
  assert.deepEqual({ opened: swapped.opened, code: swapped.code }, { opened: false, code: 'ACP_OUTPUT_IDENTITY_CHANGED' });
  assert.equal(await readFile(path.join(recorded.childPath, 'private.txt'), 'utf8'), 'sibling');
  assert.equal(existsSync(path.join(recorded.childPath, 'review.txt')), false);
  assert.deepEqual(await readdir(f.parent), [recorded.name]);
});

test('same-session resume shares the recorded identity with a live binding and survives its close', async t => {
  const f = await sandboxFixture(t);
  const live = openAgentOutputFolder({ parentPath: f.parent, label: 'agent', assertGrant() {} });
  t.after(() => live.close());
  const first = runSandbox(live, f.workspace, 'echo one > /agent-output/review.txt');
  assert.equal(first.status, 0, first.stderr?.toString());
  live.markMounted();
  const resumed = openAgentOutputFolder({ parentPath: f.parent, existing: live.record, assertGrant() {} });
  t.after(() => resumed.close());
  assert.deepEqual(resumed.record, live.record);
  const second = runSandbox(resumed, f.workspace, 'echo two >> /agent-output/review.txt');
  assert.equal(second.status, 0, second.stderr?.toString());
  resumed.markMounted();
  live.close();
  assert.doesNotThrow(() => resumed.assertCurrent());
  assert.equal(await readFile(path.join(resumed.childPath, 'review.txt'), 'utf8'), 'one\ntwo\n');
});
