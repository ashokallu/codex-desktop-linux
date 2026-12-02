"use strict";

// Main-bundle half of the live-task-list host bridge.
//
// Two fail-closed splices against semantic anchors (no minified names,
// no hashes, no offsets), mirroring the ACP child-task bridge:
//   1. A loader is appended to the main bundle. It synchronously loads the
//      staged `host-desktop.js` and installs the task-list host at startup
//      (which sets `__codexLinuxLiveTaskListIngressV1`). The loader memoizes
//      the installed host; every route answers with an error when the
//      loader is absent, so a partial patch never looks like a working
//      bridge.
//   2. The view host route (`linux-live-task-list-read`) uses the host's
//      webview fetch route, forwarding its per-request owner to the local
//      connection registry. The older handler map explicitly declines the
//      view because it does not expose a proven owner.
//
// The model tool route uses the origin and feature authority in
// TASK_LIST_POLICY_STATUS; this bridge never invents a policy witness.

const HOST_MARKER = "codexLinuxLiveTaskListBridgeV1";
const ROUTE_GLOBAL = "__codexLinuxLiveTaskListRouteV1";
const ROUTE_PREFIX = "linux-live-task-list";
const FEATURE_DIR_ENV = "CODEX_LINUX_TASK_LIST_FEATURE_DIR";
const STAGED_FEATURE_RELATIVE_DIR = ".codex-linux/features/live-task-list";
const RUNTIME_MODULE = "host-desktop.js";
const CONNECTION_SHAPE_MODULE = "connection-shape.js";

// Anchor: the host request handler map (shared with agent-workspace).
const HANDLER_MAP_ANCHOR = '"set-remote-wsl-connections-enabled":async({enabled:';
const FETCH_ROUTE_MARKER = "/*codex-linux-task-list-fetch-route*/";
const FETCH_HELPER_MARKER = "async function codexLinuxLiveTaskListFetch(";

const ROUTES = Object.freeze({
  read: `${ROUTE_PREFIX}-read`,
  status: `${ROUTE_PREFIX}-status`,
  remindersRead: `${ROUTE_PREFIX}-reminders-read`,
  remindersMutate: `${ROUTE_PREFIX}-reminders-mutate`,
});

function countOccurrences(source, needle) {
  if (needle.length === 0) return 0;
  let count = 0, index = 0;
  while ((index = source.indexOf(needle, index)) !== -1) { count += 1; index += needle.length; }
  return count;
}

function warn(message) {
  console.warn(`WARN: ${message} - skipping task-list host bridge patch`);
}

