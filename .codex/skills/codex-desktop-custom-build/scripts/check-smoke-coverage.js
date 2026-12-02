#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

function parseArgs(argv) {
  const values = {
    buildInfo: "/opt/rosterloom/.codex-linux/build-info.json",
    registry: path.resolve(__dirname, "../references/feature-smoke-contracts.md"),
  };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value == null) throw new Error(`Missing value for ${flag}`);
    if (flag === "--build-info") values.buildInfo = value;
    else if (flag === "--registry") values.registry = value;
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return values;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readRegistry(file) {
  const source = fs.readFileSync(file, "utf8");
  const matches = [...source.matchAll(/```smoke-contracts-json\n([\s\S]*?)\n```/gu)];
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one smoke-contracts-json block, found ${matches.length}`);
  }
  return JSON.parse(matches[0][1]);
}

function validateContracts(contracts) {
  if (!Array.isArray(contracts)) return ["registry must be an array"];
  const errors = [];
  const seen = new Set();
  const requiredArrays = ["prerequisites", "sideEffects", "proof", "cleanup", "blocked"];
  const allowed = new Set(["id", ...requiredArrays, "optionalLimitations"]);
  for (const [index, contract] of contracts.entries()) {
    if (contract == null || typeof contract !== "object" || Array.isArray(contract)) {
      errors.push(`contract[${index}] must be an object`);
      continue;
    }
    const extraFields = Object.keys(contract).filter((key) => !allowed.has(key));
    if (extraFields.length > 0) {
      errors.push(`contract[${index}] has unsupported fields: ${extraFields.join(", ")}`);
    }
    if (typeof contract.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/u.test(contract.id)) {
      errors.push(`contract[${index}] has invalid id`);
    } else if (seen.has(contract.id)) {
      errors.push(`duplicate contract id: ${contract.id}`);
    } else {
      seen.add(contract.id);
    }
    for (const field of requiredArrays) {
      if (!Array.isArray(contract[field]) || contract[field].length === 0 ||
          contract[field].some((value) => typeof value !== "string" || value.trim() === "")) {
        errors.push(`${contract.id ?? `contract[${index}]`}.${field} must be a non-empty string array`);
      }
    }
    if (!Array.isArray(contract.optionalLimitations) ||
        contract.optionalLimitations.some((value) => typeof value !== "string" || value.trim() === "")) {
      errors.push(`${contract.id ?? `contract[${index}]`}.optionalLimitations must be a string array`);
    }
  }
  return errors;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const buildInfo = readJson(options.buildInfo);
  const enabled = buildInfo?.linuxFeatures?.enabled;
  if (!Array.isArray(enabled) || enabled.some((id) => typeof id !== "string")) {
    throw new Error("build-info linuxFeatures.enabled must be a string array");
  }
  const contracts = readRegistry(options.registry);
  const errors = validateContracts(contracts);
  const contractIds = contracts
    .filter((contract) => contract && typeof contract.id === "string")
    .map((contract) => contract.id);
  const missing = [...new Set(enabled)].filter((id) => !contractIds.includes(id)).sort();
  const extra = [...new Set(contractIds)].filter((id) => !enabled.includes(id)).sort();
  const duplicateEnabled = enabled.filter((id, index) => enabled.indexOf(id) !== index);
  if (duplicateEnabled.length > 0) {
    errors.push(`duplicate enabled feature ids: ${[...new Set(duplicateEnabled)].join(", ")}`);
  }
  const ok = errors.length === 0 && missing.length === 0;
  process.stdout.write(`${JSON.stringify({
    schema_version: 1,
    ok,
    build_info: path.resolve(options.buildInfo),
    registry: path.resolve(options.registry),
    enabled: [...enabled].sort(),
    contract_ids: [...new Set(contractIds)].sort(),
    missing,
    extra,
    errors,
  }, null, 2)}\n`);
  if (!ok) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
