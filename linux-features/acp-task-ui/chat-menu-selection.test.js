"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { applyWebviewAssetPatchDescriptors } = require("../../scripts/patches/engine.js");
const { createPatchReport } = require("../../scripts/lib/patch-report.js");
const { descriptors } = require("./patch.js");
const { THREAD_REFRESH_MARKER } = require("./chat-menu.js");

const descriptor = {
  ...descriptors.find((item) => item.id === "acp-thread-menu-refresh-opt-in"),
  sourceKind: "feature",
  featureId: "acp-task-ui",
};
const threadMenu = 'function view(c){let x;c[0]!==c?(x={"archive-thread":null,"copy-working-directory":null},c[0]=c,c[1]=x):x=c[1];let y=x;menu({onBeforeOpen:()=>{reload()},shortcuts:y,trigger:"click"})}';
const otherMenu = 'function view(c){let x;c[0]!==c?(x={"other":null,"archive-thread":null,"copy-working-directory":null},c[0]=c,c[1]=x):x=c[1];let y=x;menu({onBeforeOpen:()=>{reload()},shortcuts:y,trigger:"click"})}';

function withAssets(sources, check) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-menu-selection-"));
  try {
    const assets = path.join(root, "webview", "assets");
    fs.mkdirSync(assets, { recursive: true });
    sources.forEach((source, i) => fs.writeFileSync(path.join(assets, `${i + 1}.test.js`), source));
    const report = createPatchReport();
    applyWebviewAssetPatchDescriptors(root, [descriptor], {}, report);
    check(report, (i) => fs.readFileSync(path.join(assets, `${i + 1}.test.js`), "utf8"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("thread refresh patches each matching bundle without selecting an unrelated menu", () => {
  withAssets([threadMenu, otherMenu, threadMenu], (report, asset) => {
    assert.equal(report.patches[0].status, "applied");
    assert.ok(asset(0).includes(THREAD_REFRESH_MARKER));
    assert.equal(asset(1), otherMenu);
    assert.ok(asset(2).includes(THREAD_REFRESH_MARKER));
  });
});

test("thread refresh still reports drift for an ambiguous callback", () => {
  withAssets([threadMenu + threadMenu], (report, asset) => {
    assert.notEqual(report.patches[0].status, "applied");
    assert.equal(asset(0), threadMenu + threadMenu);
  });
});
