"use strict";

// Focused coverage for the 26.924 renderer navigation branch of the Settings
// context binding. Older layouts stay covered by ./test.js.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const {
  RENDERER_MARKER,
  applySettingsContextRendererPatch,
  settingsContextRendererContract,
} = require("./settings-context-binding.js");

// The signed 26.924.22138 `navigate-to-route` handler body, verbatim around
// the flushSync anchor, wrapped so it can run against stubs.
const SIGNED_NAVIGATION =
  "(0,eJa.flushSync)(()=>{e.path!==`/cloud-environments/new`&&(e.path!==`/`||e.onboardingCompletion!==`skip-workspace`)&&vui(!1);" +
  "let n=e.path===`/cloud-environments/new`?Iqa(t,r):void 0;" +
  "i(e.path,{replace:n==null&&e.replace,state:e.path===`/cloud-environments/new`?n:e.state})})";

function modernRenderer(body = SIGNED_NAVIGATION) {
  return `"use strict";function handleNavigateToRoute(e,t,r,i,eJa,vui,Iqa){${body}}`;
}

function runHandler(source, message) {
  const navigations = [];
  const context = vm.createContext({});
  vm.runInContext(`${source};globalThis.handle=handleNavigateToRoute;`, context);
  context.handle(message, {}, {}, (path, options) => navigations.push({ path, options }),
    { flushSync: (callback) => callback() }, () => {}, () => undefined);
  return { context, navigations };
}

test("26.924 renderer navigation binds Settings context before the modern flushSync", () => {
  const source = modernRenderer();
  assert.equal(settingsContextRendererContract(source), "current");
  const patched = applySettingsContextRendererPatch(source);
  assert.notEqual(patched, source);
  assert.equal(settingsContextRendererContract(patched), "patched");
  assert.ok(patched.startsWith(`"use strict";/*${RENDERER_MARKER}*/`));
  assert.equal(patched.split(RENDERER_MARKER).length - 1, 1);
  assert.ok(patched.includes(`codexLinuxSettingsContextNavigation(e);${SIGNED_NAVIGATION}`));
  // Upstream's own navigation, including its cloud-environment branch, is
  // left byte-identical.
  assert.equal(patched.split(SIGNED_NAVIGATION).length - 1, 1);
  assert.equal(applySettingsContextRendererPatch(patched), patched);

  const binding = { hostId: "local", threadId: "thread-1" };
  const settings = runHandler(patched, {
    path: "/settings/computer-use",
    replace: false,
    state: { codexLinuxSettingsBinding: binding },
  });
  assert.deepEqual(settings.navigations.map(({ path }) => path), ["/settings/computer-use"]);
  assert.equal(settings.context.__codexLinuxPendingSettingsPathV1, "/settings/computer-use");
  assert.deepEqual({ ...settings.context.__codexLinuxPendingSettingsBindingV1 }, binding);

  // Leaving Settings clears the pending binding before upstream navigates.
  settings.context.handle({ path: "/", replace: false, state: null }, {}, {}, () => {},
    { flushSync: (callback) => callback() }, () => {}, () => undefined);
  assert.equal("__codexLinuxPendingSettingsPathV1" in settings.context, false);
  assert.equal("__codexLinuxPendingSettingsBindingV1" in settings.context, false);
});

test("26.924 renderer navigation fails closed on partial, duplicated or drifted state", () => {
  const source = modernRenderer();
  const patched = applySettingsContextRendererPatch(source);
  const unchanged = [
    ["marker without the navigation hook", `/*${RENDERER_MARKER}*/${source}`],
    ["hook without the marker", source.replace("(0,eJa.flushSync)", "codexLinuxSettingsContextNavigation(e);(0,eJa.flushSync)")],
    ["duplicated marker", `/*${RENDERER_MARKER}*/${patched}`],
    ["duplicated modern handler", modernRenderer(`${SIGNED_NAVIGATION};${SIGNED_NAVIGATION}`)],
    ["modern and pre-26.924 handlers together", modernRenderer(
      `${SIGNED_NAVIGATION};(0,eJa.flushSync)(()=>{i(e.path,{replace:e.replace,state:e.state})})`,
    )],
    ["cloud-environment guard drifted", modernRenderer(SIGNED_NAVIGATION.replace(
      "e.path!==`/cloud-environments/new`&&(", "e.path!==`/cloud-environments/create`&&(",
    ))],
  ];
  for (const [label, drifted] of unchanged) {
    assert.equal(settingsContextRendererContract(drifted), "drifted", label);
    assert.equal(applySettingsContextRendererPatch(drifted), drifted, label);
  }
});

