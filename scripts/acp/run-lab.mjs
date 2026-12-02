#!/usr/bin/env node

import { createHash } from "node:crypto";

import { REQUIRED_SCENARIOS } from "./lab/required-scenarios.mjs";
import { SCENARIOS } from "./lab/scenarios.mjs";
import { verifySchemaPin } from "./verify-schema-pin.mjs";

const effectGuard = globalThis.__CODEX_ACP_PHASE_A_EFFECT_GUARD__;
if (!effectGuard) {
  const error = new Error(
    "Phase A lab requires the permissioned effect guard; use the command documented in scripts/acp/README.md",
  );
  error.code = "PHASE_A_EFFECT_GUARD_REQUIRED";
  throw error;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

function stableJson(value) {
  return JSON.stringify(stableValue(value));
}

function verifyInventory() {
  const required = [...REQUIRED_SCENARIOS].sort();
  const registered = SCENARIOS.map(({ id }) => id).sort();
  if (new Set(registered).size !== registered.length) throw new Error("scenario registry contains duplicate ids");
  if (stableJson(required) !== stableJson(registered)) {
    throw new Error(`scenario inventory mismatch: required=${required.join(",")} registered=${registered.join(",")}`);
  }
}

async function executePass() {
  const rows = [];
  for (const scenario of SCENARIOS) {
    try {
      const observables = await scenario.run();
      rows.push({ id: scenario.id, class: scenario.class, status: "PASS", observables });
    } catch (error) {
      rows.push({
        id: scenario.id,
        class: scenario.class,
        status: "FAIL",
        error: { code: error.code ?? error.name ?? "ERROR", message: error.message },
      });
    }
  }
  return rows;
}

verifyInventory();
const schemaPin = verifySchemaPin();
const firstPass = await executePass();
const secondPass = await executePass();
const determinismMismatches = firstPass
  .filter((row, index) => stableJson(row) !== stableJson(secondPass[index]))
  .map(({ id }) => id);
const deterministic = determinismMismatches.length === 0;
const failed = firstPass.filter((row) => row.status !== "PASS");
const scenarioMatrix = Object.fromEntries(
  ["success", "failure", "process"].map((scenarioClass) => [
    scenarioClass,
    firstPass.filter((row) => row.class === scenarioClass).map((row) => row.id),
  ]),
);
const packetBody = {
  schemaVersion: 1,
  phase: "FR-10 Phase A",
  mode: "strict-final",
  pipelineState: "mechanism-proved",
  mechanismResult: failed.length === 0 && deterministic ? "MECHANISM_PROVED_PORT_REQUIRED" : "HYPOTHESIS_REJECTED",
  schemaPin,
  scenarioInventory: {
    required: REQUIRED_SCENARIOS.length,
    executed: firstPass.length,
    passed: firstPass.length - failed.length,
    failed: failed.length,
    independentInventoryMatched: true,
  },
  deterministicRerun: deterministic,
  determinismMismatches,
  sourceMap: {
    controlCore: "scripts/acp/core.mjs",
    protocolBinding: "scripts/acp/protocol-v1.mjs",
    schemaValidation: "scripts/acp/schema-v1-validator.mjs",
    schemaPin: "scripts/acp/schema-pin.json",
    schemaArtifact: "scripts/acp/schema/v1/schema.json",
    transportSeam: "scripts/acp/in-memory-transport.mjs",
    mechanismLab: "scripts/acp/lab/scenarios.mjs",
    processSupervisor: "scripts/acp/lab/supervisor.mjs",
    effectGuard: "scripts/acp/lab/effect-guard.mjs",
    operationalRollback: "scripts/controller/",
  },
  scenarioMatrix,
  scenarios: firstPass,
  negativeProof: {
    ...effectGuard,
    processScope: "bounded inert lab tree only",
  },
  omittedBoundaries: [
    "provider selection, authentication, invocation, and admission",
    "provider-enforced spend and domain-restricted egress",
    "writable repository worktree allocation and isolation",
    "production CLI and Desktop host ports",
    "packaging, installation, restart, and live acceptance",
  ],
  productionPortMap: {
    sharedCore: "reuse scripts/acp core, protocol, and evidence contracts",
    providerAdapter: "later Phase B owner",
    repositoryAllocation: "later Phase C consuming-repository owner",
    cliHost: "later production port owner",
    desktopHost: "optional later Phase D feature owner",
    validationReviewIntegration: "parent owner",
  },
  proofCeiling: {
    proved: [
      "provider-free control-core mechanism",
      "pinned metadata integrity and executable frame validation",
      "bounded inert descendant supervision",
      "strict-final adjacent unit and regression tests",
      "independent security review",
    ],
    pendingVerification: [
      "provider adapter admission and real provider process topology",
      "repository worktree isolation and parent joins",
      "CLI and Desktop production ports",
    ],
  },
};
const packetSha256 = createHash("sha256").update(stableJson(packetBody)).digest("hex");
const packet = { ...packetBody, packetSha256 };

process.stdout.write(`${JSON.stringify(packet, null, 2)}\n`);
if (failed.length > 0 || !deterministic) process.exitCode = 1;
