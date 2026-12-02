"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { patchAssetFiles, patchUniqueAssetFile } = require("./assets.js");
const { javascriptSourceParses } = require("./javascript-syntax.js");
const { adaptRspackIpcRequest } = require("./rspack-ipc-request.js");

test("reuses the native IPC path for Desktop routes and keeps ordinary HTTP requests on fetch", async () => {
  const source = `export const __rspack_esm_id=17;export const __webpack_modules__={abc(e,t,n){
    n.d(t,{client:()=>p,messages:()=>messages});
    let messages=[];
    let l={subscribe(){},dispatchMessage(type,payload){messages.push({type,payload})}};
    class p{
      constructor(){this.pendingRequests=new Map;l.subscribe("fetch-response",()=>{})}
      static getInstance(){return new p}
      async post(e,t,n,i,r){return this.sendRequest("POST",e,{body:t,headers:n,signal:i,responsePriority:r})}
      async sendRequest(e,t,n){if("/codex/dictation-stream-connect-info"!==t)return this.fetchJson(t,{...n,method:e});
        this.pendingRequests.set(t,n);l.dispatchMessage("fetch",{url:t,method:e,body:n.body});return {body:{response:2}}}
      cancel(e){l.dispatchMessage("cancel-fetch",{requestId:e})}
      async fetchJson(){return{body:{http:true}}}
    }
  }};`.replace(/\n[ ]*/g, "");
  const adapter = adaptRspackIpcRequest(source, "fixture.js");
  assert.equal(adapter.moduleId, "abc");
  const chunk = await import("data:text/javascript;base64," + Buffer.from(adapter.source).toString("base64"));
  const exports = {};
  chunk.__webpack_modules__.abc({}, exports, {
    d: (target, values) => {
      for (const [name, get] of Object.entries(values)) Object.defineProperty(target, name, { get });
    },
  });
  const http = await exports.client.getInstance().post("/ordinary");
  assert.deepEqual(http.body, { http: true });
  const response = await exports[adapter.exportName]("desktop-fixture", {
    params: { field: 1 }, select: data => data.response,
  });
  assert.equal(response, 2);
  assert.deepEqual(exports.messages, [{
    type: "fetch", payload: { url: "vscode://codex/desktop-fixture", method: "POST", body: '{"field":1}' },
  }]);
  assert.equal(adaptRspackIpcRequest(adapter.source, "fixture.js"), null);
  const { createWebviewAssetEdits, stageCodexRequestWebviewAsset, findCodexRequestWebviewAsset } = require("./assets.js");
  withAssets({ "ipc-request.js": adapter.source }, ({ root }) => {
    const assets = path.join(root, "webview", "assets");
    assert.equal(stageCodexRequestWebviewAsset(assets, createWebviewAssetEdits(assets)).ipcAdapter, true);
    const file = path.join(assets, "ipc-request.js");
    const damaged = adapter.source.replace(/&&!\(typeof [\w$]+==="string"&&[\w$]+\.startsWith\("vscode:\/\/codex\/"\)\)/, "");
    assert.notEqual(damaged, adapter.source);
    fs.writeFileSync(file, damaged);
    assert.throws(() => stageCodexRequestWebviewAsset(assets, createWebviewAssetEdits(assets)), /Incomplete Codex IPC request adapter/);
    assert.throws(() => findCodexRequestWebviewAsset(assets), /Incomplete Codex IPC request adapter/);
    assert.equal(fs.readFileSync(file, "utf8"), damaged);
  });
});

function withAssets(files, callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assets-test-"));
  const assets = path.join(root, "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    fs.writeFileSync(path.join(assets, name), source);
  }
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    return callback({
      root,
      read: (name) => fs.readFileSync(path.join(assets, name), "utf8"),
      warnings,
    });
  } finally {
    console.warn = originalWarn;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const MODULE = "function Pan(){return 1}export{Pan};";
const BREAK = (source) => source.replace("return 1}", "return 1}return 2}");

test("javascriptSourceParses accepts modules and classic scripts only", () => {
  assert.equal(javascriptSourceParses(MODULE), true);
  assert.equal(javascriptSourceParses("with(self){postMessage(1)}"), true);
  assert.equal(javascriptSourceParses(BREAK(MODULE)), false);
  assert.equal(javascriptSourceParses("return 1"), false);
});

test("patchUniqueAssetFile keeps a classic script whose patch moves code to the top level", () => {
  const script = "function f(){return 1}var y=2;";
  withAssets({ "worker.js": script }, ({ root, read, warnings }) => {
    const patch = (source) => source.replace("{return 1}", "{}return 1;");
    const result = patchUniqueAssetFile(root, /\.js$/, () => true, patch, "missing", "ambiguous");
    assert.equal(result.changed, 0);
    assert.equal(read("worker.js"), script);
    assert.equal(warnings.length, 1);
  });
});

test("patchUniqueAssetFile keeps an asset whose patch breaks its syntax", () => {
  withAssets({ "app-a.js": MODULE }, ({ root, read, warnings }) => {
    const result = patchUniqueAssetFile(root, /\.js$/, () => true, BREAK, "missing", "ambiguous");
    assert.deepEqual(result, { matched: 1, changed: 0, assetName: "app-a.js", changedAssets: [] });
    assert.equal(read("app-a.js"), MODULE);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /app-a\.js no longer parses as JavaScript/u);
  });
});

