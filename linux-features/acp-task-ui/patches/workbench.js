"use strict";

// The build-time slice that lets the ACP control panel and the ACP activity
// open themselves in the right-hand Workbench tab.

const fs = require("node:fs");
const path = require("node:path");
const { Script } = require("node:vm");
const { listWebviewScriptAssets } = require("../../../scripts/patches/lib/assets.js");
const { rspackModules } = require("../../../scripts/patches/lib/rspack-modules.js");
const { escapeRegExp, findMatchingBrace } = require("../../../scripts/patches/lib/minified-js.js");
const { patchBreaksJavaScriptSyntax } = require("../../../scripts/patches/lib/javascript-syntax.js");
const { findReactWebviewModuleId } = require("../../../scripts/patches/lib/rspack-react.js");
const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");
const { workbenchComponentSource, workbenchRuntimeSource } = require("../renderer/workbench-runtime.js");

// Build-time patch that lets the ACP control panel and the ACP activity open
// themselves in the right-hand Workbench tab, the same way the Desktop task
// list already does.
//
// The app has no public "open a custom tab" action, so the route is bound the
// same way the task list binds it: the `windows.tabs.open` action is patched to
// recognise a private pseudo-file path, and the request that names the ACP
// surface travels with it. The tab manager and the scope come from the app's
// own tab module, so the tab behaves exactly like a native one.
//
// Three things are patched:
//   1. the action module       - recognise :codex-acp-activity: / :codex-acp-council:
//   2. the conversation module - capture the action service for the buttons
//   3. the conversation page   - publish the React tab components
//
// The task-list feature patches the same action module for its own pseudo
// path. Both blocks are independent and only ever handle their own path.

