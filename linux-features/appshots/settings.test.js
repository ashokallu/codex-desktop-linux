"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { createAppshotSettings } = require("./settings-ui.js");
const { patchAppshotSettingsAssets } = require("./settings-patch.js");

function chunks() {
  return {
    route: 'var __webpack_modules__={Ui(e,t,n){var r=n("react"),j=n("jsx");function C(){(0,r.useState)(0);return(0,j.jsx)("span",{})}},Settings(e,t,n){var l=n("lazy");let c={appshots:(0,l.e)(async()=>()=>null),appearance:null};globalThis.route=c.appshots;/* settings.section.appshots */}};',
    service: 'var __webpack_modules__={Svc(e,t,n){var a=n("service");let l=["appshot-hotkey-state"],u={queryFn:async()=>{let e=a.appServices.appshot;return e==null?{supported:false,configuredHotkey:null}:e.getState()}}}};',
  };
}

test("Appshots settings patch binds the empty route to the actual host service", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appshot-settings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = [path.join(dir, "route.js"), path.join(dir, "service.js")], fixture = chunks();
  fs.writeFileSync(files[0], fixture.route); fs.writeFileSync(files[1], fixture.service);
  assert.deepEqual(patchAppshotSettingsAssets(files), { matched: 1, changed: 1 });
  const patched = fs.readFileSync(files[0], "utf8");
  assert.deepEqual(patchAppshotSettingsAssets(files), { matched: 1, changed: 0 });
  assert.equal(fs.readFileSync(files[0], "utf8"), patched);
  const service = { getState() {} };
  const context = { globalThis: null }; context.globalThis = context;
  vm.runInNewContext(patched + ';globalThis.modules=__webpack_modules__;', context);
  context.modules.Settings({}, {}, id => ({ lazy: { e: f => f }, react: {}, jsx: { jsx() {} }, service: { appServices: { appshot: service } } })[id]);
  assert.equal(typeof await context.route(), "function");

  fs.writeFileSync(files[0], fixture.route);
  fs.writeFileSync(path.join(dir, "duplicate.js"), fixture.service);
  assert.equal(patchAppshotSettingsAssets([...files, path.join(dir, "duplicate.js")]).matched, 0);
  assert.equal(fs.readFileSync(files[0], "utf8"), fixture.route);
});

test("Appshots settings keeps dollar-bearing upstream loader names", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appshot-settings-dollar-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = [path.join(dir, "route.js"), path.join(dir, "service.js")], fixture = chunks();
  fs.writeFileSync(files[0], fixture.route.replace('Settings(e,t,n){var l=n("lazy")',
    () => 'Settings(e,t,$$){var l=$$("lazy")'));
  fs.writeFileSync(files[1], fixture.service);
  assert.deepEqual(patchAppshotSettingsAssets(files), { matched: 1, changed: 1 });
  const patched = fs.readFileSync(files[0], "utf8");
  assert.ok(patched.includes('$$("react")'));
  assert.deepEqual(patchAppshotSettingsAssets(files), { matched: 1, changed: 0 });
  const context = { globalThis: null }; context.globalThis = context;
  vm.runInNewContext(patched + ';globalThis.modules=__webpack_modules__;', context);
  context.modules.Settings({}, {}, id => ({ lazy: { e: f => f }, react: {}, jsx: { jsx() {} },
    service: { appServices: { appshot: {} } } })[id]);
  assert.equal(typeof await context.route(), "function");
});

function harness(service) {
  const slots = [], refs = [], effects = []; let cursor = 0, refCursor = 0, mounted = false;
  const React = {
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], value => { slots[i] = value; }]; },
    useRef(initial) { const i = refCursor++; return refs[i] ||= { current: initial }; },
    useEffect(effect) { if (!mounted) effects.push(effect); },
  };
  const component = createAppshotSettings(React, { jsx: (type, props) => ({ type, props }) }, service);
  function render() { cursor = 0; refCursor = 0; const tree = component(); if (!mounted) { mounted = true; effects.forEach(effect => effect()); } return tree; }
  return { render };
}

function find(tree, type, label) {
  if (!tree || typeof tree !== "object") return null;
  if (tree.type === type && (label == null || tree.props.children === label)) return tree;
  const children = Array.isArray(tree.props?.children) ? tree.props.children : [tree.props?.children];
  for (const child of children) { const found = find(child, type, label); if (found) return found; }
  return null;
}

test("Appshots shortcut settings perform only explicit changes and report host failures", async () => {
  const calls = []; let fail = true;
  const service = {
    async getState() { return { supported: true, configuredHotkey: null, isActive: false }; },
    async setHotkey(value) {
      calls.push(value);
      if (fail) return { success: false, error: "Shortcut is already in use.", state: { supported: true, configuredHotkey: null, isActive: false } };
      return { success: true, state: { supported: true, configuredHotkey: value, isActive: value != null } };
    },
  };
  const ui = harness(service); let tree = ui.render();
  assert.equal(find(tree, "button", "Save shortcut").props.disabled, true);
  await new Promise(resolve => setImmediate(resolve)); tree = ui.render();
  assert.deepEqual(calls, []);
  find(tree, "input").props.onChange({ target: { value: "Ctrl+Shift+A" } }); tree = ui.render();
  find(tree, "button", "Save shortcut").props.onClick();
  await new Promise(resolve => setImmediate(resolve)); tree = ui.render();
  assert.equal(find(tree, "p", "Shortcut is already in use.").props.role, "status");
  assert.equal(find(tree, "input").props.value, "Ctrl+Shift+A");
  fail = false; find(tree, "button", "Save shortcut").props.onClick();
  await new Promise(resolve => setImmediate(resolve)); tree = ui.render();
  assert.equal(find(tree, "p", "Shortcut is active.").props.role, "status");
  find(tree, "button", "Clear").props.onClick();
  await new Promise(resolve => setImmediate(resolve)); tree = ui.render();
  assert.equal(find(tree, "p", "Shortcut cleared.").props.role, "status");
  assert.deepEqual(calls, ["Ctrl+Shift+A", "Ctrl+Shift+A", null]);
});

test("Appshots shortcut settings remain disabled without a host service", async () => {
  const ui = harness(null); ui.render();
  await new Promise(resolve => setImmediate(resolve)); const tree = ui.render();
  assert.equal(find(tree, "input").props.disabled, true);
  assert.equal(find(tree, "p", "Shortcut service unavailable.").props.role, "status");
});

test("Appshots does not claim a shortcut change when the host omits its resulting value", async () => {
  const service = {
    async getState() { return { supported: true, configuredHotkey: "Ctrl+Shift+A", isActive: true }; },
    async setHotkey() { return { success: true, state: { supported: true, isActive: false } }; },
  };
  const ui = harness(service); ui.render();
  await new Promise(resolve => setImmediate(resolve)); let tree = ui.render();
  find(tree, "button", "Clear").props.onClick();
  await new Promise(resolve => setImmediate(resolve)); tree = ui.render();
  assert.equal(find(tree, "p", "Could not confirm the shortcut change.").props.role, "status");
  assert.equal(find(tree, "input").props.value, "Ctrl+Shift+A");
});
