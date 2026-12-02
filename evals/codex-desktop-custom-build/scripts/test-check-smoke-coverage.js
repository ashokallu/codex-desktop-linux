#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const script = path.resolve(
  __dirname,
  "../../../.codex/skills/codex-desktop-custom-build/scripts/check-smoke-coverage.js",
);
const currentRegistry = path.resolve(
  __dirname,
  "../../../.codex/skills/codex-desktop-custom-build/references/feature-smoke-contracts.md",
);
const currentEnabled = [
  "attention-alerts",
  "computer-use-linux",
  "node-repl-reaper",
  "mcp-helper-reaper",
  "shallow-repository-watches",
  "appshots",
  "thread-tools-linux",
  "multi-terminal-tools-linux",
  "automation-extensions",
  "chronicle-skysight",
  "tray-usage",
  "structured-user-decisions",
  "remote-control-ui",
  "remote-mobile-control",
  "ui-tweaks",
];

function run(buildInfo, registry = currentRegistry) {
  return childProcess.spawnSync(process.execPath, [
    script,
    "--build-info", buildInfo,
    "--registry", registry,
  ], { encoding: "utf8" });
}

function fixture(t, enabled, registrySource = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-desktop-smoke-coverage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const buildInfo = path.join(root, "build-info.json");
  fs.writeFileSync(buildInfo, JSON.stringify({ linuxFeatures: { enabled } }));
  let registry = currentRegistry;
  if (registrySource != null) {
    registry = path.join(root, "registry.md");
    fs.writeFileSync(registry, `# Registry\n\n\`\`\`smoke-contracts-json\n${JSON.stringify(registrySource, null, 2)}\n\`\`\`\n`);
  }
  return { buildInfo, registry };
}

function validContract(id) {
  return {
    id,
    prerequisites: ["p"],
    sideEffects: ["s"],
    proof: ["proof"],
    cleanup: ["cleanup"],
    blocked: ["blocked"],
    optionalLimitations: [],
  };
}

function readCurrentContracts() {
  const source = fs.readFileSync(currentRegistry, "utf8");
  const matches = [...source.matchAll(/```smoke-contracts-json\n([\s\S]*?)\n```/gu)];
  assert.equal(matches.length, 1);
  return JSON.parse(matches[0][1]);
}

test("current portfolio fixture has complete smoke coverage", (t) => {
  const { buildInfo } = fixture(t, currentEnabled);
  const result = run(buildInfo);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.extra, []);
});

test("computer use smoke requires durable parent-pull and safe legacy quartet proof", () => {
  const contract = readCurrentContracts().find(({ id }) => id === "computer-use-linux");
  assert.ok(contract);
  assert.ok(contract.prerequisites.some((value) => value.includes("native create_thread")));
  assert.ok(contract.sideEffects.some((value) => value.includes("native create_thread route probe")));
  assert.ok(contract.proof.some((value) => value.includes("complete native plane is selected")));
  assert.ok(contract.proof.some((value) => value.includes("complete source-bound quartet")));
  assert.ok(contract.proof.some((value) => value.includes("durably rehydrates")));
  assert.ok(contract.proof.some((value) => value.includes("waits on at most eight")));
  assert.ok(contract.proof.some((value) => value.includes("zero unsolicited callbacks")));
  assert.ok(contract.proof.some((value) => value.includes("incomplete native create/read/wait")));
  assert.ok(contract.blocked.some((value) => value.includes("incomplete quartet")));
  assert.ok(contract.blocked.some((value) => value.includes("dispatch_unknown")));
  assert.ok(contract.blocked.some((value) => value.includes("parent loses a created child")));
  assert.ok(contract.blocked.some((value) => value.includes("unsolicited callback")));
  assert.ok(contract.proof.some((value) => value.includes("installed GNOME extension")));
  assert.ok(contract.proof.some((value) => value.includes("extension_contract_version")));
  assert.ok(contract.proof.some((value) => value.includes("proven-dead D-Bus caller")));
  assert.ok(contract.proof.some((value) => value.includes("reconciliation_required")));
  assert.ok(contract.blocked.some((value) => value.includes("already-consumed native Resume")));
  assert.ok(contract.optionalLimitations.some((value) => value.includes("generated app candidate")));
  assert.ok(contract.optionalLimitations.some((value) => value.includes("installed extension parity")));
});

