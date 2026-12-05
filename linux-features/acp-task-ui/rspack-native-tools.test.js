"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { rspackModules } = require("./rspack-utils.js");
const { applyAcpNativeAgentToolsPatch, applyAcpNativeToolContextSource } = require("./host-agent-tools.js");
const { applyNativeToolsPatch: applyTaskListToolsPatch } = require("../live-task-list/native-tools.js");

const chunk = (id, modules) => `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${modules}};`;
const initial = chunk(1,
  'T(e,t,n){let z="read_thread_terminal";n.d(t,{},{handler:async function(){return{sensitive:{tool:z}}},def:{name:z,description:"Read the current app terminal output",inputSchema:{}},id:z})},' +
  'I(e,t,n){var x=n("T");let eager=new Set([x.def.name]);function getTools(){return [0,x.def,...[]]}n.d(t,{getTools:()=>getTools,eager:()=>eager})},' +
  'Claim(e,t,n){async function run(e){if(y?.aborted||null!=p.appServices.dynamicToolCalls&&' +
  '!await p.appServices.dynamicToolCalls.tryClaimExecution({callId:p.callId,hostId:h,threadId:th,turnId:p.turnId})||y?.aborted)return!1;' +
  'let k=async()=>{return!1};return await async function({isCancelled:r},i){return await i()}' +
  '({isCancelled:k},async(t,r)=>{let a;try{({executeDynamicToolCallRequest:a}=await ' +
  'Promise.all([n.e(5)]).then(()=>n("D")))}catch(e){return!1}' +
  'return!await k()&&a(e,{onToolResult:t,installedBundleVersion:r})})}},' +
  'Req(e,t,n){n.d(t,{post:()=>s});var i=n("fetch");async function s(...e){let[t,n]=e,{params:r,select:i,signal:a,source:l,responsePriority:u}=n??{};return o(t,r,i,a,l,u)}' +
  'async function o(e,t,n,a,s,o){let l=(await i._n.getInstance().post(`vscode://codex/${e}`,JSON.stringify(t),a,o)).body;return n?n(l):l}}');
const execution = chunk(5,
  'D(e,t,n){n.d(t,{executeDynamicToolCallRequest:()=>dispatch});var v=n("T"),req=n("Req"),i=n("normalize");let allowed=new Set([v.id]);' +
  'async function dispatch({scope:s,serverRequest:q,hostId:h,queryClient:j,signal:signal,transport:z,callerSource:c="codex"},{onToolResult:o}){' +
  'let result,{id:k,params:p}=q,{threadId:thread,tool:tool}=p;if(!allowed.has(tool))return "unavailable";' +
  'switch(tool){case v.id:{let x=(0,i.f)(thread);result=await Promise.resolve("terminal");break}default:result="unknown"}return result}}');

test("a second native-tool family composes with the existing ACP tools", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-native-compose-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets", "async"); fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "1.js"), initial); fs.writeFileSync(path.join(assets, "5.js"), execution);
  assert.equal(applyAcpNativeAgentToolsPatch(root).changed, 2);
  assert.equal(applyTaskListToolsPatch(root).changed, 2);
  assert.deepEqual(applyAcpNativeAgentToolsPatch(root), { matched: 2, changed: 0 });
  assert.deepEqual(applyTaskListToolsPatch(root), { matched: 2, changed: 0 });
  const source = fs.readFileSync(path.join(assets, "5.js"), "utf8");
  assert.equal(source.split("case `acp_send_child_task`:").length, 2);
  assert.equal(source.split("case `desktop_task_list_read`:").length, 2);
  assert.equal(source.split("case `desktop_task_list_update`:").length, 2);
});

