"use strict";

// Split-renderer coverage for the legacy thread parent-pull bridge.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  CONTINUE_TURN_MARKER,
  EXECUTION_BRIDGE_MARKER,
  EXECUTION_BRIDGE_NAME,
  PRIVATE_SERVICE_KEY,
  RENDERER_MARKER,
  applyLegacyThreadBootstrapSplitRendererPatch,
  codexLinuxLegacyCreateReceiptV1,
  patchLegacyThreadBootstrapAssets,
  rendererServiceSource,
  splitRendererContract,
} = require("./legacy-thread-bootstrap-patch.js");

const FILES = {
  shared: "app-shared-fix1.js",
  initial: "app-initial-fix2.js",
  execution: "execution-fix3.js",
};
const SOURCE_THREAD = "00dc7289-3600-7000-8000-000000000001";
const CHILD_THREAD = "00dc7289-3600-7000-8000-000000000003";

function splitFixture() {
  const shared = [
    'import{t}from"./rolldown-runtime-fix.js";',
    "class Wk{}let Q={},Zp=()=>({}),Jl={LOCAL_PROJECTS:1,THREAD_PROJECT_ASSIGNMENTS:2},K8=e=>e,ik=(e,t)=>t,tk=(e,t)=>t,W8=()=>null,yz=e=>e,hB=0;",
    "function u1(e){return e.turns}function p1(e){return u1(e).at(-1)??null}",
    "function d1(e){let t=u1(e);return e.turnHistory?.kind===`canonical`?yz(t,e.turns,{policy:hB}):t}",
    "var TI,EI;function DI(){return(DI=t((()=>{TI=`local`,EI=TI})))()}",
    "var Pq,epn;function Lb(){return(Lb=t((()=>{Pq=tk(Q,({get:e})=>Zp(e,Jl.LOCAL_PROJECTS)??{}),epn=tk(Q,({get:e})=>Zp(e,Jl.THREAD_PROJECT_ASSIGNMENTS))})))()}",
    "var NQ,ejn;function tjn(){return(tjn=t((()=>{NQ={},ejn=ik(Q,(e,{get:t})=>{if(e==null)return null;let n=t(NQ,e);return n?.pending?.cwd??(n?.project==null?null:n.applied?.cwd)??null})})))()}",
    "var X8,iHr,cUr,iUr,Dk,e5;function R8(){return(R8=t((()=>{X8=tk(Q,()=>[]),iHr=Kb8(Qb,(e,{get:t})=>t(tb8,e)?.cwd??null),cUr=K8(e=>p1(e)?.turnId??null),iUr=K8(p1),Dk=K8(d1),e5=ik(Q,(e,{get:t})=>{let n=t(X8),r=W8(t,e),i=r==null?null:n.find(e=>e.getHostId()===r);if(i!=null)return i;return null})})))()}",
    "var ywt,bwt;function xwt(){return(xwt=t((()=>{ywt=class extends Wk{scope=null;threadActionEnqueuer=null;bindScope(e){return this.scope=e,()=>{this.scope===e&&(this.scope=null)}}async run(e){let t=this.scope;if(t==null)throw Error(`The target app window is not ready`);return t}},bwt=new ywt})))()}",
    "async function loadExecution(){return(await ce(()=>import(`./execution-fix3.js`),[],import.meta.url)).executeDynamicToolCallRequest}",
    "let szt={},izt={},xzt={},fWr={},oWr={};",
    "var mWr,hWr;function gWr(){return(gWr=t((()=>{xwt(),mWr=class extends Wk{#e;get services(){return this.#e}constructor(e){super(),this.#e=e}},hWr=new mWr({appActions:bwt,appUpdates:szt,clientCoordination:izt,downloads:xzt,notificationAudio:aq,windowCloseConfirmation:wq,...fWr,...oWr})})))()}",
    "export{X8 as vC,Pq as zz,gWr as g1};",
  ].join("");
  const initial = [
    'import{t}from"./rolldown-runtime-fix.js";import{vC as Sm,zz as Pz}from"./app-shared-fix1.js";',
    "async function Hao({scope:e,additionalUserInput:t,attachmentContext:r,config:i,model:a,prompt:l,aeonSourceHostId:d,sourceThreadId:f,serviceName:p,target:m,thinking:h,threadSource:g,turnTrigger:_,title:v}){if(i!=null&&f!=null)throw Error(`createThread config is not supported for delegated thread creation`);return{kind:`creation`,result:{status:`created`,conversationId:`x`,firstTurn:{status:`not-requested`}}}}",
    "var noo;function roo(){return(roo=t((()=>{noo={}})))()}",
    "function nNe(){return{trackMessageEvent(){}}}let bDe={A:1,S:2,F:3};function tm(){return{sendFollowUpMessage:async()=>`turn-native-2`}}",
    "async function gUa(e,t,n,r){if(r.prompt.trim().length===0)throw Error(`Cannot send an empty follow-up message.`);let i=nNe(e),a=!1,o=null;try{i.trackMessageEvent(t,bDe.A,`steer`,{threadId:n}),a=!0;let s=tm(e,t);o=await s.sendFollowUpMessage(n,r),i.trackMessageEvent(t,bDe.S,`steer`,{threadId:n,turnId:o})}catch(e){throw a&&i.trackMessageEvent(t,bDe.F,`steer`,{threadId:n,turnId:o}),e}}",
    "var qaa;",
    "async function vUa({scope:e,additionalContext:t,attachmentContext:n,hostId:r,messageMetadata:i,model:a,preferredHostId:o,prompt:s,sourceThreadId:c,threadId:l,thinking:u,turnTrigger:d,toolName:f}){let p=l;if(c!=null&&c!==l&&o!=null){let t=e.get(Sm).find(e=>e.getHostId()===o);t?.getConversation(c)}let m=r??`local`,g=p,_=s;if(await gUa(e,m,g,{additionalContext:t,attachmentContext:n,turnTrigger:d,messageMetadata:i,prompt:_,model:a,reasoningEffort:u}),c!=null){let t={phase:`inactive`};if(t.phase===`inactive`)return{threadId:p};let n=null;if(n==null)return{threadId:p}}return{threadId:p}}",
    "function yUa(e){return e}var xx;function xUa(){return(xUa=t((()=>{xx=1})))()}",
    "export{Hao as Pi,vUa as Pd,roo as Fi,xUa as Nd,yUa as q0};",
  ].join("");
  const execution = [
    'import{n as e}from"./rolldown-runtime-fix.js";import{Pi as Ji,Pd as Ki,Fi as yi,Nd as Vi,q0 as Qi}from"./app-initial-fix2.js";',
    "async function Md({scope:e,cursor:t,hostId:n,includeTurns:r=!0,includeItems:i=!0,includeOutputs:a,materializeChatGptAttachments:o=!1,maxOutputCharsPerItem:s,threadId:c,turnLimit:l}){return{thread:{id:c,hostId:n},turns:[]}}",
    "var Nd;function Pd(){return(Pd=e((()=>{Nd={timeoutMs:1}})))()}",
    "function vd({scope:e,...t}){return yd(e).waitForThreads(t)}function yd(e){return{waitForThreads:async()=>({polls:[]})}}var bd;function xd(){return(xd=e((()=>{bd=new WeakMap})))()}",
    "async function Ld({scope:e}){return await Ji({scope:e,turnTrigger:`app_tool_create_thread`})}async function Rd({scope:e}){return await Ki({scope:e,turnTrigger:`app_tool_send_message`})}",
    "async function If(e){return Qi(e)}var Rf;function Vf(){return(Vf=e((()=>{yi(),Vi(),Pd(),xd(),Rf=1})))()}Vf();",
    "export{If as executeDynamicToolCallRequest};\n//# sourceMappingURL=execution-fix3.js.map",
  ].join("");
  return { shared, initial, execution };
}

