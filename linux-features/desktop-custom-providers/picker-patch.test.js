"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { applyPickerPatch, pickerState } = require("./picker-patch.js");
const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { loadLinuxFeaturePatchDescriptors } = require("../../scripts/lib/linux-features.js");
const { applyWebviewAssetPatchDescriptors, normalizePatchDescriptors } = require("../../scripts/patches/engine.js");
const { createPatchReport, enabledFeatureFailuresFromReport } = require("../../scripts/lib/patch-report.js");
const { drainStrategies } = require("../../scripts/patches/strategy-telemetry.js");

// The callback and configuration anchors follow the signed Desktop composer.
// The preset intentionally omits the configured model, as in the reported bug.
const source = `
function picker({host,config,models,powers,conversation=null}) {
  let nt=host,nf=config,nH=models,lB=conversation,nl={cwd:'/fixture'},nX='current',oS='medium',calls=[],modes=[];
  const eN=e=>e.isDefault, oy=[], eM={Qv:()=>powers,Pd:(values,id)=>values.find(x=>x.id===id)??values[0]};
  let oC=nH?.find(eN),oT=(0,eM.Qv)(oy);
  let nP=(model,effort,callback,options)=>{calls.push({model,effort,options});return true}, nR=()=>{};
  let oY;oY=function(e,l,n){if("auto"===e&&!0!==true)return false;return nP(e,l,()=>{},n)};
  const context={hostId:nt,cwd:nl.cwd,config:nf,models:nH,currentModel:{model:nX,reasoningEffort:oS},conversationId:lB,selectModel:oY,setDefaultModel:nR};
  let oJ=()=>true,lY={set:(key,value)=>modes.push(value)},q={EZ:'selection'};
  let lk=0===oT.length?void 0:()=>{let e=(0,eM.Pd)(oT,null==oC?void 0:\x60\${oC.model}:\${oC.defaultReasoningEffort}\x60);(null==e||oJ(e.model))&&(lY.set(q.EZ,"default"),null!=e&&oY(e.model,e.reasoningEffort))};
  return {onSelectDefault:lk,onSelectModel:oY,calls,modes,context};
}
globalThis.picker=picker;
`;

function setup() {
  const patched = applyPickerPatch(source);
  assert.notEqual(patched, source);
  assert.equal(pickerState(patched).kind, "patched");
  assert.equal(applyPickerPatch(patched), patched);
  const context = {}; vm.runInNewContext(patched, context);
  return context.picker;
}

const models = [
  { model: "gpt-5.6-sol", isDefault: true, defaultReasoningEffort: "light", supportedReasoningEfforts: [{ reasoningEffort: "light" }] },
  { model: "gpt-6.1-terra", isDefault: false, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "max" }] },
  { model: "MiniMax-M3.1-Flash", isDefault: false, defaultReasoningEffort: "max", supportedReasoningEfforts: [{ reasoningEffort: "max" }] },
];
const powers = [{ id: "gpt-5.6-sol:light", model: "gpt-5.6-sol", reasoningEffort: "light" }];
const config = { model: "gpt-6.1-terra", model_reasoning_effort: "max" };

test("Default selects the configured model and effort even when the power presets omit it", () => {
  const picker = setup()({ host: "local", config, models, powers });
  picker.onSelectDefault();
  assert.equal(picker.calls[0].model, "gpt-6.1-terra");
  assert.equal(picker.calls[0].effort, "max");
  assert.equal(picker.calls[0].options.persistAsDefault, false);
  assert.equal(picker.modes[0], "default");
});

