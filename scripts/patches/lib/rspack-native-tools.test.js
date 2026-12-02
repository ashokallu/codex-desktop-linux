"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { rspackModules } = require("./rspack-modules.js");
const { patchRspackNativeTools } = require("./rspack-native-tools.js");

const chunk = (id, modules) => `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${modules}};`;
const initial = chunk(1,
  'T(e,t,n){let z="read_thread_terminal";n.d(t,{},{handler:async function(){return{sensitive:{tool:z}}},def:{name:z,description:"Read the current app terminal output",inputSchema:{}},id:z})},' +
  'I(e,t,n){var x=n("T");let eager=new Set([x.def.name]);function getTools(){return [0,x.def,...[]]}n.d(t,{getTools:()=>getTools,eager:()=>eager})},' +
  'Claim(e,t,n){async function run(){return await d.tryClaimExecution({callId:p.callId,hostId:h,threadId:th,turnId:p.turnId}),n.e(5).then(n.bind(n,"D"))}},' +
  'Req(e,t,n){n.d(t,{post:()=>s});var i=n("fetch");async function s(...e){let[t,n]=e,{params:r,select:i,signal:a,source:l,responsePriority:u}=n??{};return o(t,r,i,a,l,u)}' +
  'async function o(e,t,n,a,s,o){let l=(await i._n.getInstance().post(`vscode://codex/${e}`,JSON.stringify(t),a,o)).body;return n?n(l):l}}');
const execution = chunk(5,
  'D(e,t,n){n.d(t,{executeDynamicToolCallRequest:()=>dispatch});var v=n("T"),req=n("Req"),i=n("normalize");let allowed=new Set([v.id]);' +
  'async function dispatch({scope:s,serverRequest:q,hostId:h,queryClient:j,signal:signal,transport:z,callerSource:c="codex"},{onToolResult:o}){' +
  'let result,{id:k,params:p}=q,{threadId:thread,tool:tool}=p;if(!allowed.has(tool))return "unavailable";' +
  'switch(tool){case v.id:{let x=(0,i.f)(thread);result=await Promise.resolve("terminal");break}default:result="unknown"}return result}}');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-registry-test-"));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^codex-native-registry-test-/);
    fs.rmSync(root, { recursive: true, force: false });
  });
  const assets = path.join(root, "webview", "assets", "async"); fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "1.js"), initial); fs.writeFileSync(path.join(assets, "5.js"), execution);
  return { root, assets };
}

function contribution(label, tool) {
  const marker = `codexLinuxFixture${label}Marker`, definitionsFn = `codexLinuxFixture${label}ToolDefinitions`,
    namesFn = `codexLinuxFixture${label}ToolNames`;
  return { PATCH_MARKER: marker, definitionsFn, namesFn, appendAfterExisting: true, TOOL_ACTIONS: [], ROUTES: {}, toolNames: [tool],
    toolRuntimeSource: ({ parts }) => parts === "definitions"
      ? `/*${marker}*/function ${definitionsFn}(){return[{name:"${tool}",description:"fixture",inputSchema:{}}]}`
      : `/*${marker}*/function ${namesFn}(){return["${tool}"]}`,
    injectedToolCases: (result, _params, context) => `case \`${tool}\`:${result}={success:true,origin:${context}};break;`,
  };
}

test("memory native tools compose with task-list tools and guard each contribution on repeat", t => {
  const { root, assets } = fixture(t);
  const { applyExtractedAppPatchDescriptors } = require("../engine.js");
  const { createPatchReport } = require("../../lib/patch-report.js");
  const taskList = require("../../../linux-features/live-task-list/native-tools.js");
  const memory = require("../../../linux-features/memory-access/native-tools.js");
  const descriptors = [...taskList.descriptors, ...memory.descriptors]
    .map(descriptor => ({ ...descriptor, sourceKind: "feature" }));
  const run = () => {
    const report = createPatchReport();
    applyExtractedAppPatchDescriptors(root, descriptors, {}, report, "extracted-app:post-webview");
    return report.patches;
  };

  assert.deepEqual(run().map(row => row.status), ["applied", "applied"]);
  const repeated = run();
  assert.deepEqual(repeated.map(row => row.status), ["already-applied", "already-applied"]);
  assert.ok(repeated.every(row => row.strategies?.some(({ strategy }) => strategy === "already-applied")));

  for (const [index, family] of ["LiveTaskList", "MemoryAccess"].entries()) {
    const spread = `,...codexLinux${family}ToolNames()`;
    const file = fs.readdirSync(assets).map(entry => path.join(assets, entry))
      .find(candidate => fs.readFileSync(candidate, "utf8").includes(spread));
    assert.ok(file);
    const source = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, source.replace(spread, ""));
    const damaged = run();
    assert.equal(damaged[index].status, "skipped-optional");
    assert.match(damaged[index].reason, /incomplete native agent tools patch/);
    assert.equal(damaged[1 - index].status, "already-applied");
    fs.writeFileSync(file, source);
  }
});