function mainFixture() {
  return [
    '"use strict";',
    "class Base{}",
    "let hostView={services:Promise.resolve({appActions:{enqueueForThread(){},run(){}}})};",
    "let Loe=class extends Base{windowManager;appViewsByWebContentsId;constructor(e,t){super(),this.windowManager=e,this.appViewsByWebContentsId=t}async runInPrimaryWindow(e){return(await this.getPrimaryAppView().services).appActions.run(e)}getPrimaryAppView(){return hostView}};",
    "let je={getWindowContext(){return{appActionHostService:new Loe({getPrimaryWindows(){return[]}},new Map),callDynamicAppTool(){},getMessageHandler(){return{requestDynamicToolsForThreadStart(){}}},setDynamicAppToolsPipePath(){}}}},L={add(){}},Fie=async()=>({pipePath:`pipe`,dispose(){}});",
    "async function start(){let Me=je.getWindowContext();try{let e=await Fie({callTool:(e,t)=>Me.callDynamicAppTool(e,t),listTools:()=>Me.getMessageHandler().requestDynamicToolsForThreadStart(null,!0)});Me.setDynamicAppToolsPipePath(e.pipePath),L.add(()=>{Me.setDynamicAppToolsPipePath(null),e.dispose()});return e}catch{return null}}",
  ].join("");
}

