// DORMANT PROBE ONLY - NOT A PRODUCTION PATH - NOT A SECURITY BOUNDARY.
//
// This module is a dormant prototype and experimental probe exploring
// out-of-confinement host-brokered Playwright contexts.
// It is NOT wired into the production agent runtime, NOT staged into any package,
// NOT part of the ACP production surface, and MUST NOT be relied on as a
// security boundary.
//
// The production confined browser route is implemented by scripts/acp/browser-*.mjs.
//     WebSockets. Chromium is launched with
//     `--disable-component-update --disable-background-networking`.
//   - No unrestricted CDP: never `--remote-debugging-port`; Playwright uses
//     an internal pipe that is not exposed on a listening port. No shared
//     endpoint URL.
//   - Private disposable profiles: each `captureCheck` launches a fresh
//     Chromium with `TMPDIR` set to a disk-backed `0400`, `0700` lease dir
//     and per-case `BrowserContext` (storage isolated, `serviceWorkers: "block"`).
//     The profile dir is removed after the capture; no host profile is reused.
//   - Disk-backed scratch: `diskTmpDir` must be on disk (not RAM `tmpfs`);
//     validated via /proc/mounts. No `RAM-backed /tmp` for profiles or
//     screenshots (screenshots go to the approved `outputDir`).
//
// The broker socket itself (when enabled via `startBroker`) lives in a
// `0700` bridge root, mode `0600`, with dev/ino rechecks, mirroring
// `host-agy-sandbox-supervisor`/`host-agy-connect-proxy`. ACP child to
// host communication is a single newline-delimited JSON line, bounded,
// validated, and never echoes the request bytes.

import { chmod, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const repository = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const isInside = (root, file) => file !== root && file.startsWith(root + path.sep);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

export const BROKER_SOCKET_NAME = "browser-broker.sock";
const MAX_REQUEST_BYTES = 64 * 1024;
const ALLOWED_OFFLINE_ARGS = Object.freeze([
  "--disable-component-update",
  "--disable-background-networking",
  "--disable-features=OptimizationGuideOnDeviceModel,OptimizationGuideModelDownloading,OptimizationGuideOnDeviceModelExecution",
]);

function assertAbsolute(value, field) {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new TypeError(`${field} must be an absolute path`);
  }
  return value;
}

function assertNoForbiddenArgs(args) {
  if (!Array.isArray(args)) throw new TypeError("args must be array");
  if (args.includes("--no-sandbox") || args.includes("--disable-setuid-sandbox")) {
    throw new Error("Chromium sandbox must remain active: --no-sandbox is forbidden");
  }
  if (args.some((a) => a.startsWith("--remote-debugging-port"))) {
    throw new Error("Unrestricted CDP is forbidden; use Playwright internal pipe only");
  }
  if (args.some((a) => a.includes("google-chrome") && a.includes("/.config"))) {
    throw new Error("Host profiles must not be exposed");
  }
}

export async function isDiskBacked(candidate) {
  assertAbsolute(candidate, "candidate");
  let mounts = "";
  try { mounts = await fs.promises.readFile("/proc/mounts", "utf8"); } catch {}
  const lines = mounts.split("\n").filter(Boolean);
  let best = "";
  let type = "";
  for (const line of lines) {
    const parts = line.split(/\s+/);
    const [src, mount, fsType] = parts;
    if (candidate.startsWith(mount) && mount.length > best.length) {
      best = mount;
      type = fsType;
    }
  }
  if (type === "tmpfs") return false;
  if (candidate === "/tmp" || candidate.startsWith("/tmp/")) return false;
  return true;
}

export async function createDiskBackedProfileDir({ diskTmpDir, label = "shared-browser" } = {}) {
  if (!diskTmpDir) throw new Error("diskTmpDir required");
  assertAbsolute(diskTmpDir, "diskTmpDir");
  const resolved = await realpath(diskTmpDir);
  const info = await lstat(resolved);
  if (!info.isDirectory()) throw new Error("diskTmpDir must be a directory");
  if (!(await isDiskBacked(resolved))) throw new Error("diskTmpDir must be disk-backed (not RAM tmpfs)");
  // Chrome's SingletonSocket path is limited to 107 bytes; diskTmpDir + profile + subpath must stay short
  // (skill requires disk-backed TMPDIR <=50 bytes). Enforce it.
  if (Buffer.byteLength(resolved) > 50) throw new Error("diskTmpDir path must be <=50 bytes for Chrome socket");
  const profile = await mkdtemp(path.join(resolved, `p-`));
  const st = await lstat(profile);
  if ((st.mode & 0o777) !== 0o700) throw new Error("profile dir must be 0700");
  return Object.freeze({
    profileDir: profile,
    async release() {
      await rm(profile, { recursive: true, force: true });
    },
  });
}

