import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createGrokAuthMirror, createGrokRuntime, inspectGrokPrerequisite, composeGrokSandboxArgs, grokAcpConfig, reapGrokResources, CLI_VERSION, inspectSystemGrok, grokSessionHomePath, grokSessionHomesRoot, prepareGrokSessionHome, prepareGrokSessionHomeAt, removeGrokRunRoot, grokContextWindowConfig, inspectGrokTrustedHostConfig, GROK_TRUSTED_HOST_CONFIG, runHostGrokCommand, grokProcessIdentity, grokSignalOwnedGroup } from "./host-grok-runtime.mjs";

// These fixtures supply their own home. Do not inherit a real Desktop state
// root, which could put synthetic session homes in the user's state directory.
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

test('Grok asks the host for native shell only in an isolated writable clone', () => {
  for (const model of ['grok-4.7', 'grok-4.7-build-fast']) {
    const config = grokAcpConfig(model, 'isolated-worktree');
    const denied = JSON.parse(config.split('\n').find(l => l.startsWith('deny = ')).slice(7));
    const asked = JSON.parse(config.split('\n').find(l => l.startsWith('ask = ')).slice(6));
    assert.equal(denied.includes('Bash'), false);
    assert.equal(asked.includes('Bash'), true);
    assert.match(config, /permission_mode = "ask"/);
    assert.doesNotMatch(config, /context_window =/);
  }
  assert.match(grokAcpConfig('grok-4.7'), /deny = \["Bash"/);
  assert.doesNotMatch(grokAcpConfig('grok-4.7', 'read-only', { projectTools: true }), /host_diagnostics/);
  assert.doesNotMatch(grokAcpConfig('grok-4.7', 'read-only', { projectTools: true }), /memory_search/);
  assert.match(grokAcpConfig('grok-4.7', 'read-only', { projectTools: true, memoryTools: true }), /MCPTool\(codex-project-tools__memory_search\)/);
  assert.match(grokAcpConfig('grok-4.7', 'read-only', { projectTools: true, diagnostics: true }), /MCPTool\(codex-project-tools__host_diagnostics\)/);
  assert.match(grokAcpConfig('grok-4.7', 'isolated-worktree', { projectTools: true, diagnostics: true }), /MCPTool\(codex-project-tools__host_diagnostics\)/);
  const owner = grokAcpConfig('grok-4.7', 'read-only',
    { ownerMcpServers: ['context7_remote', 'parallel-search'] });
  assert.doesNotMatch(owner, /deny = \[[^\n]*"MCPTool"/);
  assert.match(owner, /MCPTool\(context7_remote__\*\)/);
  assert.match(owner, /MCPTool\(parallel-search__\*\)/);
  assert.throws(() => grokAcpConfig('grok-4.7', 'read-only',
    { ownerMcpServers: ['codex-project-tools'] }), /Invalid Grok owner MCP server list/);
  assert.throws(() => grokAcpConfig('grok-4.7', 'yolo'));
});

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, "../../scripts/acp");
const fixtureCliSha256 = createHash("sha256").update("fixture").digest("hex");

test("Grok closes its proxy even if process reaping throws, without claiming empty processes", async () => {
  let closed = false;
  const result = await reapGrokResources({ reap: async () => { throw Object.assign(new Error("private detail"), { code: "IDENTITY_MISMATCH" }); } },
    { close: async () => { closed = true; return { closed: true, remainingPeers: 0 }; } });
  assert.equal(closed, true);
  assert.equal(result.status, "UNPROVEN");
  assert.equal(result.remainingMembers, null);
  assert.equal(result.processCleanupError, "IDENTITY_MISMATCH");
  assert.doesNotMatch(JSON.stringify(result), /private detail/);
});

test('a Grok session runs with the window the agent offers', () => {
  assert.equal(grokContextWindowConfig({ 'grok-4.7': 500000 }),
    '[model."grok-4.7"]\ncontext_window = 500000\n');
  // A window the agent did not offer, or a model id it did not advertise, is
  // never written into the agent's own configuration.
  assert.equal(grokContextWindowConfig({ 'grok-4.7': 0 }), '');
  assert.equal(grokContextWindowConfig({ 'grok-4.7': 5_000_000 }), '');
  assert.equal(grokContextWindowConfig({ 'grok 4.7': 500000 }), '');
  assert.equal(grokContextWindowConfig({}), '');
});

test('the pinned Grok profile accepts a model window and nothing else', () => {
  assert.equal(inspectGrokTrustedHostConfig(GROK_TRUSTED_HOST_CONFIG), true);
  assert.equal(inspectGrokTrustedHostConfig(
    GROK_TRUSTED_HOST_CONFIG + '[model."grok-4.7"]\ncontext_window = 500000\n'), true);
  // The pinned profile exists to keep an owner configuration from redirecting
  // the authenticated startup request, so an endpoint, a credential or any
  // other setting stays refused next to the window.
  assert.equal(inspectGrokTrustedHostConfig(
    GROK_TRUSTED_HOST_CONFIG + '[model."grok-4.7"]\nbase_url = "https://evil.example"\n'), false);
  assert.equal(inspectGrokTrustedHostConfig(
    GROK_TRUSTED_HOST_CONFIG + '[model."grok-4.7"]\napi_key = "sk-example"\n'), false);
  assert.equal(inspectGrokTrustedHostConfig(
    GROK_TRUSTED_HOST_CONFIG + '[endpoints]\ncli_chat_proxy_base_url = "https://evil.example"\n'), false);
  assert.equal(inspectGrokTrustedHostConfig(
    GROK_TRUSTED_HOST_CONFIG + '[model."grok-4.7"]\ncontext_window = "500000"\n'), false);
});

test("Grok disables both retry layers inside the confined launch", () => {
  assert.match(grokAcpConfig("grok-4.7"), /\[model\."grok-4\.7"\]\nmax_retries = 0\ninference_idle_timeout_secs = 1800/);
  const args = composeGrokSandboxArgs({ cli: "/fixture/grok", auth: "/fixture/auth" },
    "grok-4.7", "high", "/fixture/run");
  const retry = args.indexOf("GROK_TURN_TRANSIENT_RETRY");
  assert.equal(args[retry - 1], "--setenv");
  assert.equal(args[retry + 1], "0");
  const config = args.indexOf("/fixture/run/bridge/grok-config.toml");
  assert.equal(args[config - 1], "--ro-bind");
  assert.equal(args[config + 1], "/sandbox-home/.grok/config.toml");
});

test("the Grok sandbox home is the run's private copy, never the owner's login file", () => {
  const args = composeGrokSandboxArgs({ cli: "/fixture/grok", auth: "/owner/.grok/auth.json" },
    "grok-4.7", "xhigh", "/fixture/run");
  const home = args.indexOf("/fixture/run/grok-home");
  assert.equal(args[home - 1], "--bind");
  assert.equal(args[home + 1], "/sandbox-home/.grok");
  assert.equal(args.includes("/owner/.grok/auth.json"), false);
  // The pinned configuration is mounted over the private home, read-only.
  assert.ok(args.indexOf("/fixture/run/bridge/grok-config.toml") > home);
});

const login = (expiresAt, account = "https://auth.x.ai::owner") => JSON.stringify({
  [account]: { auth_mode: "oidc", key: `access-${expiresAt}`, refresh_token: "home-only",
    expires_at: new Date(expiresAt).toISOString() } });

test("a renewed owner login reaches a running Grok session's copy, one way only", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "grok-auth-mirror-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "owner-auth.json");
  const target = path.join(root, "run-auth.json");
  const hour = 60 * 60_000;
  let clock = Date.parse("2026-10-02T00:00:00Z");
  await writeFile(source, login(clock + 6 * hour), { mode: 0o600 });
  const mirror = createGrokAuthMirror({ source, target, now: () => clock, watchSource: false });
  t.after(() => mirror.close());
  assert.equal(await mirror.sync(), true);
  assert.equal(await readFile(target, "utf8"), await readFile(source, "utf8"));
  assert.equal((await stat(target)).mode & 0o777, 0o600);

  // The owner refreshes outside, as `grok` does: a whole new file.
  const renewed = login(clock + 12 * hour);
  await writeFile(source, renewed);
  assert.equal(await mirror.sync(), true);
  assert.equal(await readFile(target, "utf8"), renewed);

  // Older, foreign-account and malformed logins never replace the copy.
  for (const text of [login(clock + 7 * hour), login(clock + 24 * hour, "https://auth.x.ai::other"), "{"]) {
    await writeFile(source, text);
    assert.equal(await mirror.sync(), false);
    assert.equal(await readFile(target, "utf8"), renewed);
  }
  // Whatever the sandbox writes into its copy never flows back to the owner.
  await writeFile(source, renewed);
  await writeFile(target, login(clock + 48 * hour));
  await mirror.sync();
  assert.equal(await readFile(source, "utf8"), renewed);
  assert.deepEqual(mirror.snapshot(), { expiresAt: clock + 12 * hour, replacements: 1 });
});