test("independent native-tool contributions compose and remain idempotent", async t => {
  const { root, assets } = fixture(t), a = contribution("Alpha", "fixture_alpha"), b = contribution("Beta", "fixture_beta");
  assert.deepEqual(patchRspackNativeTools(root, a), { matched: 2, changed: 2 });
  assert.deepEqual(patchRspackNativeTools(root, b), { matched: 2, changed: 2 });
  assert.deepEqual(patchRspackNativeTools(root, a), { matched: 2, changed: 0 });
  assert.deepEqual(patchRspackNativeTools(root, b), { matched: 2, changed: 0 });
  const initialModules = rspackModules(fs.readFileSync(path.join(assets, "1.js"), "utf8"));
  const executionModule = rspackModules(fs.readFileSync(path.join(assets, "5.js"), "utf8"))[0];
  const requireModule = id => ({ T: { def: { name: "read_thread_terminal" }, id: "read_thread_terminal" },
    Req: { post() {} }, normalize: { f: value => value } })[id];
  requireModule.d = (target, getters, values) => {
    for (const [key, get] of Object.entries(getters ?? {})) Object.defineProperty(target, key, { get });
    Object.assign(target, values ?? {});
  };
  const run = module => { const exports = {}; vm.runInNewContext(`(function(e,t,n)${module.body})`)({}, exports, requireModule); return exports; };
  const advertised = run(initialModules.find(module => module.id === "I"));
  assert.deepEqual(Array.from(advertised.getTools(), value => value?.name).filter(Boolean),
    ["read_thread_terminal", "fixture_alpha", "fixture_beta"]);
  assert.equal(advertised.eager.has("fixture_alpha") && advertised.eager.has("fixture_beta"), true);
  const dispatch = run(executionModule).executeDynamicToolCallRequest;
  const signal = new AbortController().signal;
  for (const tool of ["fixture_alpha", "fixture_beta"]) {
    const result = await dispatch({ scope: {}, serverRequest: { id: 1, params: { threadId: "task", turnId: "turn",
      callId: "call", tool, arguments: {} } }, hostId: "local", queryClient: {}, signal, transport: "dynamic" }, {});
    assert.equal(result.success, true);
    assert.equal(result.origin.threadId, "task");
    assert.equal(result.origin.turnId, "turn");
  }
});

test("native tool patch preserves dollar-bearing upstream identifiers", t => {
  const { root, assets } = fixture(t), api = contribution("Dollar$$", "fixture_dollar");
  const first = path.join(assets, "1.js"), second = path.join(assets, "5.js");
  fs.writeFileSync(first, initial.replace(/\bx\b/g, () => "$$"));
  fs.writeFileSync(second, execution.replace(/\bv\b/g, () => "$$"));
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 2 });
  const initialOutput = fs.readFileSync(first, "utf8");
  const executionOutput = fs.readFileSync(second, "utf8");
  assert.ok(initialOutput.includes("$$.def.name"));
  assert.ok(executionOutput.includes("case $$.id:"));
  assert.ok(executionOutput.includes("new Set([$$.id,"));
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 0 });
  assert.equal(fs.readFileSync(first, "utf8"), initialOutput);
  assert.equal(fs.readFileSync(second, "utf8"), executionOutput);
});

test("duplicate names and incomplete contributions are refused without changing assets", t => {
  const { root, assets } = fixture(t), first = contribution("Alpha", "fixture_alpha");
  assert.equal(patchRspackNativeTools(root, first).changed, 2);
  const firstFile = path.join(assets, "1.js"), secondFile = path.join(assets, "5.js"), before = [firstFile, secondFile].map(file => fs.readFileSync(file, "utf8"));
  const duplicate = patchRspackNativeTools(root, contribution("Beta", "fixture_alpha"));
  assert.equal(duplicate.changed, 0); assert.ok(duplicate.reason);
  assert.deepEqual([firstFile, secondFile].map(file => fs.readFileSync(file, "utf8")), before);
  fs.writeFileSync(secondFile, before[1].replace('case `fixture_alpha`:', 'case `missing`:'));
  const damaged = fs.readFileSync(secondFile, "utf8"), result = patchRspackNativeTools(root, first);
  assert.equal(result.changed, 0); assert.ok(result.reason);
  assert.equal(fs.readFileSync(secondFile, "utf8"), damaged);
});

test("readback rejects an intact contribution outside the actual dispatcher switch", t => {
  const { root, assets } = fixture(t), api = contribution("Alpha", "fixture_alpha");
  assert.equal(patchRspackNativeTools(root, api).changed, 2);
  const executionFile = path.join(assets, "5.js"), source = fs.readFileSync(executionFile, "utf8");
  const start = source.indexOf('case `fixture_alpha`:'), end = source.indexOf('case v.id:', start);
  assert.ok(start >= 0 && end > start);
  const inserted = source.slice(start, end);
  const variants = [
    source.replace(inserted, `/*${inserted}*/`),
    source.replace(inserted, "").replace("switch(tool){", `switch(tool){case 'shadow':{switch(tool){${inserted}default:break}break}`),
  ];
  for (const changed of variants) {
    fs.writeFileSync(executionFile, changed);
    const result = patchRspackNativeTools(root, api);
    assert.equal(result.changed, 0);
    assert.match(result.reason, /incomplete native agent tools patch/);
    assert.equal(fs.readFileSync(executionFile, "utf8"), changed);
  }
});
