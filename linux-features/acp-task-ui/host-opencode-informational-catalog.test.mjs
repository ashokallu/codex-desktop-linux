import assert from "node:assert/strict";
import test from "node:test";
import { createOpenCodeInformationalCatalog } from "./host-opencode-informational-catalog.mjs";

function listing(now) {
  return { models: [
    { id: "deepseek/deepseek-v4-flash", label: "DeepSeek V4 Flash" },
    { id: "openai/gpt-5.6-luna", label: "GPT-5.6 Luna" },
    { id: "xai/grok-4.6", label: "Grok 4.6" },
  ], observedAt: new Date(now).toISOString() };
}

test("OpenCode CLI models load on first picker view and stay informational", async () => {
  let time = Date.parse("2026-09-15T12:00:00.000Z");
  let calls = 0;
  const catalog = createOpenCodeInformationalCatalog({
    now: () => time,
    load: async () => { calls += 1; return listing(time); },
  });
  assert.equal(catalog.snapshot(), null);
  const first = await catalog.refresh();
  assert.deepEqual(first.models.map(({ id }) => id), [
    "deepseek/deepseek-v4-flash", "openai/gpt-5.6-luna", "xai/grok-4.6",
  ]);
  assert.ok(first.models.every((model) => !Object.hasOwn(model, "eligible")));
  first.models[0].id = "tampered/model";
  assert.equal(catalog.snapshot().models[0].id, "deepseek/deepseek-v4-flash");
  time += 9 * 60_000;
  await catalog.refresh();
  assert.equal(calls, 1);
});

test("manual model refresh updates CLI catalog even after ACP model discovery fails", async () => {
  let time = Date.parse("2026-09-15T12:00:00.000Z");
  let calls = 0;
  const catalog = createOpenCodeInformationalCatalog({
    now: () => time,
    load: async () => { calls += 1; return listing(time); },
  });
  await catalog.refresh();
  time += 1_000;
  await assert.rejects(async () => {
    try { throw new Error("ACP route refresh failed"); }
    finally { await catalog.refresh({ force: true }); }
  }, /ACP route refresh failed/);
  const refreshed = catalog.snapshot();
  assert.equal(calls, 2);
  assert.equal(refreshed.observedAt, new Date(time).toISOString());
});

test("OpenCode informational loader keeps a confirmed empty catalog distinct from an unavailable one", async () => {
  let time = Date.parse("2026-09-15T12:00:00.000Z");
  let fail = false;
  const catalog = createOpenCodeInformationalCatalog({
    now: () => time,
    load: async () => {
      if (fail) throw new Error("CLI unavailable");
      return { models: [], observedAt: new Date(time).toISOString() };
    },
  });
  const empty = await catalog.refresh();
  assert.deepEqual(empty.models, []);
  assert.equal(empty.observedAt, new Date(time).toISOString());
  assert.deepEqual(catalog.snapshot().models, []);
  fail = true;
  time += 60_001;
  const afterFailure = await catalog.refresh({ force: true });
  assert.deepEqual(afterFailure?.models, [], "a failed refresh does not erase the confirmed empty catalog");
  assert.deepEqual(catalog.snapshot()?.models, []);
});

test("OpenCode informational loader bounds failure retries and coalesces concurrent reads", async () => {
  let time = Date.parse("2026-09-15T12:00:00.000Z");
  let calls = 0;
  let fail = true;
  const catalog = createOpenCodeInformationalCatalog({
    now: () => time,
    load: async () => { calls += 1; if (fail) throw new Error("CLI unavailable"); return listing(time); },
  });
  assert.deepEqual(await Promise.all([catalog.refresh(), catalog.refresh()]), [null, null]);
  assert.equal(calls, 1);
  assert.equal(await catalog.refresh(), null);
  assert.equal(calls, 1);
  fail = false;
  time += 60_001;
  assert.equal((await catalog.refresh()).models.length, 3);
  assert.equal(calls, 2);
  time += 24 * 60 * 60_000 + 1;
  assert.equal(catalog.snapshot(), null);
});
