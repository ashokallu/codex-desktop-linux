import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, mkdir, lstat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import {
  ACP_SANDBOX_REQUIRED,
  CHROMIUM_SANDBOX_FORBIDDEN,
  TWO_LAYER_BWRAP_CHROME_BLOCKER,
  MINIMAL_VIABLE_PATH,
  validateAcpSandboxArgs,
  validateChromiumLaunch,
  createPrivateProfile,
  isDiskBacked,
  probeTwoLayerSandbox,
  launchSharedBrowser,
} from "./host-shared-browser.mjs";

test("ACP sandbox validation requires both layers", () => {
  const good = [...ACP_SANDBOX_REQUIRED, "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"];
  assert.equal(validateAcpSandboxArgs(good), true);
  for (const flag of ACP_SANDBOX_REQUIRED) {
    const bad = good.filter((a) => a !== flag);
    assert.throws(() => validateAcpSandboxArgs(bad), /ACP sandbox requires/);
  }
  assert.throws(() => validateAcpSandboxArgs(good.filter((a) => a !== "/proc")), /--proc/);
  assert.throws(() => validateAcpSandboxArgs([...good, "--remote-debugging-port=9222"]), /unrestricted CDP/);
  assert.throws(() => validateAcpSandboxArgs([...good, "--ro-bind", "/home/sandbox/.config/google-chrome", "/opt/profile"]), /host browser profiles/);
});

test("Chromium validation forbids --no-sandbox and CDP", () => {
  assert.equal(validateChromiumLaunch({ chromiumSandbox: true, headless: true, args: [] }), true);
  for (const flag of CHROMIUM_SANDBOX_FORBIDDEN) {
    assert.throws(() => validateChromiumLaunch({ chromiumSandbox: true, headless: true, args: [flag] }), /must remain active/);
  }
  assert.throws(() => validateChromiumLaunch({ chromiumSandbox: false, headless: true, args: [] }), /must remain active/);
  assert.throws(() => validateChromiumLaunch({ chromiumSandbox: true, headless: true, args: ["--remote-debugging-port=9222"] }), /Unrestricted CDP/);
  assert.throws(() => validateChromiumLaunch({ chromiumSandbox: true, headless: true, args: ["--user-data-dir=/home/sandbox/.config/google-chrome/Default"] }), /Host profiles/);
});

test("private disposable profiles are disk-backed, 0700, and not host profiles", async (t) => {
  // The process temporary directory is not RAM-backed on every host: CI points
  // it at a disk cache. The RAM-backed case therefore uses the shared memory
  // filesystem, which is a tmpfs on every Linux host.
  const ramBase = existsSync("/dev/shm")
    ? await mkdtemp(path.join("/dev/shm", "shared-browser-test-")) : null;
  // /tmp is refused as RAM-backed by the rule, not by the mount table.
  assert.equal(await isDiskBacked("/tmp"), false, "/tmp is RAM-backed and must be rejected");
  // For the positive case we create a dir under $HOME/.cache which is disk-backed.
  const homeCache = path.join(os.homedir(), ".cache", "acp-shared-browser-test");
  await mkdir(homeCache, { recursive: true, mode: 0o700 });
  t.after(async () => {
    await rm(homeCache, { recursive: true, force: true });
    if (ramBase !== null) await rm(ramBase, { recursive: true, force: true });
  });
  // Creating under a RAM-backed base must fail closed.
  if (ramBase !== null) {
    assert.equal(await isDiskBacked(ramBase), false, "a tmpfs base is RAM-backed");
    await assert.rejects(() => createPrivateProfile({ baseDir: ramBase }), /disk-backed/);
  }
  // Creating under disk-backed base succeeds.
  const profile = await createPrivateProfile({ baseDir: homeCache, label: "test" });
  try {
    assert.ok(profile.profileDir.startsWith(homeCache));
    const st = await lstat(profile.profileDir);
    assert.equal(st.mode & 0o777, 0o700);
    assert.equal((await isDiskBacked(homeCache)), true);
    // Release removes it.
    await profile.release();
    await assert.rejects(() => lstat(profile.profileDir), { code: "ENOENT" });
  } catch (e) {
    await profile.release().catch(() => {});
    throw e;
  }
});

test("probeTwoLayerSandbox fails closed with typed blocker or reports proven isolation", async () => {
  const result = await probeTwoLayerSandbox({ timeoutMs: 15_000 });
  if (!result.ok) {
    assert.ok(result.blocker && typeof result.blocker === "string", "expected a typed blocker string");
  } else {
    assert.equal(result.ok, true);
    assert.ok(result.evidence, "expected evidence on success");
  }
});

test("launchSharedBrowser fails closed without weakening isolation", async (t) => {
  await assert.rejects(
    () => launchSharedBrowser({ fixtureRoot: "/tmp/fixtures", diskTmpDir: path.join(os.homedir(), ".cache"), browserPath: "/opt/google/chrome/google-chrome" }),
    (e) => e.code === "SHARED_BROWSER_TWO_LAYER_BLOCKED",
  );
  // Also rejects host-profile fixture roots that are not disk-backed if probe passed,
  // but with blocker it throws before profile creation, so this is a secondary check:
  // Ensure the minimal viable path documents the non-weakening guarantees.
  assert.ok(MINIMAL_VIABLE_PATH.topology.includes("outside"));
  for (const guarantee of MINIMAL_VIABLE_PATH.guarantees) {
    assert.ok(typeof guarantee === "string" && guarantee.length > 10, guarantee);
  }
  assert.ok(MINIMAL_VIABLE_PATH.guarantees.some((g) => g.toLowerCase().includes("chromium renderer sandbox")));
  assert.ok(MINIMAL_VIABLE_PATH.guarantees.some((g) => g.toLowerCase().includes("offline")));
  assert.ok(MINIMAL_VIABLE_PATH.guarantees.some((g) => g.toLowerCase().includes("disk-backed")));
});