function checkModule(source) {
  execFileSync(process.execPath, ["--input-type=module", "--check"], { input: source, stdio: ["pipe", "ignore", "pipe"] });
}

function writeWorkspace(chunks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-legacy-split-"));
  const assets = path.join(root, "webview", "assets");
  const build = path.join(root, ".vite", "build");
  fs.mkdirSync(assets, { recursive: true });
  fs.mkdirSync(build, { recursive: true });
  fs.writeFileSync(path.join(build, "main-fixture.js"), mainFixture());
  fs.writeFileSync(path.join(assets, FILES.shared), chunks.shared);
  fs.writeFileSync(path.join(assets, FILES.initial), chunks.initial);
  fs.writeFileSync(path.join(assets, FILES.execution), chunks.execution);
  fs.writeFileSync(path.join(assets, "execution-policy-status-fix4.js"), "export const status=1;");
  fs.writeFileSync(path.join(assets, "register-app-actions-fixture.js"), "let appActionRegistry=new Map([[`app.help`,()=>null]]);export{appActionRegistry};");
  return root;
}

function digestTree(root) {
  const hash = crypto.createHash("sha256");
  for (const directory of [path.join(root, ".vite", "build"), path.join(root, "webview", "assets")]) {
    for (const name of fs.readdirSync(directory).sort()) {
      hash.update(name).update(fs.readFileSync(path.join(directory, name)));
    }
  }
  return hash.digest("hex");
}

test("split renderer patch spans app-shared, app-initial, and execution idempotently", () => {
  const chunks = splitFixture();
  const patched = applyLegacyThreadBootstrapSplitRendererPatch(chunks, FILES);

  assert.equal(patched.shared.split(RENDERER_MARKER).length - 1, 1);
  assert.match(patched.shared, new RegExp(`appActions:bwt,${PRIVATE_SERVICE_KEY}:codexLinuxLegacyThreadBootstrap,appUpdates`));
  assert.match(patched.shared, /await import\(`\.\/execution-fix3\.js`\)\)\?\.codexLinuxLegacyThreadNativeBridgeV1;/u);
  assert.equal(patched.shared.includes("codexLinuxNative.create({scope:a,"), true);
  assert.equal(patched.shared.includes("Hao"), false, "app-shared never names app-initial locals");
  // The S-local host manager collection is used, not app-initial's alias.
  assert.equal(patched.shared.includes("codexLinuxBoundThreadArchivedV1(o,X8,TI,n)"), true);
  assert.equal(patched.shared.includes("(o.get(e5,t)?.getHostId()??null)!==TI"), true);

  assert.equal(patched.initial.split(CONTINUE_TURN_MARKER).length - 1, 1);
  assert.equal(patched.initial.includes(RENDERER_MARKER), false);
  assert.equal(patched.initial.split("return{threadId:p,turnId:codexLinuxLegacyTurnId}").length - 1, 3);

  assert.equal(
    patched.execution.includes(
      `/*${EXECUTION_BRIDGE_MARKER}*/function ${EXECUTION_BRIDGE_NAME}(){return yi(),Vi(),Pd(),xd(),{create:Ji,continue:Ki,read:Md,wait:vd}}` +
        `export{If as executeDynamicToolCallRequest,${EXECUTION_BRIDGE_NAME}};`,
    ),
    true,
  );

  for (const source of Object.values(patched)) checkModule(source);
  assert.deepEqual(applyLegacyThreadBootstrapSplitRendererPatch(patched, FILES), patched);
});

test("split renderer contract resolves cross-chunk aliases through export and import lists", () => {
  const contract = splitRendererContract(splitFixture(), FILES);
  assert.equal(contract.layout, "split");
  assert.equal(contract.executionCreate, "Ji");
  assert.equal(contract.executionContinue, "Ki");
  assert.equal(contract.executionCreateInitializer, "yi");
  assert.equal(contract.executionContinueInitializer, "Vi");
  assert.equal(contract.readThreadName, "Md");
  assert.equal(contract.readInitializer, "Pd");
  assert.equal(contract.waitThreadsName, "vd");
  assert.equal(contract.waitInitializer, "xd");
  assert.equal(contract.hostManagers, "X8");
  assert.equal(contract.hostForThread, "e5");
  assert.equal(contract.serviceModuleForm, "lazy");
});

