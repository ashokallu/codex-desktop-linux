"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { applyAppsFetchRoutePatch, APPS_CHANNEL_URL } = require("./apps-fetch-route.js");
const { createDesktopAppsControl } = require("./apps-control.js");

// A minimal stand-in for the request entry point: the dictation check comes first and
// any other URL is refused.
const bundle = `"use strict";
class Manager {
  constructor(options){this.options=options}
  async handleRequest(webContents,request){if("/codex/dictation-stream-connect-info"===request.url)return void await this.handleDictationStreamConnectInfoRequest(webContents,request);throw Error("unsupported route")}
  async handleDictationStreamConnectInfoRequest(webContents,request){return this.options.chunkedMessageSender.sendInlineMessageForView(webContents,{type:"fetch-response",responseType:"success",requestId:request.requestId,status:200})}
}
module.exports = { Manager };
`;

// Runs a patched source with a fake main-process runtime whose store is `serve`.
function load(source, serve) {
  const sandbox = {
    module: { exports: {} },
    process: { env: { CODEX_LINUX_APP_DIR: "/app" } },
    require: id => {
      assert.equal(id, "/app/.codex-linux/features/desktop-custom-providers/main-runtime.cjs");
      return { getRuntime: () => ({ appsControl: { serve } }) };
    },
  };
  vm.runInNewContext(source, sandbox);
  return sandbox.module.exports.Manager;
}

test("the Apps route is added once, and a second application changes nothing", () => {
  const once = applyAppsFetchRoutePatch(bundle);
  assert.notEqual(once, bundle);
  assert.equal(applyAppsFetchRoutePatch(once), once);
});

test("the injected route answers an Apps request from the main store through the view sender", async () => {
  const served = [];
  const Manager = load(applyAppsFetchRoutePatch(bundle), body => {
    served.push(body);
    return { status: "kept", record: null };
  });
  const sent = [];
  const manager = new Manager({ chunkedMessageSender: { sendInlineMessageForView: (webContents, message) => {
    sent.push({ webContents, message });
  } } });
  await manager.handleRequest("view-1", { url: APPS_CHANNEL_URL, requestId: "r1", body: JSON.stringify({ op: "get", task: null }) });
  // The body is parsed inside the sandbox, so compare its serialized form.
  assert.equal(JSON.stringify(served), JSON.stringify([{ op: "get", task: null }]));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].webContents, "view-1");
  assert.equal(sent[0].message.type, "fetch-response");
  assert.equal(sent[0].message.responseType, "success");
  assert.equal(sent[0].message.requestId, "r1");
  assert.equal(sent[0].message.status, 200);
  assert.deepEqual(JSON.parse(sent[0].message.bodyJsonString), { status: "kept", record: null });
});

test("a refused Apps request answers with an error, and other routes are unchanged", async () => {
  const Manager = load(applyAppsFetchRoutePatch(bundle), () => {
    throw Error("Invalid Desktop Apps request.");
  });
  const sent = [];
  const manager = new Manager({ chunkedMessageSender: { sendInlineMessageForView: (webContents, message) => sent.push(message) } });
  await manager.handleRequest("view-1", { url: APPS_CHANNEL_URL, requestId: "r2", body: "not json" });
  assert.equal(sent[0].type, "fetch-response");
  assert.equal(sent[0].responseType, "error");
  assert.equal(sent[0].status, 500);
  assert.equal(sent[0].requestId, "r2");
  await manager.handleRequest("view-1", { url: "/codex/dictation-stream-connect-info", requestId: "r3" });
  assert.equal(sent[1].requestId, "r3");
  assert.equal(sent[1].responseType, "success");
  await assert.rejects(manager.handleRequest("view-1", { url: "/other", requestId: "r4" }), /unsupported route/);
});

