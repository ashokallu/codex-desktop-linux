"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { escapeRegExp, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");

const ROUTE_MARKER = "codexLinuxLiveTaskListWorkbenchRouteV1";
const SERVICE_GLOBAL = "__codexLinuxLiveTaskListWorkbenchServicesV1";
const ACP_SERVICE_GLOBAL = "__codexLinuxAcpWorkbenchServices";
const COMPONENT_GLOBAL = "__codexLinuxLiveTaskListWorkbenchComponentV1";
const REQUESTS_GLOBAL = "__codexLinuxLiveTaskListWorkbenchRequestsV1";
// The toolbar in another window shares these keys through localStorage.
const SHARED_REQUEST_PREFIX = "__codexLinuxLiveTaskListWorkbenchSharedRequestV1:";
const DONE_PREFIX = "__codexLinuxLiveTaskListWorkbenchDoneV1:";
const HEADER_ANCHOR = "var CodexLinuxLiveTaskListToolbar=taskListToolbarFactory();";
const ident = "[A-Za-z_$][\\w$]*";
const moduleId = `(?:["'][^"'\\\\]+["']|\\d+)`;
const OPEN_ACTION_RE = new RegExp(`\\brunWindowsTabsOpen(?:\\s*:\\s*(?:async\\s+)?function(?:\\s+${ident})?|\\s*\\()`);

function parseExportObjectEntries(source, openBrace) {
  const closeBrace = findMatchingBrace(source, openBrace);
  if (closeBrace < 0) return null;
  const entries = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let entryStart = openBrace + 1;
  let quote = null;
  for (let i = openBrace + 1; i < closeBrace; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "," && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      entries.push(source.slice(entryStart, i));
      entryStart = i + 1;
    }
  }
  entries.push(source.slice(entryStart, closeBrace));
  const parsed = [];
  const propRe = new RegExp(`^\\s*(${ident})\\s*:\\s*([\\s\\S]+?)\\s*$`);
  for (const raw of entries) {
    const m = propRe.exec(raw);
    if (m) parsed.push({ name: m[1], value: m[2] });
  }
  return { end: closeBrace, entries: parsed };
}

// Extract top-level {key: value} entries from rspack export maps (`req.d(exp, ...)`).
function extractExportMaps(body) {
  const maps = [];
  const dRe = new RegExp(`\\b${ident}\\.d\\(\\s*${ident}\\s*,`, "g");
  for (const hit of body.matchAll(dRe)) {
    let i = hit.index + hit[0].length;
    while (i < body.length) {
      while (i < body.length && /[\s,]/.test(body[i])) i++;
      if (i >= body.length || body[i] === ")") break;
      if (body[i] === "{") {
        const parsed = parseExportObjectEntries(body, i);
        if (!parsed) break;
        if (parsed.entries.length > 0) maps.push(parsed.entries);
        i = parsed.end + 1;
        continue;
      }
      // Skip non-object arguments safely until the next top-level comma or call end.
      let depth = 0;
      let quote = null;
      while (i < body.length) {
        const ch = body[i];
        if (quote) {
          if (ch === "\\") i++;
          else if (ch === quote) quote = null;
        } else if (ch === "'" || ch === '"' || ch === "`") {
          quote = ch;
        } else if (ch === "(" || ch === "{" || ch === "[") {
          depth++;
        } else if (ch === ")" || ch === "}" || ch === "]") {
          if (depth === 0) break;
          depth--;
        } else if (ch === "," && depth === 0) {
          break;
        }
        i++;
      }
    }
  }
  return maps;
}

