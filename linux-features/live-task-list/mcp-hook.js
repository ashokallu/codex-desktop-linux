"use strict";

// Bind a native-pipe request to its accepted socket before it reaches the
// Desktop tool dispatcher, then give the task-list ingress first refusal.
// Both anchors must be present in one bundle; a partial patch is not useful.
const fs = require("node:fs");
const path = require("node:path");
const ID = "[A-Za-z_$][\\w$]*";
const markers = Object.freeze({ bind: "codexLinuxTaskListMcpBindV1", dispatch: "codexLinuxTaskListMcpDispatchV1" });
// In the utility-process layout the public client is not the connection that
// observed the tool item. Resolve it through the existing app-server relay.
const connectionLookup = '()=>{let client=this.getLocalAppServerClient();' +
  'return typeof codexAcpMainRelay==="undefined"?client:codexAcpMainRelay.connection(client)}';
const lookupPattern = connectionLookup.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The native pipe callback, including upstream's request-token refusal. The
// bind is inserted after that refusal, so the whole guard is part of the
// anchor: a reshaped or missing guard is drift and leaves the source alone.
const callbackPattern = new RegExp([
  `(?<pipe>${ID})\\.setMessageCallback\\((?<raw>${ID})=>\\{var (?<request>${ID}),(?<token>${ID});`,
  `if\\(\\k<request>=\\k<raw>,\\k<token>=${ID},`,
  `null!=\\k<request>&&"object"==typeof \\k<request>&&"token"in \\k<request>\\?`,
  `!\\(null!=\\k<token>&&"string"==typeof \\k<request>\\.token&&`,
  `Buffer\\.byteLength\\(\\k<request>\\.token\\)===\\k<token>\\.length&&`,
  `\\(0,${ID}\\.timingSafeEqual\\)\\(Buffer\\.from\\(\\k<request>\\.token\\),Buffer\\.from\\(\\k<token>\\)\\)\\):`,
  `null!=\\k<token>\\)\\{let (?<rejected>${ID})=${ID}\\(\\k<raw>\\);`,
  `null!=\\k<rejected>&&\\k<pipe>\\.sendMessage\\(\\{id:\\k<rejected>,jsonrpc:"2\\.0",`,
  `error:\\{code:-32600,message:"Unauthorized app tool request"\\}\\}\\);return\\}`,
  `!async function\\((?<input>${ID})\\)\\{let\\{message:(?<message>${ID}),`,
  `pendingToolCalls:${ID},sendResponse:${ID}\\}=\\k<input>`,
].join(""), "g");

function applyMcpHookSource(source) {
  const present = Object.values(markers).map(marker => source.split(`/*${marker}*/`).length - 1);
  if (present.some(Boolean)) {
    if (!present.every(count => count === 1)) throw Error("incomplete task-list MCP hook");
    const bound = new RegExp(`/\\*${markers.bind}\\*/globalThis\\.__codexLinuxLiveTaskListBindPipeV1\\?\\.\\(${ID}\\.signal,${ID},${ID}\\);`);
    const routed = new RegExp(`/\\*${markers.dispatch}\\*/${ID}\\.throwIfAborted\\(\\);let codexTaskMcpWork=` +
      `globalThis\\.__codexLinuxLiveTaskListIngressV1\\?\\.handleMcp\\(${lookupPattern},${ID},${ID}\\)\\?\\?null;` +
      `if\\(codexTaskMcpWork!==null\\)return await codexTaskMcpWork;`);
    if (!bound.test(source) || !routed.test(source)) throw Error("incomplete task-list MCP hook");
    const clean = source.replace(bound, "").replace(routed, "");
    if (applyMcpHookSource(clean) !== source) throw Error("incomplete task-list MCP hook");
    return source;
  }
  const callbacks = [...source.matchAll(callbackPattern)];
  const dispatches = [...source.matchAll(new RegExp(`async callDynamicAppTool\\((${ID}),(${ID})\\)\\{`, "g"))];
  if (callbacks.length !== 1 || dispatches.length !== 1 ||
      !source.includes("socketsByClientId=new Map") || !source.includes("clientIdsBySocket=new Map") ||
      !source.includes("__native_pipe_request_") || !source.includes("getLocalAppServerClient(){")) return source;
  const callback = callbacks[0], windowStart = callback.index + callback[0].length;
  const window = source.slice(windowStart, windowStart + 1800);
  const controllers = [...window.matchAll(new RegExp(`let (${ID})=new AbortController;`, "g"))];
  if (controllers.length !== 1 || !window.includes('"tools/call"')) return source;
  const controller = controllers[0];
  const bind = `/*${markers.bind}*/globalThis.__codexLinuxLiveTaskListBindPipeV1?.(${controller[1]}.signal,${callback.groups.pipe},${callback.groups.message});`;
  const dispatch = dispatches[0];
  const work = `/*${markers.dispatch}*/${dispatch[2]}.throwIfAborted();let codexTaskMcpWork=` +
    `globalThis.__codexLinuxLiveTaskListIngressV1?.handleMcp(${connectionLookup},${dispatch[1]},${dispatch[2]})??null;` +
    `if(codexTaskMcpWork!==null)return await codexTaskMcpWork;`;
  if (source.includes("codexTaskMcpWork")) return source;
  const edits = [
    { offset: windowStart + controller.index + controller[0].length, text: bind },
    { offset: dispatch.index + dispatch[0].length, text: work },
  ].sort((a, b) => b.offset - a.offset);
  for (const edit of edits) source = source.slice(0, edit.offset) + edit.text + source.slice(edit.offset);
  return source;
}

function applyMcpHook(extractedDir) {
  const dir = path.join(extractedDir, ".vite", "build");
  if (!fs.existsSync(dir)) return { matched: 0, changed: 0, reason: "main assets absent" };
  const assets = fs.readdirSync(dir).filter(name => /^[\w-]+\.js$/.test(name))
    .map(name => ({ name, source: fs.readFileSync(path.join(dir, name), "utf8") }))
    .filter(({ source }) => source.includes("async callDynamicAppTool(") && source.includes("setMessageCallback("));
  if (assets.length !== 1) return { matched: assets.length, changed: 0, reason: "MCP ingress asset not unique" };
  const { name, source } = assets[0];
  let patched;
  try { patched = applyMcpHookSource(source); }
  catch (error) { return { matched: 1, changed: 0, reason: error.message }; }
  if (patched === source) return { matched: 1, changed: 0,
    reason: source.includes(`/*${markers.dispatch}*/`) ? null : "MCP ingress anchors not unique" };
  fs.writeFileSync(path.join(dir, name), patched);
  return { matched: 1, changed: 1 };
}

const descriptors = [{ id: "live-task-list-mcp-hook", phase: "extracted-app:post-webview", order: 20773,
  ciPolicy: "optional", skipDescription: "live task list native MCP ingress",
  apply: applyMcpHook,
  status: result => ({ status: result?.changed ? "applied" : result?.matched && !result?.reason ? "already-applied" : "skipped-optional",
    reason: result?.reason ?? null }) }];

module.exports = { applyMcpHookSource, applyMcpHook, descriptors, markers };