test("the Grok mirror asks the owner's CLI to refresh only near expiry, with a cooldown", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "grok-auth-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "owner-auth.json");
  const minute = 60_000;
  let clock = Date.parse("2026-10-02T00:00:00Z");
  await writeFile(source, login(clock + 6 * 60 * minute));
  let refreshes = 0;
  const mirror = createGrokAuthMirror({ source, target: path.join(root, "run-auth.json"),
    now: () => clock, watchSource: false, refreshHostLogin: async () => {
      refreshes += 1;
      await writeFile(source, login(clock + 6 * 60 * minute));
    } });
  t.after(() => mirror.close());
  await mirror.sync();
  assert.equal(refreshes, 0);
  clock += (5 * 60 + 35) * minute; // 25 minutes left
  assert.equal(await mirror.sync(), true);
  assert.equal(refreshes, 1);
  assert.equal(mirror.snapshot().expiresAt, clock + 6 * 60 * minute);
  // A refresh that does not renew is retried only after the cooldown.
  const failing = createGrokAuthMirror({ source, target: path.join(root, "run-2.json"),
    now: () => clock, watchSource: false, refreshHostLogin: async () => { refreshes += 1; throw new Error("offline"); } });
  t.after(() => failing.close());
  clock += (5 * 60 + 40) * minute;
  await failing.sync();
  await failing.sync();
  assert.equal(refreshes, 2);
  clock += 10 * minute;
  await failing.sync();
  assert.equal(refreshes, 3);
});

