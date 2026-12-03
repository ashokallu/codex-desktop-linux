"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { recordToolchain } = require("./verify-managed-asar.js");

test("managed Debian ASAR toolchain stages with bundled Node and carries forward without npm", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "managed-asar-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app");
  const nodeDir = path.join(app, "resources/cua_node/bin");
  const buildTools = path.join(root, "build-tools");
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.mkdirSync(buildTools);
  fs.writeFileSync(path.join(nodeDir, "node"), '#!/bin/sh\nexec "$TEST_NODE" "$@"\n', { mode: 0o755 });
  const npm = path.join(buildTools, "npm");
  fs.writeFileSync(npm, [
    "#!/bin/sh",
    "set -eu",
    '[ "$(command -v node)" = "$APP_DIR/resources/cua_node/bin/node" ]',
    '[ "$1" = ci ] && [ "$2" = --prefix ]',
    '[ -s "$3/package-lock.json" ]',
    'cli="$3/node_modules/@electron/asar/bin/asar.mjs"',
    'shift 3',
    'for flag in --engine-strict --ignore-scripts --no-bin-links; do',
    '  case " $* " in *" $flag "*) ;; *) exit 1;; esac',
    'done',
    'mkdir -p "$(dirname "$cli")"',
    `printf '%s\\n' 'console.log(process.argv[2] === "--version" ? "v4.3.4" : process.argv[2]);' > "$cli"`,
    "",
  ].join("\n"), { mode: 0o755 });
  const env = { ...process.env, APP_DIR: app, TEST_NODE: process.execPath, PATH: `${buildTools}:/usr/bin:/bin` };
  const stage = (from, to) => execFileSync("bash", [
    "-e", "-c", 'source "$1"; stage_update_builder_asar_toolchain "$2"',
    "bash", path.join(__dirname, "package-common.sh"), to,
  ], { env: { ...env, REPO_DIR: from }, stdio: "pipe" });

  const first = path.join(root, "first");
  stage(root, first);
  fs.writeFileSync(npm, "#!/bin/sh\nexit 99\n");
  const next = path.join(root, "next");
  stage(first, next);
  const result = execFileSync(path.join(next, "asar-toolchain/asar"), ["fixture argument"], {
    env: { ...env, PATH: `${nodeDir}:/usr/bin:/bin` }, encoding: "utf8",
  });
  assert.equal(result.trim(), "fixture argument");

  const retained = path.join(first, "asar-toolchain");
  fs.writeFileSync(path.join(retained, "asar"), "#!/bin/sh\nexit 42\n");
  assert.throws(() => stage(first, path.join(root, "tampered")), /ASAR toolchain integrity check failed/);
  fs.unlinkSync(path.join(retained, "files.sha256"));
  recordToolchain(retained);
  assert.throws(() => stage(first, path.join(root, "broken-launcher")), /--version/);
});

function patchFixture(t, { split, ambiguous = false, changed = true, reportedChanged = changed }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-asar-layout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, "candidate/resources");
  const work = path.join(root, "work");
  const scripts = path.join(root, "scripts");
  fs.mkdirSync(resources, { recursive: true });
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(scripts, "patches"), { recursive: true });
  fs.mkdirSync(path.join(scripts, "lib"));
  fs.writeFileSync(path.join(scripts, "patches/runner.js"), "exports.corePatchDescriptors = () => [];");
  fs.writeFileSync(path.join(scripts, "lib/linux-features.js"), "process.stdout.write('1');");
  fs.copyFileSync(path.join(__dirname, "patch-report.js"), path.join(scripts, "lib/patch-report.js"));
  fs.writeFileSync(path.join(scripts, "patch-linux-window-ui.js"), `
    const fs = require("node:fs");
    const path = require("node:path");
    const asset = path.join(process.argv[5], "webview/assets/index.js");
    if (fs.readFileSync(asset, "utf8") !== "original") process.exit(3);
    if (${changed}) fs.writeFileSync(asset, "patched");
    fs.writeFileSync(process.argv[3], JSON.stringify({
      patches: [{ status: ${JSON.stringify(reportedChanged ? "applied" : "unchanged")} }],
    }));
  `);
  const appArchive = path.join(resources, "app.asar");
  const webviewArchive = path.join(resources, "webview.asar");
  const appContents = { "main.js": "main" };
  if (!split || ambiguous) appContents["webview/assets/index.js"] = "original";
  fs.writeFileSync(appArchive, JSON.stringify(appContents));
  if (split) fs.writeFileSync(webviewArchive, JSON.stringify({ "webview/assets/index.js": "original" }));
  const fixtureTransport = path.join(root, "fixture-transport.js");
  fs.writeFileSync(fixtureTransport, `
    const fs = require("node:fs");
    const path = require("node:path");
    const [operation, first, second] = process.argv.slice(2);
    if (operation === "extract") {
      for (const [file, text] of Object.entries(JSON.parse(fs.readFileSync(first)))) {
        const target = path.join(second, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
      }
    } else {
      const contents = Object.fromEntries(fs.readdirSync(first, { recursive: true })
        .filter(file => fs.statSync(path.join(first, file)).isFile())
        .map(file => [file, fs.readFileSync(path.join(first, file), "utf8")]));
      fs.writeFileSync(second, JSON.stringify(contents));
    }
  `);
  const run = () => execFileSync("bash", ["-e", "-c", `
    SCRIPT_DIR="$1"
    WORK_DIR="$2"
    source "$3"
    info() { :; }
    error() { printf '%s\\n' "$*" >&2; exit 1; }
    resolve_asar_command() { printf fixture; }
    fixture() { test "$1" = list; }
    extract_app_archive() { node "$SCRIPT_DIR/fixture-transport.js" extract "$2" "$3"; }
    pack_patch_archive() { node "$SCRIPT_DIR/fixture-transport.js" pack "$3" "$WORK_DIR/$2"; }
    patch_asar "$SCRIPT_DIR/candidate"
  `, "test", root, work, path.join(__dirname, "asar-patch.sh")], { stdio: "pipe" });
  return { run, appArchive, webviewArchive, report: path.join(work, "patch-report.json") };
}