// Resolve the native tab manager by behavior, not by its generated module ID.
function findTabManager(modules) {
  const matches = [];
  const rightInlineRe = new RegExp(
    `^\\s*(?:\\(\\s*\\)\\s*=>\\s*)?\\((${ident}),(${ident}),(${ident})\\)\\s*=>\\s*\\("bottom"===\\3\\.target[^;{}]{0,300}\\)\\.openTab\\(\\1,\\2,\\3\\)\\s*$`,
  );
  const helperDeclRe = new RegExp(
    `function\\s+(${ident})\\((${ident}),(${ident}),(${ident})\\)\\{return\\("bottom"===\\4\\.target[^;{}]{0,300}\\)\\.openTab\\(\\2,\\3,\\4\\)\\}`,
  );
  // The right-hand panel is the value the panel factory is bound to. Upstream
  // used to bind the factory result directly (`X=Factory({panelId:"right"`) and
  // now wraps the factory in an immediately invoked function, so the panel is
  // the factory binding itself.
  const rightDirectRe = new RegExp(`\\b(${ident})=${ident}\\(\\{panelId:"right"`);
  const rightFactoryRe = new RegExp(`\\b(${ident})=function\\(\\{panelId:`, "g");
  for (const mod of modules) {
    if (!mod.body.includes('panelId:"right"') || !mod.body.includes(".openTab(")) continue;
    const direct = rightDirectRe.exec(mod.body);
    const factories = [...mod.body.matchAll(rightFactoryRe)].map(match => match[1]);
    // Exactly one panel factory has to own the right-hand panel; anything else
    // is drift that must not be guessed at.
    if (!direct && factories.length !== 1) continue;
    const panel = direct ? direct[1] : factories[0];
    const rightBindRe = new RegExp(`^(?:\\(\\s*\\)\\s*=>\\s*)?${escapeRegExp(panel)}$`);
    // The open action reaches the panel's own openTab, either through the
    // upstream bottom-target branch or directly.
    const directOpenRe = new RegExp(
      `^\\s*(?:\\(\\s*\\)\\s*=>\\s*)?\\((${ident}),(${ident}),(${ident})\\)\\s*=>\\s*${escapeRegExp(panel)}\\.openTab\\(\\1,\\2,\\3\\)\\s*$`);
    const helper = helperDeclRe.exec(mod.body);
    const helperBindRe = helper ? new RegExp(`^(?:\\(\\s*\\)\\s*=>\\s*)?${escapeRegExp(helper[1])}$`) : null;
    for (const entries of extractExportMaps(mod.body)) {
      const rightEntry = entries.find(entry => rightBindRe.test(entry.value));
      if (!rightEntry) continue;
      const openEntry = entries.find(entry =>
        rightInlineRe.test(entry.value) || (helperBindRe && helperBindRe.test(entry.value)) ||
        directOpenRe.test(entry.value));
      if (openEntry) {
        matches.push({ id: mod.id, open: openEntry.name, right: rightEntry.name });
        break;
      }
    }
  }
  return matches;
}

// Capture the app's existing action service from the conversation module.
// The timeline and appServices anchors identify the owner independently of ACP.
function patchService(mod) {
  if (!mod.body.includes("usesNativeHistoryTimeline:") || !mod.body.includes(".appServices")) return null;
  if (mod.body.includes(`globalThis.${SERVICE_GLOBAL}=`)) return mod.body;
  const req = mod.params[2];
  if (!req) return null;
  const aliases = new Set(
    [...mod.body.matchAll(/\b([A-Za-z_$][\w$]*)\.appServices(?:\?\.|\.)/g)]
      .map(m => m[1])
      .filter(alias => alias !== SERVICE_GLOBAL && alias !== ACP_SERVICE_GLOBAL),
  );
  const candidates = [];
  for (const alias of aliases) {
    const re = new RegExp(
      `(?<![.\\w$])${escapeRegExp(alias)}=(?:globalThis\\.${ident}=)*${escapeRegExp(req)}\\(${moduleId}\\)`,
      "g",
    );
    for (const hit of mod.body.matchAll(re)) candidates.push(hit);
  }
  if (candidates.length !== 1) return null;
  const hit = candidates[0], i = hit.index + hit[0].indexOf("=") + 1;
  if (hit[0].includes(`globalThis.${SERVICE_GLOBAL}=`)) return mod.body;
  return mod.body.slice(0, i) + `globalThis.${SERVICE_GLOBAL}=` + mod.body.slice(i);
}