test("patchAssetFiles writes nothing when any patched asset breaks syntax", () => {
  withAssets({ "a.js": MODULE, "b.js": MODULE.replaceAll("Pan", "Bar") }, ({ root, read }) => {
    const patch = (source) => (source.includes("Bar") ? BREAK(source) : `${source}//ok`);
    assert.deepEqual(patchAssetFiles(root, /\.js$/, patch, "missing"), { matched: 2, changed: 0, changedAssets: [] });
    assert.equal(read("a.js"), MODULE);
  });
});

test("asset patches still apply valid edits, non-JS assets, and unparseable originals", () => {
  withAssets({ "a.js": MODULE, "a.css": ".a{}", "fixture.js": "not js {" }, ({ root, read, warnings }) => {
    assert.equal(patchAssetFiles(root, /^a\.js$/, (s) => s.replace("1", "2"), "missing").changed, 1);
    assert.equal(read("a.js"), MODULE.replace("1", "2"));
    assert.equal(patchAssetFiles(root, /\.css$/, (s) => `${s}}`, "missing").changed, 1);
    assert.equal(patchAssetFiles(root, /^fixture\.js$/, (s) => `${s}}`, "missing").changed, 1);
    assert.deepEqual(warnings, []);
  });
});

const CODEX_REQUEST_MODULE =
  'M8aW(e,t,n){n.d(t,{vF:()=>"vscode",Xb:()=>s,IF:()=>a});var r=n("DBCl"),i=n("GDNt");' +
  'function a(e,t){return["vscode",e,t]}' +
  "async function s(...e){let[t,n]=e,{params:r,select:i,signal:a,source:l,responsePriority:u}=n??{};return o(t,r,i,a,l,u)}" +
  "async function o(e,t,n,a,s,o){let l=(await i._n.getInstance().post(`vscode://codex/${e}`,JSON.stringify(t),a,o)).body;return n?n(l):l}}";
const INLINE_CODEX_REQUEST_WRAPPER =
  "async function s(...e){let[t,n]=e,{params:a,select:o,signal:l,source:u,responsePriority:d}=n??{};" +
  "return async function(e,t,n,a,s,o){let l=(await i._n.getInstance().post(`vscode://codex/${e}`," +
  "JSON.stringify(t),function(e){if(null!=e)return{[r.blx]:e}}(s),a,o)).body;return n?n(l):l}(t,a,o,l,u,d)}";
const INLINE_CODEX_REQUEST_MODULE =
  'M8aW(e,t,n){n.d(t,{vF:()=>"vscode",Xb:()=>s,IF:()=>a});var r=n("DBCl"),i=n("GDNt");' +
  `function a(e,t,n){return[e,t,n]}${INLINE_CODEX_REQUEST_WRAPPER}}`;
const rspackChunk = (id, ...modules) =>
  `/*! LICENSE: ${id}.js.LICENSE.txt */\nexport const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];` +
  `export const __webpack_modules__={${modules.join(",")}};`;
const currentInlineChunk = (source) =>
  rspackChunk(182735, source).replace("export const __rspack_esm_id=182735;", "");

