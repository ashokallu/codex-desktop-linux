import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { projectPiMetaCredential } from "./host-pi-meta-auth.mjs";

const marker = { type: "oauth", access: "fixture-access", refresh: "fixture-refresh" };

async function fixture(callback) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-meta-auth-test-"));
  const authFile = path.join(root, "auth.json");
  const runRoot = path.join(root, "run");
  await mkdir(runRoot, { mode: 0o700 });
  try { await callback({ authFile, runRoot, root }); }
  finally { await rm(root, { recursive: true, force: false }); }
}

test("projects only the current Meta subscription credential", async () => fixture(async ({ authFile, runRoot }) => {
  const now = 1_000_000;
  await writeFile(authFile, JSON.stringify({
    "xai": { type: "oauth", access: "other-secret" },
    meta: { ...marker, expires: now + 15 * 60_000 },
  }), { mode: 0o600 });
  const projection = await projectPiMetaCredential({ authFile, runRoot, now });
  assert.equal(projection.providerId, "meta");
  assert.equal(projection.remainingMsAtProjection, 15 * 60_000);
  const stored = JSON.parse(await readFile(projection.destination, "utf8"));
  assert.deepEqual(Object.keys(stored), ["meta"]);
  assert.deepEqual(stored.meta, { ...marker, refresh: "", expires: now + 15 * 60_000 });
  assert.notEqual(stored.meta.refresh, marker.refresh);
  await assert.rejects(projectPiMetaCredential({ authFile, runRoot, now }), /already exists/);
}));

test("rejects expired, malformed, non-private, or non-exact credential sources", async () => fixture(async ({ authFile, runRoot }) => {
  const now = 1_000_000;
  await writeFile(authFile, JSON.stringify({ meta: { ...marker, expires: now + 9 * 60_000 } }), { mode: 0o600 });
  await assert.rejects(projectPiMetaCredential({ authFile, runRoot, now }), /not ready/);
  await writeFile(authFile, JSON.stringify({ meta: { ...marker, expires: now + 11 * 60_000,
    unexpected: "field" } }), { mode: 0o600 });
  await assert.rejects(projectPiMetaCredential({ authFile, runRoot, now }), /not ready/);
  await writeFile(authFile, JSON.stringify({ meta: { ...marker, expires: now + 11 * 60_000 } }));
  await chmod(authFile, 0o644);
  await assert.rejects(projectPiMetaCredential({ authFile, runRoot, now }), /private and exact/);
}));