// Appended verbatim to the main bundle. Plain ES5-compatible source:
// it is spliced into an already-bundled file, so nothing transforms it.
function hostLoaderSource() {
  return `
;globalThis.${ROUTE_GLOBAL}=(function ${HOST_MARKER}(){
var pending=null,installed=false;
function stagedFeatureDir(){
var nodePath=require("node:path"),nodeFs=require("node:fs"),roots=[],relative=${JSON.stringify(
    STAGED_FEATURE_RELATIVE_DIR.split("/"),
  )};
var override=process.env.${FEATURE_DIR_ENV};
if(typeof override==="string"&&override.length>0)roots.push(override);
if(typeof process.resourcesPath==="string"&&process.resourcesPath.length>0)roots.push(nodePath.join.apply(nodePath,[nodePath.dirname(process.resourcesPath)].concat(relative)));
try{var electronApp=require("electron").app,appPath=electronApp&&typeof electronApp.getAppPath==="function"?electronApp.getAppPath():null;
if(typeof appPath==="string"&&appPath.length>0)roots.push(nodePath.join.apply(nodePath,[nodePath.dirname(nodePath.dirname(appPath))].concat(relative)));}catch(electronError){}
for(var index=0;index<roots.length;index++){try{if(nodeFs.existsSync(nodePath.join(roots[index],${JSON.stringify(
    RUNTIME_MODULE,
  )})))return roots[index];}catch(existsError){}}
return null;
}
function describe(error){return error&&typeof error.message==="string"&&error.message.length>0?error.message:String(error);}
function refuse(reason){return{available:false,reason:reason};}
function stagedModule(name){
try{
var dir=stagedFeatureDir();
if(dir===null)return null;
var nodePath=require("node:path");
return require(nodePath.join(dir,name));
}catch(e){return null;}
}
function localConnection(owner,action,params){
try{
var registry=owner?.appServerConnectionRegistry;
var connection=registry?.getMaybeConnection?.("local");
if(!connection)return null;
var shape=stagedModule(${JSON.stringify(CONNECTION_SHAPE_MODULE)});
if(!shape||typeof shape.adaptConnection!=="function")return null;
var adapted=shape.adaptConnection(connection);
if(!adapted||adapted.hostId!=="local"||typeof adapted.isLocalAppServerConnection!=="function"||
!adapted.isLocalAppServerConnection()||adapted.disposed||!adapted.connection)return null;
return adapted;
}catch(e){return null;}
}
function load(){
if(pending!==null)return pending;
try{
var nodePath=require("node:path"),dir=stagedFeatureDir();
if(dir===null)return Promise.resolve(refuse("the task-list host runtime is not staged"));
var runtime=require(nodePath.join(dir,${JSON.stringify(RUNTIME_MODULE)}));
if(!runtime||typeof runtime.installTaskListHost!=="function")return Promise.resolve(refuse("the staged task-list host runtime is not usable"));
var electron=require("electron"),profile=electron&&electron.app&&electron.app.getPath("userData");
if(typeof profile!=="string"||!nodePath.isAbsolute(profile))return Promise.resolve(refuse("the Desktop profile is unavailable"));
var memoryPath=nodePath.join(nodePath.dirname(dir),"memory-access","memory-reader.js"),memoryReader=null;
if(require("node:fs").existsSync(memoryPath)){
var memoryModule=require(memoryPath);
if(typeof memoryModule?.createMemoryReader!=="function")return Promise.resolve(refuse("the staged memory reader is not usable"));
memoryReader=memoryModule.createMemoryReader();
}
var host=runtime.installTaskListHost({profile:nodePath.normalize(profile),memoryReader:memoryReader});
installed=true;pending=Promise.resolve(host);return pending;
}catch(error){pending=null;installed=false;return Promise.resolve(refuse("the task-list host runtime failed to load: "+describe(error)));}
}
// Install before any turn-start notification can reach the decoder. A view
// request must not be required to activate the native tool.
void load();
return async function(action,params,owner){
if(action===${JSON.stringify("status")}){
var host=await load();
if(!host||typeof host!=="object"||!host.stateRoot)return{ok:false,error:(host&&host.reason)||"the task-list host is not installed"};
return{ok:true,json:{installed:true,policyHeld:host.policyStatus?.held===true,reason:host.policyStatus?.reason||null}};
}
if(action===${JSON.stringify("read")}){
var host2=await load();
if(!host2||typeof host2.readSnapshot!=="function")return{ok:false,error:(host2&&host2.reason)||"the task-list host is not installed"};
var connection=localConnection(owner,action,params);
if(!connection)return{ok:false,error:"The local app-server connection is unavailable"};
var threadId=params?.threadId??params?.conversationId,offset=params?.offset,limit=params?.limit;
try{var snapshot=await host2.readSnapshot({threadId:threadId,offset:offset,limit:limit,connection:connection,perf:params?.perf});
return{ok:true,json:snapshot};}
catch(error){return{ok:false,code:error&&error.code||"request_unavailable",error:describe(error)};}
}
if(action===${JSON.stringify("remindersRead")}){
var host3=await load();
if(!host3||typeof host3.readRemindersSnapshot!=="function")return{ok:false,error:(host3&&host3.reason)||"the task-list host is not installed"};
var connection3=localConnection(owner,action,params);
if(!connection3)return{ok:false,error:"The local app-server connection is unavailable"};
var threadId3=params?.threadId??params?.conversationId;
try{var snapshot3=await host3.readRemindersSnapshot({threadId:threadId3,offset:params?.offset,limit:params?.limit,connection:connection3});
return{ok:true,json:snapshot3};}
catch(error3){return{ok:false,code:error3&&error3.code||"request_unavailable",error:describe(error3)};}
}
if(action===${JSON.stringify("remindersMutate")}){
var host4=await load();
if(!host4||typeof host4.mutateReminders!=="function")return{ok:false,error:(host4&&host4.reason)||"the task-list host is not installed"};
var connection4=localConnection(owner,action,params);
if(!connection4)return{ok:false,error:"The local app-server connection is unavailable"};
var threadId4=params?.threadId??params?.conversationId;
if(!params||typeof params.input!=="object"||!params.input||Array.isArray(params.input))return{ok:false,code:"invalid_request",error:"invalid reminders mutation"};
try{var snapshot4=await host4.mutateReminders({threadId:threadId4,input:params.input,connection:connection4});
return{ok:true,json:snapshot4};}
catch(error4){return{ok:false,code:error4&&error4.code||"request_unavailable",delivery:error4&&error4.delivery||"not_applied",error:describe(error4)};}
}
return{ok:false,error:"unknown task-list action"};
};
})();
`;
}

