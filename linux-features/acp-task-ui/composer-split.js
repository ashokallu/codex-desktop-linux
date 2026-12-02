"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { validateChunkSyntax } = require("./rspack-utils.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

// The shared composer renders in the adapter; project and task CWD selectors
// are owned by composer-content. Preserve those native selectors and hooks.
function patchComposerAssets(extractedDir, applyComposer, rendererSource = require("./patch.js").composerRendererSource) {
  const root = path.join(extractedDir, "webview", "assets");
  const names = fs.readdirSync(root);
  const read = pattern => names.filter(name => pattern.test(name)).map(name => ({
    name, filePath: path.join(root, name), source: fs.readFileSync(path.join(root, name), "utf8"),
  }));
  const adapters = read(/^codex-composer-adapter-[^.]+\.js$/).filter(({ source }) =>
    source.includes('"data-codex-composer-root":``') && source.includes("prepareLocalSubmit:"));
  const contents = read(/^composer-content-[^.]+\.js$/).filter(({ source }) =>
    source.includes("activeLocalProjectCwd:") && source.includes("localConversationCwd:"));
  const fail = reason => {
    recordStrategy("acp-task-composer-turn-picker", "none");
    return { matched: 0, changed: 0, reason };
  };
  if (adapters.length === 0 && contents.length === 0) {
    const result = require("./rspack-composer.js").patchRspackComposerAssets(extractedDir, rendererSource);
    if (result) {
      recordStrategy("acp-task-composer-turn-picker", result.changed ? "upstream" : result.reason ? "none" : "already-applied");
      return result;
    }
  }
  if (adapters.length !== 1 || contents.length !== 1) return fail("shared composer owners not unique");
  const adapter = adapters[0], content = contents[0];
  const marker = "codexLinuxAcpComposerContextV1";
  const imported = `import{codexLinuxUseAcpProjectRoot}from"./${content.name}";`;
  if (adapter.source.includes("codexLinuxAcpTurnPickerV1") || content.source.includes(marker)) {
    const complete = adapter.source.split("codexLinuxAcpTurnPickerV1").length === 2 &&
      adapter.source.split(imported).length === 2 && content.source.split(marker).length === 2 &&
      content.source.includes(",codexLinuxUseAcpProjectRoot}");
    recordStrategy("acp-task-composer-turn-picker", complete ? "already-applied" : "none");
    return { matched: 2, changed: 0, reason: complete ? null : "partial shared composer patch" };
  }
  const roots = [...content.source.matchAll(/\{activeLocalProjectCwd:[\w$]+,activeWorkspaceRootPaths:[\w$]+,[^}]*\}=([\w$]+)\(([\w$]+),(?:\{selectedProject:|[\w$]+\))/g)];
  const cwd = [...content.source.matchAll(/localConversationCwd:(?:[\w$]+\(|[^,]{0,100}\?\?[\w$]+\()([\w$]+),[\w$]+\)/g)];
  const tail = /export\{([^{}]*)\};?(\s*(?:\/\/# sourceMappingURL=[^\n]*)?)$/u.exec(content.source);
  if (roots.length !== 1 || cwd.length !== 1 || !tail || !adapter.source.includes(`from"./${content.name}"`))
    return fail("shared composer project selectors unavailable");
  const initializer = tail[1].split(",").map(entry => entry.trim().split(/\s+as\s+/)).filter(parts => parts[1] === "n");
  if (initializer.length !== 1) return fail("shared composer initializer unavailable");
  const helper = `/*${marker}*/function codexLinuxUseAcpProjectRoot(taskId,selectedProject,hostId){${initializer[0][0]}();let project=${roots[0][1]}(${roots[0][2]},{selectedProject,useScopedProject:taskId!=null}).activeLocalProjectCwd,cwd=${roots[0][1]}(${cwd[0][1]},taskId);return hostId===\`local\`?(taskId!=null?cwd:(selectedProject?.type===\`local\`?project:null)):null}`;
  const patchedContent = content.source.slice(0, tail.index) + helper +
    `export{${tail[1]},codexLinuxUseAcpProjectRoot}${tail[2]}`;
  const patchedAdapter = imported + applyComposer(adapter.source, true);
  if (!patchedAdapter.includes("codexLinuxAcpTurnPickerV1")) return fail("shared composer patch failed validation");
  validateChunkSyntax(patchedAdapter, adapter.name);
  validateChunkSyntax(patchedContent, content.name);
  try {
    fs.writeFileSync(content.filePath, patchedContent);
    fs.writeFileSync(adapter.filePath, patchedAdapter);
  } catch (error) {
    fs.writeFileSync(content.filePath, content.source);
    fs.writeFileSync(adapter.filePath, adapter.source);
    throw error;
  }
  recordStrategy("acp-task-composer-turn-picker", "upstream");
  return { matched: 2, changed: 2 };
}

module.exports = { patchComposerAssets };
