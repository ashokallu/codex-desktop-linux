"use strict";
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");


const ACP_PLUGIN_NAME = "acp-client";
const ACP_DESCRIPTOR = `{installWhenMissing:!0,name:\`acp-client\`,isAvailable:({platform:e})=>e===\`linux\`}`;

function matchingBracket(source, open) {
  let depth = 0;
  let quote = null;
  let escape = false;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (quote != null) {
      if (escape) escape = false;
      else if (character === "\\") escape = true;
      else if (character === quote) quote = null;
    } else if (character === "'" || character === '"' || character === "`") {
      quote = character;
    } else if (character === "[") {
      depth += 1;
    } else if (character === "]") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function bundledPluginArray(source) {
  const pattern = /\.\.\.([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.computerUse\b/g;
  const candidates = [];
  const seen = new Set();
  for (const match of source.matchAll(pattern)) {
    let open = source.lastIndexOf("[", match.index);
    let close = -1;
    // Earlier plugin registrations may contain their own, already-closed arrays.
    while (open >= 0) {
      close = matchingBracket(source, open);
      if (close < 0 || match.index < close) break;
      open = open > 0 ? source.lastIndexOf("[", open - 1) : -1;
    }
    if (open < 0 || close < 0 || match.index >= close) continue;
    const text = source.slice(open + 1, close);
    const namespace = match[1];
    if (text.includes(`...${namespace}.latex,isAvailable:()=>!0`) &&
        text.includes(`...${namespace}.visualize`) &&
        text.includes(`${namespace}.computerUse.name`) &&
        text.includes("autoInstallOptOutKey:")) {
      const key = `${open}:${close}:${namespace}`;
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push({ start: open + 1, text, namespace });
      }
    }
  }
  if (candidates.length !== 1) {
    throw new Error(`Required ACP plugin gate patch failed: expected one bundled plugin array, found ${candidates.length}`);
  }
  return candidates[0];
}

function applyAcpPluginGatePatch(source) {
  const array = bundledPluginArray(source);
  const existing = array.text.match(/name:(?:`acp-client`|"acp-client"|'acp-client')/g) ?? [];
  if (existing.length > 0) {
    if (existing.length === 1 && array.text.includes(ACP_DESCRIPTOR)) {
      recordStrategy("linux-acp-client-plugin-gate", "already-applied");
      return source;
    }
    recordStrategy("linux-acp-client-plugin-gate", "none");
    throw new Error("Required ACP plugin gate patch failed: ambiguous ACP registration");
  }
  const insertion = `...${array.namespace}.latex,isAvailable:()=>!0`;
  const offset = array.text.indexOf(`{${insertion}}`);
  if (offset < 0 || array.text.indexOf(`{${insertion}}`, offset + 1) >= 0) {
    recordStrategy("linux-acp-client-plugin-gate", "none");
    throw new Error("Required ACP plugin gate patch failed: insertion anchor not unique");
  }
  const at = array.start + offset;
  recordStrategy("linux-acp-client-plugin-gate", "upstream");
  return `${source.slice(0, at)}${ACP_DESCRIPTOR},${source.slice(at)}`;
}

const descriptors = [{
  id: "linux-acp-client-plugin-gate",
  phase: "main-bundle",
  order: 157,
  ciPolicy: "required-upstream",
  apply: applyAcpPluginGatePatch,
}];

module.exports = { ACP_PLUGIN_NAME, applyAcpPluginGatePatch, descriptors };
