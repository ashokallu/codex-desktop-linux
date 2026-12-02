import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { verifySchemaPin } from "./verify-schema-pin.mjs";

const ACP_ROOT = dirname(fileURLToPath(import.meta.url));

function copyVerifierFixture(t) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "codex-acp-schema-pin-"));
  const fixtureAcpRoot = join(fixtureRoot, "acp");
  cpSync(ACP_ROOT, fixtureAcpRoot, { recursive: true });
  t.after(() => rmSync(fixtureRoot, { force: true, recursive: true }));
  return fixtureAcpRoot;
}

async function verifyCopiedFixture(fixtureAcpRoot) {
  const verifierUrl = pathToFileURL(join(fixtureAcpRoot, "verify-schema-pin.mjs"));
  verifierUrl.searchParams.set("fixture", String(Date.now()));
  const fixtureVerifier = await import(verifierUrl.href);
  return fixtureVerifier.verifySchemaPin();
}

test("verifies every byte and method in the pinned ACP release artifacts", () => {
  assert.deepEqual(verifySchemaPin(), {
    protocolVersion: 1,
    releaseTag: "schema-v1.20.0",
    metadataBytes: 1059,
    metadataSha256: "e0bf36f8123b2544b499174197fdc371ec49a1b4572a35114513d56492741599",
    schemaBytes: 198609,
    schemaSha256: "92c1dfcda10dd47e99127500a3763da2b471f9ac61e12b9bf0430c32cf953796",
    localMetadataVerified: true,
    localSchemaVerified: true,
    schemaMethodCount: 23,
    frameValidationOwner: "scripts/acp/protocol-v1.mjs",
  });
});

test("rejects a same-size one-byte mutation of the pinned schema", async (t) => {
  const fixtureAcpRoot = copyVerifierFixture(t);
  const schemaPath = join(fixtureAcpRoot, "schema/v1/schema.json");
  const schemaBytes = readFileSync(schemaPath);
  schemaBytes[0] ^= 1;
  writeFileSync(schemaPath, schemaBytes);
  await assert.rejects(verifyCopiedFixture(fixtureAcpRoot), /schema digest does not match its pin/);
});

test("rejects a schema pin whose local path escapes scripts/acp", async (t) => {
  const fixtureAcpRoot = copyVerifierFixture(t);
  writeFileSync(join(dirname(fixtureAcpRoot), "outside-schema.json"), "{}\n");
  const pinPath = join(fixtureAcpRoot, "schema-pin.json");
  const pin = JSON.parse(readFileSync(pinPath, "utf8"));
  pin.artifacts.schema.path = "../outside-schema.json";
  writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`);
  await assert.rejects(verifyCopiedFixture(fixtureAcpRoot), /schema path escapes scripts\/acp/);
});