test("findCodexRequestWebviewAsset resolves the rspack request module, export and chunk", () => {
  const { findCodexRequestWebviewAsset } = require("./assets.js");
  withAssets({ "158624.entry.js": rspackChunk(158624, "Ab12(e,t,n){t.x=1}") }, ({ root }) => {
    const assets = path.join(root, "webview", "assets");
    fs.mkdirSync(path.join(assets, "async"));
    fs.writeFileSync(
      path.join(assets, "async", "24191.7b05d5cf83.js"),
      rspackChunk(24191, "odKs(e,t,n){t.A=1}", CODEX_REQUEST_MODULE),
    );
    // A chunk that only mentions the URL without the wrapper contract is ignored.
    fs.writeFileSync(
      path.join(assets, "async", "1.a.js"),
      rspackChunk(1, "Zz00(e,t,n){let a=`vscode://codex/${e}`;t.A=a}"),
    );
    assert.deepEqual(findCodexRequestWebviewAsset(assets), {
      assetName: "async/24191.7b05d5cf83.js",
      chunkId: 24191,
      moduleId: "M8aW",
      exportName: "Xb",
    });

    fs.writeFileSync(
      path.join(assets, "async", "2.b.js"),
      rspackChunk(2, CODEX_REQUEST_MODULE.replace("M8aW", "Q9zz")),
    );
    assert.throws(() => findCodexRequestWebviewAsset(assets), /multiple Codex request API assets/);
    fs.writeFileSync(
      path.join(assets, "async", "2.b.js"),
      rspackChunk(2, CODEX_REQUEST_MODULE.replace("M8aW", "Q9zz").replace("Xb:()=>s,", "")),
    );
    assert.equal(findCodexRequestWebviewAsset(assets).moduleId, "M8aW");
  });
});

test("findCodexRequestWebviewAsset binds the exported inline request and rejects mismatches", () => {
  const { findCodexRequestWebviewAsset } = require("./assets.js");
  withAssets({ "request.js": currentInlineChunk(INLINE_CODEX_REQUEST_MODULE) }, ({ root }) => {
    const assets = path.join(root, "webview", "assets");
    const file = path.join(assets, "request.js");
    assert.deepEqual(findCodexRequestWebviewAsset(assets), {
      assetName: "request.js", chunkId: 182735, moduleId: "M8aW", exportName: "Xb",
    });
    const changed = [
      INLINE_CODEX_REQUEST_MODULE.replace("Xb:()=>s", "Xb:()=>a"),
      INLINE_CODEX_REQUEST_MODULE.replace("}(t,a,o,l,u,d)", "}(t,o,a,l,u,d)"),
      INLINE_CODEX_REQUEST_MODULE.replace("${e}`", "${t}`"),
      INLINE_CODEX_REQUEST_MODULE.replace("JSON.stringify(t)", "JSON.stringify(e)"),
      INLINE_CODEX_REQUEST_MODULE.replace("}(s),a,o)).body", "}(a),a,o)).body"),
      INLINE_CODEX_REQUEST_MODULE.replace("}(s),a,o)).body", "}(s),o,a)).body"),
      INLINE_CODEX_REQUEST_MODULE.replace("return n?n(l):l", "return n?n(l):e"),
      INLINE_CODEX_REQUEST_MODULE.replace(INLINE_CODEX_REQUEST_WRAPPER,
        `${INLINE_CODEX_REQUEST_WRAPPER}${INLINE_CODEX_REQUEST_WRAPPER.replace("function s(", "function q(")}`),
    ];
    for (const source of changed) {
      fs.writeFileSync(file, currentInlineChunk(source));
      assert.throws(() => findCodexRequestWebviewAsset(assets), /Could not find Codex request API asset/);
    }
    const scalarOnly = rspackChunk(182735, INLINE_CODEX_REQUEST_MODULE)
      .replace("export const __rspack_esm_ids=[182735];", "");
    fs.writeFileSync(file, scalarOnly);
    assert.equal(findCodexRequestWebviewAsset(assets).chunkId, 182735);
    const badHeaders = [
      rspackChunk(182735, INLINE_CODEX_REQUEST_MODULE).replace("__rspack_esm_id=182735", "__rspack_esm_id=1"),
      currentInlineChunk(INLINE_CODEX_REQUEST_MODULE).replace("__rspack_esm_ids=[182735]", "__rspack_esm_ids=[182735,1]"),
      currentInlineChunk(INLINE_CODEX_REQUEST_MODULE).replace("__rspack_esm_ids=[182735]", "__rspack_esm_ids=[]"),
      currentInlineChunk(INLINE_CODEX_REQUEST_MODULE).replace("export const __rspack_esm_ids", "export const __rspack_esm_ids=[182735];export const __rspack_esm_ids"),
    ];
    for (const source of badHeaders) {
      fs.writeFileSync(file, source);
      assert.throws(() => findCodexRequestWebviewAsset(assets), /Could not find Codex request API asset/);
    }
  });
});

