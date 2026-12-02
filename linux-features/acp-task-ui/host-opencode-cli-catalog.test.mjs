import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createOpenCodeRegisteredAdapter, openCodeBootstrapRoutes, parseGrokCliModels,
  parseOpenCodeCliModelIds, systemOpenCodeModels } from "./host-runtime.mjs";

test("OpenCode discovery uses the installed CLI and its configured local service", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opencode-catalog-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'), project = path.join(home, 'project');
  await mkdir(bin); await mkdir(project);
  await writeFile(path.join(bin, 'opencode'), `#!/bin/sh
[ "$1" = models ] || exit 1
[ "$OPENCODE_DISABLE_AUTOUPDATE" = 1 ] || exit 1
[ "$OPENCODE_DISABLE_MODELS_FETCH" = 1 ] || exit 1
pwd > "$HOME/observed-cwd"
printf '%s\\n' longcat/model-one opencode-go/model-two opencode/free-model
`, { mode: 0o755 });
  const models = await systemOpenCodeModels(home, { PATH: `${bin}:/usr/bin:/bin` }, { projectRoot: project });
  assert.equal((await readFile(path.join(home, 'observed-cwd'), 'utf8')).trim(), project);
  assert.deepEqual(models.map(model => model.id), ['longcat/model-one', 'opencode-go/model-two', 'opencode/free-model']);
  assert.deepEqual(openCodeBootstrapRoutes(models, {
    longcat: 'api.longcat.chat:443', 'opencode-go': 'opencode.ai:443', opencode: 'opencode.ai:443',
  }).map(route => route.modelId), ['longcat/model-one', 'opencode-go/model-two', 'opencode/free-model']);
  assert.deepEqual(openCodeBootstrapRoutes(models), [],
    "no authority is inferred without current discovery");
});

test("projectless CLI listing disables project config and reaches the CLI with null", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opencode-projectless-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'opencode'), `#!/bin/sh
[ "$1" = models ] || exit 1
[ "$OPENCODE_DISABLE_AUTOUPDATE" = 1 ] || exit 1
[ "$OPENCODE_DISABLE_MODELS_FETCH" = 1 ] || exit 1
[ "$OPENCODE_DISABLE_PROJECT_CONFIG" = 1 ] || exit 1
[ "$OPENCODE_CONFIG_PROJECT_DISABLE" = 1 ] || exit 1
pwd > "$HOME/observed-cwd"
printf '%s\\n' deepseek/model
`, { mode: 0o755 });
  const models = await systemOpenCodeModels(home, { PATH: `${bin}:/usr/bin:/bin` }, { projectRoot: null });
  assert.equal((await readFile(path.join(home, 'observed-cwd'), 'utf8')).trim(), home,
    "projectless runs in home without leaking the sentinel as cwd");
  assert.deepEqual(models.map(model => model.id), ['deepseek/model']);
  await writeFile(path.join(bin, 'opencode'), `#!/bin/sh
[ "$1" = models ] || exit 1
[ -z "$OPENCODE_DISABLE_PROJECT_CONFIG" ] || exit 1
pwd > "$HOME/observed-cwd-project"
printf '%s\\n' deepseek/model
`, { mode: 0o755 });
  const project = path.join(home, 'project');
  await mkdir(project);
  const withProject = await systemOpenCodeModels(home, { PATH: `${bin}:/usr/bin:/bin` }, { projectRoot: project });
  assert.equal((await readFile(path.join(home, 'observed-cwd-project'), 'utf8')).trim(), project);
  assert.deepEqual(withProject.map(model => model.id), ['deepseek/model']);
});

test('OpenCode UI catalog follows the CLI and only permits models also advertised by ACP', async () => {
  let listed = ['opencode-go/real', 'longcat/new', 'opencode/free'];
  const options = ['opencode-go/real', 'opencode-go/stale', 'longcat/new'].map(id => ({
    id, label: id, effortOptions: [{ id: 'default', label: 'Default' }],
  }));
  const base = { readinessCheck: async () => ({ eligible: true, modelOptions: options,
    runtimeRevision: 'a'.repeat(64), catalogRevision: 'b'.repeat(64),
    modelDiscovery: { observedAt: '2026-11-10T00:00:00Z' } }),
  discoverModelOptions: async () => ({ refreshed: true }), createSession: async request => request };
  const adapter = createOpenCodeRegisteredAdapter(base, {
    getCliCatalog: () => ({ models: listed.map(id => ({ id, label: id })), observedAt: '2026-11-10T00:00:00Z' }),
    refreshCliCatalog: async () => {},
  });
  const first = await adapter.readinessCheck();
  assert.deepEqual(first.availableModelCatalog.map(model => model.id), listed);
  assert.deepEqual(first.modelOptions.map(model => model.id), ['opencode-go/real', 'longcat/new']);
  await assert.rejects(adapter.createSession({ selection: { modelId: 'opencode-go/stale' } }), /no longer lists/);
  await assert.rejects(adapter.createSession({ selection: { modelId: 'opencode/free' } }), /unavailable/);
  listed = ['longcat/new'];
  await adapter.discoverModelOptions();
  assert.deepEqual((await adapter.readinessCheck()).modelOptions.map(model => model.id), listed);
  await assert.rejects(adapter.createSession({ selection: { modelId: 'opencode-go/real' } }), /no longer lists/);
});

