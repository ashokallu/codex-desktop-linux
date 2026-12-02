"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

// Renderer calls for Apps choices reach the main process on upstream's desktop fetch
// route, not the app-server. The route is injected beside the dictation route in the
// request entry point and answers through the same inline view-message sender, the
// same anchors read-aloud's route already uses. The entry tolerates any number of
// `/*codex-linux-<id>-route*/` statements in front of its dictation check.
const APPS_CHANNEL_URL = "vscode://codex/codex-linux-desktop-apps";
const APPS_ROUTE_MARKER = "/*codex-linux-desktop-apps-route*/";
const APPS_ROUTE_HELPER = "function codexLinuxDesktopAppsFetch(";
const VIEW_RESPONSE_SENDER = "this.options.chunkedMessageSender.sendInlineMessageForView(";
const FETCH_REQUEST_ENTRY = /async handleRequest\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{(?=(?:\/\*codex-linux-[a-z-]+-route\*\/[^\n]{0,4000}?)?if\("\/codex\/dictation-stream-connect-info"===\2\.url\)return void await this\.handleDictationStreamConnectInfoRequest\(\1,\2\))/g;
const DICTATION_RESPONSE_METHOD = /async handleDictationStreamConnectInfoRequest\(([A-Za-z_$][\w$]*),[A-Za-z_$][\w$]*\)\{/g;

const helper = `function codexLinuxDesktopAppsFetch(request,send){return Promise.resolve().then(()=>{let body=JSON.parse(String(request?.body??"null"));return require(process.env.CODEX_LINUX_APP_DIR+"/.codex-linux/features/desktop-custom-providers/main-runtime.cjs").getRuntime().appsControl.serve(body)}).then(result=>send({type:"fetch-response",responseType:"success",requestId:request?.requestId,status:200,headers:{"content-type":"application/json"},bodyJsonString:JSON.stringify(result)}),error=>send({type:"fetch-response",responseType:"error",requestId:request?.requestId,status:500,error:error instanceof Error?error.message:String(error)}))}`;

function count(source, text) {
  return source.split(text).length - 1;
}

// The entry point and its response sender, or null when either is not unique.
function findEntry(source) {
  const entries = Array.from(source.matchAll(FETCH_REQUEST_ENTRY));
  const responders = Array.from(source.matchAll(DICTATION_RESPONSE_METHOD));
  if (entries.length !== 1 || responders.length !== 1) return null;
  const responderStart = responders[0].index;
  const responderBody = source.slice(responderStart, responderStart + 1500);
  if (!responderBody.includes(`${VIEW_RESPONSE_SENDER}${responders[0][1]},{type:"fetch-response"`)) return null;
  const match = entries[0];
  return { insertAt: match.index + match[0].length, webContentsVar: match[1], requestVar: match[2] };
}

function routeSource(webContentsVar, requestVar) {
  return `${APPS_ROUTE_MARKER}if(${JSON.stringify(APPS_CHANNEL_URL)}===${requestVar}?.url)return void await codexLinuxDesktopAppsFetch(${requestVar},appsMessage=>${VIEW_RESPONSE_SENDER}${webContentsVar},appsMessage));`;
}

// Adds the route and its helper once. A source that already carries exactly one of
// each is left as it is; any other partial or ambiguous state is refused unchanged.
function applyAppsFetchRoutePatch(source) {
  if (source.includes(APPS_ROUTE_MARKER) || source.includes(APPS_ROUTE_HELPER)) {
    const verified = count(source, APPS_ROUTE_MARKER) === 1 && count(source, APPS_ROUTE_HELPER) === 1;
    recordStrategy("desktop-apps-fetch-route", verified ? "already-applied" : "none");
    return source;
  }
  const entry = findEntry(source);
  if (entry === null) {
    recordStrategy("desktop-apps-fetch-route", "none");
    return source;
  }
  const routed = `${source.slice(0, entry.insertAt)}${routeSource(entry.webContentsVar, entry.requestVar)}${source.slice(entry.insertAt)}`;
  const strictAt = routed.startsWith(`"use strict";`) ? `"use strict";`.length
    : routed.startsWith(`'use strict';`) ? `'use strict';`.length : 0;
  recordStrategy("desktop-apps-fetch-route", "applied");
  return routed.slice(0, strictAt) + helper + routed.slice(strictAt);
}

module.exports = { applyAppsFetchRoutePatch, APPS_CHANNEL_URL };