test("new-draft selection does not replace the default; remote and existing chats retain native options", () => {
  const picker = setup();
  const draft = picker({ host: "local", config, models, powers });
  draft.onSelectModel("MiniMax-M3.1-Flash", "max");
  assert.equal(draft.calls[0].options.persistAsDefault, false);
  assert.equal(config.model, "gpt-6.1-terra");
  const next = picker({ host: "local", config, models, powers }); next.onSelectDefault();
  assert.equal(next.calls[0].model, "gpt-6.1-terra");
  const existing = picker({ host: "local", config, models, powers, conversation: "existing" });
  existing.onSelectModel("gpt-6.1-terra", "max"); assert.equal(existing.calls[0].options, undefined);
  const remote = picker({ host: "remote", config, models, powers }); remote.onSelectDefault();
  assert.equal(remote.calls[0].model, "gpt-5.6-sol"); assert.equal(remote.calls[0].options, undefined);
});

test("unavailable configured models or effort do not silently choose another default", () => {
  const picker = setup();
  for (const unavailable of [{ model: "missing", model_reasoning_effort: "max" },
    { model: "gpt-6.1-terra", model_reasoning_effort: "ultra" }]) {
    const view = picker({ host: "local", config: unavailable, models, powers });
    view.onSelectDefault(); assert.equal(view.calls.length, 0);
  }
  const none = picker({ host: "local", config: {}, models, powers }); none.onSelectDefault();
  assert.equal(none.calls[0].model, "gpt-5.6-sol");
});

test("picker patch rejects missing or ambiguous contracts", () => {
  const missing = source.replace("onSelectDefault:lk", "onOther:lk");
  assert.equal(applyPickerPatch(missing), missing);
  assert.equal(applyPickerPatch(source + source), source + source);
  const partial = applyPickerPatch(source).replace("if(oC?.__codexUnavailable)return;", "");
  assert.equal(pickerState(partial), null);
  assert.equal(applyPickerPatch(partial), partial);
});

test("picker patch reports its matched and refused strategies", () => {
  drainStrategies();
  const patched = applyPickerPatch(source);
  assert.deepEqual(drainStrategies(), [{ group: "desktop-provider-picker-default", strategy: "upstream" }]);
  applyPickerPatch(patched);
  assert.deepEqual(drainStrategies(), [{ group: "desktop-provider-picker-default", strategy: "already-applied" }]);
  applyPickerPatch(source + source);
  assert.deepEqual(drainStrategies(), [{ group: "desktop-provider-picker-default", strategy: "none" }]);
});

test("the enabled feature refuses missing or partial picker owners", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-picker-patch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview/assets"); fs.mkdirSync(assets, { recursive: true });
  const file = path.join(assets, "12345.fixture.js"); fs.writeFileSync(file, source);
  const descriptors = normalizePatchDescriptors(loadLinuxFeaturePatchDescriptors({ enabledFeatureIds: ["desktop-custom-providers"] })
    .filter(descriptor => descriptor.id.endsWith(":desktop-provider-picker-default")));
  const run = () => {
    const report = createPatchReport(); report.enabledFeatures = ["desktop-custom-providers"];
    applyWebviewAssetPatchDescriptors(root, descriptors, {}, report);
    return enabledFeatureFailuresFromReport(report);
  };
  assert.equal(descriptors.length, 1); assert.equal(run().length, 0); assert.equal(run().length, 0);
  const partial = fs.readFileSync(file, "utf8").replace("if(oC?.__codexUnavailable)return;", "");
  fs.writeFileSync(file, partial);
  const originalWarn = console.warn; console.warn = () => {};
  try { assert.equal(run().length, 1); } finally { console.warn = originalWarn; }
  assert.equal(fs.readFileSync(file, "utf8"), partial);
});

