import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat as fsStat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { earliestExpiry, summarizeCredentialTypes } from "./host-doctor.mjs";

async function doctorFixture(t, { snapshots = [], files = {}, noRouter = false, missingRuntime = false, sqliteRows, commands = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-doctor-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const runtime = path.join(root, "run");
  const feature = path.join(root, "feature");
  const core = path.join(root, "selected-core");
  await Promise.all([home, bin, runtime, feature, core, path.join(feature, "acp")]
    .map(dir => mkdir(dir, { recursive: true })));
  for (const [name, mode] of Object.entries(commands))
    await writeFile(path.join(bin, name), "", { mode });
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(home, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents, { mode: 0o600 });
  }
  if (sqliteRows !== undefined) {
    await writeFile(path.join(bin, "sqlite3"), `#!${process.execPath}
      const flags = process.argv.slice(2, 6);
      if (JSON.stringify(flags) !== '["-init","/dev/null","-readonly","-json"]') process.exit(1);
      process.stdout.write(${JSON.stringify(JSON.stringify(sqliteRows))});
    `, { mode: 0o700 });
  }
  const before = (await readdir(home, { recursive: true })).sort();
  await writeFile(path.join(core, "core.mjs"), "");
  await writeFile(path.join(feature, "acp", "core.mjs"), "");
  await writeFile(path.join(feature, "host-system-runtime.mjs"), `
    import { constants } from "node:fs";
    import { access, lstat } from "node:fs/promises";
    import path from "node:path";
    export async function resolveSystemExecutable(name) {
      const executable = path.join(process.env.PATH, name);
      await access(executable, constants.X_OK);
      return executable;
    }
    export async function systemExecutableEntriesAbsent(name) {
      try { await lstat(path.join(process.env.PATH, name)); return false; }
      catch (error) { return error.code === "ENOENT"; }
    }
  `);
  await writeFile(path.join(feature, "host-runtime.mjs"), `
    import assert from "node:assert/strict";
    import path from "node:path";
    import { fileURLToPath } from "node:url";
    const snapshots = ${JSON.stringify(snapshots)};
    export async function createAcpChildTaskRouter(options) {
      assert.equal(options.readOnlyDiagnostics, true);
      assert.notEqual(options.enableAuthRefresh, true);
      assert.notEqual(options.paceDesktopStartup, true);
      assert.equal(options.coreDir, path.resolve(fileURLToPath(import.meta.url), "../../selected-core"));
      assert.ok(snapshots.length, "router was called in no-router mode");
      let calls = 0;
      return {
        available: true,
        async route(action, params) {
          assert.equal(action, "eligibleAgents");
          assert.deepEqual(params, {});
          assert.ok(calls < 3, "diagnostic polling exceeded its budget");
          return snapshots[Math.min(calls++, snapshots.length - 1)];
        },
        async shutdown() { return { confirmedEmpty: true }; },
      };
    }
  `);
  const tool = fileURLToPath(new URL("./host-doctor.mjs", import.meta.url));
  const args = [tool, "--json", "--feature-dir", feature, "--core-dir", core];
  if (noRouter) args.push("--no-router");
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8",
    cwd: root,
    timeout: 5_000,
    // Refer to the disk-backed fixture through a short Linux socket path.
    env: { HOME: home, PATH: bin, XDG_RUNTIME_DIR: missingRuntime ? path.join(runtime, "missing") : "/proc/self/cwd/run" },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.coreDir, core);
  assert.equal(result.status, report.failures > 0 ? 1 : 0);
  assert.deepEqual((await readdir(home, { recursive: true })).sort(), before);
  assert.deepEqual(await readdir(runtime), []);
  for (const [name, contents] of Object.entries(files))
    assert.equal(await readFile(path.join(home, name), "utf8"), contents);
  return report;
}

const optionalAgents = [
  ["agy", "server-missing"], ["claude-code", "adapter-missing"], ["codex-acp", "adapter-missing"],
  ["deepseek", "cli-missing"], ["grok-build", "cli-missing"], ["mcode", "cli-missing"],
  ["mimo", "cli-missing"], ["muse", "adapter-missing"], ["opencode", "adapter-missing"],
  ["pi", "adapter-missing"], ["qwen-code", "cli-missing"], ["vibe", "cli-missing"],
].map(([kind, status]) => ({ kind, status, eligible: false }));

function inventory(agents, startupPending = false) {
  return { ok: true, json: { agents, startupPending } };
}

function nonHostFailures(report) {
  return report.checks.filter(check => check.status === "FAIL" && check.section !== "host");
}

