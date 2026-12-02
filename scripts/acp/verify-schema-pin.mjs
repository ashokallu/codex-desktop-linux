import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ACP_ROOT = dirname(fileURLToPath(import.meta.url));
const REQUIRED_AGENT_METHODS = [
  "initialize",
  "session_new",
  "session_prompt",
  "session_cancel",
  "session_resume",
  "session_close",
];
const REQUIRED_CLIENT_METHODS = ["session_update", "session_request_permission"];

function fail(message) {
  const error = new Error(message);
  error.code = "SCHEMA_PIN_INVALID";
  throw error;
}
function requireRecord(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`);
  return value;
}

function requireSha256(value, label) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) fail(`${label} must be a lowercase SHA-256`);
  return value;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function resolveOwnedPath(relativePath, label) {
  if (typeof relativePath !== "string" || relativePath.length === 0) fail(`${label} path must be a non-empty string`);
  const candidate = realpathSync(resolve(ACP_ROOT, relativePath));
  const root = `${realpathSync(ACP_ROOT)}${sep}`;
  if (!candidate.startsWith(root)) fail(`${label} path escapes scripts/acp`);
  return candidate;
}

function verifyArtifact(artifact, label) {
  const artifactRecord = requireRecord(artifact, `${label} artifact`);
  requireSha256(artifactRecord.sha256, `${label} artifact digest`);
  if (!Number.isSafeInteger(artifactRecord.bytes) || artifactRecord.bytes < 1) {
    fail(`${label} artifact byte count must be a positive safe integer`);
  }
  const artifactPath = resolveOwnedPath(artifactRecord.path, label);
  const artifactBytes = readFileSync(artifactPath);
  if (statSync(artifactPath).size !== artifactRecord.bytes) fail(`${label} byte count does not match its pin`);
  if (sha256(artifactBytes) !== artifactRecord.sha256) fail(`${label} digest does not match its pin`);
  return artifactBytes;
}

function collectSchemaMethods(value, methods = new Set()) {
  if (value === null || typeof value !== "object") return methods;
  if (typeof value["x-method"] === "string") methods.add(value["x-method"]);
  for (const child of Object.values(value)) collectSchemaMethods(child, methods);
  return methods;
}

export function verifySchemaPin() {
  const pin = requireRecord(JSON.parse(readFileSync(resolve(ACP_ROOT, "schema-pin.json"), "utf8")), "schema pin");
  const release = requireRecord(pin.release, "schema pin release");
  const artifacts = requireRecord(pin.artifacts, "schema pin artifacts");
  const metadataArtifact = requireRecord(artifacts.metadata, "metadata artifact");
  const schemaArtifact = requireRecord(artifacts.schema, "schema artifact");

  if (pin.schemaVersion !== 1 || pin.protocolVersion !== 1) fail("schema pin must declare schemaVersion 1 and protocolVersion 1");
  if (typeof release.tag !== "string" || !release.tag.startsWith("schema-v1.")) fail("release tag is not a stable v1 schema tag");
  if (release.repository !== "https://github.com/agentclientprotocol/agent-client-protocol") {
    fail("release repository is not the canonical ACP repository");
  }
  const releaseRoot = `${release.repository}/releases/download/${release.tag}`;
  if (schemaArtifact.url !== `${releaseRoot}/schema.json`) fail("schema artifact URL does not match the release pin");
  if (metadataArtifact.url !== `${releaseRoot}/meta.json`) fail("metadata artifact URL does not match the release pin");

  const schemaBytes = verifyArtifact(schemaArtifact, "schema");
  const metadataBytes = verifyArtifact(metadataArtifact, "metadata");

  const metadata = requireRecord(JSON.parse(metadataBytes.toString("utf8")), "ACP metadata");
  if (metadata.version !== pin.protocolVersion) fail("metadata protocol version does not match its pin");
  const agentMethods = requireRecord(metadata.agentMethods, "ACP agent methods");
  const clientMethods = requireRecord(metadata.clientMethods, "ACP client methods");
  const protocolMethods = requireRecord(metadata.protocolMethods, "ACP protocol methods");
  for (const name of REQUIRED_AGENT_METHODS) {
    if (typeof agentMethods[name] !== "string" || agentMethods[name].length === 0) fail(`missing agent method ${name}`);
  }
  for (const name of REQUIRED_CLIENT_METHODS) {
    if (typeof clientMethods[name] !== "string" || clientMethods[name].length === 0) fail(`missing client method ${name}`);
  }

  const schema = requireRecord(JSON.parse(schemaBytes.toString("utf8")), "ACP schema");
  if (schema.$schema !== "https://json-schema.org/draft/2020-12/schema" || schema.title !== "Agent Client Protocol") {
    fail("schema identity does not match the pinned ACP release shape");
  }
  const schemaMethods = collectSchemaMethods(schema);
  const metadataMethods = new Set();
  for (const [groupName, group] of Object.entries({ agentMethods, clientMethods, protocolMethods })) {
    for (const [name, method] of Object.entries(group)) {
      if (typeof method !== "string" || method.length === 0) fail(`${groupName}.${name} must be a non-empty string`);
      metadataMethods.add(method);
      if (!schemaMethods.has(method)) fail(`${groupName}.${name} is absent from the pinned schema`);
    }
  }
  if (
    schemaMethods.size !== metadataMethods.size
    || [...schemaMethods].some((method) => !metadataMethods.has(method))
  ) {
    fail("metadata method registry does not exactly match the pinned schema");
  }

  return Object.freeze({
    protocolVersion: pin.protocolVersion,
    releaseTag: release.tag,
    metadataBytes: metadataArtifact.bytes,
    metadataSha256: metadataArtifact.sha256,
    schemaBytes: schemaArtifact.bytes,
    schemaSha256: schemaArtifact.sha256,
    localMetadataVerified: true,
    localSchemaVerified: true,
    schemaMethodCount: schemaMethods.size,
    frameValidationOwner: "scripts/acp/protocol-v1.mjs",
  });
}
