"use strict";

const { findMatchingBrace } = require("./minified-js.js");

const ID = "[A-Za-z_$][\\w$]*";
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Resolve the terminal definition and name only from the actual export object.
// A handler inside that object may contain nested properties with the same value.
function findRspackTerminalExports(module) {
  const [, exportsParam, requireParam] = module.params;
  if (!exportsParam || !requireParam) return null;
  const names = [...module.body.matchAll(/let ([A-Za-z_$][\w$]*)="read_thread_terminal"/g)];
  if (names.length !== 1) return null;
  const name = names[0][1];
  const exportCalls = [...module.body.matchAll(new RegExp(
    `(?<![\\w$.])${escape(requireParam)}\\.d\\(${escape(exportsParam)},\\{\\},\\{`, "g",
  ))];
  if (exportCalls.length !== 1) return null;
  const open = exportCalls[0].index + exportCalls[0][0].length - 1;
  const close = findMatchingBrace(module.body, open);
  if (close < 0) return null;
  const object = module.body.slice(open, close + 1);
  const topLevel = (index) => index > 0 &&
    findMatchingBrace(`${object.slice(0, index)}}`, 0) === index;
  const schemas = [...object.matchAll(new RegExp(
    `(${ID}):\\{name:${escape(name)},description:"Read the current app terminal output`, "g",
  ))].filter((match) => topLevel(match.index));
  const exportedNames = [...object.matchAll(new RegExp(
    `(?:\\{|,)(${ID}):${escape(name)}(?=[,}])`, "g",
  ))].filter((match) => match[1] !== "name" && topLevel(match.index + 1));
  if (schemas.length !== 1 || exportedNames.length !== 1) return null;
  return { schemaExport: schemas[0][1], nameExport: exportedNames[0][1] };
}

module.exports = { findRspackTerminalExports };
