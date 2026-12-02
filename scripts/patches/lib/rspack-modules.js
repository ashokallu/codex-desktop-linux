"use strict";

const { findMatchingBrace } = require("./minified-js.js");
const { javascriptSourceParses } = require("./javascript-syntax.js");

function validateChunkSyntax(source, name) {
  if (!javascriptSourceParses(source)) throw new Error(`Rspack webview chunk syntax failed: ${name}`);
}

// Rspack stores module factories in an ESM chunk. Keep offsets so callers can
// edit one factory without disturbing its neighbours.
function rspackModules(source) {
  const marker = "__webpack_modules__={", start = source.indexOf(marker);
  if (start < 0) return [];
  const header = /^,?("[^"]+"|[A-Za-z_$][\w$]*|\d+)(:\(function|:function)?\(((?:[A-Za-z_$][\w$]*(?:,[A-Za-z_$][\w$]*){0,2})?)\)\{/;
  const result = [];
  let index = start + marker.length;
  while (index < source.length) {
    if (source[index] === "}" || source.startsWith(",}", index)) return result;
    const match = header.exec(source.slice(index, index + 200));
    if (!match) return [];
    const open = index + match[0].length - 1, close = findMatchingBrace(source, open);
    if (close < 0) return [];
    const parenthesized = match[2] === ":(function";
    if (parenthesized && source[close + 1] !== ")") return [];
    result.push({ id: match[1].startsWith('"') ? JSON.parse(match[1]) : match[1],
      params: match[3].split(","), start: open, end: close + 1, body: source.slice(open, close + 1) });
    index = close + (parenthesized ? 2 : 1);
  }
  return [];
}

module.exports = { rspackModules, validateChunkSyntax };