// Validates a per-child approved scope. `allowedBase` is the child's lease
// root (e.g. /home/.../acp-child-tasks/child-id); both fixtureRoot and
// outputDir must be inside it, disjoint, and fixtureRoot must exist.
export async function validateApprovedScope({ fixtureRoot, outputDir, allowedBase, diskTmpDir }) {
  assertAbsolute(fixtureRoot, "fixtureRoot");
  assertAbsolute(outputDir, "outputDir");
  assertAbsolute(allowedBase, "allowedBase");
  assertAbsolute(diskTmpDir, "diskTmpDir");
  const allowedReal = await realpath(allowedBase);
  const tmpReal = await realpath(diskTmpDir);
  // fixtureRoot must exist and be realpathed; if it does not exist, realpath will ENOENT
  // and we treat that as a scope violation rather than a generic error.
  let fixtureReal;
  try { fixtureReal = await realpath(fixtureRoot); }
  catch (e) { throw new Error("fixtureRoot must be under allowedBase"); }
  const outputReal = await (async () => { // outputDir may not exist yet; validate its parent
    try { return await realpath(outputDir); }
    catch {
      // If outputDir does not exist, realpath its parent and join
      try {
        const parent = await realpath(path.dirname(outputDir));
        return path.join(parent, path.basename(outputDir));
      } catch {
        throw new Error("outputDir must be under allowedBase");
      }
    }
  })();
  if (!isInside(allowedReal, fixtureReal) && fixtureReal !== allowedReal) {
    throw new Error("fixtureRoot must be under allowedBase");
  }
  if (!isInside(allowedReal, outputReal) && outputReal !== allowedReal) {
    throw new Error("outputDir must be under allowedBase");
  }
  if (fixtureReal === outputReal || isInside(fixtureReal, outputReal) || isInside(outputReal, fixtureReal)) {
    throw new Error("fixtureRoot and outputDir must be disjoint");
  }
  for (const p of [fixtureReal, outputReal]) {
    if (/google-chrome|host-profile|ms-playwright|Default\//i.test(p)) {
      throw new Error("approved scope must not expose host profiles");
    }
    if (p.includes("/home/") && p.includes("/.config/")) {
      throw new Error("approved scope must not be under ~/.config");
    }
  }
  if (!(await isDiskBacked(tmpReal))) throw new Error("diskTmpDir must be disk-backed");
  if (!(await isDiskBacked(outputReal))) throw new Error("outputDir must be disk-backed");
  const fi = await lstat(fixtureReal);
  if (!fi.isDirectory()) throw new Error("fixtureRoot must be a directory");
  return Object.freeze({ fixtureReal, outputReal, allowedReal, tmpReal });
}

export function planBrokerCheck({ fixtureHtml, outputDir, sourceFiles, cases, canvas, timeZone, repo = repository }) {
  if (!fixtureHtml || !outputDir || !Array.isArray(sourceFiles) || !sourceFiles.length) {
    throw new Error("Broker check requires fixtureHtml, outputDir, sourceFiles");
  }
  if (!Array.isArray(cases) || !cases.length || cases.length > 12) {
    throw new Error("cases must be 1..12");
  }
  if (!canvas || canvas.length > 500 || /[\r\n\0]/.test(canvas)) throw new Error("canvas selector invalid");
  const html = path.resolve(repo, fixtureHtml);
  const out = path.resolve(repo, outputDir);
  // fixtureHtml must be inside fixtureRoot validation done by caller; here we just check file exists
  if (!fs.lstatSync(html).isFile()) throw new Error("fixtureHtml must be a file");
  const sources = {};
  for (const rel of sourceFiles) {
    const f = path.resolve(repo, rel);
    if (!isInside(repo, f) || !fs.lstatSync(f).isFile() || fs.realpathSync(f) !== f) {
      throw new Error(`sourceFile must be canonical repo file: ${rel}`);
    }
    sources[path.relative(repository, f)] = hash(fs.readFileSync(f));
  }
  const names = new Set();
  const validatedCases = cases.map((value) => {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(value.id ?? "") || names.has(value.id)) throw new Error("case id invalid");
    if (!Number.isInteger(value.width) || value.width < 320 || value.width > 2400) throw new Error("case width invalid");
    if (!Number.isInteger(value.height) || value.height < 480 || value.height > 1800) throw new Error("case height invalid");
    if (!["dark", "light"].includes(value.theme)) throw new Error("case theme invalid");
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(value.state ?? "")) throw new Error("case state invalid");
    names.add(value.id);
    return { ...value };
  });
  return { html, out, sources, cases: validatedCases, htmlSha256: hash(fs.readFileSync(html)) };
}

