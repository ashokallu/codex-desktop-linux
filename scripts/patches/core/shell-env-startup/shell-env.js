"use strict";

const { recordStrategy } = require("../../strategy-telemetry.js");
const { braceDepthAt, findMatchingBrace } = require("../../lib/minified-js.js");

const MARKER = "/* codex-linux-shell-env-startup */";
// A microtask still runs during early browser initialization. Yield one loop
// turn before uv_spawn installs SIGCHLD, which browser startup otherwise resets.
const DEFER = `${MARKER}if(process.platform===\`linux\`)await new Promise(setImmediate);`;
const IDENT = "[A-Za-z_$][\\w$]*";
// The bundler hoists temporaries from inlined helpers ahead of the start
// timestamp, so allow bare declarations only: nothing may execute before it.
const DECLARED = `(?:var ${IDENT}(?:,${IDENT})*;)?let (?:${IDENT},)*`;
const START = new RegExp(
  `async function\\(${IDENT},${IDENT}\\)\\{(?=${DECLARED}${IDENT}=Date\\.now\\(\\);${IDENT}\\.app\\.isPackaged)`,
  "g",
);
const FAILURE_ANCHOR = /(["'`])Failed to load shell env\1/;
const LOAD_RESULT_ANCHOR = /resultSource:(["'`])load\1/;
const LOAD_RECORD = /[\w$]=\{[^{}]*?resultSource:(["'`])load\1/;
const ABORT = new RegExp(`(?<![\\w$.])(${IDENT})=new AbortController(?![\\w$])`);

// Chunk-wide evidence only nominates a module. The function receiving the yield
// must itself log the failure, build the load result, and spawn the shell with
// its own abort signal; evidence in neighbors or nested blocks does not count.
function ownsShellLoad(source, open) {
  const close = findMatchingBrace(source, open);
  if (close === -1) return false;
  const body = source.slice(open, close + 1);
  // Depth 1 is the function's own body; strings and comments report -1.
  const depth = (offset) => braceDepthAt(source, open, open + offset);
  const all = (regex) => [...body.matchAll(new RegExp(regex, "g"))];
  const logsFailure = all(FAILURE_ANCHOR).some((match) => depth(match.index) === 1);
  const buildsResult = all(LOAD_RECORD).some((match) =>
    depth(match.index + match[0].indexOf("{")) === 1 &&
    depth(match.index + match[0].lastIndexOf("resultSource:")) === 2);
  const spawnsShell = all(ABORT).some((abort) => {
    if (depth(abort.index) !== 1) return false;
    const signal = abort[1].replaceAll("$", "\\$");
    const spawn = new RegExp(`\\{interactive:!0,extraEnv:\\{[^{}]*\\},signal:${signal}\\.signal\\}`);
    return all(spawn).some((match) => depth(match.index) === 1);
  });
  return logsFailure && buildsResult && spawnsShell;
}

function matchesShellEnvironment(source) {
  return FAILURE_ANCHOR.test(source) &&
    LOAD_RESULT_ANCHOR.test(source) &&
    source.includes("new AbortController");
}

function applyShellEnvironmentStartup(source) {
  try {
    return applyShellEnvironmentStartupSource(source);
  } catch (error) {
    // Every drift path in this patch aborts loudly; report it as drift so the
    // report distinguishes a broken contract from a proven no-op.
    recordStrategy("shell-env-startup", "none");
    throw error;
  }
}

function applyShellEnvironmentStartupSource(source) {
  if (!matchesShellEnvironment(source)) {
    throw new Error("Official shell environment loader contract changed");
  }
  const markerCount = source.split(MARKER).length - 1;
  const original = markerCount === 1 ? source.replace(DEFER, "") : source;
  const matches = [...original.matchAll(START)];
  if (matches.length !== 1 || markerCount > 1 ||
      (markerCount === 1 && original.includes(MARKER))) {
    throw new Error("Expected exactly one intact shell environment startup function");
  }
  const index = matches[0].index + matches[0][0].length;
  if (!ownsShellLoad(original, index - 1)) {
    throw new Error("Shell environment startup function does not own the shell load");
  }
  const patched = original.slice(0, index) + DEFER + original.slice(index);
  if (markerCount === 1 && patched !== source) {
    throw new Error("Shell environment startup patch is in the wrong location");
  }
  if (patched === source) {
    // The startup deferral is already in place at its own anchor.
    recordStrategy("shell-env-startup", "already-applied");
    return patched;
  }
  recordStrategy("shell-env-startup", "upstream");
  return patched;
}

module.exports = {
  DEFER,
  applyShellEnvironmentStartup,
  matchesShellEnvironment,
};