test("rspack activity context survives a request branch and updates cached task identities", () => {
  const row = 'function Cz(e){let spare,t=(0,wz.c)(16),{conversationId:n,enableTimelineTargets:r,agentActivityIcon:i,' +
    'isLeadingSummaryPart:a,item:o,variant:s}=e,c=a===void 0||a,l=s===void 0?"row":s;let u,d;' +
    'if(t[0]!==i||t[1]!==c||t[2]!==o||t[3]!==l){d=Symbol.for("react.early_return_sentinel");' +
    'bb0:{let e=Ih(o);if(e?.hiddenInConversation===!0){d=null;break bb0}u=e?.render?.(o,l,i,c)}' +
    't[0]=i,t[1]=c,t[2]=o,t[3]=l,t[4]=u,t[5]=d}else u=t[4],d=t[5];return d!==Symbol.for("react.early_return_sentinel")?d:u}';
  const turn = 'function NW(e){var spare;let x,t=(0,JW.c)(371),{item:n,conversationId:d,hostId:y,turnId:C,enableTimelineTargets:Se,agentActivityIcon:Y}=e;' +
    'switch(n.type){case"dynamic-tool-call":{let e,q;if(n.special){let e;return e="special",e}' +
    'return t[354]!==Y||t[355]!==d||t[356]!==Se||t[357]!==n?' +
    '(q=(0,$.jsx)(ns.w,{agentActivityIcon:Y,conversationId:d,enableTimelineTargets:Se,item:n}),' +
    't[354]=Y,t[355]=d,t[356]=Se,t[357]=n,t[358]=q):q=t[358],q}}}';
  const source = 'const __webpack_modules__={R(e,t,n){n.d(t,{w:()=>Cz});' + row +
    '},T(e,t,n){var ns=n("R");n.d(t,{run:()=>NW});' + turn + '}};';
  const patched = applyAcpNativeToolContextSource(source);
  assert.notEqual(patched, source);
  assert.equal(applyAcpNativeToolContextSource(patched), patched);
  const dollarRow = row.replace(/\bt\b/g, () => '$$');
  const dollarTurn = turn.replace(/\by\b/g, () => '$$');
  const dollarSource = source.replace(row, () => dollarRow).replace(turn, () => dollarTurn);
  const dollarPatched = applyAcpNativeToolContextSource(dollarSource);
  assert.notEqual(dollarPatched, dollarSource);
  assert.ok(dollarPatched.includes('$$[16]'));
  assert.ok(dollarPatched.includes('hostId:$$'));
  assert.doesNotThrow(() => new vm.Script(dollarPatched));
  const rowMemo = [], turnMemo = [];
  const context = { wz: { c: () => rowMemo }, JW: { c: () => turnMemo },
    Ih: item => item.hidden ? { hiddenInConversation: true } : { render: (item, variant, icon, leading, identity) => identity },
    $: { jsx: (component, props) => component(props) } };
  vm.runInNewContext(patched + 'globalThis.modules=__webpack_modules__;', context);
  const load = id => { const exports = {}; context.modules[id]({}, exports, load); return exports; };
  load.d = (target, entries) => { for (const [key, get] of Object.entries(entries)) Object.defineProperty(target, key, { get }); };
  const run = load("T").run, item = { type: "dynamic-tool-call" };
  const props = { item, conversationId: "thread-1", hostId: "host-1", turnId: "turn-1", enableTimelineTargets: true, agentActivityIcon: "icon" };
  for (const [change, expected] of [[{}, ["host-1", "thread-1", "turn-1"]],
    [{ hostId: "host-2" }, ["host-2", "thread-1", "turn-1"]],
    [{ conversationId: "thread-2" }, ["host-2", "thread-2", "turn-1"]],
    [{ turnId: "turn-2" }, ["host-2", "thread-2", "turn-2"]]]) {
    Object.assign(props, change);
    const result = run(props);
    assert.deepEqual([result.hostId, result.threadId, result.turnId], expected);
  }
  item.special = true;
  assert.equal(run(props), "special");
  assert.equal(run({ ...props, item: { type: "dynamic-tool-call", hidden: true } }), null);
  const outsideTurn = turn.replace('return t[354]', 'return "not-row"}let e,q;return t[354]')
    .replace(':q=t[358],q}}}', ':q=t[358],q}}');
  const outsideCase = source.replace(turn, outsideTurn);
  assert.doesNotThrow(() => new vm.Script(outsideCase));
  for (const drift of [source + source, source.replace('ns=n("R")', 'ns=n("other")'),
    source.replace('react.early_return_sentinel', 'different_sentinel'),
    source.replace('e?.hiddenInConversation===!0', 'other?.hiddenInConversation===!0'),
    source.replace('case"dynamic-tool-call":', 'case"dynamic-tool-call":{return "noop"}case"other-call":'), outsideCase]) {
    assert.equal(applyAcpNativeToolContextSource(drift), drift);
  }
});