test("split renderer patch fails closed on each cross-chunk anchor", () => {
  const chunks = splitFixture();
  const drifts = [
    ["execution no longer imports send-message", { execution: chunks.execution.replace("Pd as Ki,", "") }, /not shared across chunks/u],
    ["execution no longer dispatches create", { execution: chunks.execution.replace("await Ji({scope:", "await Ji({target:") }, /no longer dispatches the native create workflow/u],
    ["wait is no longer the poller delegate", { execution: chunks.execution.replace(".waitForThreads(t)}", ".waitForAll(t)}") }, /expected one native wait-threads workflow, found 0/u],
    ["execution export list moved", { execution: chunks.execution.replace("export{If as executeDynamicToolCallRequest};", "export{If as executeDynamicToolCallRequest};export{Md};") }, /execution export list is unavailable/u],
    ["app-shared stops loading execution", { shared: chunks.shared.replace("import(`./execution-fix3.js`)", "import(`./execution-other.js`)") }, /no longer loads the execution chunk/u],
    ["host managers not exported by app-shared", { shared: chunks.shared.replace("X8 as vC,", "") }, /host-manager collection is not shared/u],
    ["host selector renamed", { shared: chunks.shared.replace("let n=t(X8),", "let n=t(Z8),") }, /expected one thread host selector, found 0/u],
    ["continue signature drift", { initial: chunks.initial.replace("attachmentContext:n,hostId:r", "attachmentContext:n,destinationHostId:r") }, /native send-message workflow, found 0/u],
  ];
  for (const [label, override, expected] of drifts) {
    assert.throws(
      () => applyLegacyThreadBootstrapSplitRendererPatch({ ...chunks, ...override }, FILES),
      expected,
      label,
    );
  }
  const patched = applyLegacyThreadBootstrapSplitRendererPatch(chunks, FILES);
  for (const [label, partial] of [
    ["bridge only", { ...chunks, execution: patched.execution }],
    ["service only", { ...chunks, shared: patched.shared }],
    ["turn id only", { ...chunks, initial: patched.initial }],
    ["tampered bridge", { ...patched, execution: patched.execution.replace("read:Md,", "read:Ji,") }],
  ]) {
    assert.throws(() => applyLegacyThreadBootstrapSplitRendererPatch(partial, FILES), /Legacy thread bootstrap drift/u, label);
  }
});

