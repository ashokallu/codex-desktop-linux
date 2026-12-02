import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { REQUIRED_SCENARIOS } from "./lab/required-scenarios.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ACP_ROOT = resolve(REPO_ROOT, "scripts/acp");
const GUARDED_NODE_ARGS = Object.freeze([
  "--permission",
  `--allow-fs-read=${ACP_ROOT}`,
  "--allow-fs-read=/proc",
  "--allow-child-process",
  "--allow-worker",
  "--disable-warning=SecurityWarning",
  "--import",
  resolve(ACP_ROOT, "lab/effect-guard.mjs"),
]);

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

function runLab() {
  const result = spawnSync(process.execPath, [...GUARDED_NODE_ARGS, "scripts/acp/run-lab.mjs"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {},
    timeout: 30_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("the Phase A lab emits one exact deterministic and provider-free packet", () => {
  const first = runLab();
  const second = runLab();

  assert.deepEqual(second, first);
  const { packetSha256, ...packetBody } = first;
  assert.equal(
    packetSha256,
    createHash("sha256").update(JSON.stringify(stableValue(packetBody))).digest("hex"),
  );
  assert.deepEqual(first.scenarioInventory, {
    required: 34,
    executed: 34,
    passed: 34,
    failed: 0,
    independentInventoryMatched: true,
  });
  assert.deepEqual(first.scenarios.map(({ id }) => id), REQUIRED_SCENARIOS);
  assert.equal(first.scenarios.every(({ status }) => status === "PASS"), true);
  assert.equal(first.deterministicRerun, true);
  assert.deepEqual(first.determinismMismatches, []);
  assert.equal(first.mode, "strict-final");
  assert.equal(first.pipelineState, "mechanism-proved");
  assert.equal(first.mechanismResult, "MECHANISM_PROVED_PORT_REQUIRED");
  assert.equal(first.schemaPin.localMetadataVerified, true);
  assert.equal(first.schemaPin.localSchemaVerified, true);
  assert.equal(first.schemaPin.schemaMethodCount, 23);
  assert.deepEqual(first.negativeProof, {
    ambientEnvironmentEmpty: true,
    childProcessRestricted: true,
    filesystemWritesDenied: true,
    moduleGraphAllowlisted: true,
    networkApisDenied: true,
    providerModulesDenied: true,
    processScope: "bounded inert lab tree only",
  });
  assert.deepEqual(Object.keys(first.sourceMap).sort(), [
    "controlCore",
    "effectGuard",
    "mechanismLab",
    "operationalRollback",
    "processSupervisor",
    "protocolBinding",
    "schemaArtifact",
    "schemaPin",
    "schemaValidation",
    "transportSeam",
  ]);
  assert.deepEqual(Object.keys(first.scenarioMatrix), ["success", "failure", "process"]);
  assert.equal(first.omittedBoundaries.length, 5);
  assert.equal(first.productionPortMap.validationReviewIntegration, "parent owner");
  assert.equal(first.proofCeiling.proved.includes("independent security review"), true);
  assert.equal(first.proofCeiling.pendingVerification.includes("independent security review"), false);
});

test("the lab refuses an unguarded run", () => {
  const result = spawnSync(process.execPath, ["scripts/acp/run-lab.mjs"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {},
    timeout: 5_000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PHASE_A_EFFECT_GUARD_REQUIRED|permissioned effect guard/);
});

test("the effect guard denies network APIs and provider modules before use", () => {
  for (const source of [
    "await fetch('https://example.invalid')",
    "await import('./scripts/acp/opencode-adapter.mjs')",
    "process.getBuiltinModule('node:fs')",
  ]) {
    const result = spawnSync(process.execPath, [...GUARDED_NODE_ARGS, "--input-type=module", "--eval", source], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {},
      timeout: 5_000,
    });
    assert.notEqual(result.status, 0, source);
    assert.match(result.stderr, /PHASE_A_EFFECT_BOUNDARY|denied/, source);
  }
});
