"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createMainRuntime } = require("./main-runtime.cjs");

function scratchRoot() {
  const base = process.env.TMPDIR ||
    path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "codex-desktop-dev", "tmp");
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, "main-runtime-"));
}

// The main process holds the persisted Apps choices. A task it has no record of
// is deferred, so the app-server keeps that task's own setting instead of
// receiving the new-chat default as an override. New chats are still decided here.
test("main runtime defers Apps for an unknown task and still decides new chats", async () => {
  const root = scratchRoot();
  try {
    const codexHome = path.join(root, "codex-home");
    fs.mkdirSync(codexHome);
    fs.copyFileSync(path.join(__dirname, "desktop-model-providers.example.json"),
      path.join(codexHome, "desktop-model-providers.json"));
    const runtime = createMainRuntime({ stateDir: path.join(root, "state"), codexHome });
    const client = {
      hostId: "local",
      sendRequest: async method => {
        if (method === "thread/loaded/list") return { data: [], nextCursor: null };
        if (method !== "thread/read") throw Error(`unexpected request: ${method}`);
        return { thread: { model: "gpt-5.5", modelProvider: "openai", reasoningEffort: null } };
      },
    };

    const resumed = await runtime.route("thread/resume", { threadId: "unknown-task" }, "local", client);
    assert.equal(resumed.threadId, "unknown-task");
    assert.equal(resumed.config?.features?.apps, undefined);

    const created = await runtime.route("thread/start", { model: "gpt-5.5" }, "local", client);
    assert.equal(typeof created.config?.features?.apps, "boolean");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