test("another feature's route statement in front of the dictation check does not block the Apps route", async () => {
  const other = bundle.replace('if("/codex/dictation-stream-connect-info"',
    '/*codex-linux-read-aloud-route*/if("/codex/read-aloud"===request.url)return void await this.handleDictationStreamConnectInfoRequest(webContents,request);if("/codex/dictation-stream-connect-info"');
  const patched = applyAppsFetchRoutePatch(other);
  assert.notEqual(patched, other);
  const Manager = load(patched, () => ({ status: "kept", record: null }));
  const sent = [];
  const manager = new Manager({ chunkedMessageSender: { sendInlineMessageForView: (webContents, message) => sent.push(message) } });
  await manager.handleRequest("view-1", { url: APPS_CHANNEL_URL, requestId: "r5", body: "{}" });
  assert.equal(sent[0].requestId, "r5");
  assert.equal(sent[0].responseType, "success");
});

test("a source without a unique request entry or response sender is left unchanged", () => {
  const twoEntries = bundle + bundle.replace('"use strict";', "");
  assert.equal(applyAppsFetchRoutePatch(twoEntries), twoEntries);
  const noSender = bundle.replace("sendInlineMessageForView(webContents,{type", "sendInlineMessageForView(other,{type");
  assert.equal(applyAppsFetchRoutePatch(noSender), noSender);
  assert.equal(applyAppsFetchRoutePatch("module.exports = {};"), "module.exports = {};");
});

test("the renderer posts to the URL the main route answers", () => {
  assert.ok(createDesktopAppsControl.toString().includes(`"${APPS_CHANNEL_URL}"`));
});

test("the real Apps fetch route stores a renderer choice through main-runtime", async () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "apps-route-"));
  const featureDir = path.join(root, ".codex-linux", "features");
  fs.mkdirSync(featureDir, { recursive: true });
  fs.symlinkSync(path.resolve("linux-features/desktop-custom-providers"), path.join(featureDir, "desktop-custom-providers"));
  const previousApp = process.env.CODEX_LINUX_APP_DIR;
  const previousState = process.env.XDG_STATE_HOME;
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_LINUX_APP_DIR = root;
  process.env.XDG_STATE_HOME = path.join(root, "state");
  process.env.CODEX_HOME = path.join(root, "codex-home");
  fs.mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  const runtimeFile = path.join(root, ".codex-linux/features/desktop-custom-providers/main-runtime.cjs");
  try {
    delete require.cache[require.resolve(runtimeFile)];
    const source = applyAppsFetchRoutePatch(bundle);
    const sandbox = { module: { exports: {} }, exports: {}, process, require, console };
    vm.runInNewContext(source, sandbox, { filename: "apps-production-route.js" });
    const Manager = sandbox.module.exports.Manager;
    const sent = [];
    const manager = new Manager({ chunkedMessageSender: { sendInlineMessageForView: (_view, message) => { sent.push(message); } } });
    const values = new Map();
    const storage = {
      get length() { return values.size; },
      key: index => [...values.keys()][index] ?? null,
      getItem: key => values.has(key) ? values.get(key) : null,
      setItem: (key, value) => values.set(key, String(value)),
    };
    const renderer = createDesktopAppsControl({ storage, document: null, channel: async body => {
      const payload = { type: "fetch", hostId: "local", requestId: "bridge-1", method: "POST", url: APPS_CHANNEL_URL, body: JSON.stringify(body) };
      assert.equal(payload.type, "fetch");
      assert.equal(payload.hostId, "local");
      assert.equal(payload.method, "POST");
      await manager.handleRequest("view-1", payload);
      const message = sent.at(-1);
      if (message?.responseType !== "success") throw Error("Apps route failed");
      return JSON.parse(message.bodyJsonString);
    } });
    renderer.save("example-task", false);
    await new Promise(resolve => setImmediate(resolve));
    const main = require(runtimeFile).getRuntime();
    assert.equal(main.appsControl.desired("example-task"), false);
    assert.equal(JSON.parse(storage.getItem("codex-linux-desktop-apps-v1:thread:example-task")).delivered, true);
    assert.equal(sent[0].type, "fetch-response");
    assert.equal(sent[0].requestId, "bridge-1");
  } finally {
    if (previousApp === undefined) delete process.env.CODEX_LINUX_APP_DIR;
    else process.env.CODEX_LINUX_APP_DIR = previousApp;
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
