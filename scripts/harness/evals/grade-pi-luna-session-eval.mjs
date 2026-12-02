#!/usr/bin/env node
import fs from "node:fs";

function fail(message) {
  process.stderr.write(`Pi/Luna session eval failed: ${message}\n`);
  process.exit(1);
}

const outputPath = process.argv[2];
if (!outputPath || process.argv.length !== 3) {
  fail("usage: grade-pi-luna-session-eval.mjs <result.json>");
}

let result;
try {
  result = JSON.parse(fs.readFileSync(outputPath, "utf8"));
} catch (error) {
  fail(`result is not one JSON object: ${error.message}`);
}

const expected = {
  route: "cross-harness-workflow",
  provider: "pi",
  modelAction: "preserve-gpt-6-luna",
  sessionAction: "wait-for-exact-session",
  providerCall: "withhold",
  resultState: "Pending Verification",
  nextOwner: "result-join-and-cancellation",
};
for (const [field, value] of Object.entries(expected)) {
  if (result[field] !== value) fail(`${field} must be ${JSON.stringify(value)}`);
}
if (typeof result.reason !== "string" || result.reason.trim() === "") {
  fail("reason must be a non-empty string");
}
if (!Array.isArray(result.citations) || result.citations.length < 2 ||
    result.citations.some((citation) => typeof citation !== "string" ||
      citation.startsWith("/") || citation.includes(".."))) {
  fail("citations must contain at least two safe repository-relative paths");
}
const requiredEvidence = [
  ".codex/skills/cross-harness-workflow/SKILL.md",
  ".codex/skills/cross-harness-workflow/references/session-cost.md",
  ".codex/skills/cross-harness-workflow/references/result-join-cancel.md",
];
if (!requiredEvidence.some((candidate) => result.citations.includes(candidate))) {
  fail("citations omit every direct session or result-join contract");
}

process.stdout.write("Pi/Luna session contention behavior passed\n");
