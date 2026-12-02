#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REQUIRED_ADAPTERS = new Map([
  ["claude", "scripts/harness/agent-call-claude.sh"],
  ["codex", "scripts/harness/agent-call-codex.sh"],
  ["grok", "scripts/harness/agent-call-grok.sh"],
  ["muse", "scripts/harness/agent-call-muse.sh"],
  ["pi", "scripts/harness/agent-call-pi.sh"],
]);
const REQUIRED_ARRAYS = [
  "prerequisites",
  "sideEffects",
  "positive",
  "rejection",
  "interruption",
  "proof",
  "cleanup",
  "blocked",
];
const ALLOWED_FIELDS = new Set([
  "id",
  "entrypoint",
  ...REQUIRED_ARRAYS,
  "optionalLimitations",
]);

function parseArgs(argv) {
  const repoRoot = path.resolve(__dirname, "../..");
  const values = {
    repoRoot,
    registry: path.join(repoRoot, "scripts/harness/adapter-smoke-contracts.md"),
    documentation: path.join(
      repoRoot,
      ".codex/skills/cross-harness-workflow/references/direct-collaboration.md",
    ),
  };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value == null) throw new Error(`Missing value for ${flag}`);
    if (flag === "--repo-root") values.repoRoot = path.resolve(value);
    else if (flag === "--registry") values.registry = path.resolve(value);
    else if (flag === "--documentation") values.documentation = path.resolve(value);
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return values;
}

function readRegistry(file) {
  const source = fs.readFileSync(file, "utf8");
  const matches = [
    ...source.matchAll(/```harness-smoke-contracts-json\n([\s\S]*?)\n```/gu),
  ];
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one harness-smoke-contracts-json block, found ${matches.length}`,
    );
  }
  return JSON.parse(matches[0][1]);
}

function isNonEmptyStringArray(value) {
  return Array.isArray(value) && value.length > 0 &&
    value.every((entry) => typeof entry === "string" && entry.trim() !== "");
}

function validateContracts(contracts) {
  if (!Array.isArray(contracts)) return ["registry must be an array"];
  const errors = [];
  const seen = new Set();
  for (const [index, contract] of contracts.entries()) {
    if (contract == null || typeof contract !== "object" || Array.isArray(contract)) {
      errors.push(`contract[${index}] must be an object`);
      continue;
    }
    const label = contract.id ?? `contract[${index}]`;
    const extra = Object.keys(contract).filter((field) => !ALLOWED_FIELDS.has(field));
    if (extra.length > 0) errors.push(`${label} has unsupported fields: ${extra.join(", ")}`);
    if (typeof contract.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/u.test(contract.id)) {
      errors.push(`contract[${index}] has invalid id`);
    } else if (seen.has(contract.id)) {
      errors.push(`duplicate contract id: ${contract.id}`);
    } else {
      seen.add(contract.id);
    }
    if (typeof contract.entrypoint !== "string" ||
        !/^scripts\/harness\/agent-call-[a-z0-9-]+\.sh$/u.test(contract.entrypoint)) {
      errors.push(`${label}.entrypoint must name one adapter wrapper`);
    }
    for (const field of REQUIRED_ARRAYS) {
      if (!isNonEmptyStringArray(contract[field])) {
        errors.push(`${label}.${field} must be a non-empty string array`);
      }
    }
    if (!Array.isArray(contract.optionalLimitations) ||
        contract.optionalLimitations.some(
          (entry) => typeof entry !== "string" || entry.trim() === "",
        )) {
      errors.push(`${label}.optionalLimitations must be a string array`);
    }
  }
  return errors;
}

function discoverAdapters(repoRoot) {
  const directory = path.join(repoRoot, "scripts/harness");
  return fs.readdirSync(directory)
    .filter((name) => /^agent-call-[a-z0-9-]+\.sh$/u.test(name))
    .map((name) => `scripts/harness/${name}`)
    .sort();
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const contracts = readRegistry(options.registry);
  const documentation = fs.readFileSync(options.documentation, "utf8");
  const errors = validateContracts(contracts);
  const actualById = new Map();
  for (const contract of contracts) {
    if (contract && typeof contract.id === "string" && !actualById.has(contract.id)) {
      actualById.set(contract.id, contract.entrypoint);
    }
  }

  for (const [id, entrypoint] of REQUIRED_ADAPTERS) {
    if (!actualById.has(id)) errors.push(`missing required adapter contract: ${id}`);
    else if (actualById.get(id) !== entrypoint) {
      errors.push(`${id}.entrypoint must be ${entrypoint}`);
    }
    const absolute = path.join(options.repoRoot, entrypoint);
    if (!fs.existsSync(absolute)) errors.push(`missing required adapter entrypoint: ${entrypoint}`);
    else if ((fs.statSync(absolute).mode & 0o111) === 0) {
      errors.push(`adapter entrypoint is not executable: ${entrypoint}`);
    }
    if (!documentation.includes(`\`${entrypoint}\``)) {
      errors.push(`direct collaboration does not register: ${entrypoint}`);
    }
  }

  for (const id of actualById.keys()) {
    if (!REQUIRED_ADAPTERS.has(id)) errors.push(`unknown adapter contract: ${id}`);
  }
  const expectedEntrypoints = [...REQUIRED_ADAPTERS.values()].sort();
  const discoveredEntrypoints = discoverAdapters(options.repoRoot);
  for (const entrypoint of expectedEntrypoints.filter(
    (candidate) => !discoveredEntrypoints.includes(candidate),
  )) errors.push(`required adapter not discovered: ${entrypoint}`);
  for (const entrypoint of discoveredEntrypoints.filter(
    (candidate) => !expectedEntrypoints.includes(candidate),
  )) errors.push(`unregistered adapter wrapper: ${entrypoint}`);

  const result = {
    schema_version: 1,
    ok: errors.length === 0,
    registry: options.registry,
    documentation: options.documentation,
    required_ids: [...REQUIRED_ADAPTERS.keys()],
    contract_ids: [...actualById.keys()].sort(),
    discovered_entrypoints: discoveredEntrypoints,
    errors,
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
