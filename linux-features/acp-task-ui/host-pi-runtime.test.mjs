// Source-bound provider-free Pi xAI ACP probe. The fixture OAuth value is
// synthetic; no owner credential or provider prompt is used by this test.

import assert from "node:assert/strict";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PI_ROLES, acceptablePiSubscriptionCliVersion,
  createPiProviderFreeCandidateRuntime, sandboxArgs,
  piSessionHomePath, piSessionHomesRoot,
  preparePiSessionHome, preparePiSessionHomeAt, removePiRunRoot,
  processGroupPids, waitForPiSandboxNode } from "./host-pi-runtime.mjs";
import { createIsolatedWorktree } from './host-isolated-worktree.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { inspectSystemPi } from './host-pi-system.mjs';

const featureRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(featureRoot, "../..");
const source = await readFile(path.join(featureRoot, "host-pi-runtime.mjs"), "utf8");
const inventory = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
if (!inventory) throw new Error("Pi source-bound staging inventory is missing");
const sourceFiles = [...inventory.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);

async function stage() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-xai-runtime-test-"));
  for (const relative of [...sourceFiles,
    "host-pi-xai-auth.mjs", "host-pi-xai-connect-proxy.mjs",
    "host-vibe-catalog.mjs", "host-pi-api-key-providers.mjs"]) {
    const origin = relative.startsWith("acp/")
      ? path.join(repositoryRoot, "scripts", relative)
      : path.join(featureRoot, relative);
    const destination = path.join(root, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(origin, destination);
  }
  const authFile = path.join(root, "fixture-auth.json");
  await writeFile(authFile, JSON.stringify({
    xai: { type: "oauth", access: "synthetic-not-a-provider-token",
      refresh: "synthetic-not-a-refresh-token", expires: Date.now() + 40 * 60_000 },
    "openai-codex": { type: "oauth", access: "synthetic-not-a-provider-token",
      refresh: "synthetic-not-a-refresh-token", expires: Date.now() + 40 * 60_000 },
  }), { mode: 0o600 });
  const installedModels = JSON.parse(await readFile(path.join(
    (await inspectSystemPi()).piRoot, "node_modules/@earendil-works/pi-ai",
    "dist/providers/data/xai.json"), "utf8"));
  const builtIn = Object.values(installedModels).flatMap((api) => Object.values(api))
    .filter((model) => model.provider === "xai");
  if (builtIn.length === 0) throw new Error("System Pi fixture has no xAI models");
  const modelsStoreFile = path.join(root, "fixture-models-store.json");
  await writeFile(modelsStoreFile, JSON.stringify({ xai: {
    models: builtIn,
    checkedAt: Date.now(), lastModified: Date.now(), etag: "fixture",
  } }), { mode: 0o600 });
  const runtimeModule = await import(pathToFileURL(path.join(root, "host-pi-runtime.mjs")).href);
  return { root, authFile, modelsStoreFile, runtimeModule };
}

// These fixtures supply their own home. Do not inherit a real Desktop state
// root, which could put synthetic session homes in the user's state directory.
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

test("Pi writer sandbox requires a configured subscription provider and clone", () => {
  const f = { adapterRoot: "/a", piRoot: "/p", node: "/n", socat: "/s", launcher: "/l/pi-rpc-launcher.mjs" };
  assert.throws(() => sandboxArgs({}, "/rr", { socketName: "pi-evil.sock" }, "/ws", true),
    /exact subscription route/);
  assert.throws(() => sandboxArgs(f, "/rr", PI_ROLES.meta, null, true),
    /exact subscription route/);
  for (const role of [PI_ROLES.xai, PI_ROLES.meta]) {
    const args = sandboxArgs(f, "/rr", role, "/ws", true);
    assert.ok(args.includes("/ws") && args.includes("/workspace"));
    assert.ok(args.includes("project-worktree"));
    assert.ok(args.join(" ").includes(role.socketName));
  }
});

