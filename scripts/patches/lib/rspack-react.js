"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { listWebviewScriptAssets } = require("./assets.js");
const { escapeRegExp } = require("./minified-js.js");
const { rspackModules } = require("./rspack-modules.js");

// The webview bundles import React through the rspack require, so the module
// id has to be read out of the bundle instead of being hard-coded. A module
// only counts as React when it is imported under an alias that the same
// bundle actually calls with useEffect, useState and useRef.
function collectReactImportsFromSource(source, found) {
  if (!source.includes(".useEffect") || !source.includes(".useState")) return;
  if (!source.includes("__webpack_modules__={")) return;
  for (const mod of rspackModules(source)) {
    if (!mod.body.includes(".useEffect") || !mod.body.includes(".useState")) continue;
    const reqParam = mod.params[2];
    if (!reqParam) continue;
    const importPattern = new RegExp(
      `\\b([A-Za-z_$][\\w$]*)=${escapeRegExp(reqParam)}\\("([^"]+)"\\)`,
      "g",
    );
    for (const match of mod.body.matchAll(importPattern)) {
      const alias = match[1];
      if (mod.body.includes(`${alias}.useEffect`) && mod.body.includes(`${alias}.useState`) &&
          (mod.body.includes(`${alias}.useRef`) || source.includes(`${alias}.useRef`))) {
        found.add(match[2]);
      }
    }
  }
}

// Small bundles are checked first: the app ships thousands of async chunks and
// only a few of them import React, so the cheapest candidate that resolves
// uniquely wins.
function findReactWebviewModuleId(extractedDir, priorityAssets = []) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const allAssets = listWebviewScriptAssets(extractedDir);
  const prioritySet = new Set(priorityAssets);
  const found = new Set();
  for (const name of priorityAssets) {
    if (!allAssets.includes(name)) continue;
    collectReactImportsFromSource(fs.readFileSync(path.join(assetsDir, name), "utf8"), found);
    if (found.size === 1) return [...found][0];
  }
  const restSmallFirst = allAssets
    .filter((name) => !prioritySet.has(name))
    .sort((a, b) => fs.statSync(path.join(assetsDir, a)).size - fs.statSync(path.join(assetsDir, b)).size);
  for (const name of restSmallFirst) {
    collectReactImportsFromSource(fs.readFileSync(path.join(assetsDir, name), "utf8"), found);
    if (found.size === 1) return [...found][0];
  }
  return null;
}

module.exports = { collectReactImportsFromSource, findReactWebviewModuleId };