for (const split of [false, true]) {
  test(`patches renderer assets while preserving the ${split ? "split" : "single"} archive layout`, (t) => {
    const fixture = patchFixture(t, { split });
    const originalApp = fs.readFileSync(fixture.appArchive);
    fixture.run();
    if (split) assert.deepEqual(fs.readFileSync(fixture.appArchive), originalApp);
    const app = JSON.parse(fs.readFileSync(fixture.appArchive));
    assert.equal(app["main.js"], "main");
    assert.equal(app["webview/assets/index.js"], split ? undefined : "patched");
    if (split) {
      const webview = JSON.parse(fs.readFileSync(fixture.webviewArchive));
      assert.equal(webview["webview/assets/index.js"], "patched");
      const report = JSON.parse(fs.readFileSync(fixture.report));
      assert.equal(report.upstreamWebviewAsar.preservedByteForByte, false);
      assert.equal(report.upstreamAppAsar.preservedByteForByte, true);
    }
  });
}

test("leaves both split archives byte identical when the patch changes nothing", (t) => {
  const fixture = patchFixture(t, { split: true, changed: false });
  const archives = [fixture.appArchive, fixture.webviewArchive];
  const original = archives.map(file => fs.readFileSync(file));
  fixture.run();
  assert.deepEqual(archives.map(file => fs.readFileSync(file)), original);
});

test("rejects ASAR content changes and patch reports that disagree", (t) => {
  for (const [changed, diagnostic] of [
    [true, /ASAR contents changed without an applied patch-report entry/],
    [false, /Patch report recorded applied descriptors without an ASAR content change/],
  ]) {
    const fixture = patchFixture(t, { split: true, changed, reportedChanged: !changed });
    const archives = [fixture.appArchive, fixture.webviewArchive];
    const original = archives.map(file => fs.readFileSync(file));
    assert.throws(fixture.run, diagnostic);
    assert.deepEqual(archives.map(file => fs.readFileSync(file)), original);
  }
});

test("rejects a webview tree split ambiguously across both archives", (t) => {
  const fixture = patchFixture(t, { split: true, ambiguous: true });
  assert.throws(fixture.run, /Official split ASAR layout must contain a single webview directory/);
});

test("reports preservation independently for the main and renderer archives", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-asar-report-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const report = path.join(root, "report.json");
  const helper = path.join(__dirname, "asar-patch.sh");
  for (const [mainOut, rendererOut] of [["main", "patched"], ["patched", "renderer"]]) {
    fs.writeFileSync(report, "{}");
    execFileSync("bash", ["-ec", 'source "$1"; record_patch_report_asar_hashes "$2" main "$3" renderer "$4"',
      "asar-report", helper, report, mainOut, rendererOut]);
    const result = JSON.parse(fs.readFileSync(report, "utf8"));
    assert.equal(result.upstreamAppAsar.preservedByteForByte, mainOut === "main");
    assert.equal(result.upstreamWebviewAsar.preservedByteForByte, rendererOut === "renderer");
  }
});

test("ASAR tree fingerprints ignore timestamps and isolate renderer bytes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asar-tree-fingerprint-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const webview = path.join(root, "webview");
  fs.mkdirSync(webview);
  const asset = path.join(webview, "renderer.js");
  fs.writeFileSync(asset, "first");
  const helper = path.join(__dirname, "asar-patch.sh");
  const fingerprint = (directory, excluded = "") => execFileSync("bash", [
    "-c", 'source "$1"; asar_tree_content_digest "$2" "$3"', "fixture", helper, directory, excluded,
  ], { encoding: "utf8" });
  const appBefore = fingerprint(root, "webview");
  const webviewBefore = fingerprint(webview);
  const fixedTime = new Date("2026-01-01T00:00:00Z");
  fs.utimesSync(asset, fixedTime, fixedTime);
  assert.equal(fingerprint(webview), webviewBefore);
  fs.writeFileSync(asset, "other");
  fs.utimesSync(asset, fixedTime, fixedTime);
  assert.notEqual(fingerprint(webview), webviewBefore);
  assert.equal(fingerprint(root, "webview"), appBefore);
});

test("Neon empty patch report rejects a symlinked renderer archive", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-asar-empty-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app.asar");
  const report = path.join(root, "report.json");
  fs.writeFileSync(app, "main");
  fs.symlinkSync(app, path.join(root, "webview.asar"));
  assert.throws(() => execFileSync("bash", ["-ec",
    'SCRIPT_DIR="$1"; source "$SCRIPT_DIR/scripts/lib/asar-patch.sh"; write_empty_feature_patch_report "$2" "$3"',
    "asar-report", path.resolve(__dirname, "../.."), report, app], { stdio: "pipe" }),
  /Official webview\.asar is not a regular archive/);
  assert.equal(fs.existsSync(report), false);
});
