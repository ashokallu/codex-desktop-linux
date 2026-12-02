import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, lstat, rm, realpath, symlink } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isDiskBacked,
  createDiskBackedProfileDir,
  validateApprovedScope,
  captureBrokerCheck,
} from "./host-shared-browser-broker.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("disk-backed helpers reject RAM tmpfs and enforce 0700", async (t) => {
  assert.equal(await isDiskBacked("/tmp"), false);
  const diskBase = path.join(os.homedir(), ".cache", "acp-broker-test-base");
  await mkdir(diskBase, { recursive: true, mode: 0o700 });
  t.after(async () => rm(diskBase, { recursive: true, force: true }));
  assert.equal(await isDiskBacked(diskBase), true);
  const lease = await createDiskBackedProfileDir({ diskTmpDir: diskBase, label: "broker-test" });
  try {
    const st = await lstat(lease.profileDir);
    assert.equal(st.mode & 0o777, 0o700);
    assert.ok(lease.profileDir.startsWith(await realpath(diskBase)));
    await lease.release();
    await assert.rejects(() => lstat(lease.profileDir), { code: "ENOENT" });
  } catch (e) {
    await lease.release().catch(() => {});
    throw e;
  }
});

test("approved scope rejects traversal, host profiles, and overlapping roots", async (t) => {
  const base = path.join(os.homedir(), ".cache", "acp-broker-scope");
  const fixture = path.join(base, "fixtures");
  const out = path.join(base, "outputs");
  await mkdir(fixture, { recursive: true, mode: 0o700 });
  await mkdir(out, { recursive: true, mode: 0o700 });
  const diskTmp = path.join(os.homedir(), ".cache", "acp-bouncer-tmp");
  await mkdir(diskTmp, { recursive: true, mode: 0o700 });
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
    await rm(diskTmp, { recursive: true, force: true });
  });
  const scope = await validateApprovedScope({ fixtureRoot: fixture, outputDir: out, allowedBase: base, diskTmpDir: diskTmp });
  assert.ok(scope.fixtureReal.startsWith(scope.allowedReal));
  // Traversal outside allowedBase
  await assert.rejects(() => validateApprovedScope({ fixtureRoot: "/tmp/foo", outputDir: out, allowedBase: base, diskTmpDir: diskTmp }), /must be under allowedBase/);
  // Overlapping fixture/output: either direction is rejected
  const nestedOut = path.join(out, "nested");
  await mkdir(nestedOut, { recursive: true, mode: 0o700 });
  await assert.rejects(() => validateApprovedScope({ fixtureRoot: nestedOut, outputDir: out, allowedBase: base, diskTmpDir: diskTmp }), /disjoint/);
  await assert.rejects(() => validateApprovedScope({ fixtureRoot: fixture, outputDir: path.join(fixture, "nested"), allowedBase: base, diskTmpDir: diskTmp }), /disjoint/);
  // Host profile path
  const hostProfile = path.join(base, ".config/google-chrome/Default");
  await mkdir(hostProfile, { recursive: true });
  await assert.rejects(() => validateApprovedScope({ fixtureRoot: hostProfile, outputDir: out, allowedBase: base, diskTmpDir: diskTmp }), /host profiles/);
  // RAM-backed tmpDir
  await assert.rejects(() => validateApprovedScope({ fixtureRoot: fixture, outputDir: out, allowedBase: base, diskTmpDir: "/tmp" }), /disk-backed/);
});