test("doctor without a router accepts entirely absent optional CLIs and credentials", async t => {
  const report = await doctorFixture(t, { noRouter: true });
  const credentials = report.checks.filter(check => check.section === "credentials");
  assert.equal(credentials.length, 5);
  assert.ok(credentials.every(check => check.status === "WARN"));
  assert.ok(report.checks.filter(check => check.section === "harness-cli").length > 0);
  assert.ok(report.checks.filter(check => check.section === "harness-cli").every(check => check.status === "WARN"));
  assert.ok(!report.checks.some(check => check.section === "router"));
  assert.equal(nonHostFailures(report).length, 0);
});

test("doctor observes startup settle to absent optional agents using the selected core", async t => {
  const initial = optionalAgents.map(agent => ({ ...agent, status: "startup-pending" }));
  const report = await doctorFixture(t, { snapshots: [inventory(initial, true), inventory(optionalAgents)] });
  const agents = report.checks.filter(check => check.section === "router" && optionalAgents.some(agent => agent.kind === check.name));
  assert.equal(agents.length, optionalAgents.length);
  assert.ok(agents.every(check => check.status === "WARN" &&
    check.detail === optionalAgents.find(agent => agent.kind === check.name).status));
  assert.equal(nonHostFailures(report).length, 0);
});

test("doctor reports unresolved readiness honestly and keeps definite failures", async t => {
  const rows = [
    { kind: "codex-acp", status: "startup-pending", eligible: false },
    { kind: "agy", status: "ready", eligible: true, ownerConnect: { phase: "ready" } },
    { kind: "opencode", status: "not-ready", eligible: false, reason: "OpenCode route readiness check is pending" },
    { kind: "vibe", status: "runtime-invalid", eligible: false },
  ];
  const report = await doctorFixture(t, { snapshots: [inventory(rows, true)] });
  const router = name => report.checks.find(check => check.section === "router" && check.name === name);
  for (const kind of ["codex-acp", "agy", "opencode"]) {
    assert.equal(router(kind).status, "WARN");
    assert.match(router(kind).detail, /^startup-pending:/);
    assert.equal(router(kind).ownerConnect, null);
  }
  assert.equal(router("inventory").status, "WARN");
  assert.equal(router("vibe").status, "FAIL");
  assert.equal(nonHostFailures(report).length, 1);
});

test("doctor accepts a pending-only router inventory without reporting an agent ready", async t => {
  const report = await doctorFixture(t, { snapshots: [inventory([
    { kind: "codex-acp", status: "startup-pending", eligible: false },
  ], true)] });
  const agent = report.checks.find(check => check.section === "router" && check.name === "codex-acp");
  assert.equal(agent.status, "WARN");
  assert.match(agent.detail, /^startup-pending:/);
  assert.equal(nonHostFailures(report).length, 0);
});

test("doctor tags optional sign-in and discovery separately from settled readiness", async t => {
  const report = await doctorFixture(t, { snapshots: [inventory([
    { kind: "codex-acp", status: "auth-required", eligible: false },
    { kind: "claude-code", status: "model-discovery-required", eligible: false },
    { kind: "vibe", status: "ready", eligible: true },
    { kind: "pi", status: "auth-failed", eligible: false },
  ])] });
  const status = name => report.checks.find(check => check.section === "router" && check.name === name).status;
  assert.equal(status("codex-acp"), "WARN");
  assert.equal(status("claude-code"), "WARN");
  assert.equal(status("vibe"), "PASS");
  assert.equal(status("pi"), "FAIL");
});

test("doctor warns for absent optional runtimes and retains mismatches for present components", async t => {
  const agents = ["claude-code", "deepseek"].map(kind => ({
    kind, status: "prerequisite-mismatch", eligible: false,
  }));
  const absent = await doctorFixture(t, { snapshots: [inventory(agents)] });
  assert.equal(nonHostFailures(absent).length, 0);
  assert.ok(absent.checks.filter(check => agents.some(agent => agent.kind === check.name))
    .every(check => check.status === "WARN"));

  const installed = await doctorFixture(t, {
    snapshots: [inventory(agents)], commands: { claude: 0o700, dsh: 0o600 },
  });
  assert.deepEqual(nonHostFailures(installed).map(check => check.name), ["claude-code", "deepseek"]);
});

test("doctor retains credential and required host failures without changing credential files", async t => {
  const report = await doctorFixture(t, { noRouter: true, missingRuntime: true, files: {
    ".codex/auth.json": "{",
    ".claude/.credentials.json": "[]",
    ".grok/auth.json": JSON.stringify({ expiresAt: Date.now() - 3_600_000 }),
    ".pi/agent/auth.json": JSON.stringify({ expiresAt: Date.now() + 3_600_000 }),
  } });
  const failures = nonHostFailures(report);
  assert.equal(failures.length, 3);
  assert.ok(failures.every(check => check.section === "credentials"));
  assert.ok(failures.some(check => check.detail.includes("expired")));
  assert.ok(report.checks.some(check => check.name === "XDG_RUNTIME_DIR" && check.status === "FAIL"));
});

