"use strict";

const assert = require("node:assert/strict");
const vm = require("node:vm");
const test = require("node:test");
const { applyActiveRoutePatch } = require("./patch.js");

test("active-route patch observes memory-history navigation and is idempotent", () => {
  const source = `class Router {
    constructor(){this.active={history:{entries:[{pathname:"/local/example"}],index:0}};this.roots=[];this.listeners=new Set}
    get location(){return this.active.history.entries[this.active.history.index]}
    publish(){this.previous=this.selection,this.selection={active:this.active,roots:this.roots,history:this.active.history},this.listeners.forEach(e=>e())}
  } globalThis.router=new Router;`;
  const patched = applyActiveRoutePatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyActiveRoutePatch(patched), patched);
  let refreshes = 0;
  const context = { __codexLinuxStatsBar: { ensureBar() { refreshes += 1; } } };
  vm.runInNewContext(patched, context);
  void context.router.location;
  assert.equal(context.__codexLinuxStatsBarActivePath(), "/local/example");
  context.router.active.history.entries[0].pathname = "/dots/home";
  context.router.publish();
  assert.equal(context.__codexLinuxStatsBarActivePath(), "/dots/home");
  assert.equal(refreshes, 1);
  context.router.active.history.entries[0].pathname = "/local/example";
  context.router.publish();
  assert.equal(context.__codexLinuxStatsBarActivePath(), "/local/example");
  assert.equal(refreshes, 2);
});

test("active-route patch fails closed when the router anchor is ambiguous", () => {
  const getter = "get location(){return this.active.history.entries[this.active.history.index]}";
  const publish = "publish(){this.previous=this.selection,this.selection={active:this.active,roots:this.roots,history:this.active.history},this.listeners.forEach(";
  const ambiguous = getter + getter + publish;
  assert.equal(applyActiveRoutePatch(ambiguous), ambiguous);
});
