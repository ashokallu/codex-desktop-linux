"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");
const { applyMcpHookSource, markers } = require("./mcp-hook.js");

const source = `class Pipe { socketsByClientId=new Map; clientIdsBySocket=new Map;
  setMessageCallback(f){this.callback=f} sendMessage(m){this.sent=m} }
function dn(m){return m.id}
function setup(p,k){return p.setMessageCallback(o=>{var l,d;if(l=o,d=k,null!=l&&"object"==typeof l&&"token"in l?!(null!=d&&"string"==typeof l.token&&Buffer.byteLength(l.token)===d.length&&(0,c.timingSafeEqual)(Buffer.from(l.token),Buffer.from(d))):null!=d){let e=dn(o);null!=e&&p.sendMessage({id:e,jsonrpc:"2.0",error:{code:-32600,message:"Unauthorized app tool request"}});return}!async function(e){let{message:t,pendingToolCalls:r,sendResponse:n}=e;
  let s=new AbortController; "tools/call"===t.method; globalThis.signal=s.signal;
}({message:o,pendingToolCalls:new Map,sendResponse(){}})})}
class Window { getLocalAppServerClient(){return "connection"}
  async callDynamicAppTool(e,t){return "upstream"} }
let nativePrefix="__native_pipe_request_";`;

test("MCP hook binds the actual pipe request and preserves other tools", async () => {
  const patched = applyMcpHookSource(source);
  assert.notEqual(patched, source);
  assert.equal(applyMcpHookSource(patched), patched);
  const seen = [], context = { AbortController, Map,
    __codexLinuxLiveTaskListBindPipeV1: (signal, pipe, message) => seen.push({ signal, pipe, message }),
    __codexLinuxLiveTaskListIngressV1: { handleMcp: (get, request, signal) =>
      request.tool === "task" ? Promise.resolve([get(), signal]) : null } };
  vm.runInNewContext(patched + ";globalThis.Pipe=Pipe;globalThis.Window=Window;globalThis.setup=setup;", context);
  const pipe = new context.Pipe(), message = { method: "tools/call", id: "fixture" };
  context.setup(pipe); pipe.callback(message);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].pipe, pipe); assert.equal(seen[0].message, message);
  const window = new context.Window();
  const result = await window.callDynamicAppTool({ tool: "task" }, seen[0].signal);
  assert.equal(result[0], "connection"); assert.equal(result[1], seen[0].signal);
  assert.equal(await window.callDynamicAppTool({ tool: "other" }, seen[0].signal), "upstream");
});

test("MCP hook binds only after upstream's request token refusal", () => {
  const patched = applyMcpHookSource(source);
  const seen = [], context = { AbortController, Map, Buffer, c: require("node:crypto"),
    __codexLinuxLiveTaskListBindPipeV1: (...bound) => seen.push(bound) };
  vm.runInNewContext(patched + ";this.Pipe=Pipe;this.setup=setup", context);
  const pipe = new context.Pipe(), message = { method: "tools/call", id: "request" };
  context.setup(pipe, "expected");
  for (const refused of [message, { ...message, token: "mismatch" }]) {
    pipe.sent = null; pipe.callback(refused);
    assert.equal(pipe.sent.error.code, -32600); assert.equal(seen.length, 0);
  }
  pipe.callback({ ...message, token: "expected" });
  assert.equal(seen.length, 1);
  for (const drifted of [source.replace(/var l,d;if\(.*?return\}(?=!async)/, ""),
    source.replace("return}!async", "}!async"), source.replace("null!=d){let", "false){let"),
    source.replace("p.sendMessage({id:e", "q.sendMessage({id:e")]) {
    assert.notEqual(drifted, source);
    assert.equal(applyMcpHookSource(drifted), drifted);
  }
});

test("MCP hook resolves the app-server facade through the native relay", async () => {
  const connection = {};
  let lookups = 0;
  const result = await vm.runInNewContext(
    applyMcpHookSource(source) + ";new Window().callDynamicAppTool({},new AbortController().signal)",
    {
      AbortController,
      codexAcpMainRelay: { connection() { lookups++; return connection; } },
      __codexLinuxLiveTaskListIngressV1: { handleMcp(getConnection) {
        assert.equal(getConnection(), connection);
        return Promise.resolve("relayed");
      } },
    },
  );
  assert.equal(result, "relayed");
  assert.equal(lookups, 1);
});

test("MCP hook refuses ambiguous anchors and incomplete or displaced patches", () => {
  assert.equal(applyMcpHookSource(source + source), source + source);
  const patched = applyMcpHookSource(source);
  assert.throws(() => applyMcpHookSource(patched.replace(`/*${markers.bind}*/`, "")), /incomplete/);
  const displaced = patched.replace(`/*${markers.bind}*/`, "/*moved*/") + `/*${markers.bind}*/`;
  assert.throws(() => applyMcpHookSource(displaced), /incomplete/);
});

const installedAsar = process.env.CODEX_TASK_LIST_INSTALLED_ASAR;
test("MCP hook matches the selected installed Desktop bundle", { skip: !installedAsar && "set CODEX_TASK_LIST_INSTALLED_ASAR" }, t => {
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
    if (text.includes("async callDynamicAppTool(") && text.includes("setMessageCallback(")) owners.push(text);
  }
  assert.equal(owners.length, 1);
  const patched = applyMcpHookSource(owners[0]);
  const alreadyPatched = Object.values(markers).every(marker => owners[0].includes(`/*${marker}*/`));
  if (alreadyPatched) assert.equal(patched, owners[0], "an installed hook is validated and retained");
  else assert.notEqual(patched, owners[0], "an unpatched bundle must accept the hook");
  assert.equal(applyMcpHookSource(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
});
