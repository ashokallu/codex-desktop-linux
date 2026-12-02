"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");
const { applyCoreHookSource, markers } = require("./core-hook.js");
const { applyCoreIngressSource } = require("../acp-task-ui/host-native-origin.js");

const source = 'class Connection{request(e){for(let{methods:t,handler:n}of(this.note(e),' +
  'this.requestUserInputAutoResolution.observeServerRequest(e),this.internalServerRequestHandlers)){n(e)}return "upstream"}' +
  'notify(e){this.requestUserInputAutoResolution.observeServerNotification(e)}' +
  'async handleClientResponse(e,t,n){this.userVerification.remove(e.id),this.turnCwds.observeClientResponse(e)}}';
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const withAcp of [false, true]) {
  test(`task-list hook preserves upstream routing${withAcp ? " with ACP enabled" : ""}`, async () => {
    const input = withAcp ? applyCoreIngressSource(source) : source;
    const patched = applyCoreHookSource(input);
    assert.notEqual(patched, input);
    assert.equal(applyCoreHookSource(patched), patched);
    const seen = [], context = { exports: {}, require, Buffer,
      __codexLinuxLiveTaskListIngressV1: {
        handle(_connection, request) { return request.params?.tool === "desktop_task_list_read"
          ? Promise.resolve({ success: true, contentItems: [] }) : null; },
        observe(_connection, event) { seen.push(`task-notify:${event.method}`); },
        invalidate() { seen.push("task-invalidated"); },
        allowResponse(_connection, response) { return response.id !== "forged"; },
        sendResponse(_connection, request, result, transport) { seen.push(`sent:${request.id}:${result.success}:${transport === connection.connection}`); },
      } };
    vm.runInNewContext(patched + ';exports.Connection=Connection;', context);
    const connection = new context.exports.Connection();
    Object.assign(connection, { hostId: "remote", connection: {}, isLocalAppServerConnection: () => false,
      note: () => seen.push("note"), requestUserInputAutoResolution: {
        observeServerRequest: () => seen.push("upstream-request"), observeServerNotification: () => seen.push("upstream-notify") },
      internalServerRequestHandlers: [{ methods: new Set(), handler: () => seen.push("upstream-handler") }],
      userVerification: { remove: id => seen.push(`removed:${id}`) }, turnCwds: { observeClientResponse() {} } });
    assert.equal(connection.request({ method: "other" }), "upstream");
    assert.ok(seen.includes("upstream-handler"));
    const routed = connection.request({ id: 4, method: "item/tool/call", params: { namespace: "codex_app", tool: "desktop_task_list_read" } });
    assert.equal(routed.routeKind, "server_request_internal");
    await tick(); assert.ok(seen.includes("sent:4:true:true"));
    connection.notify({ method: "turn/completed" });
    assert.ok(seen.includes("task-notify:turn/completed") && seen.includes("upstream-notify"));
    context.__codexLinuxLiveTaskListIngressV1.observe = () => { throw Error("observer failed"); };
    assert.doesNotThrow(() => connection.notify({ method: "other" }));
    assert.ok(seen.includes("task-invalidated"));
    await connection.handleClientResponse({ id: "forged" }, () => true);
    assert.equal(seen.includes("removed:forged"), false);
    await connection.handleClientResponse({ id: "ordinary" }, () => true);
    assert.equal(seen.includes("removed:ordinary"), true);
    if (withAcp) {
      const acp = connection.request({ id: 5, method: "item/tool/call", params: {
        namespace: "codex_app", tool: "acp_cancel_child_task", threadId: "fixture", turnId: "fixture", callId: "fixture" } });
      assert.equal(acp.routeKind, "server_request_internal");
      await tick(); assert.ok(seen.includes("removed:5"));
    }
  });
}

test("task-list hook rejects partial patches, duplicate anchors, and name collisions", () => {
  const patched = applyCoreHookSource(source);
  assert.throws(() => applyCoreHookSource(patched.replace(`/*${markers.notification}*/`, "")), /incomplete task-list core hook/);
  const start = patched.indexOf(`/*${markers.request}*/`), end = patched.indexOf('for(', start);
  assert.ok(start >= 0 && end > start);
  const hook = patched.slice(start, end);
  const moved = patched.replace(hook, '').replace('return "upstream"', `if(false){${hook}for(let z of []){}}return "upstream"`);
  assert.doesNotThrow(() => new vm.Script(moved));
  assert.throws(() => applyCoreHookSource(moved), /incomplete task-list core hook/);
  assert.equal(applyCoreHookSource(source + source), source + source);
  const collision = source + ';let codexTaskIngress;';
  assert.equal(applyCoreHookSource(collision), collision);
});

const installedAsar = process.env.CODEX_TASK_LIST_INSTALLED_ASAR;
test("task-list hook composes with the selected installed app's main decoder", { skip: !installedAsar && 'set CODEX_TASK_LIST_INSTALLED_ASAR to the signed extracted app.asar' }, t => {
  const fd = fs.openSync(installedAsar, "r"); t.after(() => fs.closeSync(fd));
  const size = fs.fstatSync(fd).size, header = Buffer.alloc(16);
  assert.equal(fs.readSync(fd, header, 0, header.length, 0), header.length);
  const headerBytes = header.readUInt32LE(12), base = 8 + header.readUInt32LE(4);
  assert.ok(headerBytes > 0 && headerBytes <= 16 * 1024 * 1024 && base <= size);
  const raw = Buffer.alloc(headerBytes);
  assert.equal(fs.readSync(fd, raw, 0, raw.length, 16), raw.length);
  const files = JSON.parse(raw).files[".vite"].files.build.files, owners = [];
  for (const [name, entry] of Object.entries(files)) {
    if (!name.endsWith(".js") || !Number.isSafeInteger(entry.size) || typeof entry.offset !== "string") continue;
    const offset = Number(entry.offset);
    assert.ok(Number.isSafeInteger(offset) && offset >= 0 && entry.size >= 0 && entry.size <= 80 * 1024 * 1024 &&
      base + offset + entry.size <= size);
    const buffer = Buffer.alloc(entry.size);
    assert.equal(fs.readSync(fd, buffer, 0, buffer.length, base + offset), buffer.length);
    const text = buffer.toString("utf8");
    if (text.includes("this.requestUserInputAutoResolution.observeServerRequest(")) owners.push(text);
  }
  assert.equal(owners.length, 1);
  const source = owners[0], alreadyPatched = source.includes("/*codexLinuxTaskListCoreRequestV1*/");
  const patched = applyCoreHookSource(source);
  assert.ok(alreadyPatched || patched !== source, "the installed decoder accepts the task-list hook");
  for (const marker of ["codexLinuxTaskListCoreRequestV1", "codexLinuxTaskListCoreNotificationV1", "codexLinuxTaskListCoreResponseV1"]) {
    assert.equal(patched.split(`/*${marker}*/`).length - 1, 1, `installed decoder has one ${marker} hook`);
  }
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.ok(applyCoreHookSource(patched) === patched, "the task-list hook is idempotent");
});