function acpServiceCaptures(mod) {
  const req = mod.params[2];
  if (!req) return 0;
  // ACP publishes the import from the conversation module's rspack loader.
  // A mention of the global in a callback does not prove that capture exists.
  const binding = new RegExp(
    `(?<![.\\w$])${ident}=(?:globalThis\\.${ident}=)*globalThis\\.${ACP_SERVICE_GLOBAL}=${escapeRegExp(req)}\\(${moduleId}\\)`,
    "g",
  );
  return [...mod.body.matchAll(binding)].length;
}

function patchOpenAction(mod, tabManager) {
  if (mod.body.includes(ROUTE_MARKER)) return mod.body;
  const fn = new RegExp(
    `(?:runWindowsTabsOpen\\s*:\\s*(?:async\\s+)?function(?:\\s+${ident})?|(?:async\\s+)?runWindowsTabsOpen)\\s*\\((${ident}),(${ident})\\)\\{`,
  ).exec(mod.body);
  if (!fn || !mod.params[2]) return null;
  const fnBraceOpen = fn.index + fn[0].length - 1;
  const fnBraceClose = findMatchingBrace(mod.body, fnBraceOpen);
  if (fnBraceClose < 0) return null;
  const fnBody = mod.body.slice(fnBraceOpen, fnBraceClose + 1);
  const args = fn[1], context = fn[2];
  const scope =
    new RegExp(`(?<![.\\w$])(${ident})=${escapeRegExp(context)}\\.scope(?![\\w$])`).exec(fnBody) ||
    new RegExp(`\\{[^;{}]{0,200}(?<![.\\w$])scope:(${ident})(?![\\w$])[^;{}]{0,200}\\}=${escapeRegExp(context)}`).exec(fnBody) ||
    new RegExp(`\\{[^;{}]{0,200}(?<![.\\w$])(scope)(?![\\w$])[^;{}]{0,200}\\}=${escapeRegExp(context)}`).exec(fnBody);
  const target =
    new RegExp(`\\{[^;{}]{0,200}(?<![.\\w$])target:(${ident})(?![\\w$])[^;{}]{0,200}\\}=${escapeRegExp(args)}`).exec(fnBody) ||
    new RegExp(`\\{[^;{}]{0,200}(?<![.\\w$])(target)(?![\\w$])[^;{}]{0,200}\\}=${escapeRegExp(args)}`).exec(fnBody) ||
    new RegExp(`(?<![.\\w$])(${ident})=${escapeRegExp(args)}\\.target(?![\\w$])`).exec(fnBody);
  const thread = new RegExp(
    `(?:\\b(?:let|const|var)\\s+|,)(${ident})=(?:${ident}(?:\\??\\.${ident})*)\\?\\?${escapeRegExp(context)}\\.sourceThreadId\\?\\?${ident}(?=[;,])`,
  ).exec(fnBody);
  if (!scope || !target || !thread) return null;
  const t = target[1], s = scope[1], threadId = thread[1], requireName = mod.params[2];
  const beforeFiles = [...fnBody.matchAll(new RegExp(
    `if\\((?:"file"===${escapeRegExp(t)}\\.type|${escapeRegExp(t)}\\.type==="file")&&(?:null!==?${ident}|${ident}!==?null)\\)\\{`,
    "g",
  ))];
  if (beforeFiles.length !== 1) return null;
  const beforeFileIndex = fnBraceOpen + beforeFiles[0].index;
  const injected = `/*${ROUTE_MARKER}*/{let __codexTaskRequests=globalThis.${REQUESTS_GLOBAL},__codexTaskIsTasks=${t}.type==="file"&&` +
    `typeof ${t}.path==="string"&&${t}.path.startsWith(":codex-live-tasks:"),__codexTaskShared=__codexTaskPath=>{try{let __codexTaskRaw=globalThis.localStorage?.getItem(${JSON.stringify(SHARED_REQUEST_PREFIX)}+__codexTaskPath);return __codexTaskRaw?JSON.parse(__codexTaskRaw):null}catch{return null}},__codexTaskRequest=__codexTaskIsTasks?(__codexTaskRequests?.get(${t}.path)??__codexTaskShared(${t}.path)):null;` +
    `if(__codexTaskIsTasks){if(!__codexTaskRequest||__codexTaskRequest.threadId!==${threadId})throw Error("Tasks workbench request is unavailable.");` +
    `let __codexTaskComponent=globalThis.${COMPONENT_GLOBAL},__codexTaskTabs=${requireName}(${JSON.stringify(tabManager.id)}),` +
    `__codexTaskOpen=__codexTaskTabs?.[${JSON.stringify(tabManager.open)}],__codexTaskRight=__codexTaskTabs?.[${JSON.stringify(tabManager.right)}];` +
    `if(typeof __codexTaskComponent!=="function")throw Error("Tasks workbench component is not ready.");` +
    `if(typeof __codexTaskOpen!=="function"||!__codexTaskRight?.tabById$)throw Error("Tasks workbench is unavailable.");` +
    `let __codexTaskRegistry=globalThis.__codexLinuxLiveTaskListWorkbenchTypesV1||=new Map(),__codexTaskRecord=__codexTaskRegistry.get(${threadId});` +
    `if(!__codexTaskRecord){__codexTaskRecord={id:"codex-linux-live-tasks-"+(__codexTaskRegistry.size+1)};__codexTaskRegistry.set(${threadId},__codexTaskRecord)}` +
    `let __codexTaskId=__codexTaskRecord.id,__codexTaskExisting=!!${s}.get(__codexTaskRight.tabById$,__codexTaskId),__codexTaskType=__codexTaskRecord.type;` +
    `if(!__codexTaskType||__codexTaskType.Component!==__codexTaskComponent){let __codexTaskSameChat=__codexTaskOwner=>{let __codexTaskVal=__codexTaskOwner?.value;if(!__codexTaskVal||typeof __codexTaskVal!=="object")return!1;` +
    `let __codexTaskRouteVal=__codexTaskVal.routeKind==="client-local-thread"?__codexTaskVal.clientThreadId:` +
    `__codexTaskVal.routeKind==="local-thread"||__codexTaskVal.routeKind==="chatgpt-thread"?__codexTaskVal.conversationId:` +
    `__codexTaskVal.routeKind==="remote-thread"?__codexTaskVal.taskId:` +
    `(__codexTaskVal.conversationId??__codexTaskVal.clientThreadId??__codexTaskVal.threadId??__codexTaskVal.taskId??null);` +
    `return __codexTaskRouteVal===${threadId}};` +
    `__codexTaskType=__codexTaskRecord.type={kind:"codex-linux-live-tasks",Component:__codexTaskComponent,dropDestinations:["right"],` +
    `isAvailable:__codexTaskSameChat,isVisible:__codexTaskSameChat,getId:()=>__codexTaskId,getTitle:()=>"Tasks"}}` +
    `__codexTaskOpen(${s},__codexTaskType,{id:__codexTaskId,kind:"codex-linux-live-tasks",target:"right",props:{threadId:${threadId}},title:"Tasks",isClosable:!0,revealAndFocus:!0});` +
    `if(!${s}.get(__codexTaskRight.tabById$,__codexTaskId))throw Error("Tasks workbench could not be opened.");` +
    `__codexTaskRequests?.delete(${t}.path);try{let __codexTaskStorage=globalThis.localStorage;__codexTaskStorage?.setItem(${JSON.stringify(DONE_PREFIX)}+${t}.path,"1");__codexTaskStorage?.removeItem(${JSON.stringify(SHARED_REQUEST_PREFIX)}+${t}.path)}catch{}return{threadId:${threadId},type:"file",placement:"right",status:__codexTaskExisting?"existing":"opened",tabId:__codexTaskId}}}`;
  return mod.body.slice(0, beforeFileIndex) + injected + mod.body.slice(beforeFileIndex);
}