test("doctor fails on unsuccessful router inventory", async t => {
  const report = await doctorFixture(t, { snapshots: [{ ok: false }] });
  assert.ok(report.checks.some(check => check.name === "inventory" && check.status === "FAIL"));
  assert.ok(report.checks.some(check => check.name === "shutdown" && check.status === "PASS"));
});

test("doctor reads OpenCode credentials with SQLite write access disabled", async t => {
  const report = await doctorFixture(t, { noRouter: true, files: {
    ".local/share/opencode/opencode.db": "database fixture",
  }, sqliteRows: [
    { provider: "example", type: "oauth", active: 1, expires: Date.now() - 3_600_000 },
  ] });
  const failures = nonHostFailures(report);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].name, "opencode credential table");
  assert.match(failures[0].detail, /expired/);
});

test("doctor reports a missing resolver in an older feature directory without crashing", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-old-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feature = path.join(root, 'feature');
  await mkdir(feature);
  await writeFile(path.join(feature, 'host-runtime.mjs'), 'export {};\n');
  const doctor = fileURLToPath(new URL('./host-doctor.mjs', import.meta.url));
  const core = path.dirname(doctor);
  const result = spawnSync(process.execPath, [doctor, '--feature-dir', feature, '--core-dir', core, '--no-router', '--json'],
    { encoding: 'utf8', env: { ...process.env, HOME: root }, timeout: 10_000 });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.ok(report.checks.some(row => row.name === 'system resolver' && row.status === 'FAIL' && /--feature-dir/.test(row.detail)));
  assert.equal(result.stderr, '');
});

test("doctor reports the selected CLI path without executing it", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-doctor-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feature = path.join(root, 'feature'), executable = path.join(root, 'mimo');
  const marker = path.join(root, 'executed');
  await mkdir(feature);
  await writeFile(executable, `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(executable, 0o755);
  await writeFile(path.join(feature, 'host-runtime.mjs'), 'export {};\n');
  await writeFile(path.join(feature, 'host-system-runtime.mjs'),
    `export async function resolveSystemExecutable(name) { if (name === 'mimo') return ${JSON.stringify(executable)}; throw Error('missing'); }\n` +
    `export async function observedSystemPackageVersion() { return null; }\n`);
  const doctor = fileURLToPath(new URL('./host-doctor.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [doctor, '--feature-dir', feature, '--core-dir', path.dirname(doctor), '--no-router', '--json'],
    { encoding: 'utf8', env: { ...process.env, HOME: root }, timeout: 10_000 });
  const report = JSON.parse(result.stdout);
  const row = report.checks.find(entry => entry.section === 'harness-cli' && entry.name === 'mimo');
  assert.ok(row?.detail.includes(executable));
  assert.match(row.detail, /PATH entries take priority/);
  await assert.rejects(fsStat(marker), { code: 'ENOENT' });
});

test("earliest expiry ignores zero and empty markers and accepts seconds, milliseconds, and ISO strings", () => {
  const now = Date.parse("2026-09-17T12:00:00Z");
  assert.equal(earliestExpiry({ mcpOAuth: { expiresAt: 0 }, other: { expires: null } }, now), null);
  const seconds = earliestExpiry({ claudeAiOauth: { expiresAt: Math.floor(now / 1000) + 600 } }, now);
  assert.equal(seconds.minutesLeft, 10);
  const mixed = earliestExpiry({
    a: { expires: now + 3 * 60_000 },
    b: { expires_at: new Date(now + 60_000).toISOString() },
    c: { unrelated: now - 1 },
  }, now);
  assert.equal(mixed.minutesLeft, 1, "the earliest wins and non-expiry keys are ignored");
  assert.equal(earliestExpiry({ token: { expires_at: new Date(now - 60_000).toISOString() } }, now).minutesLeft, -1);
});

test("credential summaries name providers and credential types only", () => {
  assert.deepEqual(summarizeCredentialTypes({
    "https://auth.x.ai::account": { auth_mode: "oidc", access_token: "never-shown" },
    openrouter: { type: "api_key", key: "never-shown" },
    accessToken: "a raw string entry contributes nothing",
    tokens: { access: "no type field" },
  }), ["https://auth.x.ai:oidc", "openrouter:api_key"]);
  assert.deepEqual(summarizeCredentialTypes("not an object"), []);
});