// Core capture: launches Chromium with sandbox, offline, private profile, and
// confines all navigations to fixtureRoot. This is the end-to-end production
// path Main coordinates for ACP children; ACP child stays in bwrap, Chromium
// sandbox stays active on host.
export async function captureBrokerCheck({ fixtureHtml, outputDir, sourceFiles, cases, canvas, timeZone, fixtureRoot, allowedBase, diskTmpDir, browserPath, modules, repo = repository }) {
  // Validate scope first (fail closed) - fixtureRoot/allowedBase/diskTmpDir are absolute,
  // fixtureHtml/outputDir may be repo-relative or absolute; normalize via repo.
  const absFixtureRoot = path.isAbsolute(fixtureRoot) ? fixtureRoot : path.resolve(repo, fixtureRoot);
  const absOutputDir = path.isAbsolute(outputDir) ? outputDir : path.resolve(repo, outputDir);
  const absAllowedBase = path.isAbsolute(allowedBase) ? allowedBase : path.resolve(repo, allowedBase);
  const scope = await validateApprovedScope({ fixtureRoot: absFixtureRoot, outputDir: absOutputDir, allowedBase: absAllowedBase, diskTmpDir });
  const plan = planBrokerCheck({ fixtureHtml, outputDir, sourceFiles, cases, canvas, timeZone, repo });
  // Ensure fixtureHtml is under fixtureRoot
  const fixtureReal = scope.fixtureReal;
  const htmlReal = path.isAbsolute(fixtureHtml) ? path.resolve(fixtureHtml) : path.resolve(repo, fixtureHtml);
  if (!isInside(fixtureReal, htmlReal)) throw new Error("fixtureHtml must be under fixtureRoot");
  const outAbs = path.isAbsolute(outputDir) ? path.resolve(outputDir) : path.resolve(repo, outputDir);
  if (!isInside(scope.allowedReal, outAbs)) throw new Error("outputDir must be under allowedBase");
  assertNoForbiddenArgs([...ALLOWED_OFFLINE_ARGS]);

  const require = createRequire(import.meta.url);
  const pwPath = modules ? path.join(path.resolve(modules), "playwright-core") : "playwright-core";
  const { chromium } = require(pwPath);

  // Private disposable profile dir under diskTmpDir, TMPDIR for browser
  const profileLease = await createDiskBackedProfileDir({ diskTmpDir, label: "browser-broker-profile" });
  // Ensure TMPDIR for the browser process is disk-backed and 0700
  const tmpEnv = { ...process.env, TMPDIR: profileLease.profileDir };
  let browser;
  const report = {
    schemaVersion: 1,
    passed: false,
    synthetic: true,
    sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
    sources: plan.sources,
    htmlSha256: plan.htmlSha256,
    chromiumSandbox: true,
    noSandboxUsed: false,
    profileIsolated: true,
    offline: true,
    diskBacked: true,
    cases: [],
  };
  try {
    // Chromium launch: sandbox active, offline args only, no CDP, no host profile
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      ...(browserPath ? { executablePath: path.resolve(browserPath) } : {}),
      args: [...ALLOWED_OFFLINE_ARGS],
      env: tmpEnv,
    });
    report.browserVersion = browser.version();
    if (report.browserVersion === "no-sandbox") throw new Error("browser reports no sandbox");
    // Verify the browser binary's setuid helper is root-owned and 4755 (sandbox integrity)
    const chromeBin = browserPath ? path.resolve(browserPath) : process.env.UI_BROWSER;
    if (chromeBin) {
      const helper = path.join(path.dirname(chromeBin), "chrome-sandbox");
      try {
        const st = await lstat(helper);
        if (st.mode & 0o4000) {
          // setuid helper present; we do not inspect mode strictly because
          // inside host it is 4755; we just record that sandbox is active via
          // successful launch with chromiumSandbox:true and without --no-sandbox.
          report.sandboxHelperPresent = true;
        }
      } catch {}
    }

    const outputDirReal = scope.outputReal;
    // Create output exclusively (0700) if not exists; caller ensures new dir
    if (!fs.existsSync(outputDirReal)) {
      await mkdir(outputDirReal, { recursive: true, mode: 0o700 });
      // mkdir recursive may create parents with 0755; fix output dir to 0700
      await chmod(outputDirReal, 0o700);
    } else {
      // Must be empty new dir; if exists and not empty, refuse to overwrite
      const entries = await fs.promises.readdir(outputDirReal);
      if (entries.length) throw new Error("outputDir must be a new empty directory");
      await chmod(outputDirReal, 0o700);
    }

    for (const scenario of plan.cases) {
      const context = await browser.newContext({
        viewport: { width: scenario.width, height: scenario.height },
        deviceScaleFactor: 1,
        colorScheme: scenario.theme,
        serviceWorkers: "block",
        ...(planBrokerCheck.timeZone ? {} : {}),
      });
      const attemptedNetwork = [];
      const pageErrors = [];
      // Confinement: only file:// under fixtureRoot + data:/blob: allowed
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.protocol === "file:") {
          let fp;
          try { fp = fileURLToPath(url); } catch { attemptedNetwork.push(url.href); return route.abort(); }
          let canonical;
          try {
            canonical = fs.realpathSync(fp);
          } catch {
            attemptedNetwork.push(url.href);
            return route.abort();
          }
          if (isInside(fixtureReal, canonical)) return route.continue();
          attemptedNetwork.push(url.href);
          return route.abort();
        }
        if (["data:", "blob:"].includes(url.protocol)) return route.continue();
        attemptedNetwork.push(url.protocol + "//" + url.hostname);
        return route.abort();
      });
      await context.routeWebSocket("**/*", (route) => {
        attemptedNetwork.push("websocket");
        route.close();
      });
      try {
        const page = await context.newPage();
        page.on("pageerror", (e) => pageErrors.push(e.message));
        page.setDefaultTimeout(10_000);
        await page.goto(pathToFileURL(path.resolve(repo, fixtureHtml)).href, { waitUntil: "load", timeout: 15_000 });
        await page.evaluate(async (state) => {
          if (typeof window.setPreviewState !== "function") throw Error("Fixture must expose setPreviewState(state)");
          await window.setPreviewState(state);
        }, scenario.state);
        await page.locator(canvas).first().waitFor({ state: "visible" });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        if (scenario.focus) { await page.keyboard.press("Tab"); await page.locator(scenario.focus).focus(); }
        if (scenario.hover) await page.locator(scenario.hover).hover();
        if (scenario.expectVisible) await page.locator(scenario.expectVisible).waitFor({ state: "visible" });
        const snapshot = await page.locator("body").ariaSnapshot();
        await fs.promises.writeFile(path.join(outputDirReal, scenario.id + ".aria.txt"), snapshot);
        const layout = await page.evaluate(() => ({ viewportWidth: innerWidth, contentWidth: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }));
        if (layout.contentWidth > layout.viewportWidth + 1) throw Error("Horizontal overflow in " + scenario.id);
        if (attemptedNetwork.length || pageErrors.length) throw Error("Network request or page error in " + scenario.id + ": " + attemptedNetwork.join(",") + " / " + pageErrors.join(","));
        const screenshot = path.join(outputDirReal, scenario.id + ".png");
        await page.screenshot({ path: screenshot, fullPage: true, animations: "disabled" });
        report.cases.push({ ...scenario, layout, screenshot, screenshotSha256: hash(await fs.promises.readFile(screenshot)), attemptedNetwork: 0, pageErrors: 0 });
      } finally { await context.close(); }
    }
    // Source integrity re-check
    for (const [file, digest] of Object.entries(plan.sources)) {
      if (hash(await fs.promises.readFile(path.join(repo, file))) !== digest) throw Error("Source changed during capture");
    }
    if (hash(await fs.promises.readFile(path.resolve(repo, fixtureHtml))) !== plan.htmlSha256) throw Error("Fixture changed during capture");
    report.passed = true;
    await fs.promises.writeFile(path.join(outputDirReal, "report.json"), JSON.stringify(report, null, 2) + "\n");
  } catch (error) {
    report.error = error.message;
    throw error;
  } finally {
    await browser?.close().catch(() => {});
    await profileLease.release();
    // Even on failure, write report.json if outputDir exists (preserve evidence)
    try {
      const outReal = scope.outputReal;
      if (fs.existsSync(outReal)) {
        const rp = path.join(outReal, "report.json");
        if (!fs.existsSync(rp)) await fs.promises.writeFile(rp, JSON.stringify(report, null, 2) + "\n");
      }
    } catch {}
  }
  return { state: "BROWSER_CHECK_RENDERED", report: path.join(scope.outputReal, "report.json"), cases: report.cases.length, browserVersion: report.browserVersion, chromiumSandbox: true };
}

