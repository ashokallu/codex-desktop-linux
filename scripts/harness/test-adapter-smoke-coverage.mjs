#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const checker = path.join(import.meta.dirname, "check-adapter-smoke-coverage.js");
const registry = path.join(repoRoot, "scripts/harness/adapter-smoke-contracts.md");
const documentation = path.join(
  repoRoot,
  ".codex/skills/cross-harness-workflow/references/direct-collaboration.md",
);

function run(candidateRegistry = registry, candidateDocumentation = documentation) {
  return spawnSync(process.execPath, [
    checker,
    "--repo-root",
    repoRoot,
    "--registry",
    candidateRegistry,
    "--documentation",
    candidateDocumentation,
  ], { encoding: "utf8" });
}

function withFixture(transform, callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-smoke-coverage."));
  try {
    const file = path.join(directory, "registry.md");
    fs.writeFileSync(file, transform(fs.readFileSync(registry, "utf8")), { mode: 0o600 });
    callback(file, directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("accepts the complete canonical registry", () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.contract_ids.length, 5);
});

test("rejects deletion of a required contract", () => {
  withFixture(
    (source) => source.replace('"id": "pi"', '"id": "pi-renamed"'),
    (file) => {
      const result = run(file);
      assert.equal(result.status, 1, result.stderr || result.stdout);
      const report = JSON.parse(result.stdout);
      assert(report.errors.includes("missing required adapter contract: pi"));
      assert(report.errors.includes("unknown adapter contract: pi-renamed"));
    },
  );
});

test("rejects an empty decision dimension", () => {
  withFixture(
    (source) => source.replace(
      '"positive": ["one bounded call returns non-empty output and structured usage without exceeding the selected post-request threshold"]',
      '"positive": []',
    ),
    (file) => {
      const result = run(file);
      assert.equal(result.status, 1, result.stderr || result.stdout);
      const report = JSON.parse(result.stdout);
      assert(report.errors.includes("claude.positive must be a non-empty string array"));
    },
  );
});

test("rejects documentation that omits an adapter", () => {
  withFixture((source) => source, (file, directory) => {
    const docsFile = path.join(directory, "direct-collaboration.md");
    fs.writeFileSync(
      docsFile,
      fs.readFileSync(documentation, "utf8").replace(
        "`scripts/harness/agent-call-grok.sh`",
        "`scripts/harness/missing-grok.sh`",
      ),
      { mode: 0o600 },
    );
    const result = run(file, docsFile);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert(report.errors.includes(
      "direct collaboration does not register: scripts/harness/agent-call-grok.sh",
    ));
  });
});