test('automatic OpenCode discovery does not churn a fresh CLI snapshot', async () => {
  const options = ['opencode-go/real', 'longcat/new'].map(id => ({
    id, label: id, effortOptions: [{ id: 'default', label: 'Default' }],
  }));
  let snapshot = { models: options.map(({ id, label }) => ({ id, label })), observedAt: new Date().toISOString() };
  let refreshes = 0;
  const base = { readinessCheck: async () => ({ eligible: true, modelOptions: options,
    runtimeRevision: 'a'.repeat(64), catalogRevision: 'b'.repeat(64),
    modelDiscovery: { observedAt: new Date().toISOString() } }),
  discoverModelOptions: async () => ({ refreshed: true }), createSession: async request => request };
  const adapter = createOpenCodeRegisteredAdapter(base, {
    getCliCatalog: () => snapshot,
    refreshCliCatalog: async () => {
      refreshes++;
      snapshot = { models: [{ id: 'longcat/new', label: 'longcat/new' }], observedAt: new Date().toISOString() };
    },
  });
  assert.deepEqual((await adapter.readinessCheck()).modelOptions.map(model => model.id), ['opencode-go/real', 'longcat/new']);
  await adapter.discoverModelOptions();
  assert.equal(refreshes, 0, 'automatic discovery must keep a fresh CLI snapshot');
  assert.deepEqual((await adapter.readinessCheck()).modelOptions.map(model => model.id), ['opencode-go/real', 'longcat/new']);
  await adapter.discoverModelOptions({ forceRefresh: true });
  assert.equal(refreshes, 1, 'forced discovery must fetch the listing');
  assert.deepEqual((await adapter.readinessCheck()).modelOptions.map(model => model.id), ['longcat/new']);
});

test("OpenCode CLI listing shows OpenAI and xAI candidates without granting ACP admission", () => {
  const listed = parseOpenCodeCliModelIds([
    "openai/gpt-5.6-luna",
    "xai/grok-4.6",
    "openrouter/x-ai/grok-4.6",
    "openai-codex/gpt-5.6-sol",
    "zai-coding-plan/glm-5.3-flash",
  ].join("\n"));
  assert.deepEqual(listed.models.map((entry) => entry.id), [
    "openai-codex/gpt-5.6-sol", "openai/gpt-5.6-luna",
    "openrouter/x-ai/grok-4.6", "xai/grok-4.6", "zai-coding-plan/glm-5.3-flash",
  ]);
  assert.ok(listed.models.every((entry) => !Object.hasOwn(entry, "eligible")));
  assert.deepEqual(openCodeBootstrapRoutes(listed.models, { 'zai-coding-plan': 'api.z.ai:443' }), [
    {modelId:'zai-coding-plan/glm-5.3-flash', authority:'api.z.ai:443'},
  ]);
});

test("OpenCode informational catalog retains a multi-provider listing below its bound", () => {
  const manyOpenRouterModels = Array.from({ length: 410 }, (_, index) =>
    `openrouter/model-${index}`);
  const listed = parseOpenCodeCliModelIds([
    ...manyOpenRouterModels,
    "deepseek/deepseek-v4-flash",
    "meta/muse-spark-1.3-contributor",
    "openai/gpt-5.6-luna",
    "xai/grok-4.6",
  ].join("\n"));
  assert.equal(listed.models.length, 414);
  assert.deepEqual([...new Set(listed.models.map(({ id }) => id.split("/")[0]))].sort(),
    ["deepseek", "meta", "openai", "openrouter", "xai"]);
  assert.ok(listed.models.every((entry) => !Object.hasOwn(entry, "eligible")));
});

test("OpenCode CLI listing remains bounded and rejects malformed model IDs", () => {
  assert.deepEqual(parseOpenCodeCliModelIds("xai/grok-4.6\n../../escape\n").models.map((entry) => entry.id),
    ["xai/grok-4.6"]);
  assert.throws(() => parseOpenCodeCliModelIds(
    Array.from({ length: 513 }, (_, index) => `xai/model-${index}`).join("\n")), /oversized/);
});

test("Grok CLI model listing is bounded and keeps the current default informational", () => {
  const catalog = parseGrokCliModels(`You are logged in with grok.com.\n\nDefault model: grok-4.8\n\nAvailable models:\n  * grok-4.8 (default)\n  - grok-4.7\n`);
  assert.deepEqual(catalog.models, [
    { id: "grok-4.8", label: "grok-4.8" },
    { id: "grok-4.7", label: "grok-4.7" },
  ]);
  assert.equal(catalog.defaultModelId, "grok-4.8");
  assert.ok(Number.isFinite(Date.parse(catalog.observedAt)));
  assert.throws(() => parseGrokCliModels("Available models:\n- ../escape\n"), /malformed/);
  assert.throws(() => parseGrokCliModels("Available models:\n- grok-4.8\n"), /empty or oversized/);
});
