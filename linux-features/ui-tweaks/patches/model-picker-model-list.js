"use strict";

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");

const MODEL_PICKER_STATE_ASSET_PATTERN = /^app-(?:initial|primary)-[^.]+\.js$/;
const MODEL_PICKER_INLINE_ASSET_PATTERN = MODEL_PICKER_STATE_ASSET_PATTERN;
const MODEL_PICKER_EFFORT_ASSET_PATTERN = MODEL_PICKER_STATE_ASSET_PATTERN;
const SIMPLE_MENU_VIEW_PATTERN =
  /([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(`composer-model-picker-menu-view-v1`,`simple`\)/;
const ADVANCED_MENU_VIEW_PATTERN =
  /([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(`composer-model-picker-menu-view-v2`,`advanced`\)/;
const CHAT_MODEL_PICKER_MARKER = "`chatgpt-model-picker`";
const INLINE_MODEL_LIST_RUNTIME_MARKER = "codex-linux-inline-model-list";
const DYNAMIC_POWER_EFFORTS_RUNTIME_MARKER =
  "codex-linux-dynamic-supported-reasoning-efforts";
const JS_IDENT = "[A-Za-z_$][\\w$]*";

function warn(message) {
  console.warn(`WARN: ${message} - skipping ui-tweaks model picker patch`);
}

function modelPickerConfig(context) {
  const defaults = context?.feature?.manifest?.tweaks?.modelPicker?.showModelsByDefault;
  const settings = context?.feature?.settings?.tweaks?.modelPicker?.showModelsByDefault;
  return {
    ...(defaults != null && typeof defaults === "object" && !Array.isArray(defaults) ? defaults : {}),
    ...(settings != null && typeof settings === "object" && !Array.isArray(settings) ? settings : {}),
  };
}

function enabled(context) {
  return modelPickerConfig(context).enabled !== false;
}

function escapedPattern(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function chatMenuViewContract(source) {
  const markerIndex = source.indexOf(CHAT_MODEL_PICKER_MARKER);
  if (markerIndex < 0 || source.indexOf(CHAT_MODEL_PICKER_MARKER, markerIndex + 1) >= 0) {
    return null;
  }

  const functionStart = source.lastIndexOf("function ", markerIndex);
  const functionEnd = source.indexOf("function ", markerIndex + CHAT_MODEL_PICKER_MARKER.length);
  if (functionStart < 0 || functionEnd < 0) {
    return null;
  }

  const section = source.slice(functionStart, functionEnd);
  const pattern = new RegExp(
    "(\\[" +
      JS_IDENT +
      "," +
      JS_IDENT +
      "\\]=\\(0,(" +
      JS_IDENT +
      ")\\.useState\\)\\(``\\),\\[" +
      JS_IDENT +
      "," +
      JS_IDENT +
      "\\]=\\(0,\\2\\.useState\\)\\()`(simple|advanced)`(\\))",
    "g",
  );
  const matches = [...section.matchAll(pattern)];
  const latestPattern = new RegExp(
    `(\\[${JS_IDENT},${JS_IDENT}\\]=\\(0,${JS_IDENT}\\.useState\\)\\()` +
      "`(simple|advanced)`(\\))",
    "g",
  );
  const latestMatches = [...section.matchAll(latestPattern)];
  const match = matches.length === 1 ? matches[0] : latestMatches.length === 1
    ? latestMatches[0] : null;
  if (match == null) return null;
  const viewIndex = matches.length === 1 ? 3 : 2;
  const suffixIndex = matches.length === 1 ? 4 : 3;
  return {
    end: functionStart + match.index + match[0].length,
    replacement: `${match[1]}\`advanced\`${match[suffixIndex]}`,
    start: functionStart + match.index,
    view: match[viewIndex],
  };
}

function advancedViewContract(source) {
  const simplePersistedCount = (source.match(new RegExp(SIMPLE_MENU_VIEW_PATTERN.source, "g")) ?? [])
    .length;
  const advancedPersistedCount = (
    source.match(new RegExp(ADVANCED_MENU_VIEW_PATTERN.source, "g")) ?? []
  ).length;
  const chat = chatMenuViewContract(source);
  const persistedCount = simplePersistedCount + advancedPersistedCount;
  if (chat == null || persistedCount > 1) {
    return "drifted";
  }
  if ((persistedCount === 0 || simplePersistedCount === 1) && chat.view === "simple") {
    return "current";
  }
  if ((persistedCount === 0 || advancedPersistedCount === 1) && chat.view === "advanced") {
    return "applied";
  }
  return "mixed";
}

function applyDefaultAdvancedViewPatch(source, context = {}) {
  try {
    if (typeof source !== "string") {
      warn("Asset source is not a string");
      recordStrategy("model-picker-default-advanced-view", "none");
      return source;
    }
    if (!enabled(context)) {
      return source;
    }
    const contract = advancedViewContract(source);
    if (contract === "applied") {
      recordStrategy("model-picker-default-advanced-view", "already-applied");
      return source;
    }
    if (contract !== "current") {
      if (context.warnOnMissingMarkers === true) {
        warn("Could not find the persisted model picker view marker and Chat state atomically");
      }
      recordStrategy("model-picker-default-advanced-view", "none");
      return source;
    }

    const persistedPatched = source.includes("composer-model-picker-menu-view-v1")
      ? source.replace(
        SIMPLE_MENU_VIEW_PATTERN,
        '$1=$2(`composer-model-picker-menu-view-v2`,`advanced`)',
      )
      : source;
    const chat = chatMenuViewContract(persistedPatched);
    if (chat == null || chat.view !== "simple") {
      if (context.warnOnMissingMarkers === true) {
        warn("Could not find the persisted model picker view marker and Chat state atomically");
      }
      recordStrategy("model-picker-default-advanced-view", "none");
      return source;
    }
    recordStrategy("model-picker-default-advanced-view", "upstream");
    return persistedPatched.slice(0, chat.start) + chat.replacement + persistedPatched.slice(chat.end);
  } catch (error) {
    warn(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    recordStrategy("model-picker-default-advanced-view", "none");
    return source;
  }
}

function inlineModelListContract(source) {
  const modelSubmenuPattern = new RegExp(
    `([,;])(${JS_IDENT});(${JS_IDENT})\\[(\\d+)\\]!==(${JS_IDENT})\\.model\\|\\|` +
      `\\3\\[(\\d+)\\]!==(${JS_IDENT})\\?\\(\\2=\\7\\|\\|\\5\\.model==null\\?null:` +
      `\\(0,(${JS_IDENT})\\.jsx\\)\\((${JS_IDENT}),\\{submenu:\\5\\.model\\}\\),` +
      `\\3\\[\\4\\]=\\5\\.model,\\3\\[\\6\\]=\\7,\\3\\[(\\d+)\\]=\\2\\)` +
      `:\\2=\\3\\[\\10\\]`,
    "g",
  );
  const submenuMatches = [...source.matchAll(modelSubmenuPattern)];
  if (submenuMatches.length !== 1) {
    return null;
  }

  const match = submenuMatches[0];
  const submenuComponent = match[9];
  const submenuMarker = `function ${submenuComponent}(`;
  const submenuStart = source.indexOf(submenuMarker);
  if (submenuStart < 0 || source.indexOf(submenuMarker, submenuStart + 1) >= 0) {
    return null;
  }
  const submenuEnd = source.indexOf("function ", submenuStart + submenuMarker.length);
  if (submenuEnd < 0) {
    return null;
  }

  const submenuSection = source.slice(submenuStart, submenuEnd);
  const jsxNamespace = match[8];
  const titlePattern = new RegExp(
    `\\(0,${escapedPattern(jsxNamespace)}\\.jsx\\)\\((${JS_IDENT})\\.Title,`,
    "g",
  );
  const optionMapPattern = new RegExp(`\\.options\\.map\\((${JS_IDENT})\\)`, "g");
  const titleMatches = [...submenuSection.matchAll(titlePattern)];
  const optionMapMatches = [...submenuSection.matchAll(optionMapPattern)];
  if (titleMatches.length !== 1 || optionMapMatches.length !== 1) {
    return null;
  }

  const menuNamespace = titleMatches[0][1];
  const optionRenderer = optionMapMatches[0][1];
  const optionRendererPattern = new RegExp(
    `function ${escapedPattern(optionRenderer)}\\((${JS_IDENT})\\)\\{return` +
      `\\(0,${escapedPattern(jsxNamespace)}\\.jsx\\)` +
      `\\(${escapedPattern(menuNamespace)}\\.Item,`,
    "g",
  );
  if ([...source.matchAll(optionRendererPattern)].length !== 1) {
    return null;
  }

  return {
    cache: match[3],
    config: match[5],
    hide: match[7],
    hideIndex: match[6],
    jsxNamespace,
    menuNamespace,
    modelIndex: match[4],
    optionRenderer,
    original: match[0],
    prefix: match[1],
    result: match[2],
    resultIndex: match[10],
  };
}

function hasNativeInlineModelListContract(source) {
  const markerIndex = source.indexOf(CHAT_MODEL_PICKER_MARKER);
  if (markerIndex < 0 || source.indexOf(CHAT_MODEL_PICKER_MARKER, markerIndex + 1) >= 0) {
    return false;
  }
  const nativeList = source.match(
    /function ([A-Za-z_$][\w$]*)\([^)]*\)\{[^]*?modelListConfig:[A-Za-z_$][\w$]*[^]*?\.options\.map\([A-Za-z_$][\w$]*\)[^]*?data-model-picker-view/u,
  );
  return nativeList != null;
}

function applyInlineModelListPatch(source, context = {}) {
  try {
    if (typeof source !== "string") {
      warn("Asset source is not a string");
      recordStrategy("model-picker-inline-model-list", "none");
      return source;
    }
    if (!enabled(context)) {
      return source;
    }
    if (source.includes(INLINE_MODEL_LIST_RUNTIME_MARKER)) {
      recordStrategy("model-picker-inline-model-list", "already-applied");
      return source;
    }
    if (hasNativeInlineModelListContract(source)) {
      // Upstream already renders the model options inline.
      recordStrategy("model-picker-inline-model-list", "upstream-native");
      return source;
    }

    const contract = inlineModelListContract(source);
    if (contract == null) {
      if (context.warnOnMissingMarkers === true) {
        warn("Could not find the current advanced model submenu contract");
      }
      recordStrategy("model-picker-inline-model-list", "none");
      return source;
    }

    const {
      cache,
      config,
      hide,
      hideIndex,
      jsxNamespace,
      menuNamespace,
      modelIndex,
      optionRenderer,
      original,
      prefix,
      result,
      resultIndex,
    } = contract;
    const inlineModelList =
      `(0,${jsxNamespace}.jsxs)(${jsxNamespace}.Fragment,{children:[` +
      `(0,${jsxNamespace}.jsx)(${menuNamespace}.Title,{children:${config}.model.label}),` +
      `(0,${jsxNamespace}.jsx)(\`div\`,{className:` +
      "`vertical-scroll-fade-mask flex max-h-[250px] flex-col overflow-y-auto`" +
      `,children:${config}.model.options.map(${optionRenderer})})]})` +
      `/*${INLINE_MODEL_LIST_RUNTIME_MARKER}*/`;
    const replacement =
      `${prefix}${result};${cache}[${modelIndex}]!==${config}.model||` +
      `${cache}[${hideIndex}]!==${hide}?(${result}=${hide}||${config}.model==null?null:` +
      `${inlineModelList},${cache}[${modelIndex}]=${config}.model,` +
      `${cache}[${hideIndex}]=${hide},${cache}[${resultIndex}]=${result})` +
      `:${result}=${cache}[${resultIndex}]`;
    recordStrategy("model-picker-inline-model-list", "upstream");
    return source.replace(original, replacement);
  } catch (error) {
    warn(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    recordStrategy("model-picker-inline-model-list", "none");
    return source;
  }
}

function findDynamicPowerSelectionsFunction(source) {
  const pattern = new RegExp(
    `function (${JS_IDENT})\\((${JS_IDENT})(?:,[^)]{0,200})?\\)\\{return \\2\\?\\.flatMap\\(\\(\\{` +
      `displayName:${JS_IDENT},model:${JS_IDENT},supportedReasoningEfforts:${JS_IDENT}` +
      `\\}\\)=>`,
  );
  return source.match(pattern)?.[1] ?? null;
}

function applyDynamicSupportedReasoningEffortsPatch(source, context = {}) {
  try {
    if (typeof source !== "string") {
      warn("Asset source is not a string");
      recordStrategy("model-picker-dynamic-supported-reasoning-efforts", "none");
      return source;
    }
    if (!enabled(context)) {
      return source;
    }
    if (source.includes(DYNAMIC_POWER_EFFORTS_RUNTIME_MARKER)) {
      if (!source.includes("codexLinuxPresetHasSol") ||
          !source.includes("codexLinuxPowerCandidates")) {
        if (context.warnOnMissingMarkers === true) warn("Partial Power selection patch found");
        recordStrategy("model-picker-dynamic-supported-reasoning-efforts", "none");
        return source;
      }
      recordStrategy("model-picker-dynamic-supported-reasoning-efforts", "already-applied");
      return source;
    }

    const dynamicPowerSelectionsFunction = findDynamicPowerSelectionsFunction(source);
    if (dynamicPowerSelectionsFunction == null) {
      if (context.warnOnMissingMarkers === true) {
        warn("Could not find the supported reasoning effort mapper");
      }
      recordStrategy("model-picker-dynamic-supported-reasoning-efforts", "none");
      return source;
    }

    // Both configured presets and the compact fallback must use the offered
    // Sol efforts. Presets use the live mapper but only select exact configured
    // efforts; a newly enabled effort such as max is otherwise omitted.
    const resolverPattern = new RegExp(
      `function (${JS_IDENT})\\((${JS_IDENT}),\\{removeXHigh:(${JS_IDENT})=!1,` +
        `sliderModelsConfig:(${JS_IDENT}),stripGptPrefix:(${JS_IDENT})=!0\\}=\\{\\}\\)\\{`,
      "gu",
    );
    const resolvers = [...source.matchAll(resolverPattern)];
    if (resolvers.length !== 1) {
      if (context.warnOnMissingMarkers === true) {
        warn("Could not find the compact Power selection resolver");
      }
      recordStrategy("model-picker-dynamic-supported-reasoning-efforts", "none");
      return source;
    }
    const [, , modelsVar, removeXHighVar, sliderConfigVar, stripGptPrefixVar] = resolvers[0];
    const start = resolvers[0].index;
    const end = source.indexOf("function ", start + resolvers[0][0].length);
    if (end < 0) {
      recordStrategy("model-picker-dynamic-supported-reasoning-efforts", "none");
      return source;
    }
    const section = source.slice(start, end);
    const mapperAnchor = new RegExp(
      `let (${JS_IDENT})=${dynamicPowerSelectionsFunction}\\(${modelsVar},` +
        `\\{stripGptPrefix:${stripGptPrefixVar}\\}\\);for\\(`,
      "gu",
    );
    const mappers = [...section.matchAll(mapperAnchor)];
    const presetPattern = new RegExp(
      `for\\(let (${JS_IDENT}) of ${sliderConfigVar}\\.presets\\)\\{let (${JS_IDENT})=` +
      `([\\s\\S]{50,600}?),(${JS_IDENT})=\\(0,`,
      "gu",
    );
    const presets = [...section.matchAll(presetPattern)];
    if (mappers.length !== 1 || presets.length !== 1 ||
        !presets[0][3].startsWith(`${presets[0][1]}.filter(`) ||
        !presets[0][3].includes(".flatMap(") || !presets[0][3].includes(".find(")) {
      if (context.warnOnMissingMarkers === true) warn("Could not bind the compact Power preset");
      recordStrategy("model-picker-dynamic-supported-reasoning-efforts", "none");
      return source;
    }
    const fallbackPattern = new RegExp(
      `let (${JS_IDENT})=(${JS_IDENT})\\((${JS_IDENT})\\.filter\\(\\(\\{reasoningEffort:` +
        `(${JS_IDENT})\\}\\)=>!(${JS_IDENT})\\|\\|\\4!==\`xhigh\`\\),` +
        `(${JS_IDENT}),(${JS_IDENT})\\);if\\(\\1\\.length>=3\\)return \\1;`,
      "gu",
    );
    const fallbacks = [...section.matchAll(fallbackPattern)];
    if (fallbacks.length !== 1 || fallbacks[0][5] !== removeXHighVar ||
        fallbacks[0][6] !== modelsVar || fallbacks[0][7] !== stripGptPrefixVar) {
      if (context.warnOnMissingMarkers === true) warn("Could not bind the compact Power fallback");
      recordStrategy("model-picker-dynamic-supported-reasoning-efforts", "none");
      return source;
    }
    const [original, selectionsVar, filterFunction, candidateList, effortVar] = fallbacks[0];
    const replacement =
      `let codexLinuxPowerCandidates=[...${candidateList}.filter(({model:codexLinuxModel})=>` +
      `codexLinuxModel!==\`gpt-5.6-sol\`),...${dynamicPowerSelectionsFunction}(` +
      `${modelsVar},{stripGptPrefix:${stripGptPrefixVar}}).filter(({model:codexLinuxModel})=>` +
      `codexLinuxModel===\`gpt-5.6-sol\`)]/*${DYNAMIC_POWER_EFFORTS_RUNTIME_MARKER}*/,` +
      `${selectionsVar}=${filterFunction}(codexLinuxPowerCandidates.filter(` +
      `({reasoningEffort:${effortVar}})=>!${removeXHighVar}||${effortVar}!==\`xhigh\`),` +
      `${modelsVar},${stripGptPrefixVar});if(${selectionsVar}.length>=3)return ${selectionsVar};`;
    const [presetOriginal, presetVar, presetChoicesVar, presetChoices, nextVar] = presets[0];
    const presetReplacement =
      `for(let ${presetVar} of ${sliderConfigVar}.presets){let ${presetChoicesVar}=` +
      `${presetChoices},codexLinuxPresetHasSol=${presetVar}.some(` +
      `({model:codexLinuxPresetModel})=>codexLinuxPresetModel===\`gpt-5.6-sol\`),` +
      `codexLinuxSolExtras=codexLinuxPresetHasSol?${mappers[0][1]}.filter(` +
      `({model:codexLinuxModel,reasoningEffort:codexLinuxEffort,id:codexLinuxId})=>` +
      `codexLinuxModel===\`gpt-5.6-sol\`&&(!${removeXHighVar}||` +
      `codexLinuxEffort!==\`xhigh\`)&&!${presetChoicesVar}.some(` +
      `({id:codexLinuxExistingId})=>codexLinuxExistingId===codexLinuxId)):[],` +
      `codexLinuxSolLast=${presetChoicesVar}.findLastIndex(` +
      `({model:codexLinuxModel})=>codexLinuxModel===\`gpt-5.6-sol\`);` +
      `codexLinuxPresetHasSol&&${presetChoicesVar}.splice(` +
      `codexLinuxSolLast<0?${presetChoicesVar}.length:codexLinuxSolLast+1,0,` +
      `...codexLinuxSolExtras);let ${nextVar}=(0,`;
    const patchedSection = section.replace(presetOriginal, presetReplacement)
      .replace(original, replacement);
    recordStrategy("model-picker-dynamic-supported-reasoning-efforts", "upstream");
    return source.slice(0, start) + patchedSection + source.slice(end);
  } catch (error) {
    warn(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    recordStrategy("model-picker-dynamic-supported-reasoning-efforts", "none");
    return source;
  }
}

function applyModelPickerModelListPatch(source, context = {}) {
  return applyDynamicSupportedReasoningEffortsPatch(
    applyInlineModelListPatch(applyDefaultAdvancedViewPatch(source, context), context),
    context,
  );
}

const descriptors = [
  {
    id: "model-picker-default-advanced-view",
    phase: "webview-asset",
    order: 20_794,
    ciPolicy: "optional",
    enabled,
    pattern: MODEL_PICKER_STATE_ASSET_PATTERN,
    assetMatch: (source) => advancedViewContract(source) !== "drifted",
    missingDescription: "composer model picker state bundle",
    skipDescription: "ui-tweaks model picker default advanced view patch",
    apply: (source, context = {}) =>
      applyDefaultAdvancedViewPatch(source, { ...context, warnOnMissingMarkers: true }),
  },
  {
    id: "model-picker-inline-model-list",
    phase: "webview-asset",
    order: 20_796,
    ciPolicy: "optional",
    enabled,
    pattern: MODEL_PICKER_INLINE_ASSET_PATTERN,
    assetMatch: (source) => inlineModelListContract(source) != null ||
      hasNativeInlineModelListContract(source),
    missingDescription: "composer model picker menu bundle",
    skipDescription: "ui-tweaks model picker inline model list patch",
    apply: (source, context = {}) =>
      applyInlineModelListPatch(source, { ...context, warnOnMissingMarkers: true }),
  },
  {
    id: "model-picker-dynamic-supported-reasoning-efforts",
    phase: "webview-asset",
    order: 20_797,
    ciPolicy: "optional",
    enabled,
    pattern: MODEL_PICKER_EFFORT_ASSET_PATTERN,
    assetMatch: (source) => findDynamicPowerSelectionsFunction(source) != null &&
      (source.includes(DYNAMIC_POWER_EFFORTS_RUNTIME_MARKER) ||
        source.includes("sliderModelsConfig:")),
    missingDescription: "composer model picker menu bundle",
    skipDescription: "ui-tweaks dynamic supported reasoning efforts patch",
    apply: (source, context = {}) =>
      applyDynamicSupportedReasoningEffortsPatch(source, {
        ...context,
        warnOnMissingMarkers: true,
      }),
  },
];

module.exports = {
  ADVANCED_MENU_VIEW_PATTERN,
  DYNAMIC_POWER_EFFORTS_RUNTIME_MARKER,
  INLINE_MODEL_LIST_RUNTIME_MARKER,
  MODEL_PICKER_EFFORT_ASSET_PATTERN,
  MODEL_PICKER_INLINE_ASSET_PATTERN,
  MODEL_PICKER_STATE_ASSET_PATTERN,
  SIMPLE_MENU_VIEW_PATTERN,
  applyDefaultAdvancedViewPatch,
  applyDynamicSupportedReasoningEffortsPatch,
  applyInlineModelListPatch,
  applyModelPickerModelListPatch,
  descriptors,
  findDynamicPowerSelectionsFunction,
};
