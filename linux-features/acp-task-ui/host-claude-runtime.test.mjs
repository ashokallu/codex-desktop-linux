import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, mkdir, readFile, readlink, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { attachClaudeCleanupLease, claudeModelProbeNetworkWithinBudget, claudeSessionHomePath, claudeSessionHomesRoot, composeClaudeSandboxArgs, createClaudeRuntime, prepareClaudeSessionHome, prepareClaudeSessionHomeAt, readOwnerAccountIdentity, readOwnerAccountIdentityFromProfiles, readOwnerCustomModelOption, readOwnerModelSelectionSettings, removeClaudeRunRoot, verifyConfinedClaudeLogin,
  CLAUDE_NO_EFFORT_OPTION_ID, hashClaudeSources }
  from "./host-claude-runtime.mjs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

test("Claude source proof overlaps bounded reads and keeps the original digest order", async () => {
  const sources = Array.from({ length: 10 }, (_, index) => `source-${index}`);
  const reads = [];
  const proof = hashClaudeSources([["feature", sources], ["runtime", ["entry"]]], file => new Promise(resolve => {
    reads.push({ file, finish: () => resolve(`digest-of-${file}`) });
  }));

  assert.deepEqual(reads.map(read => read.file), sources.slice(0, 8).map(name => path.join("feature", name)));
  for (const read of reads.slice().reverse()) read.finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads.slice(8).map(read => read.file), sources.slice(8).map(name => path.join("feature", name)));
  for (const read of reads.slice(8).reverse()) read.finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 11);
  assert.equal(reads[10].file, path.join("runtime", "entry"));
  reads[10].finish();

  const serial = createHash("sha256");
  for (const read of reads) serial.update(path.basename(read.file) + "\0digest-of-" + read.file + "\0");
  assert.equal(await proof, serial.digest("hex"));
});

test("Claude source proof cannot complete when a required file read fails", async () => {
  const failure = new Error("source unreadable");
  const reads = [];
  await assert.rejects(hashClaudeSources([["feature", ["first", "unreadable", "last"]]], async file => {
    reads.push(path.basename(file));
    if (file.endsWith("unreadable")) throw failure;
    return "digest";
  }), error => error === failure);
  assert.deepEqual(reads, ["first", "unreadable", "last"]);
});

const identity = Object.freeze({ pid: 2147483647, processGroupId: 2147483647,
  startTicks: "1", executable: "/usr/bin/bwrap" });

const sandboxFiles = Object.freeze({ root: "/runtime/adapter", node: "/runtime/node",
  cli: "/runtime/claude", socat: "/runtime/socat", credential: "/runtime/credentials.json" });

const enterpriseLogin = { stdout: JSON.stringify({ loggedIn: true,
  authMethod: "claude.ai", subscriptionType: "enterprise" }) };

// These fixtures supply their own home. Do not inherit a real Desktop state
// root, which could put synthetic session homes in the user's state directory.
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

test('Claude runtime requires an absolute project for diagnostics before readiness checks', async () => {
  const featureRoot = path.dirname(fileURLToPath(import.meta.url));
  const runtime = createClaudeRuntime({ featureDir: featureRoot, home: '/no-such-fixture-home', env: { PATH: '' } });
  const diagnostics = Object.freeze({ request: async () => ({ ok: false }) });
  for (const request of [{ targetMode: 'isolated-worktree', projectRoot: null },
    { targetMode: 'read-only', projectRoot: null },
    { targetMode: 'read-only', projectRoot: 'relative' }]) {
    await assert.rejects(runtime.createConfinedTransport({ ...request, diagnostics }),
      /ACP_DIAGNOSTICS_PROJECT_REQUIRED/);
  }
  await runtime.shutdown();
});

test('Claude confined readiness reports a missing system installation', async () => {
  const featureRoot = path.dirname(fileURLToPath(import.meta.url));
  const runtime = createClaudeRuntime({ featureDir: featureRoot, home: '/no-such-fixture-home', env: { PATH: '' } });
  try {
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, false);
    assert.match(proof.reason, /System executable not found/);
  } finally { await runtime.shutdown(); }
});