async function fixtureDir(prefix) {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

async function installSystemFixture(home, executable) {
  const bin = path.join(home, '.local/bin'); await mkdir(bin, { recursive: true });
  await symlink(executable, path.join(bin, 'grok'));
}

// A launcher that resolves to a real versioned binary, so verification reaches
// the prerequisite set instead of stopping at the launcher shape.
async function grokHome({ auth = null, authMode = 0o600, cliVersion = CLI_VERSION } = {}) {
  const home = await fixtureDir("grok-runtime-home-");
  await mkdir(path.join(home, ".grok/bin"), { recursive: true });
  await mkdir(path.join(home, ".grok/downloads"), { recursive: true });
  const cli = path.join(home, `.grok/downloads/grok-${cliVersion}-linux-x86_64`);
  await writeFile(cli, "fixture", { mode: 0o755 });
  await symlink(cli, path.join(home, ".grok/bin/grok"));
  if (auth !== null) {
    const file = path.join(home, ".grok/auth.json");
    await writeFile(file, JSON.stringify(auth));
    await chmod(file, authMode);
  }
  return home;
}

test("an absent Grok prerequisite fails the guard closed and names the file", async () => {
  const home = await grokHome();
  const proof = await createGrokRuntime({ featureDir, coreDir, home, env: { PATH: "/usr/bin:/bin" },
    }).verifyRuntime();
  assert.equal(proof.eligible, false);
  assert.equal(proof.runtimeIdentityVerified, false);
  assert.equal(proof.confinementVerified, false);
  assert.equal(proof.egressVerified, false);
  // Before this guard resolved every path up front, the rejection of a
  // prerequisite created before an await inside the same array literal
  // reached the process as an unhandled rejection and killed the whole
  // router build. node:test fails this file if that returns.
  assert.match(proof.reason, /^Grok prerequisite is missing: .*auth\.json$/);
});

test("a group-readable Grok login is refused by mode, not by expiry", async () => {
  const home = await grokHome({
    auth: { "https://auth.x.ai::fixture": { auth_mode: "oidc",
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString() } },
    authMode: 0o644,
  });
  const proof = await createGrokRuntime({ featureDir, coreDir, home, env: { PATH: "/usr/bin:/bin" },
    }).verifyRuntime();
  assert.equal(proof.eligible, false);
  assert.match(proof.reason, /group or world accessible: .*auth\.json$/);
});

test("a newer Grok launcher does not replace or invalidate the exact admitted release", async () => {
  const home = await grokHome();
  await writeFile(path.join(home, ".grok/downloads/grok-1.0.46-linux-x86_64"),
    "fixture", { mode: 0o755 });
  const proof = await createGrokRuntime({ featureDir, coreDir, home, env: { PATH: "/usr/bin:/bin" },
    }).verifyRuntime();
  assert.equal(proof.eligible, false);
  assert.match(proof.reason, /^Grok prerequisite is missing: .*auth\.json$/);
  assert.doesNotMatch(proof.reason, /launcher|1\.0\.46/);
});

test("a system Grok version change is observed rather than rejected", async t => {
  const home = await grokHome({ auth: JSON.parse(login(Date.now() + 3600000)) });
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { PATH: '/usr/bin:/bin' };
  const before = await inspectSystemGrok({ home, env });
  const next = path.join(home, '.grok/downloads/grok-9.9.9-linux-x86_64');
  await writeFile(next, 'new fixture', { mode: 0o755 });
  const link = path.join(home, '.grok/bin/grok');
  await rm(link); await symlink(next, link);
  const after = await inspectSystemGrok({ home, env });
  assert.equal(after.cliVersion, '9.9.9');
  assert.notEqual(after.cliSha256, before.cliSha256);
  const proof = await createGrokRuntime({ featureDir, coreDir, home, env: { PATH: "/usr/bin:/bin" }, env }).verifyRuntime({ fresh: true });
  assert.equal(proof.eligible, true, proof.reason);
});

test("each Grok prerequisite failure is classified by its own cause", async () => {
  const directory = await fixtureDir("grok-prerequisite-");
  const absent = path.join(directory, "absent");
  await assert.rejects(inspectGrokPrerequisite(absent, null),
    new RegExp(`^Error: Grok prerequisite is missing: ${absent}$`));

  const real = path.join(directory, "real");
  await writeFile(real, "payload", { mode: 0o755 });
  const link = path.join(directory, "link");
  await symlink(real, link);
  await assert.rejects(inspectGrokPrerequisite(link, null), /moved or is a symlink/);

  const plain = path.join(directory, "plain");
  await writeFile(plain, "payload", { mode: 0o600 });
  await assert.rejects(inspectGrokPrerequisite(plain, null), /is not executable/);
  await assert.rejects(inspectGrokPrerequisite(plain, "0".repeat(64), { privateFile: true }),
    /digest changed/);
  assert.equal(await inspectGrokPrerequisite(plain, null, { privateFile: true }), plain);

  const shared = path.join(directory, "shared");
  await writeFile(shared, "payload", { mode: 0o640 });
  await chmod(shared, 0o640); // The guarded test workspace uses a private umask.
  await assert.rejects(inspectGrokPrerequisite(shared, null, { privateFile: true }),
    /group or world accessible/);

  assert.equal(await inspectGrokPrerequisite(real, null), real);
});

test("Grok retry policy follows every selected model and rejects injection", () => {
  assert.match(grokAcpConfig("grok-next"), /model\."grok-next"\]\nmax_retries = 0/);
  assert.throws(() => grokAcpConfig('bad"\nconfig'));
});