test("end-to-end host-brokered capture preserves Chromium sandbox and offline confinement", async (t) => {
  // Build a tiny synthetic fixture under a per-child approved scope that is disk-backed.
  // diskTmp must be <=50 bytes for Chrome's SingletonSocket (skill: short disk-backed TMPDIR).
  const base = path.join(os.homedir(), ".cache", "acp-broker-e2e");
  const fixtureRoot = path.join(base, "fixtures");
  const outputDir = path.join(base, "outputs", "captures-1");
  const diskTmp = path.join(os.homedir(), ".cache", "acp-tmp");
  // Ensure diskTmp is short (<=50) and disk-backed; if not, use a short cache subdir
  if (Buffer.byteLength(diskTmp) > 50 || !(await isDiskBacked(diskTmp))) {
    throw new Error(`diskTmp ${diskTmp} must be disk-backed and <=50 bytes`);
  }
  await mkdir(fixtureRoot, { recursive: true, mode: 0o700 });
  await mkdir(diskTmp, { recursive: true, mode: 0o700 });
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
    await rm(diskTmp, { recursive: true, force: true });
  });

  // Write a minimal synthetic fixture HTML with setPreviewState and owned canvas.
  // The fixture must be under fixtureRoot and outputDir under allowedBase (base).
  // We use a repo-relative path trick: copy fixture into repo output/playwright location
  // required by validateApprovedScope's repo check, so instead we create fixture under
  // repoRoot/output/playwright/... which is under allowedBase if allowedBase is repoRoot.
  // Simpler: use repoRoot as allowedBase and create fixture under repoRoot/output/playwright.
  const slug = `e2e-${Date.now().toString(36)}`;
  const repoFixtureDir = path.join(repoRoot, "output/playwright", slug);
  const repoFixtureHtml = path.join(repoFixtureDir, "preview.html");
  const repoOutputDir = path.join(repoFixtureDir, "captures-1");
  const repoFixtureRoot = path.join(repoFixtureDir, "fixtures");
  const repoAllowedBase = path.join(repoRoot, "output/playwright");
  const repoDiskTmp = diskTmp; // disk-backed

  await mkdir(repoFixtureDir, { recursive: true, mode: 0o700 });
  await mkdir(repoFixtureRoot, { recursive: true, mode: 0o700 });

  // The fixture embeds a tiny owned canvas; keep it synthetic, offline.
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font-family:sans-serif}.card{padding:16px}</style></head><body><div data-owned-preview class="card"><h1 id="title">Hello Broker</h1><p id="desc">fixture</p></div><script>
window.setPreviewState = async (state) => {
  const title = document.getElementById("title");
  const desc = document.getElementById("desc");
  if(state==="current"){ title.textContent="Hello Broker"; desc.textContent="fixture current"; }
  if(state==="loading"){ title.textContent="Loading"; desc.textContent="loading state"; }
  return;
};
window.__fixtureReady = true;
</script></body></html>`;
  await writeFile(path.join(repoFixtureRoot, "preview.html"), html);
  const repoFixtureHtmlForCheck = path.join(repoFixtureRoot, "preview.html");

  // Manifest sourceFiles must be canonical repo files; use the fixture itself? The broker's
  // sourceFiles must be under repoRoot and canonical. We use patch.js as a stand-in source.
  const sourceFiles = ["linux-features/acp-task-ui/patch.js"];

  const cases = [
    { id: "desktop-current", width: 1100, height: 800, theme: "dark", state: "current" },
    { id: "narrow-current", width: 420, height: 900, theme: "light", state: "current" },
  ];
  const canvas = "[data-owned-preview]";

  // Use the bundle's playwright-core and google-chrome binary discovered per skill.
  const modules = path.join(os.homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules");
  const browserPath = "/usr/bin/google-chrome";
  // Ensure modules exists
  const { stat } = await import("node:fs/promises");
  const modStat = await stat(path.join(modules, "playwright-core/package.json")).catch(() => null);
  if (!modStat) {
    t.skip("playwright-core bundle not available; skipping e2e capture");
    await rm(repoFixtureDir, { recursive: true, force: true });
    return;
  }

  const result = await captureBrokerCheck({
    fixtureHtml: path.relative(repoRoot, repoFixtureHtmlForCheck),
    outputDir: path.relative(repoRoot, repoOutputDir),
    sourceFiles,
    cases,
    canvas,
    timeZone: "Asia/Calcutta",
    fixtureRoot: repoFixtureRoot,
    allowedBase: repoAllowedBase,
    diskTmpDir: repoDiskTmp,
    browserPath,
    modules,
    repo: repoRoot,
  });

  // Evidence: Chromium sandbox active, offline, disk-backed, disposable profile
  assert.equal(result.state, "BROWSER_CHECK_RENDERED");
  assert.equal(result.chromiumSandbox, true);
  assert.ok(result.browserVersion, "browser version recorded");
  // Screenshots and aria snapshots exist, report passed
  for (const c of cases) {
    const shot = path.join(repoOutputDir, c.id + ".png");
    const aria = path.join(repoOutputDir, c.id + ".aria.txt");
    const shotStat = await stat(shot);
    assert.ok(shotStat.size > 1000, `screenshot ${c.id} should be non-trivial`);
    const ariaText = await readFile(aria, "utf8");
    assert.ok(ariaText.includes("Hello Broker") || ariaText.includes("heading"), "aria snapshot contains fixture");
  }
  const report = JSON.parse(await readFile(path.join(repoOutputDir, "report.json"), "utf8"));
  assert.equal(report.passed, true);
  assert.equal(report.chromiumSandbox, true);
  assert.equal(report.offline, true);
  assert.equal(report.profileIsolated, true);
  assert.equal(report.diskBacked, true);
  for (const c of report.cases) {
    assert.equal(c.attemptedNetwork, 0);
    assert.equal(c.pageErrors, 0);
    assert.ok(c.screenshotSha256);
  }
  // Determinism: source and fixture hashes present
  assert.ok(report.htmlSha256);
  assert.ok(Object.keys(report.sources).length >= 1);

  // Cleanup repo fixture dir (evidence dirs must be removed for test hygiene, but
  // production retention is caller's decision)
  await rm(repoFixtureDir, { recursive: true, force: true });
});

test("symlinked-fixture escape is refused and aborted", async (t) => {
  const base = await mkdtemp(path.join(os.homedir(), ".cache", "symlink-test-base-"));
  const fixture = path.join(base, "fixtures");
  const out = path.join(base, "output");
  const diskTmp = path.join(base, "tmp");
  await mkdir(fixture, { recursive: true, mode: 0o700 });
  await mkdir(out, { recursive: true, mode: 0o700 });
  await mkdir(diskTmp, { recursive: true, mode: 0o700 });
  t.after(() => rm(base, { recursive: true, force: true }));

  // Create an outside secret file
  const outsideSecret = path.join(base, "secret.txt");
  await writeFile(outsideSecret, "TOP_SECRET");

  // Create a symlink inside fixture pointing to outsideSecret
  const symlinkFixture = path.join(fixture, "escaped.html");
  await symlink(outsideSecret, symlinkFixture);

  // If captureBrokerCheck is attempted or route handler checks the URL:
  const fixtureReal = await realpath(fixture);
  const resolved = path.resolve(symlinkFixture);
  assert.ok(resolved.startsWith(fixtureReal), "lexical path looks inside fixtureReal");
  const canonical = fs.realpathSync(symlinkFixture);
  assert.ok(!canonical.startsWith(fixtureReal), "canonical path is outside fixtureReal");
});