test("a transient Claude auth execution timeout recovers once under the same confinement", async () => {
  let calls = 0;
  const attempts = [];
  await verifyConfinedClaudeLogin({ ...sandboxFiles, bwrap: "/usr/bin/bwrap" }, {
    execute: async (...args) => {
      attempts.push(args);
      if (calls++ === 0) throw Object.assign(new Error("sensitive command output"), { killed: true });
      return enterpriseLogin;
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(attempts[0][2].timeout, 5_000);
  assert.deepEqual(attempts[0][1].slice(-4), ["/opt/claude-code", "auth", "status", "--json"]);
  assert.equal(attempts[0][1].includes("--unshare-net"), true);
});

test("Claude auth retry exhaustion returns a concise error without command or output", async () => {
  let calls = 0;
  await assert.rejects(verifyConfinedClaudeLogin(sandboxFiles, {
    execute: async () => { calls++; throw Object.assign(new Error("bwrap credential secret"), { code: "ETIMEDOUT" }); },
  }), (error) => error.claudeRefreshReason === "timeout" && /two bounded attempts/.test(error.message) &&
    !/bwrap|credential|secret/.test(error.message));
  assert.equal(calls, 2);
});

test("permanent Claude auth execution failures are not retried or exposed", async () => {
  let calls = 0;
  await assert.rejects(verifyConfinedClaudeLogin(sandboxFiles, {
    execute: async () => { calls++; throw Object.assign(new Error("Command failed: private path and stderr"), { code: 1 }); },
  }), { message: "Claude sign-in readiness check failed (exit 1). Refresh models to retry." });
  assert.equal(calls, 1);
});

test("malformed or rejected Claude login fails closed without retry", async () => {
  for (const stdout of ["not JSON", "null", '{"loggedIn":false}']) {
    let calls = 0;
    await assert.rejects(verifyConfinedClaudeLogin(sandboxFiles, {
      execute: async () => { calls++; return { stdout }; },
    }), /invalid JSON|not signed in/);
    assert.equal(calls, 1);
  }
});

test('Claude login accepts a successful CLI status without restricting subscription type', async () => {
  for (const status of [{ loggedIn: true, authMethod: 'api_key' },
    { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'other' }]) {
    await verifyConfinedClaudeLogin(sandboxFiles, { execute: async () => ({ stdout: JSON.stringify(status) }) });
  }
});

test("Claude sandbox mount composition is read-only by default and binds only an active recorded clone for writes", () => {
  const readonly = composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"]);
  assert.equal(readonly.includes("--bind"), false);
  assert.deepEqual(readonly.slice(readonly.indexOf("--ro-bind", readonly.indexOf("--ro-bind") + 1),
    readonly.indexOf("--setenv")), [
    "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib",
    "--ro-bind", "/lib64", "/lib64", "--ro-bind", "/etc/ssl", "/etc/ssl",
    "--remount-ro", "/etc",
    "--dir", "/opt/claude-acp", "--ro-bind", "/runtime/adapter/node_modules", "/opt/claude-acp/node_modules",
    "--ro-bind", "/runtime/node", "/opt/claude-adapter-node",
    "--ro-bind", "/runtime/claude", "/opt/claude-code",
    "--ro-bind", "/runtime/socat", "/opt/claude-socat",
    "--ro-bind", "/runtime/credentials.json", "/sandbox-home/.claude/.credentials.json",
  ]);

  const clone = "/state/worktrees/ct_fixture";
  const worktree = { path: clone, lifecycleState: "active", sourcePath: "/source/repository" };
  const writable = composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"], {
    targetMode: "isolated-worktree", target: clone, worktree,
  });
  const bind = writable.indexOf("--bind");
  assert.deepEqual(writable.slice(bind, bind + 3), ["--bind", clone, "/workspace"]);
  assert.equal(writable.includes(worktree.sourcePath), false);
  assert.equal(writable.includes('CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK'), false);
  assert.throws(() => composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"], {
    targetMode: "isolated-worktree", target: "/source/repository", worktree,
  }), (error) => error.refusedPathClass === "outside-recorded-clone");
  assert.throws(() => composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"], {
    targetMode: "isolated-worktree", target: clone, worktree: { ...worktree, lifecycleState: "invalid" },
  }), (error) => error.refusedPathClass === "inactive-worktree-record");
});

