import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acpProviderRoutes, disabledAcpProviderIds, createOpenCodeRegisteredAdapter } from "./host-runtime.mjs";
import { readRouteCredentialExpiry } from "./host-credential-expiry.mjs";
import { isCatalogSelectionRefused } from "./host-catalog-lease.mjs";

test("OpenCode OAuth providers are discoverable without fixed model IDs", () => {
  assert.deepEqual(disabledAcpProviderIds("opencode"), []);
  assert.deepEqual(disabledAcpProviderIds("pi"), ["xai", "meta", "openai"]);
  assert.deepEqual(disabledAcpProviderIds("grok-build"), []);
  assert.deepEqual(disabledAcpProviderIds("muse"), []);
  assert.deepEqual(disabledAcpProviderIds("codex-acp"), []);
  assert.deepEqual(acpProviderRoutes("opencode").map(route => route.providerId), ["opencode", "xai", "openai"]);
  assert.ok(acpProviderRoutes("opencode").every(route => !Object.hasOwn(route, 'modelId')));
  assert.deepEqual(acpProviderRoutes("pi"), []);
  assert.equal(acpProviderRoutes("pi", { includeDisabled: true }).find(route => route.providerId === "meta").enabled, false);
  const dormant = acpProviderRoutes("pi", { includeDisabled: true }).find(route => route.providerId === "xai");
  assert.equal(dormant.enabled, false);
  assert.equal(Object.hasOwn(dormant, 'modelId'), false);
});

test("OpenCode exposes current OAuth models and refuses an unavailable selection", async () => {
  const models = ['xai/current', 'openai/current'].map(id =>
    ({ id, label: id, effortOptions: [{ id: 'high', label: 'High' }] }));
  let starts = 0;
  const adapter = createOpenCodeRegisteredAdapter({
    readinessCheck: async () => ({ eligible: true, modelOptions: models }),
    createSession: async () => { starts++; },
  });
  const readiness = await adapter.readinessCheck();
  assert.deepEqual(readiness.modelOptions.map(model => model.id), models.map(model => model.id));
  assert.deepEqual(readiness.availableModelCatalog.map(model => model.id), models.map(model => model.id));
  await assert.rejects(adapter.createSession({ targetMode: "read-only", selection: { modelId: 'xai/absent', effortId: "high" } }),
    error => isCatalogSelectionRefused(error));
  assert.equal(starts, 0);
  for (const model of models) await adapter.createSession({ targetMode: 'read-only',
    selection: { modelId: model.id, effortId: 'high' } });
  assert.equal(starts, 2);
});

test("disabled Pi OpenAI, Muse and Grok credentials cannot generate expiry warnings; active providers stay checked", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "disabled-grok-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const now = Date.now();
  await mkdir(path.join(home, ".pi/agent"), { recursive: true });
  await writeFile(path.join(home, ".pi/agent/auth.json"), JSON.stringify({
    xai: { expires: now - 60_000 }, meta: { expires: now - 60_000 },
    openai: { expires: now - 60_000 }, 'xiaomi-token-plan-sgp': { expires: now + 600_000 },
  }));
  await mkdir(path.join(home, ".grok"));
  await writeFile(path.join(home, ".grok/auth.json"), JSON.stringify({ expires: now - 60_000 }));
  const pi = await readRouteCredentialExpiry("pi", { home, now, disabledProviders: disabledAcpProviderIds("pi") });
  assert.deepEqual(pi.entries.map(entry => entry.label), ["xiaomi-token-plan-sgp"]);
  assert.equal(pi.minutesLeft, 10);
  const opencode = await readRouteCredentialExpiry("opencode", { home, now, sqlite: "/usr/bin/sqlite3",
    disabledProviders: disabledAcpProviderIds("opencode"), run: async () => JSON.stringify([
      { provider: "xai", active: 1, expires: now - 60_000 },
      { provider: "openai", active: 1, expires: now - 120_000 },
      { provider: "opencode", active: 1, expires: now + 600_000 },
    ]) });
  assert.deepEqual(opencode.entries.map(entry => entry.label), ["openai", "xai", "opencode"]);
  assert.equal(opencode.minutesLeft, -2);
  const expiredActive = await readRouteCredentialExpiry("opencode", { home, now, sqlite: "/usr/bin/sqlite3",
    disabledProviders: disabledAcpProviderIds("opencode"), run: async () => JSON.stringify([
      { provider: "openai", active: 1, expires: now - 120_000 },
      { provider: "opencode", active: 1, expires: now - 60_000 },
    ]) });
  assert.deepEqual(expiredActive.entries.map(entry => entry.label), ["openai", "opencode"]);
  assert.equal(expiredActive.minutesLeft, -2, "supported provider expiry must remain visible");
  const onlyRetired = await readRouteCredentialExpiry("opencode", { home, now, sqlite: "/usr/bin/sqlite3",
    disabledProviders: disabledAcpProviderIds("opencode"), run: async () => JSON.stringify([
      { provider: "openai", active: 1, expires: now - 120_000 },
      { provider: "xai", active: 1, expires: now - 60_000 },
    ]) });
  assert.deepEqual(onlyRetired.entries.map(entry => entry.label), ['openai', 'xai']);
  assert.equal(onlyRetired.minutesLeft, -2);
  await mkdir(path.join(home, ".codex"));
  await writeFile(path.join(home, ".codex/auth.json"), JSON.stringify({ expires: now - 60_000 }));
  const codex = await readRouteCredentialExpiry("codex-acp", { home, now,
    disabledProviders: disabledAcpProviderIds("codex-acp") });
  assert.equal(codex.minutesLeft, -1, "the dedicated Codex agent still checks its own credential");
  const build = await readRouteCredentialExpiry("grok-build", { home, now,
    disabledProviders: disabledAcpProviderIds("grok-build") });
  assert.deepEqual(build.entries.map(entry => entry.label), ["grok-build"]);
  assert.equal(build.minutesLeft, -1);
  assert.equal(JSON.parse(await readFile(path.join(home, ".pi/agent/auth.json"))).xai.expires, now - 60_000);
  assert.equal(JSON.parse(await readFile(path.join(home, ".pi/agent/auth.json"))).meta.expires, now - 60_000);
  await writeFile(path.join(home, ".pi/agent/auth.json"), JSON.stringify({
    xai: { expires: now - 60_000 }, meta: { expires: now - 60_000 }, openai: { expires: now - 60_000 },
  }));
  const dormantOnly = await readRouteCredentialExpiry("pi", { home, now, disabledProviders: disabledAcpProviderIds("pi") });
  assert.deepEqual(dormantOnly.entries, []);
  assert.equal(dormantOnly.expiresAt, null);
});
