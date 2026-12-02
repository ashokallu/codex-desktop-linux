"use strict";

const { patchRspackNativeTools } = require("../../scripts/patches/lib/rspack-native-tools.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { definitions } = require("./contracts.js");
const PATCH_MARKER = "codexLinuxMemoryAccessNativeToolsV1";
const definitionsFn = "codexLinuxMemoryAccessToolDefinitions";
const namesFn = "codexLinuxMemoryAccessToolNames";
const toolNames = definitions.map(value => value.name);
function toolRuntimeSource({ parts }) {
  if (parts === "definitions") {
    const entries = definitions.map(value => `{name:${JSON.stringify(value.name)},description:${JSON.stringify(value.description)},` +
      `inputSchema:${JSON.stringify(value.inputSchema)},annotations:${JSON.stringify(value.annotations)}}`);
    return `/*${PATCH_MARKER}*/function ${definitionsFn}(){return[${entries.join(",")}]}`;
  }
  if (parts === "dispatch") return `/*${PATCH_MARKER}*/function ${namesFn}(){return ${JSON.stringify(toolNames)}}` +
    `function codexLinuxMemoryAccessUnavailable(){return{success:!1,contentItems:[{type:"inputText",` +
    `text:JSON.stringify({ok:!1,code:"core_origin_required",delivery:"not_applied"})}]}}`;
  throw Error("invalid memory-access runtime section");
}
function injectedToolCases(resultVar) {
  return toolNames.map(name => `case \`${name}\`:${resultVar}=codexLinuxMemoryAccessUnavailable();break;`).join("");
}
function applyNativeToolsPatch(extractedDir) {
  const result = patchRspackNativeTools(extractedDir, { PATCH_MARKER, definitionsFn, namesFn, appendAfterExisting: true,
    TOOL_ACTIONS: [], ROUTES: {}, toolNames, toolRuntimeSource, injectedToolCases });
  if (result?.matched && !result.reason) {
    recordStrategy("memory-access-native-tools", result.changed ? "upstream" : "already-applied");
  }
  return result;
}
// Follow the live task-list descriptors explicitly instead of relying on a tie.
const descriptors = [{ id: "memory-access-native-tools", phase: "extracted-app:post-webview", order: 20776,
  ciPolicy: "optional", skipDescription: "bounded memory access native tools",
  apply: applyNativeToolsPatch,
  status: result => ({ status: result?.changed ? "applied" : result?.matched && !result?.reason ? "already-applied" : "skipped-optional",
    reason: result?.reason ?? null }) }];
module.exports = { definitions, toolNames, toolRuntimeSource, injectedToolCases, descriptors };
