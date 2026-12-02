#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { applyAcpPluginGatePatch } = require("./plugin-gate.js");

const bundledArray = "[{...n.Ds.computerUse,autoInstallOptOutKey:n.As(n.Ds.computerUse.name),isAvailable:()=>!0},{...n.Ds.latex,isAvailable:()=>!0},{...n.Ds.visualize,isAvailable:()=>!0}]";
const source = `var plugins=${bundledArray};`;
const computerUseRegistration = "{...n.Ds.computerUse,autoInstallOptOutKey:n.As(n.Ds.computerUse.name),isAvailable:()=>!0}";

test("registers the ACP plugin once in the bundled plugin array", () => {
  const patched = applyAcpPluginGatePatch(source);
  assert.match(patched, /installWhenMissing:!0,name:`acp-client`,isAvailable:\(\{platform:e\}\)=>e===`linux`/);
  assert.equal((patched.match(/name:`acp-client`/g) ?? []).length, 1);
  assert.ok(patched.indexOf("name:`acp-client`") < patched.indexOf("...n.Ds.latex"));
});

test("reapplying the exact ACP descriptor is byte-identical", () => {
  const patched = applyAcpPluginGatePatch(source);
  assert.equal(applyAcpPluginGatePatch(patched), patched);
});

test("multiple Computer Use registrations in one array count as one anchor", () => {
  for (const count of [2, 3]) {
    const upstream = source.replace(computerUseRegistration, Array(count).fill(computerUseRegistration).join(","));
    const patched = applyAcpPluginGatePatch(upstream);
    assert.equal((patched.match(/name:`acp-client`/g) ?? []).length, 1);
    assert.equal(applyAcpPluginGatePatch(patched), patched);
  }
});

test("locates the plugin array when an earlier migration contains an inner array", () => {
  const upstream = source.replace(
    `[${computerUseRegistration}`,
    `[{...n.Ds.codexAppTools,isAvailable:()=>!0},{...n.Ds.browser,migrate:async function(e){return [e.path,e.alternate].some(x=>x)}},${computerUseRegistration}`,
  );
  const patched = applyAcpPluginGatePatch(upstream);
  assert.equal((patched.match(/name:`acp-client`/g) ?? []).length, 1);
  assert.ok(patched.indexOf("name:`acp-client`") < patched.indexOf("...n.Ds.latex"));
  assert.equal(applyAcpPluginGatePatch(patched), patched);
  assert.throws(
    () => applyAcpPluginGatePatch(upstream.replace("...n.Ds.computerUse,", "...other.Ds.computerUse,")),
    /expected one bundled plugin array, found 0/,
  );
});

test("accepts a plain descriptor before the bundled plugin entries", () => {
  const upstream = source.replace("[", '[{name:"first"},');
  const patched = applyAcpPluginGatePatch(upstream);
  assert.equal((patched.match(/name:`acp-client`/g) ?? []).length, 1);
  assert.equal(applyAcpPluginGatePatch(patched), patched);
});

test("missing or drifted bundled plugin array fails closed", () => {
  assert.throws(() => applyAcpPluginGatePatch("var plugins=[];"), /expected one bundled plugin array, found 0/);
  assert.throws(
    () => applyAcpPluginGatePatch("var plugins=[{...n.Ds.computerUse}];"),
    /expected one bundled plugin array, found 0/,
  );
});

test("duplicate arrays and ambiguous ACP registration fail closed", () => {
  assert.throws(
    () => applyAcpPluginGatePatch(`var pluginsA=${bundledArray};var pluginsB=${bundledArray};`),
    /expected one bundled plugin array, found 2/,
  );
  assert.throws(
    () => applyAcpPluginGatePatch(source.replace("{...n.Ds.latex", "{name:`acp-client`,isAvailable:()=>!0},{...n.Ds.latex")),
    /ambiguous ACP registration/,
  );
  assert.throws(
    () => applyAcpPluginGatePatch(source.replace("{...n.Ds.visualize", "{...n.Ds.latex,isAvailable:()=>!0},{...n.Ds.visualize")),
    /insertion anchor not unique/,
  );
});
