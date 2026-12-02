"use strict";

// The build-time slice that publishes the ACP council picker in the shared
// composer bundle.

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");
const { COMPOSER_PATCH_MARKER, sharedComposerRootMatches, countOccurrences } = require("./markers.js");
const { composerRendererSource } = require("../renderer/source.js");

function applyAcpComposerPatch(source, splitContext = false) {
  if (typeof source !== "string" || source === "") return source;
  const markerCount = countOccurrences(source, COMPOSER_PATCH_MARKER);
  recordStrategy("acp-task-composer-turn-picker", "already-applied");
  if (markerCount === 1) return source;
  const sharedRoots = sharedComposerRootMatches(source);
  if (markerCount > 1 || sharedRoots.length !== 1) {
    console.warn("WARN: Could not isolate the shared composer root - skipping ACP turn picker");
    recordStrategy("acp-task-composer-turn-picker", "none");
    return source;
  }
  const rootIndex = sharedRoots[0].index;
  const functionStart = source.lastIndexOf("function ", rootIndex);
  if (functionStart < 0 || rootIndex - functionStart > 20000) {
    console.warn("WARN: Could not bound the shared composer function - skipping ACP turn picker");
    recordStrategy("acp-task-composer-turn-picker", "none");
    return source;
  }
  const region = source.slice(functionStart, rootIndex + 180);
  if (!region.includes("prepareLocalSubmit:") || !region.includes("handleSubmitLocal:")) {
    console.warn("WARN: Shared composer submit contract changed - skipping ACP turn picker");
    recordStrategy("acp-task-composer-turn-picker", "none");
    return source;
  }
  const submitMatches = [...region.matchAll(/onSubmitLocal:([A-Za-z_$][\w$]*),/g)];
  const taskMatches = [...region.matchAll(/\{conversationId:([A-Za-z_$][\w$]*),hostId:[A-Za-z_$][\w$]*\}/g)];
  const taskValues = [...new Set(taskMatches.map((match) => match[1]))];
  const projectMatches = [...region.matchAll(/selectedProject:([A-Za-z_$][\w$]*)/g)];
  const projectValues = [...new Set(projectMatches.map((match) => match[1]))];
  const localRootSelector = [...source.matchAll(/\{activeLocalProjectCwd:[A-Za-z_$][\w$]*,activeWorkspaceRootPaths:[A-Za-z_$][\w$]*,[^}]*\}=([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),(?:\{selectedProject:|[A-Za-z_$][\w$]*\))/g)];
  const taskCwdSelector = [...source.matchAll(/localConversationCwd:(?:[A-Za-z_$][\w$]*\(|[^,]{0,100}\?\?[A-Za-z_$][\w$]*\()([A-Za-z_$][\w$]*),[A-Za-z_$][\w$]*\)/g)];
  const hookAnchor = "let{createPendingWorktree:";
  const rootMatches = [...region.matchAll(/\(0,([A-Za-z_$][\w$]*)\.jsxs\)\(`div`,\{className:([A-Za-z_$][\w$]*),"data-codex-composer-root":``,"data-composer-placement":([A-Za-z_$][\w$]*)\.kind,children:\[([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\]\}\)/g)];
  if (submitMatches.length !== 1 || rootMatches.length !== 1 || taskValues.length !== 1 ||
      projectValues.length !== 1 || (!splitContext && localRootSelector.length !== 1) ||
      (!splitContext && taskCwdSelector.length !== 1) ||
      countOccurrences(region, hookAnchor) !== 1) {
    console.warn("WARN: Shared composer submit or render call is ambiguous - skipping ACP turn picker");
    recordStrategy("acp-task-composer-turn-picker", "none");
    return source;
  }
  const submit = submitMatches[0];
  const root = rootMatches[0];
  const submitAbsolute = functionStart + submit.index;
  const rootAbsolute = functionStart + root.index;
  if (submitAbsolute >= rootAbsolute) return source;
  const memoStart = source.lastIndexOf("let ", rootAbsolute);
  const memoHeader = memoStart >= functionStart ? source.slice(memoStart, rootAbsolute) : "";
  const memoGuard = memoHeader.match(/^let ([A-Za-z_$][\w$]*);return ([A-Za-z_$][\w$]*)\[\d+\][^?]*\?\(\1=$/);
  const memoTail = source.slice(rootAbsolute + root[0].length, rootAbsolute + root[0].length + 240);
  const memoEnd = memoTail.match(/,([A-Za-z_$][\w$]*)\[(\d+)\]=([A-Za-z_$][\w$]*)\):\3=\1\[\2\]/);
  const cacheCall = source.slice(functionStart, rootAbsolute).match(/let ([A-Za-z_$][\w$]*)=\(0,([A-Za-z_$][\w$]*)\.c\)\((\d+)\)/);
  const cachedRoot = memoGuard && memoEnd && cacheCall;
  if (cacheCall && (!cachedRoot || memoGuard[2] !== memoEnd[1] ||
      memoGuard[1] !== memoEnd[3] || cacheCall[1] !== memoEnd[1] ||
      Number(cacheCall[3]) !== Number(memoEnd[2]) + 1)) return source;
  const wrappedSubmit = "onSubmitLocal:globalThis.__codexLinuxAcpTurnPicker.wrap(" + submit[1] + "," + taskMatches[0][1] + "),";
  const jsxId = root[1];
  const localRoot = localRootSelector[0];
  const selectedProject = projectValues[0];
  const taskId = taskMatches[0][1];
  const hostMatch = region.match(new RegExp("([A-Za-z_$][\\w$]*)=([A-Za-z_$][\\w$]*)\\([A-Za-z_$][\\w$]*," + taskId + "\\)"));
  if (!hostMatch || countOccurrences(region, hostMatch[0]) !== 1) return source;
  const rootBinding = splitContext
    ? "let codexLinuxAcpProjectRoot=codexLinuxUseAcpProjectRoot(" + taskId + "," + selectedProject + "," + hostMatch[1] + ");"
    : "let codexLinuxAcpLocalProject=" + localRoot[1] + "(" + localRoot[2] +
    ",{selectedProject:" + selectedProject + ",useScopedProject:" + taskId +
    "!=null}).activeLocalProjectCwd,codexLinuxAcpTaskCwd=" + localRoot[1] + "(" +
    taskCwdSelector[0][1] + "," + taskId + "),codexLinuxAcpProjectRoot=" + hostMatch[1] +
    "===`local`?(" + taskId + "!=null?codexLinuxAcpTaskCwd:(" + selectedProject + "?.type===`local`?codexLinuxAcpLocalProject:null)):null;";
  const picker = "(0," + jsxId + ".jsx)(globalThis.__codexLinuxAcpTurnPicker.Entry,{jsx:" + jsxId + ".jsx,submitKey:" + submit[1] + ",taskId:" + taskId + ",projectRoot:codexLinuxAcpProjectRoot})";
  const patchedRoot = root[0].replace(/children:\[([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\]\}\)$/, "children:[$1,$2," + picker + "]})");
  if (patchedRoot === root[0]) return source;
  let patched = source.slice(0, rootAbsolute) + patchedRoot + source.slice(rootAbsolute + root[0].length);
  patched = patched.slice(0, submitAbsolute) + wrappedSubmit + patched.slice(submitAbsolute + submit[0].length);
  const bindingAt = patched.indexOf(hookAnchor, functionStart);
  if (bindingAt < functionStart || bindingAt > rootAbsolute) return source;
  patched = patched.slice(0, bindingAt) + rootBinding + patched.slice(bindingAt);
  if (cachedRoot) {
    const extraSlot = Number(cacheCall[3]);
    const newHeader = memoHeader.replace(/\?\([A-Za-z_$][\w$]*=$/,
      "||" + cacheCall[1] + "[" + extraSlot + "]!==codexLinuxAcpProjectRoot?(" + memoGuard[1] + "=");
    const tailAssignment = memoEnd[1] + "[" + memoEnd[2] + "]=" + memoEnd[3];
    if (newHeader === memoHeader || countOccurrences(patched, memoHeader) !== 1 ||
        countOccurrences(patched, tailAssignment) !== 1 ||
        countOccurrences(patched, cacheCall[0]) !== 1) return source;
    patched = patched.replace(memoHeader, newHeader)
      .replace(tailAssignment, cacheCall[1] + "[" + extraSlot +
        "]=codexLinuxAcpProjectRoot," + tailAssignment)
      .replace(cacheCall[0], cacheCall[0].replace("(" + cacheCall[3] + ")", "(" + (extraSlot + 1) + ")"));
  }
  patched += composerRendererSource();
  if (countOccurrences(patched, COMPOSER_PATCH_MARKER) !== 1 ||
      sharedComposerRootMatches(patched).length !== 1 ||
      !patched.includes(wrappedSubmit) || !patched.includes(picker)) {
    console.warn("WARN: Could not verify ACP turn picker splice - skipping ACP turn picker");
    recordStrategy("acp-task-composer-turn-picker", "none");
    return source;
  }
  recordStrategy("acp-task-composer-turn-picker", "upstream");
  return patched;
}

module.exports = {
  applyAcpComposerPatch,
};
