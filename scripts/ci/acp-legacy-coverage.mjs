#!/usr/bin/env node
// Every ACP suite excluded from the normal CI list is still executed by the
// scheduled acp-legacy-audit job. This script derives that list from the
// coverage baseline rather than maintaining a second hand-written list, so an
// exclusion cannot silently remove a suite from the audit.
//
// The legacy roster is explicitly unreviewed: it carries no individual review
// evidence. Running the suites is what prevents an exclusion from hiding a
// failure; the baseline policy records that the roster is unreviewed debt.
//
// A suite in the roster that needs an installed agent CLI or owner credential
// is a reasoned skip: the audit report names it and the opt-in variable that
// exercises it on a prepared host, instead of hiding it behind its own
// environment guard. Its documented flag selects it only when that flag is
// already set in the environment or is passed with --opt-in, so the default
// audit stays provider-free. Every other suite runs here in an explicit
// per-suite invocation, so one stuck suite cannot consume the shard's budget.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BASELINE = "scripts/ci/acp-test-coverage-baseline.json";
const SUITE_DIR = "linux-features/acp-task-ui";
const DEFAULT_SUITE_TIMEOUT_MS = 900_000;

// Roster suites that require an installed agent runtime or a live owner
// credential. They self-skip on a bare runner, so the audit records the reason
// and the opt-in variable rather than counting them as silently executed.
export const CLI_DEPENDENT_SUITES = Object.freeze({
  "host-assignment-peer-feasibility.test.mjs": Object.freeze({
    optInEnv: "CODEX_QWEN_PROTOCOL_TEST",
    reason: "needs an installed Qwen CLI for the protocol feasibility probe; opt in with CODEX_QWEN_PROTOCOL_TEST=1",
  }),
  "host-assignment-qwen-feasibility.test.mjs": Object.freeze({
    optInEnv: "CODEX_QWEN_PROTOCOL_TEST",
    reason: "needs an installed Qwen CLI for the protocol feasibility probe; opt in with CODEX_QWEN_PROTOCOL_TEST=1",
  }),
  "host-deepseek-custom-trusted-integration.test.mjs": Object.freeze({
    optInEnv: "CODEX_DEEPSEEK_NATIVE_PREPARATION",
    reason: "needs an installed DeepSeek CLI; opt in with CODEX_DEEPSEEK_NATIVE_PREPARATION=1",
  }),
  "host-deepseek-project-tools.test.mjs": Object.freeze({
    optInEnv: "CODEX_DEEPSEEK_NATIVE_PREPARATION",
    reason: "needs an installed DeepSeek CLI; opt in with CODEX_DEEPSEEK_NATIVE_PREPARATION=1",
  }),
  "host-deepseek-real-host.test.mjs": Object.freeze({
    optInEnv: "CODEX_DEEPSEEK_NATIVE_PREPARATION",
    reason: "needs an installed DeepSeek CLI; opt in with CODEX_DEEPSEEK_NATIVE_PREPARATION=1",
  }),
  "host-grok-real-host.test.mjs": Object.freeze({
    optInEnv: "CODEX_GROK_NATIVE_PREPARATION",
    reason: "needs an installed Grok CLI; opt in with CODEX_GROK_NATIVE_PREPARATION=1",
  }),
  "host-mcode-project-tools.test.mjs": Object.freeze({
    optInEnv: "CODEX_MCODE_PROTOCOL_TEST",
    reason: "needs an installed Mcode CLI for the protocol probe; opt in with CODEX_MCODE_PROTOCOL_TEST=1",
  }),
  "host-mimo-real-host.test.mjs": Object.freeze({
    optInEnv: "CODEX_MIMO_NATIVE_PREPARATION",
    reason: "needs the pinned MiMo CLI; opt in with CODEX_MIMO_NATIVE_PREPARATION=1",
  }),
  "host-qwen-project-tools.test.mjs": Object.freeze({
    optInEnv: "CODEX_QWEN_PROTOCOL_TEST",
    reason: "needs an installed Qwen CLI for the project-tools probe; opt in with CODEX_QWEN_PROTOCOL_TEST=1",
  }),
  "host-qwen-real-host.test.mjs": Object.freeze({
    optInEnv: "CODEX_QWEN_NATIVE_PREPARATION",
    reason: "needs an installed Qwen CLI; opt in with CODEX_QWEN_NATIVE_PREPARATION=1",
  }),
  "host-retained-upgrade-isolation.test.mjs": Object.freeze({
    optInEnv: "CODEX_RETAINED_CLI_TEST",
    reason: "needs a retained CLI binary for the upgrade-isolation probe; opt in with CODEX_RETAINED_CLI_TEST=1",
  }),
  "host-vibe-trusted-host-live.test.mjs": Object.freeze({
    optInEnv: "CODEX_VIBE_TRUSTED_LIVE",
    reason: "needs the installed Vibe CLI and the owner credential; opt in with CODEX_VIBE_TRUSTED_LIVE=1",
  }),
});

