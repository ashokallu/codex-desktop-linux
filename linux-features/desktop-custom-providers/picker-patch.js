"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const IDENT = "[A-Za-z_$][\\w$]*";
const MARKER = "codexLinuxConfiguredDefaultV1";
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function pickerState(source) {
  // Bind the current composer, its effective configuration, model list and
  // selection callback as one contract. An ambiguous upstream change fails the
  // enabled feature rather than patching an unrelated picker.
  const contexts = [...source.matchAll(new RegExp(
    `hostId:(?<host>${IDENT}),cwd:${IDENT}\\.cwd,config:(?<config>${IDENT}),models:(?<models>${IDENT}),` +
    `currentModel:\\{model:${IDENT},reasoningEffort:${IDENT}\\},conversationId:(?<conversation>${IDENT}),` +
    `selectModel:(?<select>${IDENT}),setDefaultModel:${IDENT}`, "g"))];
  if (contexts.length !== 1 || !source.includes("onSelectDefault:")) return null;
  const c = contexts[0].groups;
  const handlerBinding = `(?<binding>onSelectDefault:|(?<handler>${IDENT})=)`;
  const ownsDefaultHandler = ({ groups }) =>
    groups.handler == null || source.includes(`onSelectDefault:${groups.handler}`);
  if (source.includes(MARKER)) {
    const wrapped = [...source.matchAll(new RegExp(
      `(?<selected>${IDENT})=/\\*${MARKER}\\*/\\(\\(\\)=>\\{if\\("local"!==${escape(c.host)}\\|\\|` +
      `null==${escape(c.config)}\\?\\.model\\)return ${escape(c.models)}\\?\\.find\\(${IDENT}\\);`, "g"))];
    const select = [...source.matchAll(new RegExp(
      `(?<![\\w$])${escape(c.select)}=function\\(${IDENT},${IDENT},(?<options>${IDENT})\\)\\{/\\*${MARKER}\\*/` +
      `if\\("local"===${escape(c.host)}&&null==${escape(c.conversation)}\\)` +
      `\\k<options>=\\{persistAsDefault:!1,\\.\\.\\.\\k<options>\\};`, "g"))];
    if (source.split(MARKER).length !== 3 || wrapped.length !== 1 || select.length !== 1) return null;
    const selected = wrapped[0].groups.selected;
    const handler = [...source.matchAll(new RegExp(
      `${handlerBinding}0===${IDENT}\\.length&&!${escape(selected)}\\?\\.__codexConfiguredDefault\\?void 0:` +
      `\\(\\)=>\\{if\\(${escape(selected)}\\?\\.__codexUnavailable\\)return;let ${IDENT}=` +
      `${escape(selected)}\\?\\.__codexConfiguredDefault\\?\\{model:${escape(selected)}\\.model,` +
      `reasoningEffort:${escape(selected)}\\.defaultReasoningEffort\\}:`, "g"))];
    const defaultTail = source.slice(wrapped[0].index, source.indexOf("})(),", wrapped[0].index) + 5);
    return handler.length === 1 && ownsDefaultHandler(handler[0]) &&
      defaultTail.includes(`${c.config}.model_reasoning_effort??__cdpModel.defaultReasoningEffort`) &&
      defaultTail.includes("supportedReasoningEfforts?.some(") && defaultTail.includes("__codexUnavailable:!0") &&
      defaultTail.includes("defaultReasoningEffort:__cdpEffort,__codexConfiguredDefault:!0")
      ? { kind: "patched" } : null;
  }
  const defaults = [...source.matchAll(new RegExp(
    `(?<selected>${IDENT})=${escape(c.models)}\\?\\.find\\((?<predicate>${IDENT})\\),` +
    `(?<powers>${IDENT})=\\(0,(?<module>${IDENT})\\.Qv\\)\\(`, "g"))];
  const selections = [...source.matchAll(new RegExp(
    `(?<![\\w$])${escape(c.select)}=function\\((?<model>${IDENT}),(?<effort>${IDENT}),(?<options>${IDENT})\\)` +
    `\\{if\\("auto"===\\k<model>`, "g"))];
  if (defaults.length !== 1 || selections.length !== 1) return null;
  const d = defaults[0].groups;
  const handlerHead = `${handlerBinding}0===${escape(d.powers)}\\.length\\?void 0:\\(\\)=>\\{let (?<choice>${IDENT})=`;
  const defaultChoice =
    `\\(0,${escape(d.module)}\\.Pd\\)\\(${escape(d.powers)},null==${escape(d.selected)}\\?void 0:` +
    "`\\$\\{" + escape(d.selected) + "\\.model\\}:\\$\\{" + escape(d.selected) + "\\.defaultReasoningEffort\\}`\\)";
  const handler = [...source.matchAll(new RegExp(handlerHead + defaultChoice + ";", "g"))];
  if (handler.length === 0) {
    const helpers = [...source.matchAll(new RegExp(
      `(?<helper>${IDENT})=function\\(\\)\\{return${defaultChoice}\\}`, "g"))];
    if (helpers.length !== 1) return null;
    handler.push(...source.matchAll(new RegExp(handlerHead + escape(helpers[0].groups.helper) + "\\(\\);", "g")));
  }
  if (handler.length !== 1 || !ownsDefaultHandler(handler[0])) return null;
  return { kind: "current", context: c, defaults: defaults[0], select: selections[0], handler: handler[0] };
}

function applyPickerPatch(source) {
  const state = pickerState(source);
  recordStrategy("desktop-provider-picker-default", state?.kind === "current" ? "upstream" : state?.kind === "patched" ? "already-applied" : "none");
  if (!state || state.kind !== "current") return source;
  const c = state.context, d = state.defaults.groups, h = state.handler.groups, s = state.select.groups;
  const configured = `${d.selected}=/*${MARKER}*/(()=>{if("local"!==${c.host}||null==${c.config}?.model)return ${c.models}?.find(${d.predicate});` +
    `let __cdpModel=${c.models}?.find(e=>e.model===${c.config}.model);` +
    `if(null==__cdpModel)return{__codexConfiguredDefault:!0,__codexUnavailable:!0};` +
    `let __cdpEffort=${c.config}.model_reasoning_effort??__cdpModel.defaultReasoningEffort;` +
    `if(!__cdpModel.supportedReasoningEfforts?.some(e=>e.reasoningEffort===__cdpEffort))` +
    `return{...__cdpModel,__codexConfiguredDefault:!0,__codexUnavailable:!0};` +
    `return{...__cdpModel,defaultReasoningEffort:__cdpEffort,__codexConfiguredDefault:!0}})(),${d.powers}=(0,${d.module}.Qv)(`;
  const originalChoice = state.handler[0].slice(state.handler[0].indexOf("let "));
  const nativeExpression = originalChoice.slice(originalChoice.indexOf("=") + 1, -1);
  const handler = `${h.binding}0===${d.powers}.length&&!${d.selected}?.__codexConfiguredDefault?void 0:()=>{` +
    `if(${d.selected}?.__codexUnavailable)return;let ${h.choice}=${d.selected}?.__codexConfiguredDefault?` +
    `{model:${d.selected}.model,reasoningEffort:${d.selected}.defaultReasoningEffort}:${nativeExpression};`;
  const select = state.select[0].replace("{if(", `{/*${MARKER}*/if("local"===${c.host}&&null==${c.conversation})` +
    `${s.options}={persistAsDefault:!1,...${s.options}};if(`);
  return source.replace(state.defaults[0], () => configured).replace(state.handler[0], () => handler).replace(state.select[0], () => select);
}

module.exports = { applyPickerPatch, pickerState };