test("rspack tools are advertised eagerly and dispatch through the current host request", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-native-rspack-")), assets = path.join(root, "webview", "assets", "async");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "1.abc.js"), initial);
  fs.writeFileSync(path.join(assets, "5.abc.js"), execution);
  assert.deepEqual(applyAcpNativeAgentToolsPatch(root), { matched: 2, changed: 2 });
  assert.deepEqual(applyAcpNativeAgentToolsPatch(root), { matched: 2, changed: 0 });
  const initialModules = rspackModules(fs.readFileSync(path.join(assets, "1.abc.js"), "utf8"));
  const execModule = rspackModules(fs.readFileSync(path.join(assets, "5.abc.js"), "utf8"))[0];
  const terminal = { def: { name: "read_thread_terminal" }, id: "read_thread_terminal" }, calls = [];
  const dependencies = { T: terminal, Req: { post: async (route, request) => {
    calls.push({ route, request }); return { ok: true, json: { eligibleAgents: [] } };
  } }, normalize: { f: value => value } };
  const requireModule = id => dependencies[id];
  requireModule.d = (target, entries, values) => {
    for (const [key, value] of Object.entries(entries ?? {})) Object.defineProperty(target, key, { get: value });
    Object.assign(target, values ?? {});
  };
  const run = module => {
    const exports = {}, context = { setTimeout, clearTimeout, Buffer, localStorage: { getItem: () => null, setItem() {} } };
    vm.runInNewContext(`(function(e,t,n)${module.body})`, context)({}, exports, requireModule);
    return exports;
  };
  const advertised = run(initialModules.find(module => module.id === "I"));
  assert.ok(advertised.getTools().some(tool => tool.name === "acp_get_turn_grant"));
  assert.equal(advertised.eager.has("acp_get_turn_grant"), true);
  for (const name of ["acp_send_child_task", "acp_prepare_child_transfer", "acp_dispatch_child_transfer"]) {
    const scope = advertised.getTools().find(tool => tool.name === name).inputSchema.properties.write_scope;
    assert.match(scope.properties.prefixes.description, /exact repository-relative file or directory/);
    assert.match(scope.properties.prefixes.description, /Filename stems and globs do not match/);
  }
  const dispatch = run(execModule).executeDynamicToolCallRequest;
  const signal = new AbortController().signal;
  const result = await dispatch({ scope: {}, serverRequest: { id: 1, params: { threadId: "task", turnId: "turn",
    callId: "call", tool: "acp_get_turn_grant", arguments: {} } }, hostId: "local", queryClient: {}, signal,
    transport: "dynamic" }, {});
  assert.equal(result.success, true);
  assert.ok(calls.some(call => call.route.endsWith("-codex-grant")));
});

test("native ACP distinguishes an in-flight caller abort from a transport rejection", async () => {
  const { toolRuntimeSource } = require("./host-agent-tools.js");
  const controller = new AbortController();
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const call = vm.runInNewContext(
    toolRuntimeSource({ parts: "dispatch", routes: { codexRead: "fixture" },
      requestBinding: "request", requestExportName: "post" }) + "\ncodexLinuxAcpToolCallWithAbort",
    { request: { post: (_route, { signal }) => {
      if (!signal) return Promise.reject(new Error("transport rejected"));
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        entered();
      });
    } } },
  );
  const source = { hostId: "local", threadId: "fixture-thread", turnId: "fixture-turn", callId: "fixture-call" };
  const args = { child_id: "fixture-child" };
  const pending = call("codexRead", args, { ...source, signal: controller.signal });
  await started;
  controller.abort("fixture abort");
  const cancelled = JSON.parse((await pending).contentItems[0].text);
  assert.equal(cancelled.code, "turn_cancelled");
  assert.equal(cancelled.hostOutcome, "uncertain");
  assert.equal(cancelled.childId, args.child_id);
  assert.equal(cancelled.sourceCallId, source.callId);
  assert.equal(cancelled.abortReason, "fixture abort");
  const failure = JSON.parse((await call("codexRead", args, source)).contentItems[0].text);
  assert.equal(failure.code, "host_request_failed");
  assert.equal(failure.hostOutcome, undefined);
});

