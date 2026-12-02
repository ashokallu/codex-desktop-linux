"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const vm = require("node:vm");

const patch = require("./patch.js").descriptors.find(({ id }) => id === "sidebar-new-chat");

const sidebar = [
  'const label = {id:"sidebarElectron.workNewChatNavLink"};',
  'const actions = {click:()=>{"chat"!==mode||(0,support.available)(store)?open({selectChat:!0}):(0,support.openChat)(store,preview)},',
  'shortcut:()=>open({selectChat:!0}),project:()=>open({target:project})};',
  'const item = {animatedIcon:"sidebar-new-chat",onClick:actions.click};',
  'const drop=(get,scope)=>{let route=mode==="work"?(0,resolve.target)(scope.get,{canStartProjectlessChat:get(flags.available),currentThreadKey:get(state.thread),localProjectActionsEnabled:get(flags.local)}):null;switch(route?.kind){case"group":return route.group;case"projectless":return route.assignment}};',
].join("\n");

test("top-level sidebar New chat and drop use the projectless route", () => {
  assert.ok(patch.assetMatch(sidebar));
  const patched = patch.apply(sidebar);
  const project = { kind: "group" };
  let openedTarget;
  function open({ target = project }) {
    openedTarget = target;
  }
  const routes = vm.runInNewContext(patched + "\n({ ...actions, drop })", {
    mode: "work",
    open,
    project,
    resolve: {
      target: (_get, { projectless }) => projectless
        ? { kind: "projectless", assignment: null }
        : { kind: "group", group: project },
    },
    flags: {},
    state: {},
  });
  routes.click();
  assert.equal(openedTarget.kind, "projectless");
  assert.equal(openedTarget.assignment, null);
  assert.equal(routes.drop(() => false, {}), null);
  routes.shortcut();
  assert.equal(openedTarget, project);
  routes.click();
  routes.project();
  assert.equal(openedTarget, project);
  assert.equal(patch.apply(patched), patched);
});

test("sidebar New chat patch skips ambiguous or missing routes", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const missing = sidebar.replace('case"group"', 'case"project"');
  const ambiguous = sidebar + sidebar;
  assert.equal(patch.apply(missing), missing);
  assert.equal(patch.apply(ambiguous), ambiguous);
  assert.equal(warn.mock.callCount(), 2);
});