test("split renderer patch stays applied after later patches rewrite the execution tail", () => {
  const patched = applyLegacyThreadBootstrapSplitRendererPatch(splitFixture(), FILES);
  // Multi-terminal declares its runtime ahead of the export clause, and later
  // patches may append their own export entries.
  const later = {
    ...patched,
    execution: patched.execution.replace(
      `export{If as executeDynamicToolCallRequest,${EXECUTION_BRIDGE_NAME}}`,
      `async function codexLinuxCloseThreadTerminal(){}export{If as executeDynamicToolCallRequest,${EXECUTION_BRIDGE_NAME},codexLinuxLaterExport}`,
    ).replace("export{", "function codexLinuxLaterExport(){}export{"),
  };
  assert.notEqual(later.execution, patched.execution);
  checkModule(later.execution);
  assert.deepEqual(applyLegacyThreadBootstrapSplitRendererPatch(later, FILES), later);

  const bridgeStart = later.execution.indexOf(`/*${EXECUTION_BRIDGE_MARKER}*/`);
  const bridgeEnd = later.execution.indexOf("}}", bridgeStart) + 2;
  const bridge = later.execution.slice(bridgeStart, bridgeEnd);
  const withoutBridge = later.execution.slice(0, bridgeStart) + later.execution.slice(bridgeEnd);
  for (const [label, execution] of [
    ["bridge after the export clause", withoutBridge.replace(/;(\n\/\/# sourceMappingURL=)/u, `;${bridge}$1`)],
    ["bridge nested in a block", withoutBridge.replace("export{", `{${bridge}}export{`)],
    ["bridge export dropped", later.execution.replace(`,${EXECUTION_BRIDGE_NAME},`, ",")],
  ]) {
    assert.throws(
      () => applyLegacyThreadBootstrapSplitRendererPatch({ ...later, execution }, FILES),
      /Legacy thread bootstrap drift/u,
      label,
    );
  }
});

test("split asset patch commits all four files together or none", () => {
  const workspace = writeWorkspace(splitFixture());
  try {
    assert.deepEqual(patchLegacyThreadBootstrapAssets(workspace), { changed: 2, matched: 5 });
    const applied = digestTree(workspace);
    assert.deepEqual(patchLegacyThreadBootstrapAssets(workspace), { changed: 0, matched: 5 });
    assert.equal(digestTree(workspace), applied);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }

  const drifted = splitFixture();
  drifted.execution = drifted.execution.replace("Pd as Ki,", "");
  const failing = writeWorkspace(drifted);
  try {
    const before = digestTree(failing);
    assert.throws(() => patchLegacyThreadBootstrapAssets(failing), /not shared across chunks/u);
    assert.equal(digestTree(failing), before);
  } finally {
    fs.rmSync(failing, { recursive: true, force: true });
  }

  const ambiguous = writeWorkspace(splitFixture());
  try {
    fs.writeFileSync(
      path.join(ambiguous, "webview", "assets", "execution-fix5.js"),
      "let executeDynamicToolCallRequest,waitForThreads;",
    );
    const before = digestTree(ambiguous);
    assert.throws(() => patchLegacyThreadBootstrapAssets(ambiguous), /expected one renderer native execution bundle, found 2/u);
    assert.equal(digestTree(ambiguous), before);
  } finally {
    fs.rmSync(ambiguous, { recursive: true, force: true });
  }
});

test("native create receipts only confirm a created conversation", () => {
  assert.deepEqual(
    codexLinuxLegacyCreateReceiptV1({
      kind: "creation",
      result: { status: "created", conversationId: CHILD_THREAD, firstTurn: { status: "accepted", turnId: "turn-1" } },
    }),
    { threadId: CHILD_THREAD, turnId: "turn-1" },
  );
  assert.deepEqual(
    codexLinuxLegacyCreateReceiptV1({
      kind: "creation",
      result: { status: "created", conversationId: CHILD_THREAD, firstTurn: { status: "rejected", turnId: "turn-1" } },
    }),
    { threadId: CHILD_THREAD, turnId: undefined },
  );
  for (const receipt of [
    null,
    { threadId: CHILD_THREAD },
    { kind: "worktree-queued", clientThreadId: "client-1" },
    { kind: "creation", result: { status: "outcome-unknown", conversationId: CHILD_THREAD } },
    { kind: "creation", result: null },
  ]) {
    assert.equal(codexLinuxLegacyCreateReceiptV1(receipt), null);
  }
});

function splitService({ bridge, loaderFailure = false }) {
  const contract = {
    ...splitRendererContract(splitFixture(), FILES),
    executionLoader: "codexTestLoadExecution()",
  };
  const hostAtom = {};
  const hostManagers = {};
  const assignments = {};
  const conversationCwd = {};
  const projects = {};
  const workspaceCwd = {};
  const latestTurn = {};
  const latestTurnObject = {};
  const mergedTurnsObject = {};
  const manager = { getHostId: () => "local", listArchivedThreads: async () => [] };
  const scope = {
    get(atom) {
      if (atom === hostAtom) return manager;
      if (atom === hostManagers) return [manager];
      if (atom === assignments) {
        return {
          [SOURCE_THREAD]: { projectKind: "local", projectId: "alpha" },
          [CHILD_THREAD]: { projectKind: "local", projectId: "alpha" },
        };
      }
      if (atom === projects) return { alpha: { rootPaths: ["/work/alpha"] } };
      return null;
    },
  };
  const loads = [];
  const names = [
    contract.serviceBase, contract.appActions, contract.hostForThread, contract.hostManagers,
    contract.localHost, contract.assignments, contract.conversationCwd, contract.projects,
    contract.threadWorkspaceCwd, contract.latestTurn, contract.latestTurnObject,
    contract.mergedTurnsObject, "codexTestLoadExecution",
  ];
  const values = [
    class {}, { scope }, hostAtom, hostManagers, "local", assignments, conversationCwd, projects,
    workspaceCwd, latestTurn, latestTurnObject, mergedTurnsObject,
    async () => {
      loads.push(1);
      if (loaderFailure) throw new Error("chunk load failed");
      return bridge == null ? {} : { [EXECUTION_BRIDGE_NAME]: () => bridge };
    },
  ];
  const declarations =
    "codexLinuxResolveBoundProjectV2,codexLinuxBoundThreadArchivedV1,codexLinuxUnarchiveBoundThreadV1,codexLinuxBoundedTextV2,codexLinuxTagLegacyCursorV1,codexLinuxUntagLegacyCursorV1,codexLinuxSettledLegacyTurnV3,codexLinuxOverlayLiveLegacyTurnV4,codexLinuxOverlayLiveLegacyTurnsV5,codexLinuxProjectLegacyReadV2,codexLinuxProjectLegacyWaitV2,codexLinuxLegacyThreadBootstrap,codexLinuxLegacyCreateReceiptV1,codexLinuxLoadLegacyNativeV1";
  const service = Function(
    ...names,
    `let ${declarations};${rendererServiceSource(contract)};return codexLinuxLegacyThreadBootstrap;`,
  )(...values);
  return { loads, service };
}

function readResult(threadId, turnId) {
  return {
    thread: { id: threadId, hostId: "local", cwd: "/work/alpha", status: { type: "idle" } },
    page: { nextCursor: "2:3" },
    turns: [{ id: turnId, status: "completed", items: [{ type: "agentMessage", text: "PARENT-PULL-READ-OK" }] }],
  };
}

test("split service dispatches through the execution bridge with upstream receipts", async () => {
  const calls = [];
  let firstTurn = { status: "accepted", turnId: "turn-native-1" };
  let receiptKind = "creation";
  let turn = "turn-native-1";
  const bridge = {
    async create(args) {
      calls.push(["create", args]);
      return receiptKind === "creation"
        ? { kind: "creation", result: { status: "created", conversationId: CHILD_THREAD, firstTurn } }
        : { kind: "worktree-queued", clientThreadId: "client-1" };
    },
    async continue(args) {
      calls.push(["continue", args]);
      turn = "turn-native-2";
      return { threadId: args.threadId, turnId: "turn-native-2" };
    },
    async read(args) {
      calls.push(["read", args]);
      return readResult(args.threadId, turn);
    },
    async wait(args) {
      calls.push(["wait", args]);
      return {
        timedOut: false,
        wake: { reason: "turnCompleted" },
        polls: [{
          cursor: "2:4",
          thread: { id: args.targets[0].threadId, hostId: "local", status: { type: "idle" } },
          latestTurn: { id: turn, status: "completed" },
          latestAssistantMessage: { text: "PARENT-PULL-WAIT-OK" },
        }],
      };
    },
  };
  const { loads, service } = splitService({ bridge });

  assert.deepEqual(await service.create({ source_thread_id: SOURCE_THREAD, prompt: "bounded", title: "probe" }), {
    reached_state: "turn_confirmed",
    ok: true,
    created_thread_id: CHILD_THREAD,
    created_turn_id: "turn-native-1",
  });
  assert.deepEqual(calls[0][1].target, { type: "project", projectId: "alpha", environment: { type: "local" } });
  assert.equal(calls[0][1].sourceThreadId, SOURCE_THREAD);

  firstTurn = { status: "rejected" };
  assert.deepEqual(await service.create({ source_thread_id: SOURCE_THREAD, prompt: "bounded" }), {
    reached_state: "thread_confirmed",
    ok: false,
    error_code: "turn_unconfirmed",
    created_thread_id: CHILD_THREAD,
  });
  receiptKind = "worktree-queued";
  assert.deepEqual(await service.create({ source_thread_id: SOURCE_THREAD, prompt: "bounded" }), {
    reached_state: "dispatch_unknown",
    ok: false,
    error_code: "dispatch_unknown",
    dispatch_failure_stage: "native_create_receipt_invalid",
  });

  const read = await service.read({ source_thread_id: SOURCE_THREAD, bound_thread_id: CHILD_THREAD, turn_limit: 2 });
  assert.equal(read.ok, true);
  assert.equal(read.bound_thread_id, CHILD_THREAD);
  const waited = await service.wait({ source_thread_id: SOURCE_THREAD, bound_thread_id: CHILD_THREAD, timeout_ms: 1000 });
  assert.equal(waited.ok, true);
  assert.equal(calls.filter(([kind]) => kind === "wait")[0][1].targets[0].hostId, "local");

  calls.length = 0;
  assert.deepEqual(await service.continue({ source_thread_id: SOURCE_THREAD, bound_thread_id: CHILD_THREAD, prompt: "next" }), {
    reached_state: "turn_confirmed",
    ok: true,
    bound_thread_id: CHILD_THREAD,
    created_turn_id: "turn-native-2",
    disposition: "dispatched",
    prompt_dispatched: true,
  });
  assert.deepEqual(calls.map(([kind]) => kind), ["read", "continue"]);
  assert.equal(calls[1][1].preferredHostId, "local");
  assert.ok(loads.length >= 5);
});

test("split service reports an unavailable bridge before dispatching anything", async () => {
  for (const options of [{ bridge: null }, { bridge: { create() {} } }, { loaderFailure: true }]) {
    const { service } = splitService(options);
    assert.deepEqual(await service.create({ source_thread_id: SOURCE_THREAD, prompt: "bounded" }), {
      reached_state: "not_dispatched",
      ok: false,
      error_code: "broker_unavailable",
    });
    assert.deepEqual(await service.continue({ source_thread_id: SOURCE_THREAD, bound_thread_id: CHILD_THREAD, prompt: "next" }), {
      reached_state: "not_dispatched",
      ok: false,
      error_code: "broker_unavailable",
    });
    assert.deepEqual(await service.read({ source_thread_id: SOURCE_THREAD, bound_thread_id: CHILD_THREAD, turn_limit: 1 }), {
      ok: false,
      error_code: "broker_unavailable",
    });
    assert.deepEqual(await service.recover({ source_thread_id: SOURCE_THREAD, bound_thread_id: CHILD_THREAD }), {
      ok: false,
      error_code: "bound_thread_unavailable",
    });
  }
  // Invalid requests are rejected without loading the execution chunk.
  const { loads, service } = splitService({ bridge: null });
  assert.equal((await service.create({ source_thread_id: "not-a-thread", prompt: "x" })).error_code, "invalid_context");
  assert.equal(loads.length, 0);
});

// Opt-in: CODEX_LEGACY_THREAD_OFFICIAL_ASAR=<extracted signed ASAR>. Works on
// a scratch copy and never writes to the extracted tree.
const officialAsar = process.env.CODEX_LEGACY_THREAD_OFFICIAL_ASAR;
test("split patch applies to the signed official split renderer", { skip: officialAsar == null }, () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codex-legacy-official-"));
  try {
    const copy = (directory, pattern) => {
      fs.mkdirSync(path.join(scratch, directory), { recursive: true });
      for (const name of fs.readdirSync(path.join(officialAsar, directory)).filter((entry) => pattern.test(entry))) {
        fs.copyFileSync(path.join(officialAsar, directory, name), path.join(scratch, directory, name));
      }
    };
    copy(path.join(".vite", "build"), /^main-[A-Za-z0-9_-]+\.js$/u);
    copy(path.join("webview", "assets"), /^(?:app-(?:initial|shared)|execution|register-app-actions)-[A-Za-z0-9_-]+\.js$/u);
    const pristine = digestTree(scratch);

    const execution = fs.readdirSync(path.join(scratch, "webview", "assets"))
      .find((name) => /^execution-[A-Za-z0-9]+\.js$/u.test(name) &&
        fs.readFileSync(path.join(scratch, "webview", "assets", name), "utf8").includes("waitForThreads"));
    const executionPath = path.join(scratch, "webview", "assets", execution);
    const original = fs.readFileSync(executionPath, "utf8");
    fs.writeFileSync(executionPath, original.replace(/\)\.waitForThreads\(/u, ").waitForAll("));
    const drifted = digestTree(scratch);
    assert.throws(() => patchLegacyThreadBootstrapAssets(scratch), /native wait-threads workflow, found 0/u);
    assert.equal(digestTree(scratch), drifted);
    fs.writeFileSync(executionPath, original);
    assert.equal(digestTree(scratch), pristine);

    // 26.1002 normalized the turn/item store; the legacy live-turn-object and
    // merged-turns atoms are degraded until that rewrite lands. The signed run
    // must fail closed with the known drift and leave the tree untouched.
    assert.throws(() => patchLegacyThreadBootstrapAssets(scratch), /expected one latest turn selector, found 0/u);
    assert.equal(digestTree(scratch), pristine);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
