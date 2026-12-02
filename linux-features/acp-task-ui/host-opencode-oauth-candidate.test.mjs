import assert from "node:assert/strict";
import { test } from "node:test";

import { inspectFreshOpenCodeOauthAccess, requireCurrentOpenCodeOauthModel,
  withFreshOpenCodeOauthAccess } from "./host-opencode-oauth-candidate.mjs";

const NOW = 1_800_000_000_000;
const listing = { observedAt: new Date(NOW).toISOString(), models: [
  { id: "xai/grok-current" }, { id: "openai/gpt-current" },
  { id: "deepseek/deepseek-v4-flash" },
] };

test("OpenCode OAuth source candidate takes current models without granting callability", () => {
  const xai = requireCurrentOpenCodeOauthModel("xai", "xai/grok-current", listing, NOW);
  const openai = requireCurrentOpenCodeOauthModel("openai", "openai/gpt-current", listing, NOW);
  assert.equal(xai.authority, "api.x.ai:443");
  assert.equal(openai.authority, "chatgpt.com:443");
  assert.equal(xai.callable, false);
  assert.equal(openai.callable, false);
  for (const [providerId, modelId] of [["xai", "openai/gpt-current"],
    ["openai", "xai/grok-current"], ["xai", "xai/../../escape"],
    ["openai", "openai/gpt:free"]]) {
    assert.throws(() => requireCurrentOpenCodeOauthModel(providerId, modelId, listing, NOW));
  }
  assert.throws(() => requireCurrentOpenCodeOauthModel("xai", "xai/grok-current",
    listing, NOW + 24 * 60 * 60_000 + 1), /fresh bounded CLI listing/);
  assert.throws(() => requireCurrentOpenCodeOauthModel("xai", "xai/grok-current",
    { ...listing, models: [...listing.models, listing.models[0]] }, NOW), /duplicated/);
});

test("OpenCode OAuth access projection selects one fresh entry without refresh", async () => {
  const auth = { xai: { type: "oauth", access: "xai-access-fixture",
      refresh: "xai-refresh-fixture", expires: NOW + 6 * 60_000 },
    openai: { type: "oauth", access: "openai-access-fixture",
      refresh: "openai-refresh-fixture", expires: NOW + 6 * 60_000,
      accountId: "account-fixture" },
    meta: { type: "api", key: "must-not-project" } };
  const readPrivate = () => ({ auth });
  const metadata = inspectFreshOpenCodeOauthAccess("openai", "/private/auth.json",
    readPrivate, NOW);
  assert.equal(metadata.refreshProjected, false);
  assert.equal(metadata.callable, false);
  assert.equal(JSON.stringify(metadata).includes("fixture"), false);
  await withFreshOpenCodeOauthAccess("xai", "/private/auth.json", readPrivate,
    (projection) => {
      assert.deepEqual(Object.keys(projection).sort(), ["access", "expires", "type"]);
      assert.equal(projection.access, "xai-access-fixture");
      assert.equal(JSON.stringify(projection).includes("refresh"), false);
    }, NOW);
  await withFreshOpenCodeOauthAccess("openai", "/private/auth.json", readPrivate,
    (projection) => {
      assert.deepEqual(Object.keys(projection).sort(), ["access", "accountId", "expires", "type"]);
      assert.equal(projection.access, "openai-access-fixture");
      assert.equal(JSON.stringify(projection).includes("refresh"), false);
    }, NOW);
});

test("OpenCode OAuth stored access refuses expiry, malformed entries, and provider swaps", () => {
  const fresh = { type: "oauth", access: "access-fixture", refresh: "refresh-fixture",
    expires: NOW + 6 * 60_000 };
  for (const bad of [null, { ...fresh, type: "api" }, { ...fresh, access: "" },
    { ...fresh, refresh: "" }, { ...fresh, expires: NOW + 5 * 60_000 }]) {
    assert.throws(() => inspectFreshOpenCodeOauthAccess("xai", "/private/auth.json",
      () => ({ auth: { xai: bad } }), NOW), /selected OAuth access/);
  }
  assert.throws(() => inspectFreshOpenCodeOauthAccess("openai", "/private/auth.json",
    () => ({ auth: { openai: fresh } }), NOW), /selected OAuth access/);
  assert.throws(() => inspectFreshOpenCodeOauthAccess("meta", "/private/auth.json",
    () => ({ auth: { meta: fresh } }), NOW), /not allowed/);
  assert.throws(() => inspectFreshOpenCodeOauthAccess("xai", "relative",
    () => ({ auth: { xai: fresh } }), NOW), /absolute private auth file/);
});


test('OpenCode Console OAuth keeps only the selected account metadata and access', async () => {
  const entry = { type: 'oauth', access: 'access-fixture', refresh: 'refresh-fixture',
    expires: NOW + 6 * 60_000, methodID: 'device', metadata: { server: 'https://opencode.ai/console',
      accountID: 'account-fixture', orgID: 'org-fixture', email: 'private@example.test' } };
  await withFreshOpenCodeOauthAccess('opencode', '/private/auth.json', () => ({ auth: { opencode: entry } }), value => {
    assert.deepEqual(value.metadata, { server: 'https://opencode.ai/console', accountID: 'account-fixture', orgID: 'org-fixture' });
    assert.equal(Object.hasOwn(value, 'refresh'), false);
    assert.equal(JSON.stringify(value).includes('private@example.test'), false);
  }, NOW);
  for (const bad of [{ ...entry, methodID: 'other' }, { ...entry, metadata: { ...entry.metadata, server: 'https://other.invalid' } },
    { ...entry, metadata: { ...entry.metadata, orgID: 'bad\nvalue' } }]) {
    assert.throws(() => inspectFreshOpenCodeOauthAccess('opencode', '/private/auth.json', () => ({ auth: { opencode: bad } }), NOW));
  }
});