export function loadCoverageManifest(root = repoRoot) {
  return JSON.parse(fs.readFileSync(path.join(root, BASELINE), "utf8"));
}

export function legacyExcludedSuites(root = repoRoot) {
  const manifest = loadCoverageManifest(root);
  const recorded = manifest.sha256 ?? {};
  const reviewed = manifest.reviewedExceptions ?? {};
  const files = Object.keys(recorded).sort();
  return files.map((file) => {
    const relative = `${SUITE_DIR}/${file}`;
    if (!fs.existsSync(path.join(root, relative))) {
      throw new Error(`the coverage baseline names a missing ACP suite: ${relative}`);
    }
    const dependency = CLI_DEPENDENT_SUITES[file] ?? null;
    return {
      file,
      path: relative,
      // The frozen legacy roster is unreviewed by design: the audit runs it
      // instead of claiming a review that never happened. A reviewed exception
      // remains a reviewed exclusion but is still audited.
      reviewed: reviewed[file] != null,
      policy: manifest.legacyExclusions ?? null,
      skipReason: dependency?.reason ?? null,
      optInEnv: dependency?.optInEnv ?? null,
    };
  });
}

// Parse "<index>/<count>"; absent means "no sharding".
export function parseShard(spec) {
  if (spec == null || spec === "") return null;
  const match = /^(\d+)\/(\d+)$/.exec(String(spec));
  if (!match) throw new Error("--shard must be <index>/<count>");
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (count < 1 || index < 0 || index >= count) throw new Error(`--shard ${spec} is out of range`);
  return { index, count };
}

export function shardSuites(suites, shard = null) {
  if (!Array.isArray(suites)) return [];
  if (shard == null) return suites;
  return suites.filter((_, position) => position % shard.count === shard.index);
}

// Parse a comma-separated --opt-in list of the documented environment flags.
// Each name must belong to a CLI-dependent roster suite, so a typo refuses
// instead of silently running nothing.
export function parseOptIn(spec) {
  if (spec == null || spec === "") return [];
  const names = String(spec).split(",").map((value) => value.trim()).filter(Boolean);
  const known = new Set(Object.values(CLI_DEPENDENT_SUITES).map((entry) => entry.optInEnv));
  for (const name of names) {
    if (!known.has(name)) throw new Error(`--opt-in names an unknown suite flag: ${name}`);
  }
  return names;
}

// A CLI-dependent suite is selected only when its documented flag is already
// set in the environment or named explicitly. The default audit therefore
// stays provider-free and skips every suite that needs an installed runtime.
export function isOptedIn(suite, { env = process.env, optIn = [] } = {}) {
  if (suite?.skipReason == null) return true;
  if (Array.isArray(optIn) && optIn.includes(suite.optInEnv)) return true;
  return typeof suite.optInEnv === "string" && env?.[suite.optInEnv] === "1";
}

function childEnvironment({ env = process.env, optIn = [] } = {}) {
  const child = { ...env };
  for (const name of optIn) child[name] = "1";
  return child;
}

// One explicit Node invocation per suite. An empty list returns no invocation:
// an argument-free `node --test` would rediscover the whole repository, so the
// audit must be a successful no-op instead.
export function auditInvocations(suites, { timeoutMs = DEFAULT_SUITE_TIMEOUT_MS, env, optIn = [] } = {}) {
  if (!Array.isArray(suites)) return [];
  return suites.filter((suite) => isOptedIn(suite, { env, optIn })).map((suite) => ({
    suite,
    command: process.execPath,
    args: ["--test", "--test-concurrency=1", "--test-timeout=600000", suite.path],
    timeoutMs,
    env: suite.skipReason == null ? undefined : childEnvironment({ env, optIn }),
  }));
}