test('an opted-in asset patch updates each matching bundle and is idempotent', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-asset-patch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, 'webview', 'assets');
  fs.mkdirSync(assets, { recursive: true });
  for (const name of ['one.js', 'two.js']) fs.writeFileSync(path.join(assets, name), 'const selected = "before";');
  fs.writeFileSync(path.join(assets, 'other.js'), 'const unrelated = "before";');
  const match = source => source.includes('selected');
  const apply = source => source.replace('before', 'after');
  const patch = () => patchUniqueAssetFile(root, /\.js$/, match, apply, 'missing', 'ambiguous', null, true);
  const first = patch();
  assert.equal(first.matched, 2);
  assert.equal(first.changed, 2);
  assert.match(fs.readFileSync(path.join(assets, 'one.js'), 'utf8'), /after/);
  assert.match(fs.readFileSync(path.join(assets, 'two.js'), 'utf8'), /after/);
  assert.match(fs.readFileSync(path.join(assets, 'other.js'), 'utf8'), /before/);
  assert.equal(patch().changed, 0);
});

test('a multi-asset patch writes nothing if any matching bundle becomes invalid', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-asset-atomic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, 'webview', 'assets');
  fs.mkdirSync(assets, { recursive: true });
  const first = 'const selected = "one";';
  const second = 'const selected = "two";';
  fs.writeFileSync(path.join(assets, 'one.js'), first);
  fs.writeFileSync(path.join(assets, 'two.js'), second);
  const result = patchUniqueAssetFile(root, /\.js$/, source => source.includes('selected'),
    source => source.includes('two') ? source + ' const broken = ;' : source.replace('one', 'changed'),
    'missing', 'ambiguous', null, true);
  assert.equal(result.changed, 0);
  assert.equal(fs.readFileSync(path.join(assets, 'one.js'), 'utf8'), first);
  assert.equal(fs.readFileSync(path.join(assets, 'two.js'), 'utf8'), second);
});

test("Neon IPC adapter validates POST forwarding and preserves dollar identifiers after a statement", () => {
  const { ipcChunk } = require("../../../tests/fixtures/rspack-ipc-request.cjs");
  const source = ipcChunk.replace(/\bClient\b/g, () => "$$Client")
    .replace(/\bu\b/g, () => "$$")
    .replace(/\bn\.d\(t,/, () => "$$require.d(t,")
    .replace("Ipc(e,t,n)", () => "Ipc(e,t,$$require)");
  const adapter = adaptRspackIpcRequest(source, "request.js");
  assert.ok(adapter);
  assert.match(adapter.source, /tail=1;async function codexDesktopLinuxRawRequest/);
  assert.match(adapter.source, /\$\$Client\.getInstance/);
  assert.match(adapter.source, /\$\$\.startsWith/);
  for (const drifted of [
    source.replace("async post(", "async submit("),
    source.replace("signal:i,responsePriority:r", "signal:r,responsePriority:i"),
  ]) {
    assert.equal(adaptRspackIpcRequest(drifted, "request.js"), null);
  }
});

test("Neon IPC adapter preparation leaves bytes untouched until the descriptor commits", () => {
  const { ipcChunk } = require("../../../tests/fixtures/rspack-ipc-request.cjs");
  const { createWebviewAssetEdits, stageCodexRequestWebviewAsset, findCodexRequestWebviewAsset } = require("./assets.js");
  withAssets({ "ipc.js": ipcChunk }, ({ root, read }) => {
    const assets = path.join(root, "webview", "assets");
    const pending = createWebviewAssetEdits(assets);
    assert.equal(stageCodexRequestWebviewAsset(assets, pending).ipcAdapter, true);
    assert.equal(read("ipc.js"), ipcChunk);
    assert.throws(() => findCodexRequestWebviewAsset(assets), /Could not find/);
    assert.equal(pending.commit(), 1);
    assert.equal(findCodexRequestWebviewAsset(assets).ipcAdapter, true);
  });
});

test("Neon webview commit rolls back both chunks after a partial write", t => {
  const { createWebviewAssetEdits } = require("./assets.js");
  withAssets({ "first.js": "let one=1;", "second.js": "let two=2;" }, ({ root, read }) => {
    const assets = path.join(root, "webview", "assets");
    const pending = createWebviewAssetEdits(assets);
    pending.stage("first.js", read("first.js"), "let one=10;");
    pending.stage("second.js", read("second.js"), "let two=20;");
    const write = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", (file, source, ...options) => {
      if (file === path.join(assets, "second.js") && source === "let two=20;") {
        write(file, "partial", ...options);
        throw Error("fixture write failed");
      }
      return write(file, source, ...options);
    });
    assert.throws(() => pending.commit(), /fixture write failed/);
    assert.equal(read("first.js"), "let one=1;");
    assert.equal(read("second.js"), "let two=2;");
  });
});
