"use strict";

const READ_ALOUD_PLUGIN_NAME = "read-aloud";

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readAloudGateMatches(source, pluginGateArray) {
  const nameExpression = pluginNameExpressionRegex(source, READ_ALOUD_PLUGIN_NAME);
  return [...pluginGateArray.text.matchAll(new RegExp(String.raw`\bname:${nameExpression}(?=[,}])`, "g"))];
}

function pluginNameExpressionRegex(source, pluginName) {
  const escapedPluginName = escapeRegExp(pluginName);
  const boundName = sourceBoundName(source, pluginName);
  return boundName == null
    ? String.raw`(?:\`${escapedPluginName}\`|"${escapedPluginName}"|'${escapedPluginName}')`
    : String.raw`(?:${escapeRegExp(boundName)}|\`${escapedPluginName}\`|"${escapedPluginName}"|'${escapedPluginName}')`;
}

function sourceBoundName(source, pluginName) {
  return source.match(
    new RegExp(String.raw`([A-Za-z_$][\w$]*)=(?:\`${escapeRegExp(pluginName)}\`|"${escapeRegExp(pluginName)}"|'${escapeRegExp(pluginName)}')`),
  )?.[1] ?? null;
}

function buildReadAloudDescriptor() {
  return `{installWhenMissing:!0,name:\`${READ_ALOUD_PLUGIN_NAME}\`,isAvailable:({platform:e})=>e===\`linux\`}`;
}

function findMatchingBracket(source, openIndex) {
  let depth = 0;
  let quote = null;
  let escaped = false;

  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (quote != null) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === "'" || char === "\"" || char === "`") {
      quote = char;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
}

function findBundledPluginGateArray(source) {
  const patchedHead = escapeRegExp(buildReadAloudDescriptor());
  const markerPattern = new RegExp(
    String.raw`\[(?:${patchedHead},)?\{\.\.\.([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.[A-Za-z_$][\w$]*,`,
    "g",
  );
  const candidates = [];
  for (const marker of source.matchAll(markerPattern)) {
    const openIndex = marker.index;
    const closeIndex = findMatchingBracket(source, openIndex);
    if (closeIndex !== -1) {
      const text = source.slice(openIndex + 1, closeIndex);
      const descriptorNamespace = marker[1];
      if (
        text.includes(`...${descriptorNamespace}.latex,isAvailable:()=>!0`) &&
        text.includes(`...${descriptorNamespace}.visualize`) &&
        text.includes(`{...${descriptorNamespace}.computerUse,autoInstallOptOutKey:`) &&
        text.includes(`${descriptorNamespace}.computerUse.name`)
      ) {
        candidates.push({ start: openIndex + 1, text, descriptorNamespace });
      }
    }
  }

  if (candidates.length > 1) {
    throw new Error("Required Linux Read Aloud plugin gate patch failed: ambiguous bundled plugin descriptor arrays");
  }
  return candidates[0] ?? null;
}

function findAlwaysOnBundledDescriptor(pluginGateArray) {
  const pattern = new RegExp(
    String.raw`\{\.\.\.${escapeRegExp(pluginGateArray.descriptorNamespace)}\.latex,isAvailable:\(\)=>!0\}`,
    "g",
  );
  const matches = [...pluginGateArray.text.matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error("Required Linux Read Aloud plugin gate patch failed: expected one bundled plugin descriptor insertion point");
  }
  return matches[0];
}

function applyLinuxReadAloudPluginGatePatch(currentSource) {
  const pluginGateArray = findBundledPluginGateArray(currentSource);
  if (pluginGateArray == null) {
    if (/\{\.\.\.[\w$.]+\.computerUse,autoInstallOptOutKey:/.test(currentSource)) {
      throw new Error("Required Linux Read Aloud plugin gate patch failed: could not find bundled plugin descriptor array");
    }
    return currentSource;
  }

  const descriptor = buildReadAloudDescriptor();
  const existing = readAloudGateMatches(currentSource, pluginGateArray);
  if (existing.length > 0) {
    if (existing.length !== 1 || !pluginGateArray.text.includes(descriptor)) {
      throw new Error("Required Linux Read Aloud plugin gate patch failed: unexpected existing Read Aloud descriptor");
    }
    return currentSource;
  }

  const match = findAlwaysOnBundledDescriptor(pluginGateArray);
  const insertionIndex = pluginGateArray.start + match.index;
  return `${currentSource.slice(0, insertionIndex)}${descriptor},${currentSource.slice(insertionIndex)}`;
}

const descriptors = [
  {
    id: "linux-read-aloud-plugin-gate",
    phase: "main-bundle",
    order: 155,
    ciPolicy: "required-upstream",
    apply: applyLinuxReadAloudPluginGatePatch,
  },
];

module.exports = {
  READ_ALOUD_PLUGIN_NAME,
  applyLinuxReadAloudPluginGatePatch,
  descriptors,
};
