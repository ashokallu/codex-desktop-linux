"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { applyTrayDesktopIdentityPatch, trayDesktopIdentityContract } = require("./patch.js");

test("tray identity sets Rosterloom for upstream metadata and accepts the earlier identity patch", t => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "rosterloom-tray-identity-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const file = path.join(app, "package.json");
  const upstream = { codexAppBrand: "chatgpt", desktopName: "chatgpt.desktop" };
  fs.writeFileSync(file, JSON.stringify(upstream));
  assert.deepEqual(applyTrayDesktopIdentityPatch(app), { matched: 1, changed: 1 });
  const patched = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(patched.desktopName, "rosterloom.desktop");
  assert.equal(trayDesktopIdentityContract(patched), "patched");
  assert.deepEqual(applyTrayDesktopIdentityPatch(app), { matched: 1, changed: 0 });
  assert.equal(trayDesktopIdentityContract({ ...patched, desktopName: "foreign.desktop" }), "drifted");
});