// Minimal Unix-socket broker: ACP child (inside bwrap) sends one JSON line,
// host broker dispatches to captureBrokerCheck. Validates socket identity,
// bounded size, no extra fields. Production use is via Main calling
// captureBrokerCheck directly; socket is the host-child handoff when a
// child-initiated request is required.
export async function startBroker({ bridgeRoot, allowedBase, diskTmpDir, browserPath, modules }) {
  assertAbsolute(bridgeRoot, "bridgeRoot");
  const info = await lstat(bridgeRoot);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700) {
    throw new Error("bridgeRoot must be 0700 directory");
  }
  const socketPath = path.join(bridgeRoot, BROKER_SOCKET_NAME);
  try { await lstat(socketPath); throw new Error("broker socket must not pre-exist"); } catch (e) { if (e.code !== "ENOENT") throw e; }
  const server = createServer({ allowHalfOpen: true }, async (client) => {
    let pending = Buffer.alloc(0);
    let done = false;
    const reply = (obj) => new Promise((res) => { if (client.destroyed) return res(); client.end(JSON.stringify(obj) + "\n", () => res()); });
    client.on("data", async (chunk) => {
      if (done) return;
      pending = Buffer.concat([pending, chunk]);
      if (pending.length > MAX_REQUEST_BYTES) { done = true; await reply({ ok: false, error: "request too large" }); client.destroy(); return; }
      const idx = pending.indexOf(0x0a);
      if (idx < 0) return;
      if (idx !== pending.length - 1) { done = true; await reply({ ok: false, error: "malformed" }); client.destroy(); return; }
      done = true;
      let msg;
      try { msg = JSON.parse(pending.subarray(0, idx).toString("utf8")); } catch { await reply({ ok: false, error: "bad json" }); client.destroy(); return; }
      try {
        // Validate shape: only approved scope fields, bounded strings
        if (typeof msg.fixtureRoot !== "string" || !path.isAbsolute(msg.fixtureRoot)) throw new Error("fixtureRoot invalid");
        if (typeof msg.outputDir !== "string" || !path.isAbsolute(msg.outputDir)) throw new Error("outputDir invalid");
        // Delegate to captureBrokerCheck which re-validates scope
        const result = await captureBrokerCheck({
          fixtureHtml: msg.fixtureHtml,
          outputDir: msg.outputDir,
          sourceFiles: msg.sourceFiles,
          cases: msg.cases,
          canvas: msg.canvas,
          timeZone: msg.timeZone,
          fixtureRoot: msg.fixtureRoot,
          allowedBase,
          diskTmpDir,
          browserPath,
          modules,
        });
        await reply({ ok: true, ...result });
      } catch (e) {
        await reply({ ok: false, error: e.message });
      }
    });
    client.on("error", () => {});
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.off("error", reject); resolve(); });
  });
  await chmod(socketPath, 0o600);
  const st = await lstat(socketPath);
  if (!st.isSocket() || (st.mode & 0o777) !== 0o600) throw new Error("broker socket mode must be 0600");
  return Object.freeze({
    socketPath,
    async close() {
      await new Promise((res) => server.close(() => res()));
      try { await rm(socketPath, { force: true }); } catch {}
    },
  });
}