export function runAudit(suites, { spawn = spawnSync, stdio = "inherit", timeoutMs, env, optIn = [] } = {}) {
  const invocations = auditInvocations(suites, { timeoutMs, env, optIn });
  if (invocations.length === 0) return { skipped: true, status: 0, ran: 0 };
  for (const [position, invocation] of invocations.entries()) {
    const options = { stdio, cwd: repoRoot, timeout: invocation.timeoutMs };
    if (invocation.env !== undefined) options.env = invocation.env;
    const result = spawn(invocation.command, invocation.args, options);
    if (result?.error?.code === "ETIMEDOUT") {
      return { skipped: false, status: 124, ran: position + 1, failedSuite: invocation.suite.path };
    }
    if (result?.error) return { skipped: false, status: 1, ran: position + 1, failedSuite: invocation.suite.path };
    if (result?.status !== 0) {
      return { skipped: false, status: typeof result?.status === "number" ? result.status : 1,
        ran: position + 1, failedSuite: invocation.suite.path };
    }
  }
  return { skipped: false, status: 0, ran: invocations.length };
}

export function coverageReportLines(suites, policy = {}, shard = null, { env, optIn = [] } = {}) {
  const visibilityJob = typeof policy.visibilityJob === "string" ? policy.visibilityJob : null;
  const status = (suite) => {
    if (suite.skipReason == null) return suite.reviewed ? "reviewed" : "unreviewed legacy exclusion";
    if (isOptedIn(suite, { env, optIn })) return `opted in: ${suite.optInEnv}=1`;
    return `reasoned skip: ${suite.skipReason}`;
  };
  const lines = suites.map((suite) => `${suite.path}\t${status(suite)}`);
  const optedIn = suites.filter((suite) => suite.skipReason != null && isOptedIn(suite, { env, optIn })).length;
  const skipped = suites.filter((suite) => suite.skipReason != null && !isOptedIn(suite, { env, optIn })).length;
  const label = `${suites.length} CI-excluded ACP suite(s) are executed by ` +
    `${visibilityJob === null ? "a missing visibility job" : `the scheduled ${visibilityJob} job`}` +
    `${skipped > 0 ? `; ${skipped} need an installed agent runtime and are reasoned skips` : ""}` +
    `${optedIn > 0 ? `; ${optedIn} run because their documented opt-in flag is set` : ""}` +
    `${shard == null ? "" : ` (shard ${shard.index}/${shard.count})`}.`;
  lines.push(label);
  return { lines, visibilityJob };
}

function parseArguments(argv) {
  let shard = null;
  let optIn = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--shard") {
      const value = argv[index + 1];
      if (value == null || value.startsWith("--")) throw new Error("--shard requires <index>/<count>");
      shard = parseShard(value);
      index += 1;
    } else if (argv[index] === "--opt-in") {
      const value = argv[index + 1];
      if (value == null || value.startsWith("--")) throw new Error("--opt-in requires a comma-separated flag list");
      optIn = [...optIn, ...parseOptIn(value)];
      index += 1;
    }
  }
  return { shard, optIn };
}

function main(argv) {
  const { shard, optIn } = parseArguments(argv);
  const suites = shardSuites(legacyExcludedSuites(), shard);
  if (argv.includes("--run")) {
    const audit = runAudit(suites, { optIn });
    if (audit.skipped) process.stdout.write("No CI-excluded ACP suites to audit.\n");
    process.exitCode = audit.status;
    return;
  }
  const mode = argv.includes("--list") ? "list" : "report";
  if (mode === "list") {
    process.stdout.write(suites.map((suite) => suite.path).join(" ") + "\n");
    return;
  }
  const { lines, visibilityJob } = coverageReportLines(suites,
    loadCoverageManifest().legacyExclusions ?? {}, shard, { optIn });
  for (const line of lines) process.stdout.write(line + "\n");
  if (visibilityJob === null) {
    throw new Error("the coverage baseline does not name the visibility job for its legacy exclusions");
  }
  // Guard the workflow wiring as well: the named workflow job and its derived
  // suite command must exist, so removing the audit fails the report rather
  // than silently disabling coverage.
  const [workflowFile, jobName] = visibilityJob.split("#");
  if (!workflowFile || !jobName) {
    throw new Error("the legacy visibility job must be named as <workflow file>#<job>");
  }
  const workflow = fs.readFileSync(path.join(repoRoot, ".github/workflows", workflowFile), "utf8");
  if (!new RegExp(`^  ${jobName}:$`, "m").test(workflow)) {
    throw new Error(`the scheduled ${jobName} job is missing from ${workflowFile}`);
  }
  if (!workflow.includes("scripts/ci/acp-legacy-coverage.mjs --run")) {
    throw new Error("the scheduled legacy audit does not run the derived suite list");
  }
  if (!workflow.includes("scripts/ci/acp-legacy-coverage.mjs --report")) {
    throw new Error("the scheduled legacy audit does not publish the derived report");
  }
}

if (process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}