function applyTaskListWorkbenchPatch(extractedDir) {
  const assets = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(assets)) return { matched: 0, changed: 0, reason: "webview assets directory missing" };
  const files = [];
  for (const name of listWebviewScriptAssets(extractedDir)) {
    const file = path.join(assets, name), source = fs.readFileSync(file, "utf8");
    if (source.includes(HEADER_ANCHOR) || OPEN_ACTION_RE.test(source) || source.includes(ACP_SERVICE_GLOBAL) ||
        source.includes('panelId:"right"') ||
        (source.includes("usesNativeHistoryTimeline:") && source.includes(".appServices"))) {
      files.push({ file, source, modules: rspackModules(source) });
    }
  }
  const managers = files.flatMap(f => findTabManager(f.modules));
  const uniqueManagers = new Map(managers.map(m => [JSON.stringify(m), m]));
  const services = files.flatMap(f => f.modules.flatMap(m => {
    const text = patchService(m);
    return text === null ? [] : [{ f, m, text }];
  }));
  const ownCapture = new Set(services.map(x => x.m.id)).size === 1;
  const acpCaptures = files.flatMap(f => f.modules.map(m => ({ id: m.id, count: acpServiceCaptures(m) })))
    .filter(capture => capture.count > 0);
  const acpCapture = new Set(acpCaptures.map(capture => capture.id)).size === 1 &&
    acpCaptures.every(capture => capture.count === 1);
  const actions = files.flatMap(f => f.modules.filter(m => OPEN_ACTION_RE.test(m.body)).map(m => ({ f, m })));
  const headers = files.filter(f => f.source.includes(HEADER_ANCHOR));
  const uniqueHeaderModules = new Set(
    headers.flatMap(h => h.modules.filter(m => m.body.includes(HEADER_ANCHOR)).map(m => m.id)),
  );
  if (uniqueManagers.size !== 1 || (!ownCapture && !acpCapture) ||
      new Set(actions.map(x => x.m.id)).size !== 1 || headers.length === 0 ||
      headers.some(h => h.source.indexOf(HEADER_ANCHOR) !== h.source.lastIndexOf(HEADER_ANCHOR)) ||
      (headers.some(h => h.modules.length > 0) && uniqueHeaderModules.size !== 1))
    return { matched: 0, changed: 0, reason: "native Tasks workbench anchors were not uniquely identified" };
  const manager = [...uniqueManagers.values()][0];
  const edits = new Map(files.map(f => [f.file, []]));
  if (ownCapture) for (const { f, m, text } of services)
    edits.get(f.file).push({ start: m.start, end: m.end, text });
  for (const { f, m } of actions) {
    const text = patchOpenAction(m, manager);
    if (!text) return { matched: 0, changed: 0, reason: "native workbench action could not be patched safely" };
    edits.get(f.file).push({ start: m.start, end: m.end, text });
  }
  const enable = `globalThis.__${ROUTE_MARKER}=true;`;
  const headerFiles = new Set(headers.map(header => header.file));
  let changed = 0;
  const output = [];
  for (const file of files) {
    let next = file.source;
    for (const edit of edits.get(file.file).sort((a, b) => b.start - a.start)) next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
    if (headerFiles.has(file.file) && !next.includes(enable)) {
      const anchorIndex = next.indexOf(HEADER_ANCHOR);
      if (anchorIndex < 0) return { matched: 0, changed: 0, reason: "native Tasks workbench anchors were not uniquely identified" };
      const at = anchorIndex + HEADER_ANCHOR.length;
      next = next.slice(0, at) + enable + next.slice(at);
    }
    if (next === file.source) continue;
    if (patchBreaksJavaScriptSyntax(file.source, next)) return { matched: 0, changed: 0, reason: "Tasks workbench patch failed syntax validation" };
    output.push({ file: file.file, next }); changed++;
  }
  for (const item of output) fs.writeFileSync(item.file, item.next, "utf8");
  return { matched: 1, changed };
}

const descriptors = [{
  id: "live-task-list-workbench", phase: "extracted-app:post-webview", order: 20777,
  ciPolicy: "optional", skipDescription: "live Desktop task-list workbench tab",
  apply: applyTaskListWorkbenchPatch,
  status: result => ({ status: result?.changed ? "applied" : result?.matched && !result?.reason ? "already-applied" : "skipped-optional", reason: result?.reason ?? null }),
}];

module.exports = { findTabManager, patchService, patchOpenAction, applyTaskListWorkbenchPatch, descriptors };
