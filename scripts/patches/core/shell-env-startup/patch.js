"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { recordStrategy } = require("../../strategy-telemetry.js");
const { findMainProcessChunks } = require("../../lib/assets.js");
const { applyShellEnvironmentStartup, matchesShellEnvironment } = require("./shell-env.js");

function patchRequiredShellEnvironment(extractedDir) {
  try {
    const mainProcess = findMainProcessChunks(extractedDir);
    if (!mainProcess) throw new Error("Official main-process chunks are missing");
    const { buildDir, chunks } = mainProcess;
    const candidates = chunks
      .map((name) => {
        const file = path.join(buildDir, name);
        return { file, source: fs.readFileSync(file, "utf8") };
      })
      .filter(({ source }) => matchesShellEnvironment(source));
    if (candidates.length !== 1) {
      throw new Error("Expected exactly one official shell environment module");
    }
    const [{ file, source }] = candidates;
    const patched = applyShellEnvironmentStartup(source);
    if (patched !== source) fs.writeFileSync(file, patched, "utf8");
    return { changed: patched !== source };
  } catch (error) {
    recordStrategy("shell-env-startup", "none");
    throw error;
  }
}

const descriptors = [{
  id: "shell-env-startup",
  phase: "extracted-app:pre-webview",
  ciPolicy: "required-upstream",
  apply: patchRequiredShellEnvironment,
}];

module.exports = { descriptors, patchRequiredShellEnvironment };