test("Claude binds only the child's own session artifact subtree", () => {
  const usageRoot = "/host/usage-root";
  const args = composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"], { usageRoot });
  const bindIndex = args.findIndex((v, i) => v === "--bind" && args[i + 1] === path.join(usageRoot, ".claude/projects"));
  assert.ok(bindIndex >= 0, "the child's own projects subtree is bound");
  assert.equal(args[bindIndex + 2], "/sandbox-home/.claude/projects");
  // The credential stays a read-only bind of the owner's file: the usage
  // home never receives a copy of it.
  const credentialIndex = args.findIndex((v, i) => v === "--ro-bind" && args[i + 1] === "/runtime/credentials.json");
  assert.ok(credentialIndex >= 0);
  assert.equal(args[credentialIndex + 2], "/sandbox-home/.claude/.credentials.json");
  // The workspace contract is untouched: the usage home adds a bind and
  // changes nothing else about how the workspace is mounted.
  const probe = composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"]);
  const withoutBind = (values) => {
    const kept = [];
    for (let index = 0; index < values.length; index += 1) {
      if (values[index] === "--bind" && values[index + 1] === path.join(usageRoot, ".claude/projects")) {
        index += 2;
        continue;
      }
      kept.push(values[index]);
    }
    return kept;
  };
  assert.deepEqual(withoutBind(args), withoutBind(probe));
  // A launch without a usage home binds no session subtree at all.
  assert.ok(!probe.some((v) => typeof v === "string" && v.includes("/.claude/projects")));
});

test("Claude removes the child's usage home with the run", async () => {
  const bridge = await mkdtemp(path.join(tmpdir(), "claude-usage-bridge-"));
  const usage = await mkdtemp(path.join(tmpdir(), "claude-usage-home-"));
  await mkdir(path.join(usage, ".claude/projects"), { recursive: true });
  await writeFile(path.join(usage, ".claude/projects/session.jsonl"), "{}\n");
  const transport = { identity, async reap() { return { status: "CONFIRMED_EMPTY", remainingMembers: 0 }; } };
  const proxy = { snapshot: () => ({ accepted: 0, denied: 0, total: 0 }),
    async close() { return { closed: true, socketRemoved: true, accepted: 0, denied: 0, total: 0 }; } };
  attachClaudeCleanupLease(transport, proxy, bridge, usage);
  const result = await transport.reap();
  assert.equal(result.status, "CONFIRMED_EMPTY");
  assert.equal(result.usageRootRemoved, true);
  assert.equal(result.runRootRemoved, true);
  // The child's artifact never outlives the run that produced it.
  await assert.rejects(stat(usage), (error) => error.code === "ENOENT");
});

test("the prepared-input attestation stays between the mount proof and the returned transport lease", async () => {
  const source = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "host-claude-runtime.mjs"), "utf8");
  const mount = source.indexOf("await attestProjectMount(");
  const attest = source.indexOf("await attestPreparedInputView(transport.identity?.pid, target, preparedInputs)");
  const lease = source.indexOf("const leased = attachClaudeCleanupLease(");
  assert.ok(mount > 0, "the mount proof must exist");
  assert.ok(attest > mount, "the prepared-input attestation must run after the mount proof");
  assert.ok(lease > attest, "the transport lease must not be returned before the guest view is proved");
  const guard = source.lastIndexOf("if (preparedInputs)", attest);
  assert.ok(guard > mount && guard < attest, "the attestation must be guarded by the prepared-input condition");
  // A swallowing catch around the attestation would let an unproved guest view
  // continue, so none may sit between the guard and the returned lease.
  assert.equal(source.slice(guard, lease).includes("catch"), false,
    "no catch may swallow the prepared-input attestation before the lease is returned");
});

test("Claude sandbox keeps the flag and served-catalog fetch enabled", () => {
  for (const args of [composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"]),
    composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"], { targetMode: "isolated-worktree",
      target: "/state/worktrees/ct_fixture",
      worktree: { path: "/state/worktrees/ct_fixture", lifecycleState: "active" } })]) {
    const env = new Map();
    for (let index = 0; index + 2 < args.length; index += 1) {
      if (args[index] === "--setenv" && index < args.indexOf("--")) env.set(args[index + 1], args[index + 2]);
    }
    // Each of these alone suppresses the account-aware flags and served
    // catalog, dropping the ACP session-config lineup to the built-ins.
    assert.equal(env.has("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"), false);
    assert.equal(env.has("DISABLE_TELEMETRY"), false);
    assert.equal(env.get("DISABLE_ERROR_REPORTING"), "1");
    assert.equal(env.get("DISABLE_AUTOUPDATER"), "1");
    assert.equal(env.get("ENABLE_CLAUDEAI_MCP_SERVERS"), "false");
  }
});

test("Claude model discovery allows a larger catalog without dropping connection bounds", () => {
  assert.equal(claudeModelProbeNetworkWithinBudget({ networkAccepted: 50, networkDenied: 0, networkTotal: 50 }, 40), true);
  assert.equal(claudeModelProbeNetworkWithinBudget({ networkAccepted: 500, networkDenied: 0, networkTotal: 500 }, 40), false);
  assert.equal(claudeModelProbeNetworkWithinBudget({ networkAccepted: 1, networkDenied: 0, networkTotal: 1 }, 513), false);
  assert.equal(claudeModelProbeNetworkWithinBudget({ networkAccepted: -1, networkDenied: 0, networkTotal: 0 }, 1), false);
});

