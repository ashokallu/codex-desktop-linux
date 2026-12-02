import assert from "node:assert/strict";
import { test } from "node:test";

import { readFreshXaiOauthAccess, requireFreshXaiOauthEntry } from "./host-opencode-xai-auth.mjs";

const NOW = 1_800_000_000_000;

test("xAI OAuth projection contains only a fresh access token, never refresh", () => {
  const entry = { type: "oauth", access: "fake-access", refresh: "fake-refresh",
    expires: NOW + 6 * 60_000 };
  assert.deepEqual(requireFreshXaiOauthEntry(entry, NOW), {
    type: "oauth-access", access: "fake-access", expires: entry.expires });
  assert.equal(Object.hasOwn(requireFreshXaiOauthEntry(entry, NOW), "refresh"), false);
});

test("xAI OAuth projection fails closed for stale, absent, wrong-type and malformed entries", () => {
  const valid = { type: "oauth", access: "fake-access", refresh: "fake-refresh",
    expires: NOW + 6 * 60_000 };
  for (const entry of [null, {}, { ...valid, type: "api" },
    { ...valid, access: "" }, { ...valid, access: "a\0b" },
    { ...valid, refresh: "" }, { ...valid, refresh: "a\0b" },
    { ...valid, expires: NOW + 5 * 60_000 }, { ...valid, expires: "later" },
    { ...valid, expires: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => requireFreshXaiOauthEntry(entry, NOW),
      /OpenCode xAI OAuth access is absent or expires/);
  }
  assert.throws(() => requireFreshXaiOauthEntry(valid, Number.NaN), /valid clock/);
});

test("xAI OAuth projection uses the staged private-file reader only", () => {
  const entry = { type: "oauth", access: "fake-access", refresh: "fake-refresh",
    expires: NOW + 6 * 60_000 };
  let selected = null;
  const projected = readFreshXaiOauthAccess("/private/auth.json", (file) => {
    selected = file;
    return { auth: { xai: entry } };
  }, NOW);
  assert.equal(selected, "/private/auth.json");
  assert.equal(projected.access, "fake-access");
  assert.throws(() => readFreshXaiOauthAccess("relative", () => ({ auth: { xai: entry } }), NOW),
    /absolute private auth file/);
  assert.throws(() => readFreshXaiOauthAccess("/private/auth.json", null, NOW),
    /staged private-file reader/);
});