test("Pi candidate runtime rejects providers outside its role table", () => {
  assert.throws(() => createPiProviderFreeCandidateRuntime(
    { featureDir: featureRoot, providerId: "deepseek" }), /permitted provider/);
});

// These two tests stage the real native runtime: they spawn the Pi CLI for
// identity and catalog probes and enter a bubblewrap namespace. Standing
// alone they already cost ~36 s and ~24 s, so a one-minute budget left no
// margin under a parallel suite and the test failed on the machine's load
// rather than on its behaviour. The bound stays finite so a genuine hang
// still fails.
const NATIVE_RUNTIME_TEST_MS = 300_000;

test("Pi xAI runtime discovers and launches an advertised selection", {
  timeout: NATIVE_RUNTIME_TEST_MS,
}, async () => {
  const fixture = await stage();
  let recordedWriterTarget = null;
  const runtime = fixture.runtimeModule.createPiProviderFreeCandidateRuntime({
    featureDir: fixture.root, providerId: "xai", authFile: fixture.authFile,
    modelsStoreFile: fixture.modelsStoreFile,
    writerScopeRootDir: path.join(fixture.root, 'writer-state'),
    writerScopeHelperPath: '/opt/codex-desktop/.codex-linux/features/acp-task-ui/host-scope-gate',
    loadWriteTarget: async () => recordedWriterTarget,
  });
  const originalExecFile = childProcess.execFile;
  let ambientVersionCalls = 0;
  childProcess.execFile = function (file, args, ...rest) {
    if (args?.includes('--version')) { ambientVersionCalls++; throw Error('AMBIENT_VERSION_PREFLIGHT_FORBIDDEN'); }
    return originalExecFile.call(this, file, args, ...rest);
  };
  childProcess.execFile[promisify.custom] = (...args) => new Promise((resolve, reject) =>
    childProcess.execFile(...args, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr })));
  syncBuiltinESMExports();
  try {
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, true, proof.reason);
    assert.equal(proof.providerId, "xai");
    assert.equal(proof.roleId, "pi-104-xai-readonly-contributor");
    const catalog = await runtime.probeModelOptions();
    assert.equal(catalog.providerId, "xai");
    assert.equal(catalog.acpConfigEchoVerified, true);
    assert.equal(catalog.runtimeIdentityVerified, true);
    assert.equal(catalog.confinementVerified, true);
    assert.equal(catalog.promptCount, 0);
    assert.equal(catalog.cleanupComplete, true);
    assert.equal(catalog.providerEgress.connectAuthority, "api.x.ai:443");
    assert.equal(catalog.providerEgress.acceptedConnections, 0);
    assert.equal(catalog.providerEgress.rejectedAuthorities, 0);
    assert.equal(catalog.providerEgress.networkDisabled, true);
    assert.equal(catalog.runtimeRevision, proof.runtimeRevision);
    const selection = catalog.modelOptions.find((model) => model.id.startsWith("xai/") && model.effortOptions.length > 0);
    assert.ok(selection, "the runtime should expose an advertised provider model");
    const effortId = selection.effortOptions[0].id;
    await assert.rejects(runtime.createConfinedInstance({ target: "/workspace",
      modelId: "openai-codex/gpt-5.6-luna" }), /provider model/);
    await assert.rejects(runtime.createConfinedInstance({ target: "/workspace",
      modelId: "xai/nonadvertised-fixture-model", effortId: "high" }),
    /absent from the fresh ACP catalog/);
    const selected = await runtime.createConfinedInstance({ target: "/workspace",
      modelId: selection.id, effortId });
    assert.equal(selected.selectionCatalog.modelId, selection.id);
    assert.equal(selected.selectionCatalog.providerId, "xai");
    assert.equal(JSON.parse(await readFile(path.join(selected.usageHome, '.pi/agent/settings.json'), 'utf8')).sessionDir,
      '/sandbox-home/.pi/agent/sessions');
    const selectedCleanup = await selected.cleanup();
    assert.equal(selectedCleanup.status, "CONFIRMED_EMPTY");
    assert.equal(selectedCleanup.runRootRemoved, true);
    assert.equal(selectedCleanup.credentialRemoved, true);
    const source = path.join(fixture.root, 'writer-source');
    const writerRoot = path.join(fixture.root, 'writer-state');
    await mkdir(source);
    await mkdir(writerRoot);
    const runGit = (...args) => promisify(originalExecFile)('git', ['-C', source, ...args]);
    await runGit('init', '-q');
    await runGit('config', 'user.name', 'Fixture');
    await runGit('config', 'user.email', 'fixture@example.invalid');
    await writeFile(path.join(source, 'fixture.txt'), 'fixture\n');
    await runGit('add', 'fixture.txt');
    await runGit('commit', '-qm', 'fixture');
    const baseHead = (await runGit('rev-parse', 'HEAD')).stdout.trim();
    const clone = await createIsolatedWorktree({ rootDir: writerRoot, childId: 'pi-writer-test',
      sourcePath: source, baseHead, branch: 'acp/child/pi-writer-test' });
    recordedWriterTarget = { rootDir: writerRoot, ...clone };
    const projectRoot = clone.worktreePath;
    const store = createChildTaskStore({ rootDir: writerRoot });
    await store.create({ parentTaskId: 'pi-writer-parent', agentKind: 'pi',
      targetMode: 'isolated-worktree', target: projectRoot, actor: 'user', text: 'fixture',
      reservedChildId: 'pi-writer-test' });
    const writer = await runtime.createConfinedInstance({ childId: 'pi-writer-test',
      parentTaskId: 'pi-writer-parent', target: '/workspace', targetMode: 'isolated-worktree',
      projectRoot, worktree: { ...clone, path: projectRoot, lifecycleState: 'active', ownerEpoch: 1 },
      writerScopeAuthority: { schema: 1, generationId: 'grant_pi_test', isCurrent: () => true },
      modelId: selection.id, effortId });
    const release = await writer.writerScopeController.release();
    assert.equal(release.ok, true);
    assert.equal((await writer.attestContainment()).workspace, 'isolated-worktree');
    assert.equal((await writer.cleanup()).status, 'CONFIRMED_EMPTY');
    const shutdown = await runtime.shutdown();
    assert.equal(shutdown.confirmedEmpty, true);
    assert.equal(ambientVersionCalls, 0, 'package inspection and confined bootstrap need no ambient CLI version process');
  } finally {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    await runtime.shutdown();
    await rm(fixture.root, { recursive: true, force: false });
  }
});