test("guard: dormant shared-browser prototype is outside production paths", async () => {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(currentDir, "../..");
  // The prototype and its broker. Both are probe-only and neither may be
  // reached from a production module.
  const prototypeNames = ["host-shared-browser.mjs", "host-shared-browser-broker.mjs"];

  // 1. The feature descriptor must exist, and it must not stage the
  //    prototype. A missing descriptor is a failure, not a skipped check.
  const featureJsonPath = path.join(currentDir, "feature.json");
  assert.ok(existsSync(featureJsonPath), "the feature descriptor must exist");
  const featureJson = readFileSync(featureJsonPath, "utf8");
  for (const name of prototypeNames) {
    assert.ok(!featureJson.includes(name), `feature.json must not reference ${name}`);
  }

  // 2. The staged core file list must exist, and it must not name the
  //    prototype. The list that the feature stages is the one that decides
  //    what a package carries.
  const coreFilesPath = path.join(currentDir, "acp-core-files.txt");
  assert.ok(existsSync(coreFilesPath), "the staged core file list must exist");
  const coreFiles = readFileSync(coreFilesPath, "utf8");
  for (const name of prototypeNames) {
    assert.ok(!coreFiles.includes(name), `acp-core-files.txt must not reference ${name}`);
  }

  // 3. No production module may reach the prototype through its imports.
  //    The scan follows relative imports transitively, so a module that only
  //    reaches the prototype through another module is found as well.
  const productionFiles = [];
  for (const dir of [path.join(repoRoot, "scripts", "acp"), currentDir]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".mjs") && !name.endsWith(".js")) continue;
      if (name.endsWith(".test.mjs") || name.endsWith(".test.js")) continue;
      if (prototypeNames.includes(name)) continue;
      productionFiles.push(path.join(dir, name));
    }
  }
  assert.ok(productionFiles.length > 0, "the production module set must not be empty");
  const reached = new Set();
  const seen = new Set();
  const stack = [...productionFiles];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    let source = "";
    try { source = readFileSync(file, "utf8"); } catch { continue; }
    for (const specifier of importSpecifiers(source)) {
      if (!specifier.startsWith(".")) continue;
      const target = path.resolve(path.dirname(file), specifier);
      reached.add(path.basename(target));
      if (!seen.has(target) && existsSync(target)) stack.push(target);
    }
  }
  for (const name of prototypeNames) {
    assert.ok(!reached.has(name), `no production module may import ${name}`);
  }

  // 4. No runtime identity list may name the prototype. The runtime digests
  //    list the modules a runtime may load, so a prototype named there would
  //    make it a runtime dependency.
  const identityFiles = readdirSync(currentDir)
    .filter((name) => name.startsWith("host-") && name.endsWith(".mjs") && !name.endsWith(".test.mjs"));
  assert.ok(identityFiles.length > 0, "the runtime identity list set must not be empty");
  for (const name of identityFiles) {
    const source = readFileSync(path.join(currentDir, name), "utf8");
    for (const prototype of prototypeNames) {
      assert.ok(!source.includes(prototype),
        `${name} must not name ${prototype} in a runtime identity list`);
    }
  }
});

// The relative import specifiers of one module. A dynamic import with a
// computed path cannot be resolved statically, so the scan covers the literal
// specifiers a module names.
function importSpecifiers(source) {
  const specifiers = [];
  const pattern = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;
  let match = pattern.exec(source);
  while (match !== null) {
    specifiers.push(match[1]);
    match = pattern.exec(source);
  }
  return specifiers;
}

test("the prototype refuses a scope escape when it is actually invoked", async (t) => {
  // The guard above proves the prototype is unreachable from production. This
  // test invokes it, so the escape check is the prototype's own refusal and
  // not a restatement of the path arithmetic.
  const { captureBrokerCheck } = await import("./host-shared-browser-broker.mjs");
  const base = await mkdtemp(path.join(os.homedir(), ".cache", "shared-browser-guard-"));
  t.after(async () => { await rm(base, { recursive: true, force: true }); });
  const allowed = path.join(base, "allowed");
  const outside = path.join(base, "outside");
  const output = path.join(allowed, "output");
  const tmp = path.join(allowed, "tmp");
  for (const directory of [allowed, outside, output, tmp]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  const fixture = path.join(outside, "escaped.html");
  await writeFile(fixture, "<p>outside</p>");
  await assert.rejects(() => captureBrokerCheck({
    fixtureHtml: fixture,
    outputDir: output,
    sourceFiles: [],
    cases: [{ id: "case", width: 800, height: 600, theme: "light", state: "default" }],
    canvas: null,
    fixtureRoot: outside,
    allowedBase: allowed,
    diskTmpDir: tmp,
    browserPath: "/opt/google/chrome/chrome",
  }), /fixtureRoot must be under allowedBase/);
});

test("helpers never allow extra network or other agents' files via CDP", () => {
  // Any use of unrestricted CDP is rejected in both validators.
  assert.throws(() => validateAcpSandboxArgs([...ACP_SANDBOX_REQUIRED, "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--remote-debugging-port=9222"]), /unrestricted CDP/);
  assert.throws(() => validateChromiumLaunch({ chromiumSandbox: true, headless: true, args: ["--remote-debugging-port"] }), /Unrestricted CDP/);
});