// One-line handler entries. Each refuses on its own when the loader is absent.
// The fetch route forwards the owning connection explicitly (`this` inside
// handleMessage). The handler map has no such explicit owner parameter and
// its entries are invoked as handlers[route](params), so `this` is the
// handlers object / global, not the owner. Capturing `this` as the owning
// connection would assume an unproven invocation contract. The view (read)
// entry therefore declines explicitly on the handler-map path; the status
// entry needs no owner and keeps forwarding with null.
const READ_DECLINE_ERROR = "task-list view requires fetch route; handler-map fallback is unsupported";
function hostRouteEntriesSource() {
  return Object.entries(ROUTES)
    .map(([action, route]) => {
      const refusal = `{ok:!1,error:"the task-list host bridge is not installed"}`;
      if (action === "read" || action === "remindersRead" || action === "remindersMutate") {
        return `"${route}":async(__codexTaskListParams)=>{return{ok:!1,error:${JSON.stringify(READ_DECLINE_ERROR)}}}`;
      }
      return (
        `"${route}":async(__codexTaskListParams)=>` +
        `typeof globalThis.${ROUTE_GLOBAL}==="function"` +
        `?globalThis.${ROUTE_GLOBAL}(${JSON.stringify(action)},__codexTaskListParams??{},null)` +
        `:${refusal}`
      );
    })
    .join(",");
}

function hostFetchSource() {
  const actions = Object.fromEntries(Object.entries(ROUTES).map(([action, route]) => [route, action]));
  return `var codexLinuxLiveTaskListRead=${JSON.stringify(actions)};${FETCH_HELPER_MARKER}request,reply,owner){` +
    `let route=request?.url?.startsWith("vscode://codex/")?request.url.slice("vscode://codex/".length):null;` +
    `if(!route||!Object.prototype.hasOwnProperty.call(codexLinuxLiveTaskListRead,route))return!1;` +
    `try{let body=request.body,params=typeof body==="string"&&body.length?JSON.parse(body):body??{};` +
    `let result=typeof globalThis.${ROUTE_GLOBAL}==="function"?await globalThis.${ROUTE_GLOBAL}(codexLinuxLiveTaskListRead[route],params,owner):{ok:!1,error:"the task-list host bridge is not installed"};` +
    `reply({type:"fetch-response",responseType:"success",requestId:request.requestId,status:200,headers:{"content-type":"application/json"},bodyJsonString:JSON.stringify(result??null)})}` +
    `catch(error){reply({type:"fetch-response",responseType:"error",requestId:request.requestId,status:500,error:error instanceof Error?error.message:String(error)})}return!0}`;
}