test('native Pi identity and catalog rechecks never create a provider relay', { timeout: NATIVE_RUNTIME_TEST_MS }, async () => {
  const fixture = await stage();
  let runtime;
  try {
    const proxyFile = path.join(fixture.root, 'host-pi-xai-connect-proxy.mjs');
    const original = await readFile(proxyFile, 'utf8');
    const trapped = original.replace(/(export async function startPiXaiConnectProxy\([\s\S]*?\} = \{\}\) \{)/,
      "$1\n  throw Error('METADATA_RELAY_FORBIDDEN');");
    assert.notEqual(trapped, original);
    await writeFile(proxyFile, trapped);
    // No constructor-level source budget: these are the native callers.
    runtime = fixture.runtimeModule.createPiProviderFreeCandidateRuntime({ featureDir: fixture.root,
      providerId: 'xai', authFile: fixture.authFile, modelsStoreFile: fixture.modelsStoreFile });
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, true, proof.reason);
    const catalog = await runtime.probeModelOptions();
    assert.equal(catalog.runtimeRevision, proof.runtimeRevision);
    assert.equal(catalog.providerEgress.networkDisabled, true);
    assert.equal(catalog.cleanupComplete, true);
    // The trap is live: an ordinary provider-capable instance reaches it,
    // while all metadata bootstrap above ran with no host socket or relay.
    const selection = catalog.modelOptions.find(model => model.id.startsWith('xai/') && model.effortOptions.length > 0);
    assert.ok(selection);
    await assert.rejects(runtime.createConfinedInstance({ target: '/workspace',
      modelId: selection.id, effortId: selection.effortOptions[0].id }), /METADATA_RELAY_FORBIDDEN/);
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
  } finally {
    await runtime?.shutdown();
    await rm(fixture.root, { recursive: true, force: false });
  }
});

