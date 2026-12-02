"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const { hostLoaderSource, ROUTE_GLOBAL } = require("../acp-task-ui/host-main-bridge.js");
const { ATTENTION_SOUND_HELPER } = require("./patch.js");

function recordingHost(root) {
  const timers = new Set();
  let plays = 0;
  const context = vm.createContext({
    process: { platform: "linux", env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: root } },
    require(name) {
      if (name === "electron") return {
        app: { on() {}, quit() {} },
        shell: { beep() { plays++; } },
      };
      return require(name);
    },
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
  });
  vm.runInContext(ATTENTION_SOUND_HELPER + hostLoaderSource(), context);
  const route = context[ROUTE_GLOBAL];
  return {
    async setAcp(enabled, conversationId) {
      const result = await route("setAcpStartupEnabled", { enabled, conversationId });
      assert.equal(result.ok, true);
    },
    async read(conversationId) {
      const result = await route("readTaskAttentionAlerts", { conversationId });
      return result.ok ? result.json.enabled : undefined;
    },
    async set(conversationId, enabled) {
      const result = await route("setTaskAttentionAlerts", { conversationId, enabled });
      assert.equal(result.ok, true);
      assert.equal(result.json.conversationId, conversationId);
      assert.equal(result.json.enabled, enabled);
    },
    play(kind, eventId, conversationId) {
      context.codexLinuxAttentionAlertPlay(kind, "completed", eventId, conversationId);
    },
    tick() {
      for (const callback of [...timers]) {
        timers.delete(callback);
        callback();
      }
    },
    get plays() { return plays; },
  };
}

test("attention audio defaults off and exact opt-in and disable survive a host reload", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-alerts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = recordingHost(root);
  await first.setAcp(true, "task-a");
  assert.equal(await first.read("task-a"), false);
  first.play("turn-complete", "default", "task-a");
  assert.equal(first.plays, 0);
  await first.set("task-a", true);

  const reloaded = recordingHost(root);
  assert.equal(await reloaded.read("task-a"), true);
  assert.equal(await reloaded.read("task-b"), false);
  assert.equal(await reloaded.read(undefined), undefined);
  reloaded.play("turn-complete", "different-task", "task-b");
  reloaded.play("turn-complete", "acp-off-after-reload", "task-a");
  reloaded.play("turn-complete", "missing-origin");
  reloaded.play("question", "invalid-origin", " task-a");
  reloaded.tick();
  assert.equal(reloaded.plays, 0);

  await reloaded.setAcp(true, "task-a");
  reloaded.play("turn-complete", "opted-in", "task-a");
  assert.equal(reloaded.plays, 1);
  await reloaded.set("task-a", false);
  reloaded.tick();
  assert.equal(reloaded.plays, 1);
  const afterDisable = recordingHost(root);
  assert.equal(await afterDisable.read("task-a"), false);
  afterDisable.play("turn-complete", "disabled", "task-a");
  assert.equal(afterDisable.plays, 0);
});

test("queued questions recheck their originating task before audio plays", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-alerts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = recordingHost(root);
  await host.setAcp(true);
  await host.set("task-a", true);
  await host.set("task-b", true);
  host.play("question", "queued-a", "task-a");
  await host.set("task-a", false);
  host.tick();
  assert.equal(host.plays, 0);

  host.play("question", "queued-b", "task-b");
  await host.read("task-a");
  host.tick();
  assert.equal(host.plays, 1);

  fs.writeFileSync(path.join(root, "acp-task-attention-alerts.json"), "{");
  assert.equal(await host.read("task-b"), undefined);
  host.tick();
  host.play("turn-complete", "unverifiable", "task-b");
  assert.equal(host.plays, 1);
});

test("turning ACP off for one task drops its pending audio and preserves other tasks", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-alerts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = recordingHost(root);
  await host.setAcp(true);
  await host.set("task-a", true);
  await host.set("task-b", true);

  host.play("question", "pending-a", "task-a");
  await host.setAcp(false, "task-a");
  host.play("turn-complete", "muted-a", "task-a");
  assert.equal(host.plays, 0);
  await host.setAcp(true, "task-a");
  host.tick();
  assert.equal(host.plays, 0);

  await host.setAcp(false, "task-a");
  host.play("question", "pending-b", "task-b");
  host.tick();
  assert.equal(host.plays, 1);
  assert.equal(await host.read("task-a"), true);
});

test("turning ACP off app-wide drops pending alerts before it is enabled again", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-alerts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = recordingHost(root);
  await host.setAcp(true);
  await host.set("task-a", true);
  host.play("question", "pending", "task-a");

  await host.setAcp(false);
  host.play("turn-complete", "muted", "task-a");
  await host.setAcp(true);
  host.tick();
  assert.equal(host.plays, 0);

  host.play("turn-complete", "after-enable", "task-a");
  assert.equal(host.plays, 1);
});