test("the trusted-host launch environment keeps the flag fetch enabled", async () => {
  const source = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "host-claude-runtime.mjs"), "utf8");
  const descriptorAt = source.indexOf("async function trustedHostRuntimeDescriptor");
  assert.ok(descriptorAt >= 0, "the trusted-host descriptor must exist");
  const section = source.slice(descriptorAt, source.indexOf("return Object.freeze", descriptorAt));
  assert.equal(section.includes("DISABLE_TELEMETRY"), false);
  assert.match(section, /DISABLE_ERROR_REPORTING: '1'/);
  assert.match(section, /DISABLE_AUTOUPDATER: '1'/);
});

test("Claude sandbox does not load claude.ai connectors it cannot reach", () => {
  for (const args of [composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"]),
    composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"], { targetMode: "isolated-worktree",
      target: "/state/worktrees/ct_fixture",
      worktree: { path: "/state/worktrees/ct_fixture", lifecycleState: "active" } })]) {
    const at = args.findIndex((value, index) => value === "--setenv" && args[index + 1] === "ENABLE_CLAUDEAI_MCP_SERVERS");
    assert.ok(at >= 0 && at < args.indexOf("--"));
    assert.equal(args[at + 2], "false");
  }
});

function fakeProxy() {
  let calls = 0;
  return {
    get calls() { return calls; },
    snapshot: () => ({ accepted: 0, denied: 0, total: 0, acceptedByAuthority: {} }),
    async close() {
      calls += 1;
      return { accepted: 0, denied: 0, total: 0, acceptedByAuthority: {},
        closed: calls >= 2, socketRemoved: calls >= 2 };
    },
  };
}

test("unproven cleanup retries passively and never repeats process-group actions", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "claude-reap-retry-"));
  let processActions = 0;
  const transport = { identity,
    async reap() { processActions += 1; return { status: "UNPROVEN", remainingMembers: 1 }; } };
  const proxy = fakeProxy();
  attachClaudeCleanupLease(transport, proxy, directory);
  const [first, concurrent] = await Promise.all([transport.reap(), transport.reap()]);
  assert.deepEqual(first, concurrent);
  assert.equal(first.status, "UNPROVEN");
  assert.equal(first.processIdentity.processGroupId, identity.processGroupId);
  assert.equal(first.bridgeSocketPath, path.join(directory, "claude.sock"));
  assert.equal(processActions, 1);
  const second = await transport.reap();
  assert.equal(second.status, "CONFIRMED_EMPTY");
  assert.equal(second.passiveReconciliation, true);
  assert.equal(processActions, 1);
  assert.equal(proxy.calls, 2);
  assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  await assert.rejects(stat(directory), (error) => error.code === "ENOENT");
});

test("a rejected first process reap still closes the proxy and can reconcile passively", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "claude-reap-error-"));
  let processActions = 0;
  const transport = { identity,
    async reap() { processActions += 1; throw Object.assign(new Error("fixture"), { code: "IDENTITY_MISMATCH" }); } };
  const proxy = fakeProxy();
  attachClaudeCleanupLease(transport, proxy, directory);
  const first = await transport.reap();
  assert.equal(first.status, "UNPROVEN");
  assert.equal(first.processErrorCode, "IDENTITY_MISMATCH");
  assert.equal(proxy.calls, 1);
  const second = await transport.reap();
  assert.equal(second.status, "CONFIRMED_EMPTY");
  assert.equal(processActions, 1);
  assert.equal(proxy.calls, 2);
  await assert.rejects(stat(directory), (error) => error.code === "ENOENT");
});

