"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");
const {
  PATCH_MARKER,
  SNAPSHOT_CAPACITY_MARKER,
  applyMultiTerminalToolsLinuxSplitPatch,
} = require("./patch.js");

const signedAsar = process.env.CODEX_MULTI_TERMINAL_SIGNED_ASAR;

function signedAssets() {
  const assetsDir = path.join(signedAsar, "webview", "assets");
  const names = fs.readdirSync(assetsDir);
  const nameFor = (pattern) => {
    const matches = names.filter((name) => pattern.test(name));
    assert.equal(matches.length, 1);
    return matches[0];
  };
  const appName = nameFor(/^app-initial-[^.]+\.js$/);
  const sharedName = nameFor(/^app-shared-[^.]+\.js$/);
  const executionName = names.filter((name) =>
    /^execution-[^.]+\.js$/.test(name) &&
    fs.readFileSync(path.join(assetsDir, name), "utf8").includes(" as executeDynamicToolCallRequest"),
  );
  assert.equal(executionName.length, 1);
  return Object.fromEntries([
    ["app", appName],
    ["shared", sharedName],
    ["execution", executionName[0]],
  ].map(([role, assetName]) => [role, {
    assetName,
    source: fs.readFileSync(path.join(assetsDir, assetName), "utf8"),
  }]));
}

test("signed split chunks patch together, remain parseable, and are idempotent", {
  skip: !signedAsar,
}, () => {
  const assets = signedAssets();
  const patched = applyMultiTerminalToolsLinuxSplitPatch(assets);
  assert.ok(patched);
  for (const role of ["app", "execution"]) assert.notEqual(patched[role], assets[role].source);
  assert.equal(patched.shared, assets.shared.source);
  assert.equal(patched.app.split(PATCH_MARKER).length - 1, 1);
  assert.equal(patched.execution.split(PATCH_MARKER).length - 1, 1);
  assert.equal(patched.app.split(SNAPSHOT_CAPACITY_MARKER).length - 1, 1);
  assert.match(patched.execution, /codexLinuxTerminalToolNames\(\)/);
  assert.match(patched.app, /codexLinuxTerminalToolDefinitions\(\)/);
  const again = applyMultiTerminalToolsLinuxSplitPatch(Object.fromEntries(
    Object.entries(assets).map(([role, asset]) => [role, { ...asset, source: patched[role] }]),
  ));
  assert.deepEqual(again, patched);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-terminal-split-"));
  try {
    for (const [role, source] of Object.entries(patched)) {
      const file = path.join(temp, `${role}.mjs`);
      fs.writeFileSync(file, source);
      execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("split patch rejects a missing app-initial terminal-manager contract", {
  skip: !signedAsar,
}, () => {
  const assets = signedAssets();
  assets.app.source = assets.app.source.replaceAll("setActiveSessionForConversation", "missingTerminalContract");
  assert.equal(applyMultiTerminalToolsLinuxSplitPatch(assets), null);
});