test("current contracts preserve semantic AppShots and deep TUI evidence boundaries", () => {
  const contracts = readCurrentContracts();
  const appshots = contracts.find(({ id }) => id === "appshots");
  const automations = contracts.find(({ id }) => id === "automation-extensions");
  const nodeRepl = contracts.find(({ id }) => id === "node-repl-reaper");
  const terminals = contracts.find(({ id }) => id === "multi-terminal-tools-linux");
  const threads = contracts.find(({ id }) => id === "thread-tools-linux");
  const decisions = contracts.find(({ id }) => id === "structured-user-decisions");
  const remoteUi = contracts.find(({ id }) => id === "remote-control-ui");
  const remoteMobile = contracts.find(({ id }) => id === "remote-mobile-control");
  assert.ok(appshots.proof.some((value) => value.includes("start-request")));
  assert.ok(appshots.proof.some((value) => value.includes("completed")));
  assert.ok(appshots.proof.some((value) => value.includes("mode-0600")));
  assert.ok(appshots.optionalLimitations.some((value) => value.includes("unnamed AT-SPI")));
  assert.ok(terminals.proof.some((value) => value.includes("131072-character")));
  assert.ok(terminals.proof.some((value) => value.includes("10-plus MCPs")));
  assert.ok(terminals.proof.some((value) => value.includes("within 120 seconds")));
  assert.ok(terminals.proof.some((value) => value.includes("model/effort footer")));
  assert.ok(terminals.proof.some((value) => value.includes("public resume id")));
  assert.ok(terminals.sideEffects.some((value) => value.includes("line-oriented fixture staging")));
  assert.ok(terminals.blocked.some((value) => value.includes("deep copied-buffer read")));
  assert.ok(threads.optionalLimitations.some((value) => value.includes("EditableText")));
  assert.ok(threads.optionalLimitations.some((value) => value.includes("Pending Verification")));
  assert.ok(nodeRepl.sideEffects.some((value) => value.includes("nodeRepl.write(6 * 7)")));
  assert.ok(automations.proof.some((value) => value.includes("PAUSED persists as PAUSED")));
  assert.ok(decisions.proof.some((value) => value.includes("Give feedback")));
  assert.ok(decisions.blocked.some((value) => value.includes("grants authority")));
  assert.ok(remoteUi.proof.some((value) => value.includes("does not synthesize")));
  assert.ok(remoteMobile.proof.some((value) => value.includes("exactly one")));
  assert.ok(remoteMobile.proof.some((value) => value.includes("file_0600")));
  assert.ok(remoteMobile.cleanup.some((value) => value.includes("revoke")));
});

test("missing enabled contract fails closed", (t) => {
  const { buildInfo, registry } = fixture(t, ["alpha", "beta"], [validContract("alpha")]);
  const result = run(buildInfo, registry);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout).missing, ["beta"]);
});

test("duplicate and malformed contracts fail closed", (t) => {
  const malformed = validContract("alpha");
  malformed.proof = [];
  const { buildInfo, registry } = fixture(t, ["alpha"], [malformed, validContract("alpha")]);
  const result = run(buildInfo, registry);
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.match(report.errors.join("\n"), /duplicate contract id/u);
  assert.match(report.errors.join("\n"), /proof must be a non-empty string array/u);
});

test("extra disabled contract is reported without failing enabled coverage", (t) => {
  const { buildInfo, registry } = fixture(
    t,
    ["alpha"],
    [validContract("alpha"), validContract("beta")],
  );
  const result = run(buildInfo, registry);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).extra, ["beta"]);
});
