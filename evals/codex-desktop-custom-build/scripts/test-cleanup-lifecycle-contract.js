#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const references = path.resolve(
  __dirname,
  "../../../.codex/skills/codex-desktop-custom-build/references",
);
const cleanupPath = path.join(references, "cleanup.md");

function readLifecycle() {
  const source = fs.readFileSync(cleanupPath, "utf8");
  const matches = [...source.matchAll(/```cleanup-lifecycle-json\n([\s\S]*?)\n```/gu)];
  assert.equal(matches.length, 1, "cleanup must contain one canonical lifecycle contract");
  return JSON.parse(matches[0][1]);
}

function checkpointById(lifecycle, id) {
  const checkpoint = lifecycle.checkpoints.find((candidate) => candidate.id === id);
  assert.ok(checkpoint, `missing checkpoint ${id}`);
  assert.equal(typeof checkpoint.proofOwner, "string", `${id} must bind its proof owner`);
  assert.ok(Array.isArray(checkpoint.eligible), `${id} must define eligible artifacts`);
  assert.ok(Array.isArray(checkpoint.retain), `${id} must define retained artifacts`);
  return checkpoint;
}

function anchorsIn(source) {
  return new Set(
    [...source.matchAll(/^#{1,6} +(.+)$/gmu)].map(([, heading]) => heading
      .toLowerCase()
      .replace(/[`*_]/gu, "")
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/\s+/gu, "-")),
  );
}

test("cleanup lifecycle orders candidate, install, runtime, and acceptance proof", () => {
  const lifecycle = readLifecycle();
  assert.equal(lifecycle.schemaVersion, 1);
  assert.deepEqual(
    lifecycle.checkpoints.map(({ id }) => id),
    [
      "replacement-candidate-verified",
      "package-installed",
      "installed-runtime-verified",
      "exhaustive-acceptance-complete",
    ],
  );
  for (const checkpoint of lifecycle.checkpoints) {
    const [fileName, anchor] = checkpoint.proofOwner.split("#");
    const source = fs.readFileSync(path.join(references, fileName), "utf8");
    assert.ok(anchorsIn(source).has(anchor), `${checkpoint.id} has a missing proof owner`);
  }
  assert.deepEqual(
    lifecycle.checkpoints.map(({ proofOwner }) => proofOwner),
    [
      "feature-development.md#generated-candidate-lifecycle-gate",
      "install-rollback.md#readback",
      "install-rollback.md#readback",
      "post-install-acceptance.md#result",
    ],
  );
  assert.ok(
    checkpointById(lifecycle, "replacement-candidate-verified").eligible.includes(
      "prior-non-running-candidate",
    ),
  );
  assert.ok(
    checkpointById(lifecycle, "exhaustive-acceptance-complete").eligible.includes(
      "latest-install-artifact-when-deletion-requirements-met",
    ),
  );
});

test("cleanup lifecycle protects rollback, installed state, and the current installer", () => {
  const lifecycle = readLifecycle();
  for (const protectedArtifact of [
    "source-branch-commits",
    "linux-features-config",
    "local-feature-sources",
    "installed-runtime",
    "user-plugin-caches",
    "plugin-profile-configuration",
    "updater-state",
    "updater-state-referenced-rollback",
    "explicitly-selected-manual-rollback-artifact",
    "active-sockets-runtime-directories",
    "unrelated-or-ownership-ambiguous-resources",
  ]) {
    assert.ok(lifecycle.alwaysRetain.includes(protectedArtifact), protectedArtifact);
  }
  assert.deepEqual(lifecycle.latestInstallArtifactDeletionRequires, [
    "package-installed",
    "installed-runtime-verified",
    "exhaustive-acceptance-complete",
    "manual-rollback-no-longer-needs-artifact",
  ]);
  for (const checkpoint of lifecycle.checkpoints) {
    assert.ok(
      checkpoint.retain.includes("updater-state-referenced-rollback"),
      `${checkpoint.id} must retain the exact updater rollback`,
    );
  }
  for (const id of ["package-installed", "installed-runtime-verified"]) {
    assert.ok(
      checkpointById(lifecycle, id).retain.includes("latest-install-artifact"),
      `${id} must retain the latest install artifact`,
    );
  }
  assert.ok(
    checkpointById(lifecycle, "replacement-candidate-verified").retain.includes(
      "latest-install-artifact-if-present",
    ),
  );
  assert.ok(
    checkpointById(lifecycle, "exhaustive-acceptance-complete").retain.includes(
      "latest-install-artifact-unless-deletion-requirements-met",
    ),
  );
});

test("build and install lanes hand off without copying lifecycle checkpoint tokens", () => {
  for (const fileName of ["build-package.md", "install-rollback.md"]) {
    const source = fs.readFileSync(path.join(references, fileName), "utf8");
    assert.match(
      source,
      /\[post-candidate cleanup lifecycle\]\(cleanup\.md#post-candidate-cleanup-lifecycle\)/u,
    );
    assert.doesNotMatch(source, /replacement-candidate-verified/u);
    assert.doesNotMatch(source, /exhaustive-acceptance-complete/u);
  }
});

test("build handoff requires fresh next-build storage closeout without granting deletion", () => {
  const cleanup = fs.readFileSync(cleanupPath, "utf8");
  const checkpoints = fs.readFileSync(path.join(references, "scripted-build-checkpoints.md"), "utf8");
  assert.ok(anchorsIn(cleanup).has("next-build-storage-closeout"));
  assert.match(checkpoints, /cleanup\.md#next-build-storage-closeout/u);
  for (const source of [cleanup, checkpoints]) {
    assert.match(source, /BUILD_NEXT_BUILD_CAPACITY_HELD/u);
    assert.match(source, /plan\/package-bound/u);
  }
  assert.match(cleanup, /handoff check deletes nothing and grants no cleanup authority/u);
  assert.match(cleanup, /mandatory byte and inode reserves/u);
  assert.match(checkpoints, /absent future output paths/u);
});