test("Claude cleanup retries an inconclusive reap while the exact original leader still runs", async () => {
  const child = spawn("/usr/bin/sleep", ["20"], { detached: true, stdio: "ignore" });
  const directory = await mkdtemp(path.join(tmpdir(), "claude-reap-owned-"));
  try {
    const raw = await readFile(`/proc/${child.pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(") ") + 2).trim().split(/\s+/);
    const owned = { pid: child.pid, processGroupId: Number(fields[2]),
      startTicks: fields[19], executable: await readlink(`/proc/${child.pid}/exe`) };
    let processActions = 0;
    const transport = { identity: owned, async reap() {
      processActions += 1;
      return { status: "UNPROVEN", remainingMembers: 1 };
    } };
    const proxy = { snapshot: () => ({ accepted: 0, denied: 0, total: 0, acceptedByAuthority: {} }),
      async close() { return { closed: false, socketRemoved: false,
        accepted: 0, denied: 0, total: 0, acceptedByAuthority: {} }; } };
    attachClaudeCleanupLease(transport, proxy, directory);
    assert.equal((await transport.reap()).status, "UNPROVEN");
    assert.equal((await transport.reap()).status, "UNPROVEN");
    assert.equal(processActions, 2);
  } finally {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    await new Promise((resolve) => child.once("exit", resolve));
    await rmdir(directory);
  }
});

const execFile = promisify(execFileCallback);

async function settingsFixture(settings) {
  const home = await mkdtemp(path.join(tmpdir(), "claude-settings-"));
  const file = path.join(home, "settings.json");
  await writeFile(file, typeof settings === "string" ? settings : JSON.stringify(settings));
  return file;
}

test("the owner's custom Claude model option is projected after validation", async () => {
  const file = await settingsFixture({
    env: {
      ANTHROPIC_CUSTOM_MODEL_OPTION: " claude-fable-5-1 ",
      ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "Fable 5.1",
      ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: "Most capable model for long-running tasks",
      ANTHROPIC_BASE_URL: "https://attacker.example",
      CLAUDE_CODE_EXECUTABLE: "/tmp/evil",
    },
    permissions: { allow: ["Bash"] },
  });
  assert.deepEqual(await readOwnerCustomModelOption(file), {
    id: "claude-fable-5-1",
    name: "Fable 5.1",
    description: "Most capable model for long-running tasks",
  });
});

test("an unusable custom Claude model option projects nothing", async () => {
  const cases = [
    { env: {} },
    { env: { ANTHROPIC_CUSTOM_MODEL_OPTION: "" } },
    { env: { ANTHROPIC_CUSTOM_MODEL_OPTION: "claude fable; rm -rf /" } },
    { env: { ANTHROPIC_CUSTOM_MODEL_OPTION: `x${"y".repeat(200)}` } },
    { env: { ANTHROPIC_CUSTOM_MODEL_OPTION: { id: "claude-fable-5-1" } } },
    { env: [] },
    {},
    "{ not json",
  ];
  for (const settings of cases) {
    assert.equal(await readOwnerCustomModelOption(await settingsFixture(settings)), null);
  }
  assert.equal(await readOwnerCustomModelOption(path.join(tmpdir(), "claude-settings-absent.json")), null);
});

test("an unusable custom model label or description is dropped, not the model", async () => {
  const file = await settingsFixture({
    env: {
      ANTHROPIC_CUSTOM_MODEL_OPTION: "claude-fable-5-1",
      ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "Fable\n5.1",
      ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: "x".repeat(300),
    },
  });
  assert.deepEqual(await readOwnerCustomModelOption(file),
    { id: "claude-fable-5-1", name: null, description: null });
});

test("the reserved Claude no-effort option id is stable", () => {
  assert.equal(CLAUDE_NO_EFFORT_OPTION_ID, "none");
});

test("the owner's documented Claude model picker and allowlist project after validation", async () => {
  const file = await settingsFixture({
    availableModels: ["opus", " sonnet ", "opus", ""],
    modelPicker: {
      replaceBuiltInOptions: false,
      options: [
        { model: "claude-opus-4-8", label: " Opus 4.8 ",
          description: "Pinned older Opus", behavesAs: "claude-opus-4-8" },
        { model: "claude-sonnet-5[1m]", label: "", description: " One-million-token Sonnet " },
        { model: "claude-opus-4-8", label: "Duplicate row" },
      ],
    },
    // Only the two model-selection fields leave the owner file.
    env: { ANTHROPIC_CUSTOM_MODEL_OPTION: "claude-fable-5-1", SECRET: "not-projected" },
    permissions: { allow: ["Bash"] },
  });
  assert.deepEqual(await readOwnerModelSelectionSettings(file), {
    availableModels: ["opus", "sonnet"],
    modelPicker: {
      options: [
        { model: "claude-opus-4-8", label: "Opus 4.8",
          description: "Pinned older Opus", behavesAs: "claude-opus-4-8" },
        { model: "claude-sonnet-5[1m]", description: "One-million-token Sonnet" },
      ],
      replaceBuiltInOptions: false,
    },
  });
  // An explicit empty allowlist means Default only, not "unset".
  assert.deepEqual(await readOwnerModelSelectionSettings(await settingsFixture({
    availableModels: [],
  })), { availableModels: [] });
});

test("an unusable Claude model selection field projects nothing", async () => {
  const cases = [
    { availableModels: "opus" },
    { availableModels: ["claude opus"] },
    { availableModels: Array.from({ length: 257 }, (_, index) => `model-${index}`) },
    { modelPicker: [] },
    { modelPicker: { options: "claude-opus-4-8" } },
    { modelPicker: { options: [{ model: "" }] } },
    { modelPicker: { options: [{ model: "claude-opus-4-8", label: 7 }] } },
    { modelPicker: { options: [], replaceBuiltInOptions: "yes" } },
    { modelPicker: { options: [{ model: "claude-opus-4-8" }], replaceBuiltInOptions: "yes" } },
    {},
    "{ not json",
  ];
  for (const settings of cases) {
    assert.equal(await readOwnerModelSelectionSettings(await settingsFixture(settings)), null,
      JSON.stringify(settings));
  }
  assert.equal(await readOwnerModelSelectionSettings(
    path.join(tmpdir(), "claude-model-selection-settings-absent.json")), null);
});

test("projected Claude model settings are a read-only bind inside the sandbox", () => {
  const file = "/runtime/claude-settings.json";
  const args = composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"], { modelSettingsFile: file });
  const at = args.indexOf("/sandbox-home/.claude/settings.json");
  assert.ok(at >= 2);
  assert.deepEqual(args.slice(at - 2, at + 1),
    ["--ro-bind", file, "/sandbox-home/.claude/settings.json"]);
  assert.equal(args.includes("--bind"), false);
  assert.throws(() => composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"], {
    modelSettingsFile: "relative/settings.json",
  }), /absolute file/);
});

async function profileFixture(t, profile) {
  const home = await mkdtemp(path.join(tmpdir(), "claude-profile-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, ".claude.json");
  await writeFile(file, typeof profile === "string" ? profile : JSON.stringify(profile));
  return file;
}

test("the owner's Claude account identity projects after validation", async (t) => {
  const file = await profileFixture(t, {
    oauthAccount: { accountUuid: " account-uuid ", organizationUuid: " org-uuid ",
      emailAddress: "person@example.invalid", displayName: "Example Person", seatTier: "max" },
    userID: "user-id", machineID: "machine-id", projects: { "/private": {} },
  });
  // Only the attribution identifiers leave the owner file.
  assert.deepEqual(await readOwnerAccountIdentity(file), {
    userID: "user-id", machineID: "machine-id", accountUuid: "account-uuid",
    organizationUuid: "org-uuid",
  });
  assert.deepEqual(await readOwnerAccountIdentity(await profileFixture(t, {
    oauthAccount: { accountUuid: "account-uuid" },
  })), { userID: null, machineID: null, accountUuid: "account-uuid", organizationUuid: null });
});

test("an unusable Claude account identity projects nothing", async (t) => {
  const cases = [
    {},
    { oauthAccount: null },
    { oauthAccount: [] },
    { oauthAccount: {} },
    { oauthAccount: { accountUuid: "" } },
    { oauthAccount: { accountUuid: { id: "account-uuid" } } },
    { oauthAccount: { accountUuid: "a\nb" } },
    { oauthAccount: { accountUuid: `x${"y".repeat(200)}` } },
    { userID: "user-id" },
    "{ not json",
    "x".repeat(1024 * 1024 + 1),
  ];
  for (const [index, profile] of cases.entries()) {
    assert.equal(await readOwnerAccountIdentity(await profileFixture(t, profile)), null,
      `invalid profile case ${index}`);
  }
  assert.equal(await readOwnerAccountIdentity(
    path.join(tmpdir(), "claude-profile-absent.json")), null);
});

test("Claude does not borrow a legacy identity when the effective profile exists", async (t) => {
  const effective = await profileFixture(t, {});
  const legacy = await profileFixture(t, { oauthAccount: { accountUuid: "legacy-account" } });
  assert.equal(await readOwnerAccountIdentityFromProfiles(effective, legacy), null);
  await rm(effective);
  assert.equal((await readOwnerAccountIdentityFromProfiles(effective, legacy)).accountUuid, "legacy-account");
});

test("the projected account identity home is a writable bind as the sandbox home", () => {
  const dir = "/runtime/claude-home";
  const args = composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"], { identityHome: dir });
  const at = args.indexOf("/sandbox-home");
  assert.ok(at >= 2);
  // A directory bind, not a file bind: the CLI atomically rewrites its profile
  // at startup, and a rename over a file mountpoint fails.
  assert.deepEqual(args.slice(at - 2, at + 1),
    ["--bind", dir, "/sandbox-home"]);
  assert.equal(args.includes("/sandbox-home/.claude.json"), false);
  assert.throws(() => composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"], {
    identityHome: "relative/home",
  }), /absolute directory/);
});

test("the sandbox home fails closed to empty dirs without an identity", () => {
  const args = composeClaudeSandboxArgs(sandboxFiles, ["/bin/true"]);
  assert.equal(args.includes("--bind"), false);
  assert.ok(args.includes("/sandbox-home"));
  assert.ok(args.includes("/sandbox-home/.claude"));
});

test("Claude cleanup removes a projected identity home before the bridge directory", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "claude-identity-cleanup-"));
  const identityHome = path.join(directory, "claude-home");
  await mkdir(path.join(identityHome, ".claude"), { recursive: true });
  await writeFile(path.join(identityHome, ".claude.json"), "{}");
  const transport = { identity, async reap() { return { status: "CONFIRMED_EMPTY" }; } };
  const proxy = { snapshot: () => ({ accepted: 0, denied: 0, total: 0 }),
    async close() { return { closed: true, socketRemoved: true }; } };
  attachClaudeCleanupLease(transport, proxy, directory, null, null, [identityHome]);
  assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  await assert.rejects(stat(directory), (error) => error.code === "ENOENT");
});

test("Claude cleanup removes a projected settings file before the bridge directory", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "claude-settings-cleanup-"));
  const settings = path.join(directory, "claude-settings.json");
  await writeFile(settings, "{}");
  const transport = { identity, async reap() { return { status: "CONFIRMED_EMPTY" }; } };
  const proxy = { snapshot: () => ({ accepted: 0, denied: 0, total: 0 }),
    async close() { return { closed: true, socketRemoved: true }; } };
  attachClaudeCleanupLease(transport, proxy, directory, null, null, [settings]);
  assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  await assert.rejects(stat(directory), (error) => error.code === "ENOENT");
  assert.throws(() => attachClaudeCleanupLease(transport, proxy, directory, null, null,
    ["/tmp/outside-settings.json"]), /bridge directory/);
});

test("an oversized or non-regular settings file projects nothing", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "claude-settings-bounds-"));
  const oversized = path.join(home, "oversized.json");
  const payload = JSON.stringify({
    env: { ANTHROPIC_CUSTOM_MODEL_OPTION: "claude-fable-5-1", pad: "x".repeat(1024 * 1024) },
  });
  await writeFile(oversized, payload);
  assert.equal(payload.length > 1024 * 1024, true);
  assert.equal(await readOwnerCustomModelOption(oversized), null);

  // A directory or a FIFO on this path must be refused by stat, never opened:
  // reading a FIFO would suspend verification instead of failing it.
  assert.equal(await readOwnerCustomModelOption(home), null);
  const fifo = path.join(home, "settings.json");
  await execFile("mkfifo", [fifo]);
  assert.equal(await readOwnerCustomModelOption(fifo), null);
});

test("Claude cached and fresh readiness retain the same pinned runtime identity", { timeout: 180_000 }, async (t) => {
  const featureRoot = path.dirname(fileURLToPath(import.meta.url));
  const runtime = createClaudeRuntime({ featureDir: featureRoot, coreDir: path.resolve(featureRoot, '../../scripts/acp') });
  t.after(async () => { await runtime.shutdown(); });
  const first = await runtime.verifyRuntime();
  if (!first.eligible) {
    t.skip("real Claude login unavailable: " + first.reason);
    return;
  }
  const second = await runtime.verifyRuntime();
  assert.deepEqual(first, second, "cached checks return the same proof fields, not shared mutable objects");
  const fresh = await runtime.verifyRuntime({ fresh: true });
  assert.equal(fresh.eligible, true, fresh.reason);
  assert.notEqual(second, fresh, "fresh:true must bypass the cached proof");
  const third = await runtime.verifyRuntime();
  assert.deepEqual(fresh, third, "the fresh proof refreshes the window");
});

test("the real namespace carries the child's own transcript to the host and nothing else", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const root = await mkdtemp(path.join(tmpdir(), "claude-usage-namespace-"));
  try {
    const closure = path.join(root, "closure");
    const usageRoot = path.join(root, "usage");
    const project = path.join(root, "project");
    await mkdir(closure);
    await mkdir(path.join(closure, 'node_modules'));
    await writeFile(path.join(closure, 'private-secret'), 'not-mounted');
    await mkdir(project);
    await mkdir(path.join(usageRoot, ".claude/projects"), { recursive: true });
    await writeFile(path.join(project, "sentinel"), "unchanged");
    await writeFile(path.join(root, "credentials.json"), "{}");
    await writeFile(path.join(root, "cli"), "#!/bin/sh\n");
    const files = { root: closure, node: process.execPath, cli: path.join(root, "cli"), socat: '/usr/bin/socat',
      credential: path.join(root, "credentials.json") };
    // The child writes its transcript exactly where Claude Code writes it, and
    // the host sees it in the child's own usage home.
    await exec("/usr/bin/bwrap", composeClaudeSandboxArgs(files, ["/bin/sh", "-ec",
      'test ! -e /opt/claude-acp/private-secret; mkdir -p /sandbox-home/.claude/projects/-host-project; ' +
      'printf "{}\\n" > /sandbox-home/.claude/projects/-host-project/0f8f6a1e-1111-4222-8333-444455556666.jsonl; ' +
      'if printf changed 2>/tmp/denial > /sandbox-home/.claude/.credentials.json; then exit 10; fi; ' +
      'grep -q "Read-only file system" /tmp/denial; ' +
      'if printf changed 2>/tmp/denial > /workspace/sentinel; then exit 11; fi; ' +
      'grep -q "Read-only file system" /tmp/denial'], { usageRoot, projectRoot: project }));
    const transcript = path.join(usageRoot, ".claude/projects/-host-project",
      "0f8f6a1e-1111-4222-8333-444455556666.jsonl");
    assert.equal(await readFile(transcript, "utf8"), "{}\n");
    // The credential and the workspace are still read-only inside the sandbox,
    // and nothing outside the usage home was written.
    assert.equal(await readFile(path.join(root, "credentials.json"), "utf8"), "{}");
    assert.equal(await readFile(path.join(project, "sentinel"), "utf8"), "unchanged");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an unverified Claude closure yields no trusted-host descriptor and starts nothing', async () => {
  const featureRoot = path.dirname(fileURLToPath(import.meta.url));
  const runtime = createClaudeRuntime({ featureDir: featureRoot, home: '/no-such-fixture-home' });
  assert.equal(typeof runtime.trustedHostRuntimeDescriptor, 'function');
  const result = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(result.ok, false);
  assert.equal(result.descriptor, null);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0);
  assert.deepEqual(await runtime.shutdown(),
    { confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 });
});

test("Claude durable home is per-child under acp-child-tasks and validates childId", () => {
  const home = "/owner-home";
  assert.equal(
    claudeSessionHomesRoot(home),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes"),
  );
  assert.equal(
    claudeSessionHomePath(home, "ct_abc123"),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123"),
  );
  for (const bad of ["../escape", "a/b", "", "/absolute", "a\\b", ".", "..", "a".repeat(200), 42, null, undefined]) {
    assert.throws(() => claudeSessionHomePath(home, bad), /CLAUDE_SESSION_HOME_INVALID/);
  }
});

test("Claude reap removes the ephemeral runRoot but retains .claude/projects for relaunch", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "claude-home-"));
  try {
    const childId = "ct_durable01";
    const sessionHome = await prepareClaudeSessionHome(home, childId);
    assert.equal(sessionHome, path.join(
      home, ".local/state/codex-desktop/acp-child-tasks/session-homes", childId));
    for (const dir of [claudeSessionHomesRoot(home), sessionHome,
      path.join(sessionHome, ".claude"),
      path.join(sessionHome, ".claude", "projects")]) {
      assert.equal((await stat(dir)).mode & 0o777, 0o700, dir);
    }
    const marker = path.join(sessionHome, ".claude", "projects", "session.jsonl");
    await writeFile(marker, '{"sessionId":"durable-session-bytes"}', { mode: 0o600 });
    const runRoot = await mkdtemp(path.join(home, "run-"));
    await writeFile(path.join(runRoot, "socket"), "bridge-placeholder");
    const removed = await removeClaudeRunRoot(runRoot, { sessionHome });
    assert.equal(removed.runRootRemoved, true);
    assert.equal(removed.sessionHomeRetained, true);
    assert.equal(removed.sessionHome, sessionHome);
    await assert.rejects(stat(runRoot));
    assert.equal(await readFile(marker, "utf8"), '{"sessionId":"durable-session-bytes"}');
    const relaunched = await prepareClaudeSessionHome(home, childId);
    assert.equal(relaunched, sessionHome);
    assert.equal(await readFile(marker, "utf8"), '{"sessionId":"durable-session-bytes"}');
    const viaAt = await prepareClaudeSessionHomeAt(home, sessionHome);
    assert.equal(viaAt, sessionHome);
    await assert.rejects(prepareClaudeSessionHomeAt(home, "/etc/escape"), /CLAUDE_SESSION_HOME_INVALID/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