test("Neon lazy ACP request loads a preserved same-chunk IPC adapter", async t => {
  const { ipcModule } = require("../../tests/fixtures/rspack-ipc-request.cjs");
  const { findCodexRequestWebviewAsset } = require("../../scripts/patches/lib/assets.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-lazy-ipc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets", "async");
  fs.mkdirSync(assets, { recursive: true });
  const initFile = path.join(assets, "initial.js");
  const execFile = path.join(assets, "execution.js");
  const request = rspackModules(initial).find(module => module.id === "Req");
  assert.ok(request);
  const incoming = initial.slice(0, request.start) + ipcModule.slice(ipcModule.indexOf("{")) + initial.slice(request.end);
  const lazyExecution = execution.replace(/([\w$]+)=[\w$]+\("Req"\)/, "$1=null");
  assert.notEqual(lazyExecution, execution);
  fs.writeFileSync(initFile, incoming);
  fs.writeFileSync(execFile, lazyExecution);
  assert.equal(applyAcpNativeAgentToolsPatch(root).changed, 2);
  const contract = findCodexRequestWebviewAsset(path.dirname(assets));
  assert.equal(contract.ipcAdapter, true);
  assert.equal(applyAcpNativeAgentToolsPatch(root).changed, 0);

  const loaded = [], messages = [];
  const readModule = (file, predicate) => rspackModules(fs.readFileSync(file, "utf8")).find(predicate);
  const exportsFor = module => {
    const exports = {};
    const context = { requireModule, exports, bridge: { subscribe() {}, dispatchMessage(...args) { messages.push(args); } } };
    vm.runInNewContext(`(function(${module.params.join(",")})${module.body})({},exports,requireModule)`, context);
    return exports;
  };
  const terminal = { def: { name: "read_thread_terminal" }, id: "read_thread_terminal" };
  const requireModule = id => {
    if (id === "T") return terminal;
    if (id === contract.moduleId) return exportsFor(readModule(initFile, module => module.id === id));
    return undefined;
  };
  requireModule.d = (target, values) => {
    for (const [key, get] of Object.entries(values)) Object.defineProperty(target, key, { get });
  };
  requireModule.e = async id => { loaded.push(id); };
  const dispatch = exportsFor(readModule(execFile, module => module.body.includes("executeDynamicToolCallRequest:")))
    .executeDynamicToolCallRequest;
  const result = await dispatch({
    scope: {}, queryClient: {}, transport: {}, hostId: "local", signal: new AbortController().signal,
    serverRequest: { id: 1, params: { threadId: "fixture-thread", turnId: "fixture-turn",
      callId: "fixture-call", tool: "acp_list_child_tasks", arguments: {} } },
  }, { onToolResult() {} });
  assert.equal(result.success, true);
  assert.deepEqual(loaded, [contract.chunkId]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0][0], "fetch");
  assert.match(messages[0][1], /^vscode:\/\/codex\//);
});

test("rspack tool readback rejects damaged definitions, dispatch cases, and task identities without writes", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-native-readback-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets", "async"), initialFile = path.join(assets, "1.abc.js"),
    executionFile = path.join(assets, "5.abc.js");
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(initialFile, initial);
  fs.writeFileSync(executionFile, execution);
  assert.equal(applyAcpNativeAgentToolsPatch(root).changed, 2);
  const patchedInitial = fs.readFileSync(initialFile, "utf8"), patchedExecution = fs.readFileSync(executionFile, "utf8");
  const label = 'case `acp_send_child_task`:';
  const variants = [
    ["renamed case", patchedInitial, patchedExecution.replace(label, 'case `missing_case`:') + `/*${label}*/`],
    ["duplicated case", patchedInitial, patchedExecution.replace(label, label + label)],
    ["wrong action", patchedInitial, patchedExecution.replace('codexLinuxAcpToolCallWithAbort("codexSend",', 'codexLinuxAcpToolCallWithAbort("codexRead",')],
    ["wrong task identity", patchedInitial, patchedExecution.replace('threadId:thread,turnId:p.turnId', 'threadId:other,turnId:p.turnId')],
    ["missing definition", patchedInitial.replace('name:"acp_send_child_task"', 'name:"missing_tool"') + '/*name:"acp_send_child_task"*/', patchedExecution],
    ["missing eager registration", patchedInitial.replace('...codexLinuxAcpToolDefinitions().map(x=>x.name)', ''), patchedExecution],
  ];
  for (const [name, alteredInitial, alteredExecution] of variants) {
    assert.ok(alteredInitial !== patchedInitial || alteredExecution !== patchedExecution, name);
    fs.writeFileSync(initialFile, alteredInitial);
    fs.writeFileSync(executionFile, alteredExecution);
    const result = applyAcpNativeAgentToolsPatch(root);
    assert.equal(result.changed, 0, name);
    assert.ok(result.reason, name);
    assert.equal(fs.readFileSync(initialFile, "utf8"), alteredInitial, name);
    assert.equal(fs.readFileSync(executionFile, "utf8"), alteredExecution, name);
  }
});

test("rspack tools reject missing or ambiguous top-level terminal exports", t => {
  for (const altered of [initial.replace(",id:z})", "})"), initial.replace(",id:z})", ",extra:z,id:z})"),
    initial.replace("n.d(t,{},{handler", "other.n.d(t,{},{handler")]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-native-exports-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const assets = path.join(root, "webview", "assets", "async");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "1.abc.js"), altered);
    fs.writeFileSync(path.join(assets, "5.abc.js"), execution);
    const result = applyAcpNativeAgentToolsPatch(root);
    assert.equal(result.changed, 0);
    assert.match(result.reason, /terminal exports unavailable/);
    assert.equal(fs.readFileSync(path.join(assets, "1.abc.js"), "utf8"), altered);
    assert.equal(fs.readFileSync(path.join(assets, "5.abc.js"), "utf8"), execution);
  }
});