test("the signed composer callback selects the configured default and keeps the draft choice local", {
  skip: !process.env.CODEX_DESKTOP_TEST_PICKER_ASAR || !process.env.CODEX_DESKTOP_TEST_ASAR_MODULE,
}, async () => {
  const asar = await import(pathToFileURL(process.env.CODEX_DESKTOP_TEST_ASAR_MODULE).href);
  const archive = process.env.CODEX_DESKTOP_TEST_PICKER_ASAR;
  const candidates = asar.listPackage(archive).filter(file => file.startsWith("/webview/assets/") && file.endsWith(".js"));
  const matches = [];
  for (const file of candidates) {
    const original = asar.extractFile(archive, file.slice(1)).toString();
    const state = pickerState(original);
    if (state?.kind === "current") matches.push({ original, state });
  }
  assert.equal(matches.length, 1, "the current bundle must expose one unambiguous picker contract");
  const { original, state } = matches[0], patched = applyPickerPatch(original);
  assert.equal(pickerState(patched).kind, "patched");
  assert.equal(applyPickerPatch(patched) === patched, true);
  const syntax = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: patched, maxBuffer: 1024 * 1024 });
  assert.equal(syntax.status, 0, "patched composer asset must parse as an ES module");
  const c = state.context, d = state.defaults.groups, h = state.handler.groups, s = state.select.groups;
  const marker = "codexLinuxConfiguredDefaultV1";
  const defaultStart = patched.indexOf(`${d.selected}=/*${marker}*/`);
  const defaultEnd = patched.indexOf(`,${d.powers}=(0,${d.module}.Qv)(`, defaultStart);
  assert.ok(defaultStart >= 0 && defaultEnd > defaultStart);
  const defaultAssignment = patched.slice(defaultStart, defaultEnd);
  const start = patched.indexOf(`${h.handler}=0===${d.powers}.length`);
  const open = patched.indexOf("()=>{", start) + 4, close = findMatchingBrace(patched, open);
  assert.ok(start >= 0 && close > open);
  const handler = patched.slice(start, close + 1);
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tail = original.slice(state.handler.index, findMatchingBrace(original, original.indexOf("()=>{", state.handler.index) + 4) + 1);
  const call = new RegExp(`\\(null==${escape(h.choice)}\\|\\|(?<guard>[\\w$]+)\\(${escape(h.choice)}\\.model\\)\\)&&` +
    `\\((?<store>[\\w$]+)\\.set\\((?<key>[\\w$]+)\\.(?<property>[\\w$]+),"default"\\),null!=${escape(h.choice)}&&` +
    `${escape(c.select)}\\(${escape(h.choice)}\\.model,${escape(h.choice)}\\.reasoningEffort\\)\\)`).exec(tail);
  assert.ok(call, "the actual callback must retain its selection guard and action");
  const calls = [], context = { [c.host]: "local", [c.conversation]: null, [c.config]: config, [c.models]: models, [d.predicate]: model => model.isDefault,
    [d.powers]: powers, [d.module]: { Pd: values => values[0] }, [call.groups.guard]: () => true,
    [call.groups.store]: { set() {} }, [call.groups.key]: { [call.groups.property]: "default" },
    [c.select]: (model, effort) => calls.push({ model, effort }) };
  vm.createContext(context);
  vm.runInContext(defaultAssignment, context); vm.runInContext(handler, context); context[h.handler]();
  assert.equal(calls[0].model, "gpt-6.1-terra"); assert.equal(calls[0].effort, "max");
  const selectStart = patched.indexOf(`${c.select}=function(`);
  const preludeStart = patched.indexOf(`/*${marker}*/`, selectStart) + marker.length + 4;
  const preludeEnd = patched.indexOf('if("auto"===', preludeStart);
  assert.ok(selectStart >= 0 && preludeEnd > preludeStart);
  const pick = vm.runInContext(`(function(${s.model},${s.effort},${s.options}){${patched.slice(preludeStart, preludeEnd)}return ${s.options}})`, context);
  assert.equal(pick("MiniMax-M3.1-Flash", "max").persistAsDefault, false);
});

test("Neon inline Default callback preserves selection behavior and fails closed on drift", () => {
  const named = /  let lk=(0===.*);\n/;
  const match = named.exec(source);
  assert.ok(match);
  const inline = source.replace(named, "").replace("onSelectDefault:lk", () => "onSelectDefault:" + match[1]);
  const patched = applyPickerPatch(inline);
  assert.notEqual(patched, inline);
  assert.equal(applyPickerPatch(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
  const drifted = inline.replace("onSelectDefault:0===", "onSelectDefault:1===");
  assert.equal(applyPickerPatch(drifted), drifted);
});
