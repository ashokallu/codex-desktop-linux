"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const repoRoot = path.resolve(__dirname, "../..");

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function job(workflow, jobName) {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  assert.notEqual(start, -1, `expected ${jobName} job`);
  const end = lines.findIndex(
    (line, index) => index > start && /^  [a-zA-Z0-9_-]+:$/.test(line),
  );
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

// Parse the top-level `on:` block's keys. A presence regex would still match
// after a pull_request trigger is appended, so the guard compares the exact
// key set instead.
function triggerKeys(workflow) {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line === "on:");
  assert.notEqual(start, -1, "the workflow declares an on: block");
  const keys = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\S/.test(line)) break;
    const key = /^  ([a-zA-Z_]+):/.exec(line);
    if (key) keys.push(key[1]);
  }
  return keys;
}

// Shell steps in a workflow: `run: |` block scalars plus one-line `run:`
// commands. GitHub renders `${{ ... }}` expressions before bash sees the
// script, so render them to a harmless literal and let bash parse the result.
// A raw `${matrix.x}` dot substitution is not a GitHub expression and is a
// bash "bad substitution", which this guard must reject.
function shellRunScripts(workflow) {
  const lines = workflow.split("\n");
  const scripts = [];
  for (let index = 0; index < lines.length; index += 1) {
    const inline = /^(\s*)run:\s+(?!\||>)(\S.*)$/.exec(lines[index]);
    if (inline) { scripts.push(inline[2]); continue; }
    const header = /^(\s*)run:\s*\|\s*$/.exec(lines[index]);
    if (!header) continue;
    const indent = header[1].length + 2;
    const body = [];
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor];
      if (line.trim() === "") { body.push(""); continue; }
      const lead = line.length - line.trimStart().length;
      if (lead < indent) break;
      body.push(line.slice(indent));
    }
    scripts.push(body.join("\n"));
  }
  return scripts;
}

function renderWorkflowExpressions(script) {
  return script.replace(/\$\{\{[\s\S]*?\}\}/g, "0");
}

function bashParseStatus(script) {
  return spawnSync("bash", ["-n", "-c", script], { encoding: "utf8" }).status;
}

// Every tracked test file, found by name rather than by the runner's glob.
function trackedTestFiles() {
  return execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
    .split("\n")
    .filter((file) => /(^|\/)test\.js$|\.test\.js$/.test(file))
    .sort();
}