test("current Rspack navigation carries Settings context without changing navigation", () => {
  const navigation = '(0,eJa.flushSync)(()=>{if("/cloud-environments/new"!==e.path)vui(!1);i(e.path,{replace:e.replace,state:e.state})})';
  const homeOnly = 'if(e.path==="/")return (0,eJa.flushSync)(()=>{i(e.path,{replace:e.replace,state:e.state})});';
  const source = modernRenderer(homeOnly + navigation);
  assert.equal(settingsContextRendererContract(source), "current");
  const patched = applySettingsContextRendererPatch(source);
  assert.equal(settingsContextRendererContract(patched), "patched");
  assert.equal(applySettingsContextRendererPatch(patched), patched);
  const binding = { hostId: "local", threadId: "thread-1" };
  const result = runHandler(patched, { path: "/settings/computer-use", state: { codexLinuxSettingsBinding: binding } });
  assert.equal(result.navigations[0].path, "/settings/computer-use");
  assert.deepEqual({ ...result.context.__codexLinuxPendingSettingsBindingV1 }, binding);
});

test("deferred navigation binds only when the guarded route is actually entered", () => {
  const source = '"use strict";function mount(bus,navigate,cloud,scope,location,trace,react,accept){let v,g=async function(e){let a=e.path;if(!accept(a))return;let c=()=>{let s="/cloud-environments/new"===a?(0,cloud.make)(scope,location):void 0;navigate(a,{replace:null==s&&e.replace,state:"/cloud-environments/new"===a?s:e.state})};(0,trace.run)("navigation.hostFlushSync",()=>(0,react.flushSync)(c))};let J=g;return v=e=>{J(e)},(0,bus.listen)("navigate-to-route",v)}';
  assert.equal(settingsContextRendererContract(source), "current");
  const patched = applySettingsContextRendererPatch(source);
  assert.equal(settingsContextRendererContract(patched), "patched");
  assert.equal(applySettingsContextRendererPatch(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
  let dispatch;
  const navigations = [];
  const context = vm.createContext({});
  vm.runInContext(`${patched};globalThis.mount=mount;`, context);
  context.mount({ listen: (_type, callback) => { dispatch = callback; } },
    (path, options) => navigations.push({ path, options }), { make: () => ({ cloud: true }) }, {}, {},
    { run: (_label, callback) => callback() }, { flushSync: callback => callback() }, path => path !== "/rejected");
  const binding = { hostId: "local", threadId: "thread-1" };
  dispatch({ path: "/settings/computer-use", state: { codexLinuxSettingsBinding: binding } });
  assert.deepEqual({ ...context.__codexLinuxPendingSettingsBindingV1 }, binding);
  assert.equal(navigations[0].path, "/settings/computer-use");
  dispatch({ path: "/rejected", state: null });
  assert.deepEqual({ ...context.__codexLinuxPendingSettingsBindingV1 }, binding);
  assert.equal(navigations.length, 1);
  dispatch({ path: "/cloud-environments/new", replace: true, state: null });
  assert.equal("__codexLinuxPendingSettingsBindingV1" in context, false);
  assert.equal(navigations[1].options.replace, false);
  assert.deepEqual({ ...navigations[1].options.state }, { cloud: true });
  for (const changed of [
    source + source,
    source.replace('"navigation.hostFlushSync"', '"navigation.other"'),
    source.replace('"navigate-to-route"', '"navigate-other"'),
    patched.replace("{path:a,state:e.state}", "{path:other,state:e.state}"),
  ]) {
    assert.equal(settingsContextRendererContract(changed), "drifted");
    assert.equal(applySettingsContextRendererPatch(changed), changed);
  }
});

// Opt-in: CODEX_SETTINGS_SIGNED_APP_INITIAL=<signed app-initial chunk>.
const signedAppInitial = process.env.CODEX_SETTINGS_SIGNED_APP_INITIAL;
test("signed app-initial takes a single renderer branch", { skip: signedAppInitial == null }, () => {
  const source = fs.readFileSync(signedAppInitial, "utf8");
  assert.equal(settingsContextRendererContract(source), "current");
  const patched = applySettingsContextRendererPatch(source);
  assert.equal(settingsContextRendererContract(patched), "patched");
  assert.equal(applySettingsContextRendererPatch(patched), patched);
});