const ROUTE_MARKER = "codexLinuxAcpWorkbenchRouteV1";
const SERVICE_GLOBAL = "__codexLinuxAcpWorkbenchServicesV1";
const COMPONENT_GLOBAL = "__codexLinuxAcpWorkbenchComponentsV1";
const REQUESTS_GLOBAL = "__codexLinuxAcpWorkbenchRequestsV1";
const TYPES_GLOBAL = "__codexLinuxAcpWorkbenchTypesV1";
const SHARED_REQUEST_PREFIX = "__codexLinuxAcpWorkbenchSharedRequestV1:";
const DONE_PREFIX = "__codexLinuxAcpWorkbenchDoneV1:";
const ACP_TASK_UI_ENTRY = "globalThis.__codexLinuxAcpTaskUi.Entry,{conversationId:";
const ACP_TASK_UI_ENTRY_RE = /globalThis\.__codexLinuxAcpTaskUi\.Entry,\{conversationId:/;

const SURFACES = {
  activity: { path: ":codex-acp-activity:", title: "ACP activity" },
  council: { path: ":codex-acp-council:", title: "ACP council" },
  reminders: { path: ":codex-draft-reminders:", title: "Draft reminders" },
};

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

// Capture the app's action service from the conversation module so the ACP
// surfaces can ask the primary window for a Workbench tab.
function patchService(mod, globalName) {
  if (!mod.body.includes("usesNativeHistoryTimeline:") || !mod.body.includes(".appServices")) return null;
  if (mod.body.includes(`globalThis.${globalName}=`)) return mod.body;
  const req = mod.params[2];
  if (!req) return null;
  const aliases = new Set(
    [...mod.body.matchAll(/\b([A-Za-z_$][\w$]*)\.appServices(?:\?\.|\.)/g)]
      .map(m => m[1])
      .filter(alias => alias !== globalName),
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
  return mod.body.slice(0, i) + `globalThis.${globalName}=` + mod.body.slice(i);
}

// Bind the ACP pseudo paths to a native Workbench tab.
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
  // The installed native tab removal handler invokes the tab record's onClose
  // (see /webview/assets/async/911644.729bde0037.js, eM). The fence is wired
  // through that consumed option, not through generic React cleanup.
  const injected = buildOpenBlock({ t, s, threadId, requireName, tabManager });
  const draftGuards = [...fnBody.matchAll(/if\([^;{}]{1,160}\)throw Error\("windows\.tabs\.open requires a visible thread"\);/g)];
  if (draftGuards.length === 1) {
    const beforeDraftGuard = fnBraceOpen + draftGuards[0].index;
    // Only a verified request for the visible draft can enter here.
    // Saved chats still go through the native thread gate.
    if (beforeDraftGuard <= fnBraceOpen + thread.index || beforeDraftGuard >= beforeFileIndex) return null;
    const draftBlock = buildOpenBlock({ t, s, threadId, requireName, tabManager, draft: true });
    return mod.body.slice(0, beforeDraftGuard) + draftBlock +
      mod.body.slice(beforeDraftGuard, beforeFileIndex) + injected + mod.body.slice(beforeFileIndex);
  }
  return mod.body.slice(0, beforeFileIndex) + injected + mod.body.slice(beforeFileIndex);
}

// The block that turns an ACP pseudo path into a native Workbench tab.
function buildOpenBlock({ t, s, threadId: nativeThreadId, requireName, tabManager, draft = false }) {
  const threadId = draft ? "__codexAcpRequest.threadId" : nativeThreadId;
  const draftScope = '__codexAcpOwner=>["home","new-thread-panel"].includes(__codexAcpOwner?.value?.routeKind)';
  const sameOwner = draft
    ? `__codexAcpOwner=>__codexAcpDraftScope(__codexAcpOwner)&&` +
      `globalThis.__codexLinuxAcpTurnPicker?.getDraftWorkbenchId?.()===${threadId}`
    : `__codexAcpOwner=>{let __codexAcpVal=__codexAcpOwner?.value;if(!__codexAcpVal||typeof __codexAcpVal!=="object")return!1;` +
      `let __codexAcpRouteVal=__codexAcpVal.routeKind==="client-local-thread"?__codexAcpVal.clientThreadId:` +
      `__codexAcpVal.routeKind==="chatgpt-thread"?__codexAcpVal.conversationId:` +
      `__codexAcpVal.routeKind==="remote-thread"?__codexAcpVal.taskId:` +
      `(__codexAcpVal.conversationId??__codexAcpVal.clientThreadId??__codexAcpVal.threadId??__codexAcpVal.taskId??null);` +
      `return __codexAcpRouteVal===${threadId}}`;
  const paths = Object.entries(SURFACES).map(([name, surface]) =>
    `${JSON.stringify(surface.path)}:${JSON.stringify(name)}`).join(",");
  const titles = Object.entries(SURFACES).map(([name, surface]) =>
    `${JSON.stringify(name)}:${JSON.stringify(surface.title)}`).join(",");
  return `/*${ROUTE_MARKER}*/{let __codexAcpPaths={${paths}},__codexAcpTitles={${titles}},` +
    `__codexAcpRequests=globalThis.${REQUESTS_GLOBAL},__codexAcpSurface=null;` +
    `if(${t}.type==="file"&&typeof ${t}.path==="string"){` +
    `for(let __codexAcpKey in __codexAcpPaths){if(${t}.path.startsWith(__codexAcpKey)){__codexAcpSurface=__codexAcpPaths[__codexAcpKey];break;}}}` +
    `let __codexAcpShared=__codexAcpPath=>{try{let __codexAcpRaw=globalThis.localStorage?.getItem(${JSON.stringify(SHARED_REQUEST_PREFIX)}+__codexAcpPath);return __codexAcpRaw?JSON.parse(__codexAcpRaw):null}catch{return null}},` +
    `__codexAcpRequest=__codexAcpSurface?(__codexAcpRequests?.get(${t}.path)??__codexAcpShared(${t}.path)):null;` +
    (draft
      ? `let __codexAcpDraftScope=${draftScope},__codexAcpClosingStaleCouncil=!1;` +
        `if((__codexAcpSurface==="council"||__codexAcpSurface==="reminders")&&__codexAcpRequest?.draft===true){` +
        `if(typeof ${threadId}!=="string"||!${threadId}||!(${sameOwner})(${s}))throw Error("ACP workbench draft is unavailable.");`
      : `if(__codexAcpSurface){if(__codexAcpSurface==="reminders"||!__codexAcpRequest||__codexAcpRequest.draft===true||__codexAcpRequest.threadId!==${threadId})throw Error("ACP workbench request is unavailable.");`) +
    `let __codexAcpClosed=globalThis.__codexLinuxAcpWorkbenchClosedV1,__codexAcpClosedKey=${threadId}+":"+__codexAcpSurface,__codexAcpClosedAt=Math.max(__codexAcpClosed?.get(__codexAcpClosedKey)||0,(()=>{try{return Number(globalThis.sessionStorage?.getItem("__codexLinuxAcpWorkbenchClosedV1:"+__codexAcpClosedKey)||0)||0}catch{return 0}})());` +
    `if(__codexAcpClosedAt&&(!(typeof __codexAcpRequest.createdAt==="number"&&__codexAcpRequest.createdAt>__codexAcpClosedAt)))throw Error("ACP workbench request is stale.");` +
    `let __codexAcpComponents=globalThis.${COMPONENT_GLOBAL},__codexAcpComponent=__codexAcpComponents?.[__codexAcpSurface],` +
    `__codexAcpTabs=${requireName}(${JSON.stringify(tabManager.id)}),` +
    `__codexAcpOpen=__codexAcpTabs?.[${JSON.stringify(tabManager.open)}],__codexAcpRight=__codexAcpTabs?.[${JSON.stringify(tabManager.right)}];` +
    `if(typeof __codexAcpComponent!=="function")throw Error("ACP workbench component is not ready.");` +
    `if(typeof __codexAcpOpen!=="function"||!__codexAcpRight?.tabById$)throw Error("ACP workbench is unavailable.");` +
    `let __codexAcpRegistry=globalThis.${TYPES_GLOBAL}||=new Map(),__codexAcpKey=${threadId}+":"+__codexAcpSurface,` +
    `__codexAcpRecord=__codexAcpRegistry.get(__codexAcpKey);` +
    `if(!__codexAcpRecord){__codexAcpRecord={id:"codex-linux-acp-"+__codexAcpSurface+"-"+(__codexAcpRegistry.size+1)};__codexAcpRegistry.set(__codexAcpKey,__codexAcpRecord)}` +
    `let __codexAcpId=__codexAcpRecord.id,__codexAcpExisting=!!${s}.get(__codexAcpRight.tabById$,__codexAcpId),__codexAcpType=__codexAcpRecord.type;` +
    `if(!__codexAcpType||__codexAcpType.Component!==__codexAcpComponent){` +
    // The native tab must be able to mount while the draft composer reconnects.
    // The renderer checks the exact identity before it mounts any Council content.
    `let __codexAcpSameChat=${draft ? `__codexAcpSurface==="council"?__codexAcpDraftScope:(${sameOwner})` : sameOwner};` +
    `__codexAcpType=__codexAcpRecord.type={kind:"codex-linux-acp-"+__codexAcpSurface,Component:__codexAcpComponent,dropDestinations:["right"],` +
    `isAvailable:__codexAcpSameChat,isVisible:__codexAcpSameChat,getId:()=>__codexAcpId,getTitle:()=>__codexAcpTitles[__codexAcpSurface]}}` +
    `__codexAcpOpen(${s},__codexAcpType,{id:__codexAcpId,kind:__codexAcpType.kind,target:"right",` +
    `props:{threadId:${threadId},surface:__codexAcpSurface,requestPath:${t}.path${draft
      ? `,draft:!0,closeStaleDraft:()=>{let __codexActiveDraft=globalThis.__codexLinuxAcpTurnPicker?.getDraftWorkbenchId?.();` +
        `if(!__codexActiveDraft||__codexActiveDraft===${threadId}||!${s}.get(__codexAcpRight.tabById$,__codexAcpId))return;` +
        `try{__codexAcpClosingStaleCouncil=__codexAcpSurface==="council";__codexAcpRight.closeTab?.(${s},__codexAcpId,{recordCloseUndo:!1})}finally{__codexAcpClosingStaleCouncil=!1}}`
      : ""}},title:__codexAcpType.getTitle(),isClosable:!0,revealAndFocus:!0,` +
    // Stale cleanup must not fence the old draft's first-send handoff.
    `onClose:()=>{${draft ? "if(__codexAcpClosingStaleCouncil)return;" : ""}try{globalThis.__codexLinuxAcpWorkbenchV1?.markClosed(${threadId},__codexAcpSurface)}catch{}}});` +
    `if(!${s}.get(__codexAcpRight.tabById$,__codexAcpId))throw Error("ACP workbench could not be opened.");` +
    `__codexAcpRequests?.delete(${t}.path);` +
    `try{globalThis.localStorage?.removeItem(${JSON.stringify(SHARED_REQUEST_PREFIX)}+${t}.path)}catch{}` +
    `globalThis.__codexLinuxAcpWorkbenchV1?.announceOpen(${threadId},__codexAcpSurface,${t}.path);` +
    `globalThis.__codexLinuxAcpWorkbenchV1?.watchSurface(${threadId},__codexAcpSurface,${t}.path);` +
    `return{threadId:${threadId},type:"file",placement:"right",status:__codexAcpExisting?"existing":"opened",tabId:__codexAcpId}}}`;
}

// Parsing the factory body as a script rejects returns from the factory
// itself, including conditional returns, while allowing returns inside its
// own functions. Use the parser so regexes and templates can't skew nesting.
function canAppendToFactory(body) {
  try {
    new Script(`"use strict";\n${body}`);
    return true;
  } catch {
    return false;
  }
}

// Publish the React tab components inside the conversation page module, where
// React and the jsx runtime are already in scope.
function patchComponents(source, reactModuleId) {
  if (source.includes(`${COMPONENT_GLOBAL}=`)) return { source, changed: 0 };
  const modules = rspackModules(source);
  const owner = modules.find(mod => mod.body.includes(ACP_TASK_UI_ENTRY));
  if (!owner || !canAppendToFactory(owner.body)) return null;
  const reqParam = owner.params[2];
  if (!reqParam) return null;
  const jsx = new RegExp(`\\(0,(${ident})\\.jsx\\)\\(globalThis\\.__codexLinuxAcpTaskUi\\.Entry,\\{conversationId:`)
    .exec(owner.body);
  if (!jsx) return null;
  const runtime = workbenchRuntimeSource() + workbenchComponentSource(jsx[1], `${reqParam}(${JSON.stringify(reactModuleId)})`) +
    `globalThis.__codexLinuxAcpWorkbenchRouteV1=true;`;
  const at = owner.end - 1;
  const next = source.slice(0, at) + runtime + source.slice(at);
  if (patchBreaksJavaScriptSyntax(source, next)) return null;
  return { source: next, changed: 1 };
}

function patchAcpWorkbenchAssets(extractedDir) {
  const assets = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(assets)) return { matched: 0, changed: 0, reason: "webview assets directory missing" };
  const files = [];
  for (const name of listWebviewScriptAssets(extractedDir)) {
    const file = path.join(assets, name), source = fs.readFileSync(file, "utf8");
    if (source.includes(ACP_TASK_UI_ENTRY) || OPEN_ACTION_RE.test(source) ||
        (source.includes("usesNativeHistoryTimeline:") && source.includes(".appServices")) ||
        source.includes('panelId:"right"')) {
      files.push({ file, name, source, modules: rspackModules(source) });
    }
  }
  const managers = files.flatMap(f => findTabManager(f.modules));
  const uniqueManagers = new Map(managers.map(m => [JSON.stringify(m), m]));
  const services = files.flatMap(f => f.modules.flatMap(m => {
    const text = patchService(m, SERVICE_GLOBAL);
    return text === null ? [] : [{ f, m, text }];
  }));
  const ownCapture = new Set(services.map(x => x.m.id)).size === 1;
  const actions = files.flatMap(f => f.modules.filter(m => OPEN_ACTION_RE.test(m.body)).map(m => ({ f, m })));
  // The conversation page is the bundle that owns the ACP task UI entry and the
  // task-view header contract. The home page publishes the same entry, so the
  // header contract is what tells the two apart.
  const componentFiles = files.filter(f => f.source.includes(ACP_TASK_UI_ENTRY) &&
    f.source.includes("onOpenSubagentsPanel"));
  if (uniqueManagers.size !== 1 || !ownCapture ||
      new Set(actions.map(x => x.m.id)).size !== 1 || componentFiles.length !== 1)
    return { matched: 0, changed: 0, reason: "native ACP workbench anchors were not uniquely identified" };
  const manager = [...uniqueManagers.values()][0];
  const edits = new Map(files.map(f => [f.file, []]));
  for (const { f, m, text } of services) edits.get(f.file).push({ start: m.start, end: m.end, text });
  for (const { f, m } of actions) {
    const text = patchOpenAction(m, manager);
    if (!text) return { matched: 0, changed: 0, reason: "native workbench action could not be patched safely" };
    edits.get(f.file).push({ start: m.start, end: m.end, text });
  }
  const componentFile = componentFiles[0];
  const reactModuleId = findReactWebviewModuleId(extractedDir, [componentFile.name]);
  if (!reactModuleId)
    return { matched: 0, changed: 0, reason: "the webview React module could not be uniquely resolved" };
  let changed = 0;
  const output = [];
  for (const file of files) {
    let next = file.source;
    for (const edit of edits.get(file.file).sort((a, b) => b.start - a.start))
      next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
    if (file.file === componentFile.file) {
      const componentEdit = patchComponents(next, reactModuleId);
      if (!componentEdit)
        return { matched: 0, changed: 0, reason: "the ACP workbench components could not be injected" };
      next = componentEdit.source;
    }
    if (next === file.source) continue;
    if (patchBreaksJavaScriptSyntax(file.source, next))
      return { matched: 0, changed: 0, reason: "ACP workbench patch failed syntax validation" };
    output.push({ file: file.file, next });
    changed++;
  }
  for (const item of output) fs.writeFileSync(item.file, item.next, "utf8");
  return { matched: 1, changed };
}

function applyAcpWorkbenchPatch(extractedDir) {
  const result = patchAcpWorkbenchAssets(extractedDir);
  const strategy = result.changed ? "upstream" : result.matched ? "already-applied" : "none";
  recordStrategy("acp-task-workbench-tabs", strategy);
  return result;
}

const descriptors = [{
  id: "acp-task-workbench-tabs",
  phase: "extracted-app:post-webview",
  order: 20790,
  ciPolicy: "optional",
  skipDescription: "live ACP control panel and ACP activity Workbench tabs",
  apply: applyAcpWorkbenchPatch,
  status: result => ({
    status: result?.changed ? "applied" : result?.matched && !result?.reason ? "already-applied" : "skipped-optional",
    reason: result?.reason ?? null,
  }),
}];

module.exports = {
  ROUTE_MARKER,
  SERVICE_GLOBAL,
  COMPONENT_GLOBAL,
  REQUESTS_GLOBAL,
  TYPES_GLOBAL,
  SHARED_REQUEST_PREFIX,
  DONE_PREFIX,
  SURFACES,
  findTabManager,
  patchService,
  patchOpenAction,
  patchComponents,
  canAppendToFactory,
  applyAcpWorkbenchPatch,
  descriptors,
};