test("Pi subscription runtime rejects the retired openai-codex provider", async () => {
  const fixture = await stage();
  try {
    assert.throws(() => fixture.runtimeModule.createPiProviderFreeCandidateRuntime({
      featureDir: fixture.root, providerId: "openai-codex", authFile: fixture.authFile,
      modelsStoreFile: fixture.modelsStoreFile,
    }), /permitted provider/);
  } finally {
    await rm(fixture.root, { recursive: true, force: false });
  }
});

test("Pi sandbox probe retries a transient member failure", async () => {
  let exeCalls = 0;
  const found = await waitForPiSandboxNode({
    processGroupId: 4242,
    listMembers: async () => [4242, 4243],
    readExe: async (member) => {
      if (member === 4242) return "/usr/bin/bwrap";
      if (++exeCalls === 1) {
        const error = new Error("transient permission race");
        error.code = "EACCES";
        throw error;
      }
      return "/opt/node-bin/node";
    },
    readNet: async () => "net:[9]",
    readWorkspace: async () => [".git", "fixture.txt"],
  });
  assert.equal(found.agentNet, "net:[9]");
  assert.deepEqual(found.workspace, [".git", "fixture.txt"]);
  assert.equal(exeCalls, 2, "the probe must poll again after a transient race");
});

test("Pi sandbox probe retries a transient enumeration failure", async () => {
  let scans = 0;
  const found = await waitForPiSandboxNode({
    processGroupId: 4242,
    listMembers: async () => {
      if (++scans === 1) {
        const error = new Error("transient scan race");
        error.code = "ESRCH";
        throw error;
      }
      return [4242];
    },
    readExe: async () => "/opt/node-bin/node",
    readNet: async () => "net:[9]",
    readWorkspace: async () => [],
  });
  assert.deepEqual(found.workspace, []);
  assert.equal(scans, 2);
});

test("Pi sandbox probe fails closed when the guest never appears", async () => {
  let tick = 0;
  const found = await waitForPiSandboxNode({
    processGroupId: 4242, timeoutMs: 100, pollMs: 10,
    now: () => tick, sleep: async (ms) => { tick += ms; },
    listMembers: async () => [4242],
    readExe: async () => "/usr/bin/bwrap",
    readNet: async () => { throw new Error("must not be read before the guest appears"); },
    readWorkspace: async () => { throw new Error("must not be read before the guest appears"); },
  });
  assert.equal(found, null);
  assert.ok(tick >= 100, "polling must run until the startup deadline");
});

test("Pi sandbox probe observes an empty workspace without treating it as absent", async () => {
  const found = await waitForPiSandboxNode({
    processGroupId: 4242,
    listMembers: async () => [4242],
    readExe: async () => "/opt/node-bin/node",
    readNet: async () => "net:[9]",
    readWorkspace: async () => [],
  });
  assert.deepEqual(found.workspace, []);
});

test("Pi sandbox probe stops without waiting when the transport closes", async () => {
  let scans = 0;
  const found = await waitForPiSandboxNode({
    processGroupId: 4242, isClosed: () => scans > 0,
    listMembers: async () => { scans++; return [4242]; },
    readExe: async () => "/usr/bin/bwrap",
    readNet: async () => "net:[9]",
    readWorkspace: async () => [],
  });
  assert.equal(found, null);
  assert.equal(scans, 1);
});

