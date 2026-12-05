"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

// The dynamic Codex app tool catalog marks deferred tools with
// `deferLoading:!0`. Keep automation_update eager so the model can update an
// automation without first discovering the tool.
const IDENT = "[A-Za-z_$][\\w$]*";
const AUTOMATION_UPDATE_EAGER_TOOL_ASSET_NEEDLES = ["deferLoading:!0", "eagerToolNames:", "deferredToolNames:"];
// The eager guard always parenthesizes its test after the rewrite.
const EAGER = new RegExp(
  `${IDENT}\\.name!=="automation_update"&&\\(!${IDENT}\\.has\\(${IDENT}\\.name\\)\\|\\|${IDENT}\\.includes\\(${IDENT}\\.name\\)\\)`,
  "gu",
);
const DYNAMIC = new RegExp(
  `\\.map\\((${IDENT})=>\\(\\{type:"function",\\.\\.\\.\\1,\\.\\.\\.(` +
    `!${IDENT}\\.has\\(\\1\\.name\\)\\|\\|${IDENT}\\.includes\\(\\1\\.name\\)` +
    `)\\?\\{deferLoading:!0\\}:\\{\\}\\}\\)\\)`,
  "gu",
);

function count(source, pattern) {
  return [...source.matchAll(pattern)].length;
}

function matchesAutomationUpdateEagerToolContract(source) {
  return count(source, EAGER) + count(source, DYNAMIC) === 1;
}

function applyAutomationUpdateEagerToolPatch(source) {
  const eager = count(source, EAGER);
  const dynamic = count(source, DYNAMIC);
  if (eager === 1 && dynamic === 0) {
    // The eager tool contract is this patcher's own output: the injected
    // `.name!==`automation_update`` guard is re-derived from the live source.
    recordStrategy("eager-automation-update", "already-applied");
    return source;
  }
  if (eager !== 0 || dynamic !== 1) {
    if (source.includes("automation_update") && source.includes("deferLoading:!0")) {
      console.warn("WARN: Could not find unique dynamic tools construction point — skipping automation_update eager tool patch");
    }
    recordStrategy("eager-automation-update", "none");
    return source;
  }
  const patched = source.replace(
    DYNAMIC,
    (_match, tool, deferCondition) =>
      `.map(${tool}=>({type:"function",...${tool},...${tool}.name!=="automation_update"&&(${deferCondition})?{deferLoading:!0}:{}}))`,
  );
  if (count(patched, EAGER) !== 1 || count(patched, DYNAMIC) !== 0) {
    // The rewrite did not produce the eager contract this patch owns, so the
    // change cannot be reported as a verified upstream match.
    recordStrategy("eager-automation-update", "none");
    console.warn("WARN: Could not prove the automation_update eager tool contract — skipping automation_update eager tool patch");
    return source;
  }
  recordStrategy("eager-automation-update", "upstream");
  return patched;
}

module.exports = {
  AUTOMATION_UPDATE_EAGER_TOOL_ASSET_NEEDLES,
  applyAutomationUpdateEagerToolPatch,
  matchesAutomationUpdateEagerToolContract,
};