function findHostFetchClause(source) {
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const forwards = [...source.matchAll(/await this\.fetchWrapper\.handleRequest\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\);break;case"cancel-fetch":/g)];
  if (forwards.length !== 1) return null;
  const [forward] = forwards, [, webContents, request] = forward;
  const caseIndex = source.lastIndexOf('case"fetch":', forward.index);
  if (caseIndex < 0) return null;
  const between = source.slice(caseIndex + 'case"fetch":'.length, forward.index);
  if (between && !between.startsWith("/*codex-linux-")) return null;
  const owners = [...source.slice(0, caseIndex).matchAll(/class [A-Za-z_$][\w$]*(?: extends [A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)?\{/g)]
    .map(match => match.index + match[0].length - 1)
    .filter(open => {
      const fields = source.slice(open, open + 1000).split(/[(=]/, 1)[0];
      return ["fetchWrapper;", "globalState;", "chunkedMessageSender;"].every(field => fields.includes(field));
    });
  if (owners.length !== 1 || findMatchingBrace(source, owners[0]) < forward.index ||
      source.lastIndexOf(`async handleMessage(${webContents},${request}){`, caseIndex) < owners[0]) return null;
  return { index: caseIndex + 'case"fetch":'.length, webContents, request };
}

function applyTaskListMainBridgePatch(source) {
  if (source.indexOf(HOST_MARKER) !== -1) {
    const mapComplete = countOccurrences(source, hostRouteEntriesSource()) === 1;
    const fetchComplete = countOccurrences(source, FETCH_ROUTE_MARKER) === 1 &&
      countOccurrences(source, FETCH_HELPER_MARKER) === 1 && source.includes(hostFetchSource());
    if (countOccurrences(source, HOST_MARKER) !== 1 || (!mapComplete && !fetchComplete)) {
      warn("Existing task-list host bridge is incomplete");
    }
    return source;
  }
  if (source.includes(FETCH_ROUTE_MARKER) || source.includes(FETCH_HELPER_MARKER)) {
    warn("Existing task-list host bridge is incomplete");
    return source;
  }
  if (countOccurrences(source, HANDLER_MAP_ANCHOR) === 0) {
    const clause = findHostFetchClause(source);
    if (!clause) { warn("Could not isolate the host request fetch route"); return source; }
    const route = `${FETCH_ROUTE_MARKER}if(await codexLinuxLiveTaskListFetch(${clause.request},` +
      `message=>this.chunkedMessageSender.sendInlineMessageForView(${clause.webContents},message),this))break;`;
    return source.slice(0, clause.index) + route + source.slice(clause.index) +
      "\n" + hostFetchSource() + hostLoaderSource();
  }
  if (countOccurrences(source, HANDLER_MAP_ANCHOR) !== 1) {
    warn("Could not isolate the host request handler map");
    return source;
  }
  for (const route of Object.values(ROUTES)) {
    if (source.indexOf(`"${route}"`) !== -1) {
      warn(`Host request route '${route}' already exists upstream`);
      return source;
    }
  }
  const patched =
    source.replace(HANDLER_MAP_ANCHOR, () => `${hostRouteEntriesSource()},${HANDLER_MAP_ANCHOR}`) +
    hostLoaderSource();
  if (countOccurrences(patched, HANDLER_MAP_ANCHOR) !== 1) {
    warn("Task-list host bridge patch disturbed the handler map anchor");
    return source;
  }
  if (countOccurrences(patched, HOST_MARKER) !== 1) {
    warn("Could not verify the task-list host bridge result");
    return source;
  }
  if (countOccurrences(patched, hostRouteEntriesSource()) !== 1) {
    warn("Could not verify the task-list host request routes");
    return source;
  }
  return patched;
}

const descriptors = [{
  id: "live-task-list-main-bridge",
  phase: "main-bundle",
  order: 20763,
  ciPolicy: "optional",
  skipDescription: "live task list host bridge patch",
  apply: applyTaskListMainBridgePatch,
}];

module.exports = {
  HOST_MARKER, ROUTE_GLOBAL, ROUTE_PREFIX, ROUTES, HANDLER_MAP_ANCHOR,
  FEATURE_DIR_ENV, STAGED_FEATURE_RELATIVE_DIR, RUNTIME_MODULE, CONNECTION_SHAPE_MODULE,
  hostLoaderSource, hostRouteEntriesSource, hostFetchSource,
  applyTaskListMainBridgePatch, descriptors, READ_DECLINE_ERROR,
};