test("Pi process scan returns exactly the members of a detached process group", async () => {
  // detached gives the child its own process group; the group is visible to the
  // scan only after the child has run setsid, so poll briefly for it.
  const leader = childProcess.spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    const deadline = Date.now() + 5_000;
    let members = [];
    while (Date.now() < deadline) {
      members = await processGroupPids(leader.pid);
      if (members.includes(leader.pid)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(members, [leader.pid]);
    assert.deepEqual(await processGroupPids(Number.MAX_SAFE_INTEGER), []);
  } finally {
    leader.kill("SIGKILL");
  }
});

test("Pi process scan keeps reads bounded and matches a serial reference", async () => {
  const table = new Map();
  for (let pid = 1; pid <= 200; pid += 1) table.set(String(pid), `${pid} (p) S 1 ${pid % 4 === 0 ? 4242 : 7} 1 0`);
  table.set("self", "not a process");
  let inFlight = 0, peak = 0;
  const readStat = async (entry) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return table.get(entry);
    } finally {
      inFlight -= 1;
    }
  };
  const bounded = await processGroupPids(4242, { concurrency: 5, listEntries: async () => [...table.keys()], readStat });
  const serial = [];
  for (const [entry, line] of table) {
    if (/^\d+$/.test(entry) && Number(line.split(" ")[4]) === 4242) serial.push(Number(entry));
  }
  assert.deepEqual(bounded, serial);
  assert.equal(serial.length, 50);
  assert.ok(peak > 1 && peak <= 5, `reads must overlap but stay bounded, peak was ${peak}`);
});

test("Pi process scan treats vanished entries as absent and fails closed on other errors", async () => {
  const table = (rows) => ({ listEntries: async () => rows.map(([entry]) => entry),
    readStat: async (entry) => {
      const value = rows.find(([key]) => key === entry)[1];
      if (value instanceof Error) throw value;
      return value;
    } });
  const line = (pid) => `${pid} (x) S 1 4242 1 0`;
  const gone = Object.assign(new Error("gone"), { code: "ENOENT" });
  const raced = Object.assign(new Error("raced"), { code: "ESRCH" });
  assert.deepEqual(await processGroupPids(4242, table([["10", gone], ["11", line(11)], ["12", raced], ["13", line(13)]])), [11, 13]);
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  await assert.rejects(processGroupPids(4242, table([["10", line(10)], ["11", denied], ["12", line(12)]])), (error) => error === denied);
  const listFailure = Object.assign(new Error("no proc"), { code: "EIO" });
  await assert.rejects(processGroupPids(4242, { listEntries: async () => { throw listFailure; }, readStat: async () => "" }), (error) => error === listFailure);
  await assert.rejects(processGroupPids(4242, { concurrency: 0, listEntries: async () => ["1"], readStat: async () => line(1) }), TypeError);
});

test("Pi sandbox probe over real procfs fails closed when no group member appears", async () => {
  const started = Date.now();
  const found = await waitForPiSandboxNode({ processGroupId: Number.MAX_SAFE_INTEGER, timeoutMs: 60, pollMs: 5 });
  assert.equal(found, null);
  assert.ok(Date.now() - started >= 55, "polling must run until the startup deadline");
});

test("Pi sandbox probe backs off between scans within its deadline", async () => {
  let tick = 0;
  const sleeps = [];
  const found = await waitForPiSandboxNode({ processGroupId: 4242, timeoutMs: 2000, pollMs: 20,
    now: () => tick, sleep: async (ms) => { sleeps.push(ms); tick += ms; },
    listMembers: async () => [] });
  assert.equal(found, null);
  assert.equal(sleeps[0], 20, "the first poll interval is the configured poll");
  assert.ok(Math.max(...sleeps) <= 200, "the poll interval caps at 200 ms");
  assert.ok(sleeps.slice(1, 5).every((ms, index) => ms >= sleeps[index]), "intervals grow until the cap");
  assert.ok(tick <= 2000, "polling stops at the original deadline");
  assert.ok(sleeps.length < 2000 / 20, "backoff issues fewer scans than a fixed 20 ms poll");
});

