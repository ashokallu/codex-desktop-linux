"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { findMainProcessChunks } = require("../../scripts/patches/lib/assets.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

const IDENT = String.raw`[A-Za-z_$][\w$]*`;
// Either name means a background sidebar rollout gate is back in the fork path.
const RETIRED_GATE = /["'](?:codex-app-server-custom-sections|sidebarCustomSectionsEnabled)["']/;
// Count owners independently of the reader syntax before validating it.
const CANDIDATE = /(?<![\w$])readPlacement:/g;
// Fork placement reads saved sidebar state only. With no rollout client in the
// expression it always returns a placement, so a fork cannot be held as
// execution-config-loading by an unavailable sidebar rollout.
const PLACEMENT = new RegExp(
  String.raw`(?<![\w$])readPlacement:(?<thread>${IDENT})=>\{let (?<sort>${IDENT}),(?<flat>${IDENT}),(?<account>${IDENT}),(?<section>${IDENT});` +
    String.raw`return \k<sort>=(?<schema>${IDENT})\.safeParse\((?<owner>${IDENT})\.storage\.readValue\("codex-sidebar-sort-mode-v1"\)\)\.data,` +
    String.raw`\k<flat>=${IDENT}\.${IDENT}\(\{projectSortMode:\k<schema>\.optional\(\)\}\)\.safeParse\(\k<owner>\.storage\.readValue\("flat-project-sidebar-preferences-v1"\)\)\.data,` +
    String.raw`\k<account>=\k<owner>\.accountId\(\),` +
    String.raw`\k<section>=\k<owner>\.hasDesktopRuntime&&null!=\k<account>\?(?<sections>${IDENT})\(\k<owner>\)\.state\?\.sections\.find\(` +
    String.raw`\(\{itemKeys:(?<keys>${IDENT})\}\)=>\k<keys>\.includes\(` + "`codex:thread:local:\\$\\{\\k<thread>\\}`" + String.raw`\)\):void 0,` +
    String.raw`\{prependToManualProject:\(\k<sort>\?\?\k<flat>\?\.projectSortMode\)==="manual",` +
    String.raw`customSection:null==\k<section>\|\|null==\k<account>\?null:\{accountId:\k<account>,sectionId:\k<section>\.id,sourceThreadId:\k<thread>\}\}\},` +
    String.raw`prependProjectThread:`,
  "g",
);

// The saved-section helper must also be a plain storage read.
function readsSavedSectionsOnly(source, name) {
  const helper = new RegExp(
    String.raw`function ${name.replace(/\$/g, "\\$&")}\((?<owner>${IDENT})\)\{let (?<accounts>${IDENT})=${IDENT}\.safeParse\(\k<owner>\.storage\.readValue\(${IDENT}\)\?\?\{\}\)\.data,` +
      String.raw`(?<state>${IDENT})=${IDENT}\.safeParse\(\k<accounts>\?\.\[\k<owner>\.accountId\(\)\?\?""\]\)\.data;` +
      String.raw`return\{accounts:\k<accounts>,state:\k<state>\}\}`,
    "g",
  );
  return [...source.matchAll(helper)].length === 1;
}

function matchesForkPlacementContract(sources) {
  if (sources.some((source) => RETIRED_GATE.test(source))) return false;
  const owners = sources.filter((source) => source.match(CANDIDATE) !== null);
  if (owners.length !== 1 || owners[0].match(CANDIDATE).length !== 1) return false;
  const matches = [...owners[0].matchAll(PLACEMENT)];
  return matches.length === 1 && readsSavedSectionsOnly(owners[0], matches[0].groups.sections);
}

function verifyExtractedApp(extractedDir) {
  // The placement owner ships in the app-server host bundle, beside the
  // bootstrap chunks, so check every script in the main-process build.
  const buildDir = findMainProcessChunks(extractedDir)?.buildDir;
  const sources = buildDir == null ? [] : fs.readdirSync(buildDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => fs.readFileSync(path.join(buildDir, name), "utf8"));
  if (!matchesForkPlacementContract(sources)) {
    recordStrategy("fork-sidebar-fallback", "none");
    console.warn("WARN: Expected one fork placement reader without a sidebar rollout gate");
    return { matched: false, changed: false };
  }
  recordStrategy("fork-sidebar-fallback", "already-applied");
  return { matched: true, changed: false };
}

const descriptors = [{
  id: "sidebar-settings",
  phase: "extracted-app:pre-webview",
  // A descriptor that does not author an order is placed by the feature
  // loader at 20_000 + featureIndex * 100 + index * 10, so its slot moved with
  // the enabled set and could land on a slot another descriptor authored.
  // This is the slot the loader gave it when it was enabled second. It only
  // reads the main-process build.
  order: 20_100,
  ciPolicy: "optional",
  apply: verifyExtractedApp,
  status: (result) => result?.matched ? "already-applied" : "skipped-optional",
}];

module.exports = { matchesForkPlacementContract, descriptors };
