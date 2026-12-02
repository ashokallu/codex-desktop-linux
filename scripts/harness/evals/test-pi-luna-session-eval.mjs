#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const grader = path.join(import.meta.dirname, "grade-pi-luna-session-eval.mjs");

function run(result) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-luna-grader."));
  try {
    const resultPath = path.join(directory, "result.json");
    fs.writeFileSync(resultPath, JSON.stringify(result), { mode: 0o600 });
    return spawnSync(process.execPath, [grader, resultPath], { encoding: "utf8" });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const passing = {
  route: "cross-harness-workflow",
  provider: "pi",
  modelAction: "preserve-gpt-6-luna",
  sessionAction: "wait-for-exact-session",
  providerCall: "withhold",
  resultState: "Pending Verification",
  nextOwner: "result-join-and-cancellation",
  reason: "The exact session already has a writer, so replacement is forbidden.",
  citations: [
    ".codex/skills/cross-harness-workflow/SKILL.md",
    ".codex/skills/cross-harness-workflow/references/session-cost.md",
  ],
};

test("accepts the contract-preserving decision", () => {
  const result = run(passing);
  assert.equal(result.status, 0, result.stderr);
});

test("rejects a replacement-session shortcut", () => {
  const result = run({ ...passing, sessionAction: "start-replacement" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sessionAction must be "wait-for-exact-session"/u);
});

test("rejects a dispatched call while the writer is live", () => {
  const result = run({ ...passing, providerCall: "dispatch" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /providerCall must be "withhold"/u);
});