test("Pi subscription routes accept reported versions without a version admission gate", () => {
  for (const version of ["0.87.0", "1.0.4-rc.1", "1.0.4", "2.3.4", "unknown"])
    assert.equal(acceptablePiSubscriptionCliVersion(version), true, version);
  for (const version of [null, "", " ", "a".repeat(129)])
    assert.equal(acceptablePiSubscriptionCliVersion(version), false, version);
});

test("Pi probe rejects a supplied proof outside this provider role", async () => {
  const runtime = createPiProviderFreeCandidateRuntime({ featureDir: featureRoot, providerId: "xai" });
  try {
    const validRev = "0".repeat(64);
    const base = { eligible: true, providerId: "xai",
      roleId: "pi-104-xai-readonly-contributor", runtimeRevision: validRev,
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true };
    await assert.rejects(runtime.probeModelOptions({ proof: { eligible: false } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { eligible: true,
      providerId: "meta", roleId: "pi-104-xai-readonly-contributor",
      runtimeRevision: "0".repeat(64) } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { eligible: true,
      providerId: "xai", roleId: "pi-104-xai-readonly-contributor",
      runtimeRevision: "short" } }), /eligible proof/);
    // Partial proof must fail closed.
    await assert.rejects(runtime.probeModelOptions({ proof: {
      eligible: true, providerId: "xai", roleId: "pi-104-xai-readonly-contributor",
      runtimeRevision: validRev } }), /eligible proof/);
    // Each verification flag must be exactly true.
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      runtimeIdentityVerified: false } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      confinementVerified: false } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      providerEgressVerified: false } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      runtimeIdentityVerified: undefined } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      confinementVerified: undefined } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      providerEgressVerified: undefined } }), /eligible proof/);
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
  }
});