// The files scripts/ci/run-node-checks.sh runs.
function guardedTestFiles() {
  const runner = read("scripts/ci/run-node-checks.sh");
  const match = runner.match(/git ls-files ((?:'[^']*test\.js' ?)+)\)/);
  assert.ok(match, "run-node-checks.sh lists its test files with git ls-files");
  const pathspecs = match[1].trim().split(/\s+/).map((spec) => spec.slice(1, -1));
  return execFileSync("git", ["ls-files", ...pathspecs], { cwd: repoRoot, encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .sort();
}

// Count only paths on an actual Node test command, not a comment or echo.
function executedAcpSuites(source) {
  return source.replace(/\\\r?\n[ \t]*/g, " ").split("\n")
    .filter(line => /^\s*node\s+(?:\S+\s+)*--test(?:\s|$)/.test(line))
    .flatMap(line => [...line.matchAll(/linux-features\/acp-task-ui\/[\w./*+-]+\.test\.mjs/g)].map(match => match[0]));
}

function acpSuites(dir, prefix = "") {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? acpSuites(path.join(dir, entry.name), relative)
      : entry.isFile() && entry.name.endsWith(".test.mjs") ? [relative] : [];
  });
}

// Coverage outside linux-features/acp-task-ui is not directory-scoped: every
// tracked .test.mjs runs in regular CI, sits in the reviewed legacy audit
// roster, or is explicitly allowlisted as an opt-in live test.
const COVERAGE_ALLOWLIST = "scripts/ci/test-coverage-allowlist.json";
const LEGACY_ROSTER = "scripts/ci/acp-test-coverage-legacy.json";

function trackedMjsTestFiles() {
  return execFileSync("git", ["ls-files", "*.test.mjs"], { cwd: repoRoot, encoding: "utf8" })
    .split("\n").filter(Boolean).sort();
}

function commandLines(source) {
  return source.replace(/\\\r?\n[ \t]*/g, " ").split("\n")
    .filter((line) => !/^\s*#/.test(line) && !/^\s*echo\b/.test(line));
}

function globMatches(pattern) {
  const segments = pattern.split("/");
  let current = [""];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const last = index === segments.length - 1;
    const next = [];
    for (const base of current) {
      if (!segment.includes("*")) {
        const candidate = base ? `${base}/${segment}` : segment;
        const stat = fs.statSync(path.join(repoRoot, candidate), { throwIfNoEntry: false });
        if (last ? stat?.isFile() : stat?.isDirectory()) next.push(candidate);
        continue;
      }
      const dir = path.join(repoRoot, base);
      if (!fs.existsSync(dir)) continue;
      const matcher = new RegExp(`^${segment.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!matcher.test(entry.name)) continue;
        if (last ? entry.isFile() : entry.isDirectory()) next.push(base ? `${base}/${entry.name}` : entry.name);
      }
    }
    current = next;
  }
  return current;
}

function executedMjsTestFiles(source) {
  const files = new Set();
  for (const line of commandLines(source)) {
    if (!line.includes(".test.mjs")) continue;
    for (const raw of line.split(/\s+/)) {
      const token = raw.replace(/^["'()`]+|["'`;)]+$/g, "");
      if (!/\.test\.mjs$/.test(token) || token.startsWith("-")) continue;
      for (const match of globMatches(token)) files.add(path.normalize(match));
    }
  }
  return files;
}

function unaccountedTests({ tracked, executed, legacy, optIn }) {
  return tracked.filter((file) =>
    !executed.has(path.normalize(file)) && !legacy.has(file) && !optIn.has(file));
}

// A frozen roster snapshot makes a digest re-pin beside a source edit visible:
// that edit needs either promotion into the CI list or a dated rationale.
function legacyDigestIssue({ file, currentDigest, frozenDigest, rationale = null }) {
  if (typeof frozenDigest !== "string") return `${file} has no frozen digest in the legacy roster`;
  if (currentDigest === frozenDigest) return null;
  const dated = rationale != null && /^\d{4}-\d{2}-\d{2}$/.test(String(rationale.date)) &&
    typeof rationale.reason === "string" && rationale.reason.trim().length >= 20;
  if (dated) return null;
  return `${file} changed its digest since the legacy roster froze; promote it to CI or record a dated per-entry rationale`;
}

test("CI runs every Node test through the TMPDIR guard", () => {
  const sourceAndNode = job(read(".github/workflows/ci.yml"), "source-and-node");
  assert.match(sourceAndNode, /socket-workspace\.mjs --check-backend "\$HOME\/\.cache\/cdx-ci"/);
  assert.match(sourceAndNode, /TMPDIR=\$HOME\/\.cache\/cdx-ci.*\$GITHUB_ENV/);
  assert.match(sourceAndNode, /^        run: bash scripts\/ci\/run-node-checks\.sh all$/m);
  // ACP .mjs suites run separately with their own concurrency and timeouts.
  assert.match(sourceAndNode, /node --test[^\n]*\.test\.mjs/);
  assert.deepEqual(guardedTestFiles(), trackedTestFiles());
});

test("CI runs the complete workflow regression suite", () => {
  const workflow = read(".github/workflows/ci.yml");
  assert.ok(guardedTestFiles().includes("scripts/ci/github-actions-workflows.test.js"));
  const nixBuild = job(workflow, "nix-build");
  assert.match(nixBuild, /system: x86_64-linux/);
  assert.match(nixBuild, /system: aarch64-linux/);
  assert.match(nixBuild, /runner: ubuntu-24\.04-arm/);
  assert.match(nixBuild, /checks\.\$\{\{ matrix\.system \}\}\.modules/);
  assert.match(nixBuild, /nix-runtime-chronicle-skysight/);
  assert.match(nixBuild, /nix-runtime-computer-use/);
  assert.match(nixBuild, /nix-runtime-maximal-directory-watch/);
  assert.match(nixBuild, /nix-runtime-maximal-shallow-watch/);
  assert.match(nixBuild, /nix-installer/);

  const rust = job(workflow, "rust");
  assert.match(rust, /cargo test -p codex-record-replay-linux/);
  assert.match(rust, /cargo clippy -p codex-record-replay-linux --all-targets -- -D warnings/);

  const nixVm = job(workflow, "nix-vm");
  assert.match(nixVm, /checks\.x86_64-linux\.nixos-vm/);

  const nixGate = job(workflow, "nix");
  assert.match(nixGate, /if: \$\{\{ always\(\) \}\}/);
  assert.match(nixGate, /test "\$NIX_BUILD_RESULT" = success/);
  assert.match(nixGate, /test "\$NIX_VM_RESULT" = success/);
});

test("CI runs the ACP council approval-gate regressions", () => {
  const workflow = read(".github/workflows/ci.yml");
  const nodeTests = job(workflow, "source-and-node");
  // The linux-features/*/test.js glob never reaches the ACP host tests, so
  // the approval gate had no CI coverage at all. Without this the gate could
  // regress the way it did in the recorded incident and still ship.
  assert.match(
    nodeTests,
    /node --test linux-features\/acp-task-ui\/host-plan-approval\.test\.js/,
  );
  assert.match(
    nodeTests,
    /linux-features\/acp-task-ui\/host-plan-approval-replay\.test\.js/,
  );
  assert.match(nodeTests, /node --experimental-vm-modules --test linux-features\/acp-task-ui\/host-main-bridge\.test\.js/);
});

test("CI includes bulk text and the new ACP recovery and assignment suites", () => {
  const sourceAndNode = job(read(".github/workflows/ci.yml"), "source-and-node");
  for (const suite of [
    "linux-features/computer-use-linux/bulk-text-transaction.test.mjs",
    "linux-features/computer-use-linux/composer-transaction.test.mjs",
    "linux-features/acp-task-ui/host-adapter-startup-failure.test.mjs",
    "linux-features/acp-task-ui/host-owner-current-branch-prover.test.mjs",
    "linux-features/acp-task-ui/host-native-write.test.mjs",
    "linux-features/acp-task-ui/agy-peercred/build-verifier.test.mjs",
    "linux-features/acp-task-ui/host-qwen-assignment.test.mjs",
    "linux-features/acp-task-ui/host-assignment-trusted.test.mjs",
  ]) assert.ok(sourceAndNode.includes(suite), `${suite} is missing from CI`);
  assert.match(sourceAndNode, /node --test --test-concurrency=1 --test-timeout=600000 \\\n\s+linux-features\/computer-use-linux\/bulk-text-transaction\.test\.mjs/);
});

test("the ACP CI command list does not repeat a named suite", () => {
  const source = job(read(".github/workflows/ci.yml"), "source-and-node");
  const suites = executedAcpSuites(source).filter(suite => !suite.includes("*"));
  assert.equal(new Set(suites).size, suites.length, "a named ACP suite runs more than once");
});

test("new or changed ACP suites are not silently omitted from CI", () => {
  const source = job(read(".github/workflows/ci.yml"), "source-and-node");
  const manifest = JSON.parse(read("scripts/ci/acp-test-coverage-baseline.json"));
  const baseline = manifest.sha256;
  const legacyText = read(LEGACY_ROSTER);
  assert.equal(createHash("sha256").update(legacyText).digest("hex"),
    "585da69be7d94f289124cfe6f86f3767c12fceda9c7cb161eb0d936be388e3b7",
    "the historical exclusion roster and its digest snapshot are frozen; review any change to it explicitly");
  const frozenRoster = JSON.parse(legacyText);
  const legacy = new Set(frozenRoster.files);
  const frozenDigests = frozenRoster.sha256 ?? {};
  const digestRationale = manifest.legacyDigestRationale ?? {};
  const reviewed = manifest.reviewedExceptions ?? {};
  const legacyPolicy = manifest.legacyExclusions ?? null;
  const dir = path.join(repoRoot, "linux-features/acp-task-ui");
  const files = acpSuites(dir);
  const executed = executedAcpSuites(source);
  const omitted = new Set();
  for (const file of files) {
    const relative = `linux-features/acp-task-ui/${file}`;
    if (executed.includes(relative) || executed.some(item => item.endsWith("/*.test.mjs") &&
      path.posix.dirname(relative) === item.slice(0, -"/*.test.mjs".length))) continue;
    omitted.add(file);
    if (!legacy.has(file)) {
      assert.ok(typeof reviewed[file]?.reason === "string" && reviewed[file].reason.trim().length >= 20 &&
        typeof reviewed[file]?.review === "string" && reviewed[file].review.trim().length >= 8,
      `${relative} needs an explicit exclusion reason and review reference`);
    }
    const digest = createHash("sha256").update(fs.readFileSync(path.join(dir, file))).digest("hex");
    assert.equal(baseline[file], digest, `${relative} is new or changed but is not named in CI`);
  }
  for (const file of Object.keys(baseline))
    assert.ok(omitted.has(file), `${file} no longer belongs in the omitted-suite baseline`);
  for (const file of Object.keys(reviewed))
    assert.ok(omitted.has(file) && !legacy.has(file), `${file} has a stale reviewed exclusion`);
  // The legacy roster grandfathers suites without individual review evidence,
  // so it must stay truthful and visible: every entry is still omitted, still
  // has a current digest, and is explained by an explicit unreviewed policy.
  for (const file of legacy) {
    assert.ok(omitted.has(file), `${file} is grandfathered but already runs in CI; prune the roster`);
    assert.ok(typeof baseline[file] === "string", `${file} is grandfathered without a digest`);
    // A digest re-pin beside a source edit must not silently neutralise the
    // gate: it needs promotion or a dated per-entry rationale (P6-14).
    const issue = legacyDigestIssue({ file, currentDigest: baseline[file],
      frozenDigest: frozenDigests[file], rationale: digestRationale[file] });
    assert.equal(issue, null, issue);
  }
  for (const [file, rationale] of Object.entries(digestRationale)) {
    assert.ok(legacy.has(file), `a legacy digest rationale names a non-legacy suite: ${file}`);
    assert.ok(baseline[file] !== frozenDigests[file],
      `the rationale for ${file} is stale: its digest matches the frozen roster`);
    assert.equal(legacyDigestIssue({ file, currentDigest: baseline[file],
      frozenDigest: frozenDigests[file], rationale }), null);
  }
  assert.ok(legacyPolicy !== null, "the unreviewed legacy exclusions need an explicit policy");
  assert.equal(legacyPolicy.reviewed, false,
    "the legacy roster must not claim an individual review it never had");
  for (const field of ["reason", "tracking", "visibilityJob"]) {
    assert.ok(typeof legacyPolicy[field] === "string" && legacyPolicy[field].trim().length >= 8,
      `the legacy exclusion policy needs a ${field}`);
  }
  const trackingPath = String(legacyPolicy.tracking).split(/\s+/)[0];
  assert.match(trackingPath, /^[\w./-]+\.(?:js|mjs|json|md)$/,
    "the legacy policy tracking reference names a durable repository artifact");
  assert.ok(fs.existsSync(path.join(repoRoot, trackingPath)),
    `the legacy policy tracking reference ${trackingPath} does not exist`);
  const [visibilityFile, visibilityJob] = String(legacyPolicy.visibilityJob).split("#");
  assert.ok(visibilityFile && visibilityJob,
    "the legacy visibility job is named as <workflow file>#<job>");
  assert.match(read(`.github/workflows/${visibilityFile}`),
    new RegExp(`^  ${visibilityJob}:$`, "m"),
    "the named legacy visibility job is missing from its workflow");
});

test("grandfathered ACP suites are executed by the scheduled legacy audit", () => {
  const manifest = JSON.parse(read("scripts/ci/acp-test-coverage-baseline.json"));
  const policy = manifest.legacyExclusions ?? {};
  assert.match(String(policy.visibilityJob), /^[\w.-]+\.yml#[a-zA-Z0-9_-]+$/,
    "the legacy policy names its workflow and job");
  const [workflowFile, jobName] = policy.visibilityJob.split("#");
  const workflow = read(`.github/workflows/${workflowFile}`);
  // P6-06: the trigger is the exact parsed key set, not a prefix regex, so an
  // added pull_request trigger cannot slip past a presence check.
  assert.deepEqual(triggerKeys(workflow), ["schedule", "workflow_dispatch"],
    "the legacy audit runs on a schedule and by manual dispatch, not on pull requests");
  assert.deepEqual(triggerKeys("on:\n  schedule:\n    - cron: '1 2 * * *'\n  workflow_dispatch:\n  pull_request:\n\npermissions:\n"),
    ["schedule", "workflow_dispatch", "pull_request"],
    "the trigger parser sees an appended pull_request key");
  assert.match(workflow, /^concurrency:\n  group: acp-legacy-audit-\$\{\{ github\.ref \}\}\n  cancel-in-progress: false$/m,
    "the audit declares a concurrency group so scheduled runs do not stack");
  const audit = job(workflow, jobName);
  const timeout = audit.match(/timeout-minutes: (\d+)/);
  assert.ok(timeout, "the audit declares a timeout");
  assert.ok(Number(timeout[1]) >= 120, "the legacy audit needs a generous timeout");
  assert.match(audit, /persist-credentials: false/,
    "the audit checkout does not persist credentials");
  assert.match(audit, /matrix:\n        shard: \[0, 1, 2, 3\]/,
    "the audit shards the suite roster");
  assert.match(audit, /socket-workspace\.mjs --check-backend/,
    "the audit uses the same private socket workspace as the other ACP runs");
  assert.match(audit, /node scripts\/ci\/acp-legacy-coverage\.mjs --report --shard "\$\{\{ matrix\.shard \}\}\/4"/,
    "each shard publishes the derived report");
  assert.match(audit, /node scripts\/ci\/acp-legacy-coverage\.mjs --run --shard "\$\{\{ matrix\.shard \}\}\/4"/,
    "each shard executes its derived suite list");
  assert.doesNotMatch(audit, /\bnode\s+(?:--experimental-vm-modules\s+)?--test\b/,
    "the audit must not invoke node --test directly with a possibly empty argument list");
  assert.doesNotMatch(audit, /--test-name-pattern|--test-skip/,
    "the audit must not filter the grandfathered suites");
  assert.match(audit, /actions\/upload-artifact@[0-9a-f]{40}/,
    "a failed scheduled run leaves an uploaded report artifact");
  assert.match(audit, /if: always\(\)/, "the evidence upload and triage note run after a failure");
  assert.match(audit, /triage requirement/i,
    "the workflow states the triage requirement for a red scheduled run");
  // The documented opt-in flags reach the audit through dispatch input.
  assert.match(workflow, /workflow_dispatch:\n    inputs:\n      opt_in:/,
    "the audit exposes an opt-in input for prepared runners");
  assert.match(audit, /AUDIT_OPT_IN: \$\{\{ inputs\.opt_in \}\}/,
    "the dispatched opt-in list reaches the audit step");
  assert.match(audit, /opt_in=\(--opt-in "\$AUDIT_OPT_IN"\)/,
    "an empty opt-in list passes no flag");
  assert.match(audit, /--report --shard "\$\{\{ matrix\.shard \}\}\/4" "\$\{opt_in\[@\]}"/,
    "the report receives the opt-in list");
  assert.match(audit, /--run --shard "\$\{\{ matrix\.shard \}\}\/4" "\$\{opt_in\[@\]}"/,
    "the run receives the opt-in list");

  const expected = Object.keys(manifest.sha256).sort();
  assert.ok(expected.length > 0, "the audit still has grandfathered suites to run");
  const listed = execFileSync(process.execPath, ["scripts/ci/acp-legacy-coverage.mjs", "--list"], {
    cwd: repoRoot, encoding: "utf8",
  }).trim().split(/\s+/).filter(Boolean).sort();
  assert.deepEqual(listed, expected.map((file) => `linux-features/acp-task-ui/${file}`),
    "the audit knows exactly the baseline-excluded suites");
});

test("the legacy audit's shell steps parse after expression rendering and its triage step runs", () => {
  const manifest = JSON.parse(read("scripts/ci/acp-test-coverage-baseline.json"));
  const [workflowFile] = String(manifest.legacyExclusions?.visibilityJob).split("#");
  const workflow = read(`.github/workflows/${workflowFile}`);
  const scripts = shellRunScripts(workflow);
  assert.ok(scripts.length >= 4, "the audit workflow declares its shell steps");
  for (const [index, script] of scripts.entries()) {
    const first = script.split("\n").find((line) => line.trim() !== "") ?? "";
    // GitHub expressions use `${{ ... }}`; `${matrix.shard}` is a bash bad
    // substitution at run time, so reject the unrendered dot form statically
    // before the parse check (which cannot see expansion errors).
    assert.doesNotMatch(script, /\$\{(?:matrix|inputs|steps|needs|env|github|secrets)\.[^}]*\}/,
      `shell step ${index + 1} uses an unrendered GitHub dot expression: ${first.trim()}`);
    assert.equal(bashParseStatus(renderWorkflowExpressions(script)), 0,
      `shell step ${index + 1} does not parse: ${first.trim()}`);
  }

  const triage = scripts.find((script) => script.includes("GITHUB_STEP_SUMMARY"));
  assert.ok(triage, "the audit publishes its triage summary");
  const rendered = renderWorkflowExpressions(triage);
  assert.match(rendered, /acp-legacy-audit-0 artifact/,
    "the shard expression renders before bash reads the step");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-audit-triage-"));
  try {
    const summary = path.join(root, "summary.md");
    const result = spawnSync("bash", ["-e", "-o", "pipefail"], {
      input: rendered, encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(result.status, 0, `the triage step fails its own shell: ${result.stderr}`);
    const written = fs.readFileSync(summary, "utf8");
    assert.match(written, /### ACP legacy audit — shard 0\/4/,
      "the triage summary names the rendered shard");
    assert.match(written, /acp-legacy-audit-0 artifact/,
      "the triage summary names the uploaded artifact");
    // Negative control: the pre-fix raw `${matrix.shard}` form must fail when
    // the step actually runs (bash reports the bad substitution at expansion
    // time; a parse-only check cannot see it).
    const legacy = rendered.replace("acp-legacy-audit-0 artifact",
      "acp-legacy-audit-${matrix.shard} artifact");
    assert.notEqual(legacy, rendered);
    const legacySummary = path.join(root, "legacy-summary.md");
    const legacyResult = spawnSync("bash", ["-e", "-o", "pipefail"], {
      input: legacy, encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: legacySummary },
    });
    assert.notEqual(legacyResult.status, 0,
      "a raw dot substitution must fail the step at run time");
    assert.match(String(legacyResult.stderr), /bad substitution/,
      "the failure is the expected bash bad substitution");
    const legacyWritten = fs.existsSync(legacySummary) ? fs.readFileSync(legacySummary, "utf8") : "";
    assert.doesNotMatch(legacyWritten, /artifact/,
      "the broken step never writes the artifact line");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the legacy audit runs each suite with its own timeout and reports reasoned skips", async () => {
  const { auditInvocations, coverageReportLines, legacyExcludedSuites, parseOptIn, parseShard,
    runAudit, shardSuites, CLI_DEPENDENT_SUITES } = await import("./acp-legacy-coverage.mjs");
  assert.deepEqual(auditInvocations([]), [],
    "an empty exclusion list must never become an argument-free node --test");
  assert.deepEqual(auditInvocations(null), []);
  const [invocation] = auditInvocations([{ path: "linux-features/acp-task-ui/host-example.test.mjs" }]);
  assert.equal(invocation.command, process.execPath);
  assert.deepEqual(invocation.args, ["--test", "--test-concurrency=1", "--test-timeout=600000",
    "linux-features/acp-task-ui/host-example.test.mjs"],
  "the audit passes an explicit suite path and never relies on Node's cwd discovery");
  assert.ok(invocation.timeoutMs >= 600000, "each suite gets its own wall-clock timeout");

  const spawned = [];
  assert.deepEqual(runAudit([], { spawn: (...args) => { spawned.push(args); } }),
    { skipped: true, status: 0, ran: 0 });
  assert.equal(spawned.length, 0, "the empty audit spawns no Node process");
  assert.deepEqual(runAudit([{ path: "a" }, { path: "b" }],
    { spawn: () => ({ status: 0 }) }), { skipped: false, status: 0, ran: 2 });
  assert.deepEqual(runAudit([{ path: "a" }], { spawn: () => ({ error: { code: "ETIMEDOUT" } }) }),
    { skipped: false, status: 124, ran: 1, failedSuite: "a" });
  assert.equal(runAudit([{ path: "a" }, { path: "b" }], { spawn: () => ({ status: 3 }) }).status, 3);

  const emptyReport = coverageReportLines([], { visibilityJob: "acp-legacy-audit.yml#legacy-audit" });
  assert.equal(emptyReport.lines.length, 1,
    "an empty exclusion list still prints a report without needing a first suite");
  assert.match(emptyReport.lines[0], /^0 CI-excluded ACP suite\(s\)/);
  assert.doesNotMatch(emptyReport.lines[0], /missing visibility job/);

  // CLI-dependent suites are reasoned skips by default: their documented
  // opt-in flag is the only thing that selects them.
  const roster = legacyExcludedSuites();
  for (const [file, entry] of Object.entries(CLI_DEPENDENT_SUITES)) {
    assert.ok(roster.some((suite) => suite.file === file), `${file} is not in the legacy roster`);
    assert.ok(entry.reason.trim().length >= 40, `${file} needs a concrete skip reason`);
    assert.match(entry.optInEnv, /^CODEX_[A-Z0-9_]+$/, `${file} needs a documented opt-in flag`);
    // The documented flag must be the one the suite itself checks, or the
    // opt-in path would select a suite that still skips.
    assert.ok(fs.readFileSync(path.join(repoRoot, "linux-features/acp-task-ui", file), "utf8")
      .includes(entry.optInEnv), `${file} does not check its documented ${entry.optInEnv}`);
  }
  const runnable = roster.filter((suite) => suite.skipReason == null);
  const dependency = roster.filter((suite) => suite.skipReason != null);
  assert.ok(dependency.length > 0, "the roster still records CLI-dependent suites");
  const defaultInvocations = auditInvocations(roster, { env: {} });
  assert.deepEqual(defaultInvocations.map((entry) => entry.suite.file), runnable.map((suite) => suite.file),
    "the provider-free default runs only suites with no installed-runtime need");
  assert.ok(defaultInvocations.every((entry) => entry.env === undefined),
    "default suites keep the caller environment");
  const grokSuite = dependency.find((suite) => suite.file === "host-grok-real-host.test.mjs");
  assert.equal(grokSuite.optInEnv, "CODEX_GROK_NATIVE_PREPARATION");
  const envOpted = auditInvocations(roster, { env: { CODEX_GROK_NATIVE_PREPARATION: "1" } });
  assert.deepEqual(envOpted.map((entry) => entry.suite.file).sort(),
    [...runnable.map((suite) => suite.file), "host-grok-real-host.test.mjs"].sort(),
    "an exported flag selects exactly its suite");
  assert.equal(envOpted.find((entry) => entry.suite.file === "host-grok-real-host.test.mjs")
    .env.CODEX_GROK_NATIVE_PREPARATION, "1",
  "the opted-in child gets the documented flag in its environment");
  assert.deepEqual(auditInvocations([grokSuite], { env: { CODEX_GROK_NATIVE_PREPARATION: "0" } }), [],
    "a flag value other than 1 does not opt in");
  const argOpted = auditInvocations(roster, { env: {}, optIn: parseOptIn("CODEX_QWEN_NATIVE_PREPARATION") });
  assert.ok(argOpted.some((entry) => entry.suite.file === "host-qwen-real-host.test.mjs"));
  assert.equal(argOpted.length, runnable.length + 1, "the CLI selector adds exactly its suite");
  assert.throws(() => parseOptIn("CODEX_NOT_A_REAL_FLAG"), /unknown suite flag/);

  // Report lines distinguish an active opt-in from a reasoned skip.
  const grok = coverageReportLines(roster.filter((suite) => suite.file === "host-grok-real-host.test.mjs"),
    { visibilityJob: "acp-legacy-audit.yml#legacy-audit" });
  assert.match(grok.lines[0], /reasoned skip: needs an installed Grok CLI/);
  const grokOpted = coverageReportLines(roster.filter((suite) => suite.file === "host-grok-real-host.test.mjs"),
    { visibilityJob: "acp-legacy-audit.yml#legacy-audit" }, null,
    { optIn: parseOptIn("CODEX_GROK_NATIVE_PREPARATION") });
  assert.match(grokOpted.lines[0], /opted in: CODEX_GROK_NATIVE_PREPARATION=1/);
  assert.match(grokOpted.lines.at(-1), /1 run because their documented opt-in flag is set/);

  // A real audit run passes the flag through to the spawned suite.
  const auditCalls = [];
  assert.deepEqual(runAudit([grokSuite], { env: {}, optIn: parseOptIn("CODEX_GROK_NATIVE_PREPARATION"),
    spawn: (...args) => { auditCalls.push(args); return { status: 0 }; } }),
  { skipped: false, status: 0, ran: 1 });
  assert.equal(auditCalls[0][2].env.CODEX_GROK_NATIVE_PREPARATION, "1");

  // The shards partition the runnable roster exactly once.
  const shard = parseShard("1/2");
  const union = [0, 1].flatMap((index) => auditInvocations(shardSuites(roster, { index, count: 2 }), { env: {} })
    .map((entry) => entry.suite.file));
  assert.deepEqual([...union].sort(), runnable.map((suite) => suite.file).sort(),
    "the shards partition every runnable suite without overlap");
  assert.throws(() => parseShard("2/2"), /out of range/);
  assert.throws(() => parseShard("nope"), /--shard/);
});

test("ACP suite coverage ignores comments and echo commands", () => {
  const source = `# node --test linux-features/acp-task-ui/fake.test.mjs\n` +
    `echo node --test linux-features/acp-task-ui/also-fake.test.mjs\n` +
    `node --test linux-features/acp-task-ui/real.test.mjs`;
  assert.deepEqual(executedAcpSuites(source), ["linux-features/acp-task-ui/real.test.mjs"]);
});

test("CI reaches current-checkout host and build-evidence regressions", () => {
  const source = job(read(".github/workflows/ci.yml"), "source-and-node");
  for (const file of ["host-current-checkout.test.mjs", "host-current-checkout-target.test.mjs",
    "host-assigned-folder.test.mjs", "host-assigned-workspace.test.mjs", "host-project-context.test.mjs",
    "host-agent-tools-split.test.js", "host-opencode-runtime.test.mjs", "child-task-store-v2.test.mjs",
    "host-plan-approval-store.test.mjs", "startup-scheduling.test.mjs",
    "child-task-journal.test.mjs", "host-output-sink.test.mjs",
    "host-child-task-service.test.mjs", "host-peek-child-task.test.mjs",
    "host-observe-child-task.test.mjs",
    "host-auto-resume.test.mjs", "host-responsive-followup.test.mjs",
    "host-recovery-transfer.integration.test.mjs", "host-live-usage.test.mjs",
    "host-mcode-trusted-host.test.mjs", "host-qwen-trusted-host.test.mjs", "host-opencode-trusted-host.test.mjs",
    "host-trusted-host-selection.test.mjs", "host-codex-adapter.test.mjs", "host-pi-trusted-host.test.mjs",
    "host-usage-locator.test.mjs", "host-codex-diagnostics-integration.test.mjs", "host-qwen-cancellation.test.mjs",
    "host-trusted-host-multi-selection.test.mjs", "host-diagnostics.test.mjs", "host-grant-diagnostics.test.mjs",
    "host-durable-recovery.test.mjs",
    "host-isolated-worktree-reuse.test.mjs", "host-isolated-worktree-recovery.test.mjs",
    "host-isolated-worktree-authority.test.mjs", "host-recovery-policy.test.mjs",
    "child-task-store.test.mjs", "host-writer-release.test.mjs", "host-writer-release-producer.test.mjs",
    "host-checkout-reuse-recovery.test.mjs", "host-shutdown.test.mjs", "host-session-supervisor.test.mjs",
    "host-writer-scope.test.mjs", "host-report-line.test.mjs",
    "host-system-runtime.test.mjs", "host-codex-system.test.mjs", "host-pi-system.test.mjs",
    "host-agent-config.test.mjs", "host-session-home.test.mjs", "host-auth-refresh.test.mjs",
    "host-council-busy-workhorse.test.mjs", "host-child-transfer-ledger.test.mjs",
    "host-agy-adapter.test.mjs", "host-deepseek-adapter.test.mjs", "host-deepseek.test.mjs",
    "host-muse-runtime.test.mjs",
    "host-mcode-runtime.test.mjs", "host-mimo-catalog-sandbox.test.mjs", "host-staged-closure.test.mjs",
    "host-catalog-lease.test.mjs", "host-trusted-host-preflight-write.test.mjs",
    "host-source-digest-closure.test.mjs", "host-tool-staging.test.mjs", "host-owner-mcp-broker.test.mjs",
    "host-trusted-host-mcp.test.mjs", "host-trusted-host-launch.test.mjs", "host-trusted-host-scopes.test.mjs",
    "host-trusted-host-recovery.integration.test.mjs"]) {
    const target = `linux-features/acp-task-ui/${file}`;
    assert.ok(fs.existsSync(path.join(repoRoot, target)), `${target} does not exist`);
    const commands = source.replace(/\\\r?\n/g, " ").split("\n").map(line => line.trim());
    assert.ok(commands.some(line => line.startsWith("node --test ") && line.split(/\s+/).includes(target)), file);
  }
  for (const suite of ["scripts.test_build_runner", "scripts.test_preserve_build_evidence", "scripts.test_owner_terminal"]) {
    assert.ok(source.includes(suite), suite);
  }
  assert.match(source, /apt-get install -y --no-install-recommends[^\n]*\bbubblewrap\b/);
  assert.match(source, /node scripts\/acp\/stage-adapters\.mjs --only tools/);
  assert.match(source, /node --experimental-vm-modules --test scripts\/lib\/build-workflow-durable-state\.test\.mjs/);
});

test("normal CI and container smoke run local package verification policy regressions", () => {
  const suite = "scripts/lib/install-verification.test.js";
  // CI runs it through the guarded runner (checked above), smoke directly.
  assert.ok(guardedTestFiles().includes(suite), `run-node-checks.sh must execute ${suite}`);
  const commands = read("tests/scripts_smoke.sh").replace(/\\\r?\n/g, " ").split("\n").map(line => line.trim());
  assert.ok(commands.some(line => line.startsWith("node --test ") && line.split(/\s+/).includes(suite)),
    `the container smoke entrypoint must execute ${suite}`);
  const core = read("scripts/ci/container-entrypoint.sh").split("run_core() {", 2)[1].split("\n}", 1)[0];
  assert.match(core, /bash tests\/scripts_smoke\.sh/);
});

test("official Linux validation runs fully on every pull request but not hourly", () => {
  const workflow = read(".github/workflows/upstream-build-app.yml");
  assert.doesNotMatch(workflow, /^  schedule:/m);
  assert.match(workflow, /^  pull_request:\s*\n  push:/m);
  assert.match(workflow, /^      - \.github\/workflows\/upstream-build-app\.yml$/m);
  const signedBaseline = job(workflow, "signed-baseline");
  assert.match(signedBaseline, /architecture: \[amd64, arm64\]/);
  assert.match(signedBaseline, /name: Build required default baseline/);
  assert.match(signedBaseline, /report\.enabledFeatures\.length !== 0/);
  assert.match(signedBaseline, /requiredPatchNamesForProfile\("upstream-build"\)/);
  assert.match(signedBaseline, /report\.patches\.length !== required\.size/);
  assert.match(signedBaseline, /!required\.has\(patch\.name\)/);
  assert.match(signedBaseline, /patch\.ciPolicy !== "required-upstream"/);
  assert.match(signedBaseline, /patch\.sourceKind !== "core"/);
  assert.match(signedBaseline, /patch\.status !== "applied"/);
  assert.match(signedBaseline, /preservedByteForByte !== \(required\.size === 0\)/);
  assert.match(signedBaseline, /report\.upstreamAppAsar\?\.sha256 !== upstreamSha256/);
  assert.match(signedBaseline, /report\.outputAppAsar\?\.sha256 !== outputSha256/);
  assert.match(signedBaseline, /required\.size === 0/);
  assert.match(signedBaseline, /unexpected required default patch report/);
  assert.doesNotMatch(signedBaseline, /shell-env-startup/);
  assert.match(signedBaseline, /validate-patch-report\.js/);
  assert.match(signedBaseline, /--profile upstream-build/);
  assert.match(signedBaseline, /name: Test required core patches against the signed bundle/);
  assert.match(
    signedBaseline,
    /dpkg-deb --fsys-tarfile "\$package" \| \\\s+tar -xf - -C "\$asar_dir" --strip-components=4 \\\s+\.\/usr\/lib\/chatgpt\/ChatGPT \\\s+\.\/usr\/lib\/chatgpt\/resources\/app\.asar \\\s+\.\/usr\/lib\/chatgpt\/resources\/app\.asar\.unpacked/,
  );
  assert.match(signedBaseline, /asar="\$asar_dir\/resources\/app\.asar"/);
  assert.match(signedBaseline, /test -x "\$asar_dir\/ChatGPT"/);
  assert.match(signedBaseline, /test -s "\$asar"/);
  assert.match(signedBaseline, /test -d "\$asar\.unpacked"/);
  assert.match(signedBaseline, /echo "asar=\$asar" >> "\$GITHUB_OUTPUT"/);
  assert.match(signedBaseline, /echo "app_dir=\$asar_dir" >> "\$GITHUB_OUTPUT"/);
  assert.match(signedBaseline, /echo "executable=\$asar_dir\/ChatGPT" >> "\$GITHUB_OUTPUT"/);
  assert.doesNotMatch(signedBaseline, /dpkg-deb -x/);
  assert.equal(
    (signedBaseline.match(/trap 'rm -rf "\$(?:extracted_asar|fix_root|runtime_metadata)"' EXIT/g) || []).length,
    6,
  );
  assert.match(signedBaseline, /CODEX_SIGNED_EXTRACTED_APP="\$extracted_asar"/);
  assert.match(signedBaseline, /corePatchDescriptors\(\)/);
  assert.match(signedBaseline, /ciPolicy \}\) => ciPolicy === "required-upstream"/);
  assert.match(signedBaseline, /path\.join\(path\.dirname\(sourcePath\), "test\.js"\)/);
  assert.match(signedBaseline, /if \(tests\.length > 0\)/);
  assert.doesNotMatch(signedBaseline, /tests\.length === 0 \|\|/);
  assert.doesNotMatch(
    signedBaseline,
    /scripts\/patches\/core\/[^\s"']+\/test\.js/,
  );
  assert.match(signedBaseline, /name: Require signed renderer dependency regression/);
  assert.doesNotMatch(
    signedBaseline,
    /name: Require signed renderer dependency regression\n\s+if:/,
  );
  assert.match(signedBaseline, /EXPECTED_SIGNED_VERSION: \$\{\{ inputs\.version \}\}/);
  assert.match(
    signedBaseline,
    /EXPECTED_SIGNED_REPOSITORY_PATH: \$\{\{ matrix\.architecture == 'amd64' && inputs\.amd64_repository_path \|\| inputs\.arm64_repository_path \}\}/,
  );
  assert.match(
    signedBaseline,
    /EXPECTED_SIGNED_SHA256: \$\{\{ matrix\.architecture == 'amd64' && inputs\.amd64_sha256 \|\| inputs\.arm64_sha256 \}\}/,
  );
  assert.match(signedBaseline, /process\.env\.GITHUB_EVENT_NAME === "workflow_dispatch"/);
  assert.match(signedBaseline, /signed renderer regression is not bound to the expected campaign/);
  assert.match(
    signedBaseline,
    /"\$\{\{ steps\.upstream\.outputs\.asar \}\}"/,
  );
  assert.match(signedBaseline, /for \(const directory of \["", "async"\]\)/);
  assert.match(signedBaseline, /expected rspack async webview chunks in webview\/assets\/async/);
  assert.match(signedBaseline, /statically imports missing/);
  assert.match(signedBaseline, /the import scan is stale/);
  assert.match(signedBaseline, /webview chunks restored a static import cycle/);
  assert.doesNotMatch(signedBaseline, /authed-route|app-primary/);
  assert.doesNotMatch(signedBaseline, /\b\d{2}\.\d{3}\.\d{5}\b/);
  assert.doesNotMatch(
    signedBaseline,
    /pool\/main\/c\/chatgpt\/chatgpt_[^\s"']+\.deb/,
  );
  assert.doesNotMatch(signedBaseline, /\b[0-9a-f]{64}\b/);
  assert.match(
    signedBaseline,
    /verify-official-linux-features\.js \\\s+"\$extracted_asar" \\\s+"\$\{\{ steps\.upstream\.outputs\.app_dir \}\}"/,
  );
  assert.match(
    signedBaseline,
    /name: Validate the Nix ELF contract against the official payload[\s\S]*?env:\n          CODEX_INSTALL_DIR:.*matrix\.architecture[\s\S]*?nix\/elf-runtime\.cjs fix[\s\S]*?nix\/elf-runtime\.cjs audit/,
  );
  assert.match(
    signedBaseline,
    /nix\/elf-runtime\.cjs validate-upstream[\s\S]*?--root "\$CODEX_INSTALL_DIR"[\s\S]*?--arch "\$\{\{ matrix\.architecture \}\}"/,
  );
  assert.match(
    signedBaseline,
    /matrix:\n        architecture: \[amd64, arm64\][\s\S]*?name: Qualify Watchbound against the signed runtime executable\n        run:/,
  );
  assert.match(
    signedBaseline,
    /official_asar="\$\(realpath -- "\$\{\{ steps\.upstream\.outputs\.asar \}\}"\)"[\s\S]*?@electron\/asar extract-file \\\s+"\$official_asar" \\\s+package\.json[\s\S]*?test -s "\$runtime_metadata\/package\.json"[\s\S]*?"\$runtime_metadata" \\\s+"\$\{\{ steps\.upstream\.outputs\.executable \}\}" \\\s+"\$\{\{ matrix\.architecture \}\}"/,
  );
  assert.match(signedBaseline, /validateArtifactManifest\(manifest\)/);
  assert.match(
    signedBaseline,
    /validateTargetRuntime\(\s+process\.argv\[2\],[\s\S]*?process\.argv\[3\],\s+\)/,
  );
  assert.match(
    signedBaseline,
    /runtime\.qualification !== "signed-runtime-executable"/,
  );

  const packageMatrix = job(workflow, "package-matrix");
  assert.match(packageMatrix, /architecture: amd64/);
  assert.match(packageMatrix, /architecture: arm64/);
  assert.match(packageMatrix, /\.\/scripts\/build-deb\.sh/);
  assert.match(packageMatrix, /\.\/scripts\/build-rpm\.sh/);
  assert.match(packageMatrix, /\.\/scripts\/build-pacman\.sh/);
  assert.match(packageMatrix, /\.\/scripts\/build-appimage\.sh/);

  const dockFeatureAlone = job(workflow, "dock-icon-feature-alone");
  assert.match(
    dockFeatureAlone,
    /ref: \$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/,
  );
  assert.match(dockFeatureAlone, /"enabled": \["ui-tweaks"\]/);
  assert.match(dockFeatureAlone, /"dockIcon": \{ "enabled": true \}/);
  assert.match(dockFeatureAlone, /EXPECTED_RELEASE_ID: \$\{\{ inputs\.release_id \}\}/);
  assert.match(dockFeatureAlone, /EXPECTED_VERSION: \$\{\{ inputs\.version \}\}/);
  assert.match(
    dockFeatureAlone,
    /EXPECTED_REPOSITORY_PATH: \$\{\{ inputs\.amd64_repository_path \}\}/,
  );
  assert.match(dockFeatureAlone, /EXPECTED_SHA256: \$\{\{ inputs\.amd64_sha256 \}\}/);
  assert.match(dockFeatureAlone, /process\.env\.GITHUB_EVENT_NAME === "workflow_dispatch"/);
  assert.match(dockFeatureAlone, /metadata\.version !== process\.env\.EXPECTED_VERSION/);
  assert.match(
    dockFeatureAlone,
    /metadata\.repositoryPath !== process\.env\.EXPECTED_REPOSITORY_PATH/,
  );
  assert.match(dockFeatureAlone, /metadata\.sha256 !== process\.env\.EXPECTED_SHA256/);
  assert.match(dockFeatureAlone, /Dock icon package does not match the dispatched campaign/);
  assert.match(
    dockFeatureAlone,
    /--require-applied feature:ui-tweaks:appearance-dock-icon-main-process/,
  );
  assert.match(
    dockFeatureAlone,
    /--require-applied feature:ui-tweaks:appearance-dock-icon-settings-row/,
  );
  assert.match(dockFeatureAlone, /Expected Dock descriptors 2\/2 applied/);
  assert.match(dockFeatureAlone, /scripts\/lib\/upstream-linux-package\.js/);
  assert.match(
    dockFeatureAlone,
    /--key-base64 assets\/openai-codex-linux-repository-key\.gpg\.base64/,
  );
  assert.match(dockFeatureAlone, /\.\/install\.sh "\$package"/);
  assert.match(
    dockFeatureAlone,
    /find "\$payload" -mindepth 1 -maxdepth 1 -printf '%f\\n'/,
  );
  assert.doesNotMatch(dockFeatureAlone, /find "\$payload"[^\n]+-type f/);
  assert.match(dockFeatureAlone, /test ! -L "\$payload\/\$resource"/);
  for (const sourceComparison of [
    /cmp "\$upstream_root\/usr\/lib\/chatgpt\/resources\/icon-chatgpt\.png" "\$payload\/icon-chatgpt\.png"/,
    /cmp assets\/codex-linux\.png "\$payload\/icon-codex-dark-color\.png"/,
    /cmp assets\/codex-linux\.png "\$payload\/icon-codex-light\.png"/,
    /cmp linux-features\/ui-tweaks\/sync-desktop-icon\.sh "\$payload\/sync-desktop-icon\.sh"/,
    /cmp linux-features\/ui-tweaks\/sync-desktop-icon\.sh "\$hook"/,
  ]) {
    assert.match(dockFeatureAlone, sourceComparison);
  }
  assert.match(dockFeatureAlone, /test -x "\$payload\/sync-desktop-icon\.sh"/);
  assert.match(dockFeatureAlone, /ui-tweaks-dock-icon-cleanup\.sh/);
  assert.match(dockFeatureAlone, /test -x "\$hook"/);
});

test("install-deps workflow covers apt and pacman Rust bootstrap", () => {
  const workflow = read(".github/workflows/install-deps.yml");
  assert.match(workflow, /^      - scripts\/lib\/install-deps-rust\.sh$/m);
  assert.match(workflow, /^      - tests\/install_deps_pacman_rust_matrix\.sh$/m);

  const apt = job(workflow, "apt-node-bootstrap");
  for (const image of [
    "docker.io/library/ubuntu:22.04",
    "docker.io/library/ubuntu:24.04",
    "docker.io/library/debian:12",
  ]) {
    assert.match(apt, new RegExp(image.replaceAll(".", "\\.")));
  }

  const pacman = job(workflow, "pacman-rust-bootstrap");
  assert.match(pacman, /docker\.io\/library\/archlinux:latest/);
  assert.match(pacman, /CODEX_RUN_ARCH_INSTALL_DEPS_MATRIX: "1"/);
  assert.match(pacman, /bash tests\/install_deps_pacman_rust_matrix\.sh/);
  for (const rustState of [
    "working-distro-cargo",
    "rustup-without-toolchain",
    "neither-rust-nor-rustup",
    "shadowed-user-local-proxy",
  ]) {
    assert.match(pacman, new RegExp(`^          - ${rustState}$`, "m"));
  }
});

test("Community profile isolation is validated alone against the signed package", () => {
  const workflow = read(".github/workflows/upstream-build-app.yml");
  const feature = job(workflow, "community-profile-isolation-feature-alone");
  assert.match(
    feature,
    /ref: \$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/,
  );
  assert.match(feature, /"enabled": \["community-profile-isolation"\]/);
  assert.match(feature, /scripts\/lib\/upstream-linux-package\.js/);
  assert.match(feature, /\.\/install\.sh "\$package"/);
  assert.match(
    feature,
    /node --test linux-features\/community-profile-isolation\/test\.js/,
  );
  assert.match(feature, /CODEX_ELECTRON_USER_DATA_PATH/);

  const signedBaseline = job(workflow, "signed-baseline");
  assert.match(
    signedBaseline,
    /Test profile isolation, Computer Use and account menu against the signed bundle/,
  );
  assert.match(
    signedBaseline,
    /CODEX_SIGNED_EXTRACTED_APP="\$extracted_asar"/,
  );
  assert.match(
    signedBaseline,
    /node --test linux-features\/community-profile-isolation\/test\.js/,
  );
  const logicalBaseline = signedBaseline.replace(/\\\r?\n[ \t]*/g, " ");
  const signedCommands = logicalBaseline.match(
    /CODEX_SIGNED_EXTRACTED_APP="\$extracted_asar"[ \t]+node --test[ \t]+[^\r\n]+/g,
  ) ?? [];
  const computerUseCommand = signedCommands.find((command) =>
    command.includes("linux-features/computer-use-linux/unified.test.js"));
  assert.ok(computerUseCommand, "Computer Use tests must use the signed extracted app");
  const testPaths = computerUseCommand.split("node --test")[1].trim().split(/\s+/);
  assert.ok(testPaths.every((value) => /^linux-features\/[\w./-]+\.js$/.test(value)));
  for (const file of [
    "linux-features/computer-use-linux/unified.test.js",
    "linux-features/computer-use-linux/resume.test.js",
    "linux-features/computer-use-linux/current-signed.test.js",
    "linux-features/computer-use-linux/native-applications.test.js",
    "linux-features/account-switcher/test.js",
  ]) {
    assert.ok(testPaths.includes(file), `${file} must run in the signed baseline`);
  }
});

test("official Linux metadata expires after seven days", () => {
  const workflow = read(".github/workflows/upstream-build-app.yml");
  const signedBaseline = job(workflow, "signed-baseline");
  assert.match(signedBaseline, /name: official-linux-\$\{\{ matrix\.architecture \}\}-metadata/);
  assert.match(signedBaseline, /retention-days: 7/);
});

test("signed upstream baseline exercises the task-list decoder hook", () => {
  const baseline = job(read(".github/workflows/upstream-build-app.yml"), "signed-baseline");
  const resolve = baseline.indexOf("name: Resolve signed package");
  const check = baseline.indexOf("name: Verify task-list hook against the signed app");
  assert.ok(resolve >= 0 && check > resolve, "the hook check must follow signed package resolution");
  assert.match(baseline, /CODEX_TASK_LIST_INSTALLED_ASAR: \$\{\{ steps\.upstream\.outputs\.asar \}\}/);
  assert.match(baseline, /test -s "\$CODEX_TASK_LIST_INSTALLED_ASAR"/);
  assert.match(baseline, /node --test linux-features\/live-task-list\/core-hook\.test\.js/);
  assert.match(baseline, /node --test linux-features\/live-task-list\/core-hook\.test\.js linux-features\/live-task-list\/main-bridge\.test\.js/);
});

test("official Linux gate fails closed unless every dependency succeeds", () => {
  const workflow = read(".github/workflows/upstream-build-app.yml");
  const gate = job(workflow, "official-linux-gate");
  assert.match(
    gate,
    /^  official-linux-gate:\n    if: \$\{\{ always\(\) \}\}\n    needs:\n      - signed-baseline\n      - package-matrix\n      - community-profile-isolation-feature-alone\n      - dock-icon-feature-alone\n      - watchdog\n    runs-on:/,
  );

  for (const [dependency, resultVariable] of [
    ["signed-baseline", "SIGNED_BASELINE_RESULT"],
    ["package-matrix", "PACKAGE_MATRIX_RESULT"],
    ["community-profile-isolation-feature-alone", "COMMUNITY_PROFILE_ISOLATION_FEATURE_ALONE_RESULT"],
    ["dock-icon-feature-alone", "DOCK_ICON_FEATURE_ALONE_RESULT"],
    ["watchdog", "WATCHDOG_RESULT"],
  ]) {
    assert.match(
      gate,
      new RegExp(
        `^          ${resultVariable}: \\$\\{\\{ needs\\.${dependency}\\.result \\}\\}$`,
        "m",
      ),
    );
    assert.match(
      gate,
      new RegExp(`^          test "\\$${resultVariable}" = success$`, "m"),
    );
  }
});

test("Nix pin refresh is watchdog-dispatched and campaign-bound", () => {
  const workflow = read(".github/workflows/update-official-linux-pins.yml");
  assert.doesNotMatch(workflow, /^  schedule:/m);
  for (const input of [
    "release_id",
    "expected_main_sha",
    "version",
    "amd64_repository_path",
    "amd64_sha256",
    "arm64_repository_path",
    "arm64_sha256",
  ]) {
    assert.match(workflow, new RegExp(`^      ${input}:$`, "m"));
  }
  assert.match(workflow, /^  actions: write$/m);
  assert.match(workflow, /Require the accepted commit to be current main/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /gh api "repos\/\$GITHUB_REPOSITORY\/commits\/main" --jq \.sha/);
  assert.match(workflow, /ref: \$\{\{ inputs\.expected_main_sha \}\}/);
  assert.match(workflow, /codex\/official-linux-pins-\$\{RELEASE_ID:0:12\}/);
  assert.match(workflow, /dispatch_if_missing ci\.yml/);
  assert.match(workflow, /dispatch_if_missing upstream-build-app\.yml/);
  assert.match(workflow, /Official-Linux-Release-ID:/);
  assert.match(workflow, /nix build \.#checks\.x86_64-linux\.nix-runtime --no-link/);
  assert.match(workflow, /--force-with-lease=refs\/heads\/\$branch:\$remote_head/);
  assert.match(workflow, /git rev-parse 'FETCH_HEAD\^\{tree\}'/);
  assert.match(workflow, /--head "\$GITHUB_REPOSITORY_OWNER:\$branch"/);
});

test("manual official Linux validation accepts an exact campaign", () => {
  const workflow = read(".github/workflows/upstream-build-app.yml");
  assert.match(workflow, /run-name:.*Official Linux campaign.*inputs\.release_id/);
  for (const input of ["release_id", "version", "amd64_sha256", "arm64_sha256"]) {
    assert.match(workflow, new RegExp(`^      ${input}:$`, "m"));
  }
  assert.equal((workflow.match(/^        required: true$/gm) || []).length, 6);
  assert.match(workflow, /Require the dispatched signed campaign/);
  assert.match(workflow, /resolved signed package does not match the dispatched campaign/);
  assert.match(workflow, /Resolve and bind the two-architecture campaign/);
  assert.match(workflow, /actual\.releaseId !== expected\.EXPECTED_RELEASE_ID/);
  const packageMatrix = job(workflow, "package-matrix");
  assert.match(packageMatrix, /Resolve exact package matrix input/);
  assert.match(packageMatrix, /package matrix input does not match the dispatched campaign/);
  assert.match(packageMatrix, /\.\/install\.sh "\$\{\{ steps\.upstream\.outputs\.package \}\}"/);
});

test("every tracked .test.mjs is CI-run, audited, or explicitly opt-in", () => {
  const workflow = read(".github/workflows/ci.yml");
  const executed = executedMjsTestFiles(workflow);
  // The smoke entrypoint runs in regular CI as well.
  for (const file of executedMjsTestFiles(read("tests/scripts_smoke.sh"))) executed.add(file);
  const manifest = JSON.parse(read("scripts/ci/acp-test-coverage-baseline.json"));
  const legacy = new Set(Object.keys(manifest.sha256 ?? {})
    .map((file) => `linux-features/acp-task-ui/${file}`));
  const allowlist = JSON.parse(read(COVERAGE_ALLOWLIST));
  const optInLive = allowlist.optInLive ?? {};
  const pendingRepair = allowlist.pendingRepair ?? {};
  const optIn = new Set([...Object.keys(optInLive), ...Object.keys(pendingRepair)]);
  for (const [category, entries] of [["optInLive", optInLive], ["pendingRepair", pendingRepair]]) {
    for (const [file, reason] of Object.entries(entries)) {
      assert.ok(trackedMjsTestFiles().includes(file),
        `the ${category} allowlist names a missing suite: ${file}`);
      assert.ok(typeof reason === "string" && reason.trim().length >= 40,
        `the ${category} entry for ${file} needs a concrete reason`);
      assert.ok(!executed.has(path.normalize(file)) && !legacy.has(file),
        `${file} is allowlisted but already CI-run or in the legacy audit roster`);
    }
  }
  const tracked = trackedMjsTestFiles();
  const unaccounted = unaccountedTests({ tracked, executed, legacy, optIn });
  assert.deepEqual(unaccounted, [],
    "register each tracked .test.mjs in ci.yml, the legacy audit roster, or the opt-in allowlist");
  // Negative control: a new unregistered suite fails; an explicit opt-in
  // live test passes without needing a CI runner.
  assert.deepEqual(unaccountedTests({ tracked: ["scripts/unregistered.test.mjs"],
    executed: new Set(), legacy: new Set(), optIn: new Set() }),
  ["scripts/unregistered.test.mjs"]);
  assert.deepEqual(unaccountedTests({ tracked: ["scripts/acp/research-tools/project-search-live.test.mjs"],
    executed: new Set(), legacy: new Set(),
    optIn: new Set(["scripts/acp/research-tools/project-search-live.test.mjs"]) }), []);
});

test("the scripts/acp runner line is pinned and deleting it fails the coverage guard", () => {
  const workflow = read(".github/workflows/ci.yml");
  const pinned = "node --test --test-concurrency=1 --test-timeout=600000 scripts/acp/*.test.mjs";
  assert.ok(commandLines(workflow).some((line) => line.includes(pinned)),
    "CI must keep the serial scripts/acp runner line");
  const executed = executedMjsTestFiles(workflow);
  const representative = "scripts/acp/core-recovery.test.mjs";
  assert.ok(trackedMjsTestFiles().includes(representative));
  assert.ok(executed.has(representative), "the scripts/acp runner covers its directory");
  const without = executedMjsTestFiles(workflow.replace(pinned, ""));
  const manifest = JSON.parse(read("scripts/ci/acp-test-coverage-baseline.json"));
  const legacy = new Set(Object.keys(manifest.sha256 ?? {})
    .map((file) => `linux-features/acp-task-ui/${file}`));
  const unaccounted = unaccountedTests({ tracked: trackedMjsTestFiles(), executed: without,
    legacy, optIn: new Set() });
  assert.ok(unaccounted.includes(representative),
    "deleting the scripts/acp runner must leave its suites unaccounted");
});

test("a changed legacy roster digest needs promotion or a dated rationale", () => {
  const file = "host-example.test.mjs";
  assert.equal(legacyDigestIssue({ file, currentDigest: "frozen", frozenDigest: "frozen" }), null);
  const silent = legacyDigestIssue({ file, currentDigest: "changed", frozenDigest: "frozen" });
  assert.match(String(silent), /promote it to CI or record a dated per-entry rationale/);
  assert.equal(legacyDigestIssue({ file, currentDigest: "changed", frozenDigest: "frozen",
    rationale: { date: "2026-11-16", reason: "the legacy suite gained a focused regression test" } }), null);
  assert.match(String(legacyDigestIssue({ file, currentDigest: "changed", frozenDigest: "frozen",
    rationale: { date: "soon", reason: "the legacy suite gained a focused regression test" } })), /dated/);
  assert.match(String(legacyDigestIssue({ file, currentDigest: "changed", frozenDigest: undefined })),
    /no frozen digest/);
  // A real suite edited beside its re-pinned digest is the round-two defect:
  // the guard must reject the pair, not accept the new digest as the truth.
  const realFile = "host-grok-auth.test.mjs";
  const frozen = JSON.parse(read(LEGACY_ROSTER)).sha256[realFile];
  const edited = createHash("sha256")
    .update(read(`linux-features/acp-task-ui/${realFile}`) + "\n// edited suite\n").digest("hex");
  assert.notEqual(edited, frozen);
  assert.match(String(legacyDigestIssue({ file: realFile, currentDigest: edited, frozenDigest: frozen })),
    /promote it to CI or record a dated per-entry rationale/);
});