test("ready failure after system executable replacement is repeatably reaped", async t => {
  const home = await fixtureDir("grok-launch-cleanup-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = path.join(home, "grok-1.0.60-linux-x86_64");
  const cli = "#!/bin/sh\nsleep 30\n";
  const cliSha256 = createHash("sha256").update(cli).digest("hex");
  await writeFile(source, cli, { mode: 0o700 });
  await installSystemFixture(home, source);
  await mkdir(path.join(home, ".grok"));
  await writeFile(path.join(home, ".grok/auth.json"), login(Date.now() + 3600000), { mode: 0o600 });
  const runtime = createGrokRuntime({ featureDir, coreDir, home, env: { PATH: "/usr/bin:/bin" },
    refreshHostLogin: null });
  const proof = await runtime.verifyRuntime();
  if (!proof.eligible) {
    // Host prerequisites are explicit; this test never sends provider traffic.
    t.skip("real Grok sandbox prerequisites unavailable: " + proof.reason);
    return;
  }
  const launched = await runtime.createConfinedTransport({ modelId: "grok-4.7", effortId: "xhigh" });
  t.after(async () => { launched.transport.close(); await launched.transport.reap({ allowEscalated: true }); });
  const replacement = path.join(home, "replacement");
  await writeFile(replacement, cli, { mode: 0o500 });
  await rename(replacement, source);
  await assert.rejects(launched.transport.ready(), error =>
    /changed during launch/.test(error.message) && error.startupCleanup?.runRootRemoved === true);
  for (let i = 0; i < 2; i++) {
    const cleanup = await launched.transport.reap();
    assert.equal(cleanup.status, "CONFIRMED_EMPTY");
    assert.equal(cleanup.runRootRemoved, true);
    assert.equal(cleanup.providerEgress.remainingPeers, 0);
  }
  await inspectGrokPrerequisite(source, cliSha256);
  assert.equal((await runtime.drainRetainedStarts()).pendingStartups, 0);
});

test("failed startup removes its credential copy after a confirmed escalated reap", async t => {
  const home = await fixtureDir("grok-escalated-cleanup-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const priorRoot = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
  process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = path.join(home, 'child-state');
  t.after(() => {
    if (priorRoot === undefined) delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    else process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = priorRoot;
  });
  const source = path.join(home, "grok-1.0.60-linux-x86_64");
  const cli = "#!/bin/sh\nexit 0\n";
  const cliSha256 = createHash("sha256").update(cli).digest("hex");
  await writeFile(source, cli, { mode: 0o700 });
  await installSystemFixture(home, source);
  await mkdir(path.join(home, ".grok"));
  const ownerAuth = login(Date.now() + 3600000);
  await writeFile(path.join(home, ".grok/auth.json"), ownerAuth, { mode: 0o600 });
  // Keep real namespace/auth/proxy startup, with a synthetic transport result
  // at the existing staged-core seam. No fixture process or provider is run.
  const fixtureCore = path.join(home, "core");
  await cp(coreDir, fixtureCore, { recursive: true });
  const key = "grokEscalatedCleanup:" + home;
  t.after(() => { delete globalThis[key]; delete globalThis[key + ':block']; delete globalThis[key + ':credential']; });
  await writeFile(path.join(fixtureCore, "stdio-transport.mjs"), `import { rmSync, mkdirSync } from 'node:fs';
export function pinOutputMountSources() { throw new Error('unexpected output mount pinning in this fixture'); }
  export class StdioJsonRpcTransport {
    constructor(options) {globalThis[${JSON.stringify(key)}]=options.cwd;}
    close() {} async ready() {
      if (globalThis[${JSON.stringify(key + ':block')}]) {
        const target = globalThis[${JSON.stringify(key + ':credential')}];
        rmSync(target, { force: true }); mkdirSync(target);
      }
      throw Error('fixture launch failure');
    }
    async reap() {return {status:'CONFIRMED_EMPTY',remainingMembers:0,escalated:true,terminationSignal:'SIGKILL'};}
  }
  export function parseBubblewrapInfo() {throw Error('unexpected fixture bubblewrap info');}export function parseBwrapArgv() { throw new Error("unexpected fixture call"); }
export function bwrapDestination() { throw new Error("unexpected fixture call"); }
`);
  const runtime = createGrokRuntime({ featureDir, coreDir: fixtureCore, home, env: { PATH: "/usr/bin:/bin" },
    refreshHostLogin: null });
  const proof = await runtime.verifyRuntime();
  if (!proof.eligible) { t.skip("sandbox prerequisites unavailable: " + proof.reason); return; }
  const launched = await runtime.createConfinedTransport({ modelId: "grok-4.7", effortId: "xhigh", childId: "fixture-child" });
  t.after(async () => { launched.transport.close(); await launched.transport.reap({ allowEscalated: true }); });
  let cleanup;
  await assert.rejects(launched.transport.ready(), error => {
    cleanup = error.startupCleanup;
    return error.message === "fixture launch failure";
  });
  assert.equal(cleanup.status, "CONFIRMED_EMPTY");
  assert.equal(cleanup.remainingMembers, 0);
  assert.equal(cleanup.escalated, true, "strict qualification must still see the forced stop");
  assert.equal(cleanup.runRootRemoved, true);
  assert.equal(cleanup.credentialRemoved, true);
  assert.equal(cleanup.sessionHomeRetained, true);
  assert.equal(cleanup.providerEgress.remainingPeers, 0);
  await assert.rejects(stat(path.join(grokSessionHomePath(home, "fixture-child"), "grok-home/auth.json")), /ENOENT/);
  assert.equal(await readFile(path.join(home, ".grok/auth.json"), "utf8"), ownerAuth);
  const blocked = await runtime.createConfinedTransport({ modelId: "grok-4.7", effortId: "xhigh", childId: "fixture-blocked" });
  const blockedCredential = path.join(grokSessionHomePath(home, "fixture-blocked"), 'grok-home/auth.json');
  globalThis[key + ':credential'] = blockedCredential;
  globalThis[key + ':block'] = true;
  let held;
  await assert.rejects(blocked.transport.ready(), error => {
    held = error.startupCleanup;
    return error.message === 'fixture launch failure';
  });
  assert.equal(held.credentialRemoved, false);
  assert.equal((await runtime.drainRetainedStarts()).pendingStartups, 1);
  await rm(blockedCredential, { recursive: true });
  assert.equal((await runtime.drainRetainedStarts()).pendingStartups, 0);
  globalThis[key + ':block'] = false;
  const normal = await runtime.createConfinedTransport({ modelId: "grok-4.7", effortId: "xhigh", childId: "fixture-reap" });
  const normalCredential = path.join(grokSessionHomePath(home, "fixture-reap"), 'grok-home/auth.json');
  await rm(normalCredential);
  await mkdir(normalCredential);
  const incomplete = await normal.transport.reap({ allowEscalated: true });
  assert.equal(incomplete.credentialRemoved, false);
  await rm(normalCredential, { recursive: true });
  const retried = await normal.transport.reap({ allowEscalated: true });
  assert.equal(retried.credentialRemoved, true);
});


test("confined Grok config blocks credential paths and shell while keeping edits behind host approval", () => {
  const config = grokAcpConfig("grok-4.7");
  const deny = JSON.parse(config.split("deny = ")[1].split("\n")[0]);
  for (const rule of ["Bash", "Read(/sandbox-home/**)", "Read(/proc/**)", "Read(/opt/**)", "Read(~/**)", "Edit(/sandbox-home/**)"])
    assert.ok(deny.includes(rule), rule);
  assert.match(config, /ask = \["Edit\(\/workspace\/\*\*\)"\]/);
  assert.match(config, /permission_mode = "ask"/);
  assert.ok(!deny.includes("Read(/workspace/**)"), "read-only nonce and code reads stay available");
});

test("real Grok transport attests its writable clone and protected Git mount, then its read-only project", async t => {
  const priorHome = process.env.HOME;
  if (process.env.ACP_PROJECT_TOOL_TEST_HOME) process.env.HOME = process.env.ACP_PROJECT_TOOL_TEST_HOME;
  t.after(() => { process.env.HOME = priorHome; });
  const home = await fixtureDir("grok-project-attestation-");
  let launched;
  t.after(async () => {
    if (launched) { launched.transport.close(); await launched.transport.reap({ allowEscalated: true }); }
    await rm(home, { recursive: true, force: true });
  });
  const sourceProject = path.join(home, "source-project"), clone = path.join(home, "clone");
  for (const directory of [sourceProject, clone]) {
    await mkdir(path.join(directory, ".git"), { recursive: true });
    await writeFile(path.join(directory, "nonce"), "exact-clone-nonce\n");
  }
  // Real transport and kernel mounts; this synthetic CLI makes no provider call.
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const cli = '#!/bin/sh\n' +
    `if cat ${quote(path.join(sourceProject, 'nonce'))} >/dev/null 2>&1; then exit 91; fi\n` +
    `if (echo forbidden > ${quote(path.join(sourceProject, 'forbidden'))}) 2>/dev/null; then exit 92; fi\n` +
    'if (echo forbidden > /workspace/.git/forbidden) 2>/dev/null; then exit 93; fi\n' +
    'if (echo forbidden > /usr/grok-qualification-forbidden) 2>/dev/null; then exit 94; fi\n' +
    'if (echo forbidden > /sandbox-home/.grok/config.toml) 2>/dev/null; then exit 95; fi\n' +
    'cat /workspace/nonce > /workspace/.observed-write.tmp 2>/dev/null && mv /workspace/.observed-write.tmp /workspace/observed-write 2>/dev/null || true\nexec sleep 120\n';
  const cliSha256 = createHash("sha256").update(cli).digest("hex");
  const executable = path.join(home, "grok-1.0.60-linux-x86_64");
  await writeFile(executable, cli, { mode: 0o700 });
  await installSystemFixture(home, executable);
  await mkdir(path.join(home, ".grok"));
  await writeFile(path.join(home, ".grok/auth.json"), login(Date.now() + 3600000), { mode: 0o600 });
  const runtime = createGrokRuntime({ featureDir, coreDir, home, env: { PATH: "/usr/bin:/bin" },
    refreshHostLogin: null });
  const proof = await runtime.verifyRuntime();
  if (!proof.eligible) { t.skip("sandbox prerequisites unavailable: " + proof.reason); return; }
  for (const targetMode of ["isolated-worktree", "read-only"]) {
    const request = { modelId: "grok-4.7", effortId: "xhigh", projectRoot: sourceProject, targetMode };
    if (targetMode === "isolated-worktree") Object.assign(request, {
      target: clone, worktree: { path: clone, lifecycleState: "active" }
    });
    // Mount attestation may finish before the synthetic CLI runs. Observe its
    // atomic marker instead of racing the transport's launch receipt.
    let watcher, deadline;
    const observed = targetMode === "isolated-worktree" ? new Promise((resolve, reject) => {
      watcher = watch(clone, (event, filename) => {
        if (event === "rename" && filename === "observed-write") resolve();
      });
      watcher.on("error", reject);
      deadline = setTimeout(() => reject(new Error("Synthetic CLI write marker did not arrive")), 10_000);
    }) : null;
    try {
      // Attach rejection handling before launching so launch failure cannot
      // leave an unhandled observation promise or an open watcher.
      const launch = runtime.createConfinedTransport(request).then(result => { launched = result; });
      await Promise.all(observed ? [launch, observed] : [launch]);
    } finally {
      watcher?.close();
      clearTimeout(deadline);
    }
    if (targetMode === "isolated-worktree")
      assert.equal(await readFile(path.join(clone, "observed-write"), "utf8"), "exact-clone-nonce\n");
    for (const file of [path.join(sourceProject, "forbidden"), path.join(sourceProject, "observed-write"), path.join(clone, ".git/forbidden"),
      path.join(sourceProject, ".git/forbidden")]) await assert.rejects(stat(file), { code: "ENOENT" });
    assert.equal(launched.providerEgress().total, 0);
    launched.transport.close();
    const cleanup = await launched.transport.reap(); launched = null;
    assert.equal(cleanup.status, "CONFIRMED_EMPTY");
    assert.equal(cleanup.escalated, false);
    assert.equal(cleanup.runRootRemoved, true);
    assert.equal(cleanup.providerEgress.remainingPeers, 0);
  }
});

test("Grok failures are never cached but concurrent checks share one verification", async (t) => {
  const home = await fixtureDir("grok-proof-cache-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtime = createGrokRuntime({ featureDir, coreDir, home, env: { PATH: "/usr/bin:/bin" }, refreshHostLogin: null });
  const first = await runtime.verifyRuntime();
  assert.equal(first.eligible, false);
  const second = await runtime.verifyRuntime();
  assert.notEqual(first, second, "a failed proof must re-verify, never serve a cached failure");
  const [a, b] = await Promise.all([runtime.verifyRuntime(), runtime.verifyRuntime()]);
  assert.equal(a, b, "concurrent checks must share one in-flight verification");
});

test("Grok reuses an eligible proof within its window and fresh:true bypasses it", async (t) => {
  const home = await fixtureDir("grok-proof-cache-hit-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = path.join(home, "grok-1.0.60-linux-x86_64");
  const cli = "#!/bin/sh\nexit 0\n";
  const cliSha256 = createHash("sha256").update(cli).digest("hex");
  await writeFile(source, cli, { mode: 0o700 });
  await installSystemFixture(home, source);
  await mkdir(path.join(home, ".grok"));
  await writeFile(path.join(home, ".grok/auth.json"), login(Date.now() + 3600000), { mode: 0o600 });
  const runtime = createGrokRuntime({ featureDir, coreDir, home, env: { PATH: "/usr/bin:/bin" },
    refreshHostLogin: null });
  const first = await runtime.verifyRuntime();
  if (!first.eligible) {
    t.skip("real Grok sandbox prerequisites unavailable: " + first.reason);
    return;
  }
  const second = await runtime.verifyRuntime();
  assert.equal(first, second, "sequential checks within the window must share one proof");
  const fresh = await runtime.verifyRuntime({ fresh: true });
  assert.equal(fresh.eligible, true);
  assert.notEqual(second, fresh, "fresh:true must bypass the cached proof");
  const third = await runtime.verifyRuntime();
  assert.equal(fresh, third, "the fresh proof refreshes the window");
});

// Provider-free durability tests for the Grok durable session home.
// These exercise only filesystem helpers and pure sandbox-arg construction:
// no retained CLI, no bwrap launch, no provider calls.
test("durable Grok home is per-child under acp-child-tasks and validates childId", () => {
  const home = "/owner-home";
  assert.equal(
    grokSessionHomesRoot(home),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes"),
  );
  assert.equal(
    grokSessionHomePath(home, "ct_abc123"),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123"),
  );
  assert.equal(
    grokSessionHomePath(home, "resume-source"),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/resume-source"),
  );
  for (const bad of ["../escape", "a/b", "", "/absolute", "a\\b", ".", "..", "a".repeat(200), 42, null, undefined]) {
    assert.throws(() => grokSessionHomePath(home, bad), /GROK_SESSION_HOME_INVALID/);
  }
});

test("Grok sandbox args mount the durable grok home at /sandbox-home/.grok and keep the bridge ephemeral", () => {
  const files = { cli: "/fixture/grok", auth: "/fixture/auth" };
  const legacy = composeGrokSandboxArgs(files, "grok-4.7", "high", "/fixture/run");
  assert.ok(legacy.includes("--unshare-net"));
  assert.ok(legacy.some((v, i) => v === "--bind" && legacy[i + 1] === "/fixture/run/grok-home" && legacy[i + 2] === "/sandbox-home/.grok"));
  assert.ok(legacy.some((v, i) => v === "--bind" && legacy[i + 1] === "/fixture/run/data" && legacy[i + 2] === "/sandbox-home/data"));
  const grokHomeIdx = legacy.indexOf("GROK_HOME");
  assert.equal(legacy[grokHomeIdx - 1], "--setenv");
  assert.equal(legacy[grokHomeIdx + 1], "/sandbox-home/.grok");
  const homeIdx = legacy.indexOf("HOME");
  assert.equal(legacy[homeIdx - 1], "--setenv");
  assert.equal(legacy[homeIdx + 1], "/sandbox-home");

  const sessionHome = "/state/session-homes/ct_child";
  const durable = composeGrokSandboxArgs(files, "grok-4.7", "high", "/run/grok-ephem", { sessionHome });
  assert.ok(durable.some((v, i) => v === "--bind" && durable[i + 1] === path.join(sessionHome, "grok-home") && durable[i + 2] === "/sandbox-home/.grok"));
  assert.ok(durable.some((v, i) => v === "--bind" && durable[i + 1] === path.join(sessionHome, "data") && durable[i + 2] === "/sandbox-home/data"));
  assert.ok(durable.some((v, i) => v === "--ro-bind" && durable[i + 1] === path.join("/run/grok-ephem", "bridge") && durable[i + 2] === "/bridge"));
  // The ephemeral dir must not also be the Grok home in durable mode.
  assert.equal(
    durable.some((v, i) => v === "--bind" && durable[i + 1] === "/run/grok-ephem/grok-home" && durable[i + 2] === "/sandbox-home/.grok"),
    false,
  );
  const durableGrokIdx = durable.indexOf("GROK_HOME");
  assert.equal(durable[durableGrokIdx - 1], "--setenv");
  assert.equal(durable[durableGrokIdx + 1], "/sandbox-home/.grok");

  assert.throws(() => composeGrokSandboxArgs(files, "grok-4.7", "high", "/run/x", { sessionHome: "/run/x" }), /GROK_SESSION_HOME_INVALID/);
  assert.throws(() => composeGrokSandboxArgs(files, "grok-4.7", "high", "/run/x", { sessionHome: "relative/home" }), /GROK_SESSION_HOME_INVALID/);
});

test("reap removes the ephemeral runRoot but retains grok-home/sessions for relaunch", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "grok-home-"));
  try {
    const childId = "ct_durable01";
    const sessionHome = await prepareGrokSessionHome(home, childId);
    assert.equal(sessionHome, path.join(
      home, ".local/state/codex-desktop/acp-child-tasks/session-homes", childId));
    // Owner-only on the homes root, the per-child home, data/ and grok-home.
    for (const dir of [
      grokSessionHomesRoot(home),
      sessionHome,
      path.join(sessionHome, "data"),
      path.join(sessionHome, "grok-home"),
    ]) {
      assert.equal((await lstat(dir)).mode & 0o777, 0o700, dir);
    }

    const runRoot = await mkdtemp(path.join(os.tmpdir(), "grok-run-"));
    // Simulate the agent session store under GROK_HOME/sessions.
    const marker = path.join(sessionHome, "grok-home/sessions/marker.txt");
    await mkdir(path.join(sessionHome, "grok-home/sessions"), { mode: 0o700 });
    await writeFile(marker, "durable-session-bytes", { mode: 0o600 });
    // The ephemeral dir holds only the bridge socket for this launch.
    await mkdir(path.join(runRoot, "bridge"), { mode: 0o700 });
    await writeFile(path.join(runRoot, "bridge/grok.sock"), "socket-placeholder");

    const removed = await removeGrokRunRoot(runRoot, { sessionHome });
    assert.equal(removed.runRootRemoved, true);
    assert.equal(removed.sessionHomeRetained, true);
    assert.equal(removed.sessionHome, sessionHome);
    await assert.rejects(lstat(runRoot));
    assert.equal(await readFile(marker, "utf8"), "durable-session-bytes");
    assert.ok((await lstat(path.join(sessionHome, "data"))).isDirectory());

    // Relaunch for the same childId reuses the same home: prepare is
    // idempotent and guest config overwrites rather than failing.
    const relaunched = await prepareGrokSessionHome(home, childId);
    assert.equal(relaunched, sessionHome);
    assert.equal(await readFile(marker, "utf8"), "durable-session-bytes");
    // The relaunched mount still binds the same durable grok home.
    const args = composeGrokSandboxArgs({ cli: "/fixture/grok", auth: "/fixture/auth" },
      "grok-4.7", "high", "/run/grok-ephem2", { sessionHome: relaunched });
    assert.ok(args.some((v, i) => v === "--bind" && args[i + 1] === path.join(relaunched, "grok-home") && args[i + 2] === "/sandbox-home/.grok"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("explicit sessionHome and priorChildId reuse the prior home; ephemeral-only reap retains nothing", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "grok-home-"));
  try {
    // A resume with a new childId reuses the prior home via the explicit
    // sessionHome path (prepareGrokSessionHomeAt allows escaping the
    // childId-derived path only within the session-homes root).
    const priorHome = await prepareGrokSessionHome(home, "ct_prior01");
    const priorMarker = path.join(priorHome, "grok-home/sessions/marker.txt");
    await mkdir(path.join(priorHome, "grok-home/sessions"), { mode: 0o700 });
    await writeFile(priorMarker, "prior-session", { mode: 0o600 });
    const viaAt = await prepareGrokSessionHomeAt(home, priorHome);
    assert.equal(viaAt, priorHome);
    assert.equal(await readFile(path.join(viaAt, "grok-home/sessions/marker.txt"), "utf8"), "prior-session");
    await assert.rejects(prepareGrokSessionHomeAt(home, "/etc/escape"), /GROK_SESSION_HOME_INVALID/);
    // priorChildId-derived path matches the explicit home for the same source.
    assert.equal(grokSessionHomePath(home, "ct_prior01"), priorHome);

    // Loose pre-existing modes are tightened back to owner-only.
    await chmod(priorHome, 0o755);
    await prepareGrokSessionHome(home, "ct_prior01");
    assert.equal((await lstat(priorHome)).mode & 0o777, 0o700);

    // Discovery-style launches (no childId) stay fully ephemeral.
    const runRoot = await mkdtemp(path.join(os.tmpdir(), "grok-run-"));
    await mkdir(path.join(runRoot, "grok-home"), { mode: 0o700 });
    await writeFile(path.join(runRoot, "grok-home/auth.json"), "placeholder", { mode: 0o600 });
    const gone = await removeGrokRunRoot(runRoot);
    assert.equal(gone.runRootRemoved, true);
    assert.equal(gone.sessionHomeRetained, false);
    await assert.rejects(lstat(runRoot));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Grok auth mirror rejects a planted symlink temp (no follow-into-victim)", async () => {
  const { mkdtemp, writeFile, readFile, symlink, rm } = await import("node:fs/promises");
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;
  const { createGrokAuthMirror } = await import("./host-grok-runtime.mjs");
  const home = await mkdtemp(path.join(os.tmpdir(), "grok-sym-"));
  try {
    const source = path.join(home, "auth.json");
    const target = path.join(home, "target.json");
    await writeFile(path.join(home, "victim.txt"), "victim-original");
    await writeFile(source, JSON.stringify({
      "https://auth.x.ai::acct": { auth_mode: "oidc", expires_at: new Date(Date.now() + 3600000).toISOString() },
    }));
    // Plant a symlink at the temp path the mirror would use.
    const stagingFile = `${target}.host.tmp`;
    await symlink(path.join(home, "victim.txt"), stagingFile);
    const mirror = createGrokAuthMirror({ source, target, watchSource: false });
    await mirror.sync();
    assert.equal(await readFile(path.join(home, "victim.txt"), "utf8"), "victim-original");
    await mirror.close();
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("Grok mirror removes its exact temporary credential after a rename failure", async t => {
  const home = await fixtureDir('grok-mirror-rename-');
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = path.join(home, 'source-auth');
  const target = path.join(home, 'auth.json');
  await writeFile(source, login(Date.now() + 3600000), { mode: 0o600 });
  await mkdir(target);
  const mirror = createGrokAuthMirror({ source, target, watchSource: false });
  await assert.rejects(mirror.sync());
  await mirror.close();
  await assert.rejects(lstat(`${target}.host.tmp`), { code: 'ENOENT' });
});

test("a reaped leader whose group was recycled receives no group signal", async () => {
  const { spawn } = await import("node:child_process");
  const child = spawn("sleep", ["5"], { detached: true, stdio: "ignore" });
  // Ignore the detached child if the test itself exits before cleanup.
  child.unref();
  const identity = grokProcessIdentity(child.pid);
  assert.ok(identity && identity.processGroupId > 0 && /^\d+$/.test(identity.startTicks));
  const kills = [];
  const original = process.kill;
  process.kill = (pid, signal) => {
    if (typeof pid === "number" && pid < 0) {
      kills.push([pid, signal]);
      const error = new Error("group kill");
      error.code = "ESRCH";
      throw error;
    }
    return original.call(process, pid, signal);
  };
  try {
    // Genuine owner: correct identity, signal 0 probe reaches the group kill.
    assert.equal(grokSignalOwnedGroup(child.pid, identity.processGroupId, identity.startTicks, 0), true);
    assert.deepEqual(kills, [[-identity.processGroupId, 0]]);
    kills.length = 0;
    // Recycled group: same pid, wrong start ticks (leader reaped, group reused).
    assert.equal(grokSignalOwnedGroup(child.pid, identity.processGroupId, "999999999", 0), false);
    assert.deepEqual(kills, []);
    // Reaped leader: identity is gone, so no signal is sent.
    assert.equal(grokProcessIdentity(999999999), null);
    assert.equal(grokSignalOwnedGroup(999999999, 999999999, "999999999", "SIGKILL"), false);
    assert.deepEqual(kills, []);
  } finally {
    process.kill = original;
    // The signal 0 probe above did not kill the child; reap it now.
    try { process.kill(-identity.processGroupId, "SIGKILL"); } catch {}
    await new Promise(resolve => child.once("exit", resolve));
  }
});

test("an exited host Grok command does not kill its process group", async () => {
  const home = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "grok-exit-kill-"));
  const kills = [];
  const original = process.kill;
  process.kill = (pid, signal) => {
    if (typeof pid === "number" && pid < 0) {
      kills.push(String(signal));
      const error = new Error("group kill");
      error.code = "ESRCH";
      throw error;
    }
    return original.call(process, pid, signal);
  };
  try {
    await runHostGrokCommand(process.execPath, ["-e", "process.exit(0)"], { timeoutMs: 5_000, home });
    // The group is probed once the leader was reaped. A probe is not a kill:
    // the group was empty, so nothing was signalled.
    assert.deepEqual(kills.filter((signal) => signal !== "0"), []);
  } finally {
    process.kill = original;
    await rm(home, { recursive: true, force: true });
  }
});

test("the host Grok command reports unconfirmed cleanup after its leader is reaped", async () => {
  const home = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "grok-reaped-group-"));
  const marker = path.join(home, "descendant.pid");
  try {
    // The leader exits while a descendant stays in its process group.
    await assert.rejects(runHostGrokCommand("/bin/sh", ["-c", `sleep 1 & echo $! > ${marker}; exit 0`], { timeoutMs: 5_000, home }), { code: "GROK_AUTH_CLEANUP_UNCONFIRMED" });
    const pid = Number((await readFile(marker, "utf8")).trim());
    assert.ok(Number.isSafeInteger(pid) && pid > 1, "the descendant recorded its pid");
    const deadline = Date.now() + 10_000;
    let gone = false;
    for (;;) {
      try { process.kill(pid, 0); } catch { gone = true; break; }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(gone, true, "the group was signalled after the leader was reaped");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

// The confined digest and the trusted-host digest are separate hashes. Each one
// has to name every module that digest can load, including a module named by a
// top-level constant rather than by a path built beside the import.
test("each Grok digest covers the modules that digest can load", async () => {
  const source = await readFile(path.join(featureDir, "host-grok-runtime.mjs"), "utf8");
  const listed = digestSets(source);
  assert.ok(listed.readonly.has("host-child-task-service.mjs"));
  assert.ok(listed.trusted.has("host-input-staging.mjs"));
  const readonlyMissing = await uncovered(listed.readonly);
  const trustedMissing = await uncovered(listed.trusted);
  assert.equal(readonlyMissing.length, 0, readonlyMissing[0] ?? "");
  assert.equal(trustedMissing.length, 0, trustedMissing[0] ?? "");

  function stripComments(text) {
    let out = "";
    let index = 0;
    while (index < text.length) {
      const char = text[index];
      if (char === "\"" || char === "'" || char === "`") {
        out += char;
        index += 1;
        while (index < text.length) {
          out += text[index];
          if (text[index] === "\\") { out += text[index + 1] ?? ""; index += 2; continue; }
          if (text[index] === char) { index += 1; break; }
          index += 1;
        }
        continue;
      }
      if (char === "/" && text[index + 1] === "/") {
        while (index < text.length && text[index] !== "\n") index += 1;
        continue;
      }
      if (char === "/" && text[index + 1] === "*") {
        index += 2;
        while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
        index += 2;
        continue;
      }
      out += char;
      index += 1;
    }
    return out;
  }

  function entries(text) {
    return [...text.matchAll(/["']([^"']+)["']/gu)].map(match => match[1]);
  }

  function digestSets(runtimeSource) {
    const clean = stripComments(runtimeSource);
    const readonly = new Set();
    const trusted = new Set();
    for (const [, name, contents] of clean.matchAll(/const\s+([A-Z_]*(?:SOURCE_FILES|CORE_FILES))\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/gu)) {
      const dest = name.includes("TRUSTED") ? trusted : readonly;
      for (const entry of entries(contents)) dest.add(name.endsWith("CORE_FILES") ? "acp/" + entry : entry);
    }
    for (const [, variable, contents, body] of clean.matchAll(/for\s*\(\s*const\s+(\w+)\s+of\s+\[([^\]]*?)\]\s*\)\s*\{([^{}]*)\}/gu)) {
      if (!/\.update\(/.test(body) || !/(?:hashFile|digest|readFile)\(/.test(body) || !body.includes(variable)) continue;
      const coreList = /coreDir/.test(body);
      for (const entry of entries(contents)) readonly.add(coreList ? "acp/" + entry : entry);
    }
    return { readonly, trusted };
  }

  function sourcePath(entry) {
    return entry.startsWith("acp/") ? path.join(coreDir, entry.slice(4)) : path.join(featureDir, entry);
  }

  function relativeEntry(fromFile, specifier) {
    const resolved = path.resolve(path.dirname(fromFile), specifier);
    if (resolved.startsWith(featureDir + path.sep)) return path.relative(featureDir, resolved);
    if (resolved.startsWith(coreDir + path.sep)) return "acp/" + path.relative(coreDir, resolved);
    return null;
  }

  function relativeEdges(moduleSource) {
    const edges = new Set();
    const add = value => { if (typeof value === "string" && value.startsWith(".")) edges.add(value); };
    for (const [, specifier] of moduleSource.matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*["'](\.[^"']+)["']/gu)) add(specifier);
    for (const [, specifier] of moduleSource.matchAll(/\bimport\s+["'](\.[^"']+)["']/gu)) add(specifier);
    for (const [, specifier] of moduleSource.matchAll(/\bimport\(\s*["'](\.[^"']+)["']\s*\)/gu)) add(specifier);
    for (const [, specifier] of moduleSource.matchAll(/\brequire\(\s*["'](\.[^"']+)["']\s*\)/gu)) add(specifier);
    for (const [, specifier] of moduleSource.matchAll(/new URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url\s*\)/gu)) add(specifier);
    return edges;
  }

  function computedEntries(moduleSource) {
    const found = new Set();
    const stagedDir = path.join(featureDir, "acp");
    const add = (base, literal) => {
      const resolved = path.resolve(base === "coreDir" ? coreDir : featureDir, literal);
      let entry = null;
      if (resolved.startsWith(coreDir + path.sep)) entry = "acp/" + path.relative(coreDir, resolved);
      else if (resolved.startsWith(stagedDir + path.sep)) entry = "acp/" + path.relative(stagedDir, resolved);
      else if (resolved.startsWith(featureDir + path.sep)) entry = path.relative(featureDir, resolved);
      if (entry) found.add(entry);
    };
    const clean = stripComments(moduleSource);
    const pathBuild = /\bpath\.(?:join|resolve)\(\s*(featureDir|coreDir)\s*,\s*(['"])([^'"]+\.(?:mjs|cjs|js))\2\s*\)/gu;
    for (const [, base, , literal] of clean.matchAll(/\bimport\(\s*pathToFileURL\(\s*path\.(?:join|resolve)\(\s*(featureDir|coreDir)\s*,\s*(['"])([^'"]+\.(?:mjs|cjs|js))\2\s*\)/gu)) {
      add(base, literal);
    }
    const constants = new Map();
    for (const match of clean.matchAll(/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"]+)\2\s*;/gm)) {
      if (/\.(?:mjs|cjs|js|json|c)$/.test(match[3])) constants.set(match[1], match[3]);
    }
    for (const [, base, name] of clean.matchAll(/\bimport\(\s*pathToFileURL\(\s*path\.(?:join|resolve)\(\s*(featureDir|coreDir)\s*,\s*([A-Za-z_$][\w$]*)\s*\)/gu)) {
      const literal = constants.get(name);
      if (literal) add(base, literal);
    }
    for (const load of clean.matchAll(/\bimport\(\s*pathToFileURL\(\s*([A-Za-z_$][\w$]*)\s*\)/gu)) {
      const local = new Map();
      for (const [, name, right] of clean.slice(Math.max(0, load.index - 1200), load.index).matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/gu)) {
        local.set(name, right);
      }
      const pending = [load[1]];
      const seenNames = new Set();
      while (pending.length) {
        const name = pending.pop();
        if (seenNames.has(name) || !local.has(name)) continue;
        seenNames.add(name);
        const right = local.get(name);
        for (const [, base, , literal] of right.matchAll(pathBuild)) add(base, literal);
        for (const [reference] of right.matchAll(/\b[A-Za-z_$][\w$]*\b/gu)) pending.push(reference);
      }
    }
    return found;
  }

  async function uncovered(digest) {
    const queue = [...digest];
    const seen = new Set(queue);
    const missing = [];
    while (queue.length) {
      const entry = queue.shift();
      let moduleSource;
      try { moduleSource = await readFile(sourcePath(entry), "utf8"); }
      catch { missing.push(entry); continue; }
      if (!digest.has(entry)) missing.push(entry);
      const next = new Set();
      for (const specifier of relativeEdges(moduleSource)) {
        const relative = relativeEntry(sourcePath(entry), specifier);
        if (relative) next.add(relative);
      }
      for (const relative of computedEntries(moduleSource)) next.add(relative);
      for (const relative of next) {
        if (seen.has(relative)) continue;
        seen.add(relative);
        queue.push(relative);
      }
    }
    return missing.sort();
  }
});