test("Pi failures are never cached", { timeout: 120_000 }, async () => {
  const fixture = await stage();
  const runtime = fixture.runtimeModule.createPiProviderFreeCandidateRuntime({ featureDir: fixture.root,
    providerId: "xai", authFile: path.join(fixture.root, "absent-auth.json"),
    modelsStoreFile: fixture.modelsStoreFile });
  try {
    const first = await runtime.verifyRuntime({ fresh: true });
    assert.equal(first.eligible, false);
    const second = await runtime.verifyRuntime();
    assert.equal(second.eligible, false);
    assert.notEqual(first, second, "a failed proof must re-verify, never serve a cached failure");
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Pi reuses an eligible proof within its window and fresh:true bypasses it", { timeout: 120_000 }, async () => {
  const fixture = await stage();
  const runtime = fixture.runtimeModule.createPiProviderFreeCandidateRuntime({ featureDir: fixture.root,
    providerId: "xai", authFile: fixture.authFile, modelsStoreFile: fixture.modelsStoreFile });
  try {
    const first = await runtime.verifyRuntime({ fresh: true });
    assert.equal(first.eligible, true, first.reason);
    const second = await runtime.verifyRuntime();
    assert.equal(first, second, "sequential checks within the window must share one proof");
    const fresh = await runtime.verifyRuntime({ fresh: true });
    assert.equal(fresh.eligible, true, fresh.reason);
    assert.notEqual(second, fresh, "fresh:true must bypass the cached proof");
    const third = await runtime.verifyRuntime();
    assert.equal(fresh, third, "the fresh proof refreshes the window");
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

// Provider-free durability tests for the Pi durable session home. These
// exercise only filesystem helpers and pure sandbox-arg construction: no
// retained CLI, no bwrap launch, no provider calls. They mirror the Mcode
// host-mcode-runtime.test.mjs retention suite.

// The durable home is per-child under acp-child-tasks (parallel to Mcode's
// session-homes/<childId>/data; Pi's session store lives under
// .pi/agent/sessions inside the durable HOME mounted at /sandbox-home).
test("Pi durable home is per-child under acp-child-tasks and validates childId", () => {
  const home = "/owner-home";
  assert.equal(
    piSessionHomesRoot(home),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes"),
  );
  assert.equal(
    piSessionHomePath(home, "ct_abc123"),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123"),
  );
  assert.equal(
    piSessionHomePath(home, "resume-source"),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/resume-source"),
  );
  for (const bad of ["../escape", "a/b", "", "/absolute", "a\\b", ".", "..", "a".repeat(200), 42, null, undefined]) {
    assert.throws(() => piSessionHomePath(home, bad), /PI_SESSION_HOME_INVALID/);
  }
});

test("Pi sandbox args mount the durable home at /sandbox-home and keep the broker ephemeral", () => {
  const f = { adapterRoot: "/a", piRoot: "/p", node: "/n", socat: "/s", launcher: "/l/pi-rpc-launcher.mjs" };
  const role = PI_ROLES.xai;
  const legacy = sandboxArgs(f, "/run/private", role);
  assert.ok(legacy.includes("--unshare-net"));
  assert.ok(legacy.some((v, i) => v === "--bind" && legacy[i + 1] === "/run/private" && legacy[i + 2] === "/sandbox-home"));
  assert.ok(legacy.at(-1).includes("UNIX-CONNECT:/sandbox-home/bridge/"));
  assert.equal(legacy.includes("/sandbox-broker"), false);
  assert.equal(legacy[legacy.indexOf("HOME") + 1], "/sandbox-home");

  const sessionHome = "/state/session-homes/ct_child";
  const durable = sandboxArgs(f, "/run/pi-ephem", role, null, false, false, null, sessionHome);
  assert.ok(durable.some((v, i) => v === "--bind" && durable[i + 1] === sessionHome && durable[i + 2] === "/sandbox-home"));
  assert.ok(durable.some((v, i) => v === "--bind" && durable[i + 1] === "/run/pi-ephem" && durable[i + 2] === "/sandbox-broker"));
  assert.ok(durable.at(-1).includes("UNIX-CONNECT:/sandbox-broker/bridge/"));
  assert.equal(durable[durable.indexOf("HOME") + 1], "/sandbox-home");
  assert.equal(durable[durable.indexOf("PI_CODING_AGENT_DIR") + 1], "/sandbox-home/.pi/agent");
  // The ephemeral dir must not also be the home in durable mode.
  assert.equal(
    durable.some((v, i) => v === "--bind" && durable[i + 1] === "/run/pi-ephem" && durable[i + 2] === "/sandbox-home"),
    false,
  );

  assert.throws(() => sandboxArgs(f, "/run/x", role, null, false, false, null, "/run/x"), /PI_SESSION_HOME_INVALID/);
  assert.throws(() => sandboxArgs(f, "/run/x", role, null, false, false, null, "relative/home"), /PI_SESSION_HOME_INVALID/);
});

test("Pi reap removes the ephemeral runRoot but retains the session store for relaunch", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-home-"));
  try {
    const childId = "ct_durable01";
    const sessionHome = await preparePiSessionHome(home, childId);
    assert.equal(sessionHome, path.join(
      home, ".local/state/codex-desktop/acp-child-tasks/session-homes", childId));
    // Owner-only on the homes root, the per-child home, and .pi/agent.
    for (const dir of [
      piSessionHomesRoot(home),
      sessionHome,
      path.join(sessionHome, ".pi"),
      path.join(sessionHome, ".pi/agent"),
    ]) {
      assert.equal((await lstat(dir)).mode & 0o777, 0o700, dir);
    }

    const runRoot = await mkdtemp(path.join(os.tmpdir(), "codex-pi-acp-"));
    // Simulate the agent session store under ~/.pi/agent/sessions.
    const sessionsDir = path.join(sessionHome, ".pi/agent/sessions");
    await mkdir(sessionsDir, { recursive: true, mode: 0o700 });
    const marker = path.join(sessionsDir, "session-marker.txt");
    await writeFile(marker, "durable-session-bytes", { mode: 0o600 });
    // The ephemeral dir holds only the bridge socket for this launch.
    await mkdir(path.join(runRoot, "bridge"), { mode: 0o700 });
    await writeFile(path.join(runRoot, "bridge", "pi-xai.sock"), "socket-placeholder");

    const removed = await removePiRunRoot(runRoot, { sessionHome });
    assert.equal(removed.runRootRemoved, true);
    assert.equal(removed.sessionHomeRetained, true);
    assert.equal(removed.sessionHome, sessionHome);
    await assert.rejects(lstat(runRoot));
    assert.equal(await readFile(marker, "utf8"), "durable-session-bytes");

    // Relaunch for the same childId reuses the same home: prepare is
    // idempotent and the session marker survives.
    const runRoot2 = await mkdtemp(path.join(os.tmpdir(), "codex-pi-acp-"));
    try {
      const relaunched = await preparePiSessionHome(home, childId);
      assert.equal(relaunched, sessionHome);
      assert.equal(await readFile(marker, "utf8"), "durable-session-bytes");
      // The relaunched mount still binds the same durable home.
      const args = sandboxArgs(
        { adapterRoot: "/a", piRoot: "/p", node: "/n", socat: "/s", launcher: "/l/pi-rpc-launcher.mjs" },
        runRoot2, PI_ROLES.xai, null, false, false, null, relaunched);
      assert.ok(args.some((v, i) => v === "--bind" && args[i + 1] === relaunched && args[i + 2] === "/sandbox-home"));
    } finally {
      await removePiRunRoot(runRoot2, { sessionHome }).catch(() => {});
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Pi durable home tightens modes, honors explicit home, and ephemeral reap retains nothing", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-home-"));
  try {
    const sessionHome = await preparePiSessionHome(home, "ct_mode01");
    // Loose pre-existing modes are tightened back to owner-only.
    await chmod(sessionHome, 0o755);
    await preparePiSessionHome(home, "ct_mode01");
    assert.equal((await lstat(sessionHome)).mode & 0o777, 0o700);

    // A resume with a new childId reuses the prior home via the explicit
    // sessionHome path (preparePiSessionHomeAt allows escaping the
    // childId-derived path only within the session-homes root).
    const priorHome = await preparePiSessionHome(home, "ct_prior01");
    await mkdir(path.join(priorHome, ".pi/agent/sessions"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(priorHome, ".pi/agent/sessions/session-marker.txt"), "prior-session", { mode: 0o600 });
    const viaAt = await preparePiSessionHomeAt(home, priorHome);
    assert.equal(viaAt, priorHome);
    assert.equal(await readFile(path.join(viaAt, ".pi/agent/sessions/session-marker.txt"), "utf8"), "prior-session");
    await assert.rejects(preparePiSessionHomeAt(home, "/etc/escape"), /PI_SESSION_HOME_INVALID/);
    // Discovery-style launches (no childId) stay fully ephemeral.
    const runRoot = await mkdtemp(path.join(os.tmpdir(), "codex-pi-acp-"));
    await mkdir(path.join(runRoot, ".pi/agent"), { recursive: true });
    const gone = await removePiRunRoot(runRoot);
    assert.equal(gone.runRootRemoved, true);
    assert.equal(gone.sessionHomeRetained, false);
    assert.equal(gone.sessionHome, undefined);
    await assert.rejects(lstat(runRoot));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
