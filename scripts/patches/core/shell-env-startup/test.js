"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const {
  DEFER,
  applyShellEnvironmentStartup,
  matchesShellEnvironment,
} = require("./shell-env.js");
const { descriptors, patchRequiredShellEnvironment } = require("./patch.js");

// Independent reduced fixture of the signed shell loader contract.
const FIXTURE = "let load=async function(caller,timeout){var limit;let timer,abort,started=Date.now();electron.app.isPackaged||clean();" +
  "let result=await(limit=timeout,abort=new AbortController,spawnShell({interactive:!0,extraEnv:{},signal:abort.signal}));" +
  "let record={resultSource:\"load\"};logger(\"Failed to load shell env\",record);return result};";

test("the required core descriptor patches exactly one shell module", (t) => {
  assert.deepEqual(descriptors.map(({ id, phase, ciPolicy }) => ({ id, phase, ciPolicy })), [{
    id: "shell-env-startup",
    phase: "extracted-app:pre-webview",
    ciPolicy: "required-upstream",
  }]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "required-shell-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const buildDir = path.join(root, ".vite", "build");
  fs.mkdirSync(buildDir, { recursive: true });
  const file = path.join(buildDir, "early-bootstrap-1-0a1b.js");
  const drifted = FIXTURE.replace("Date.now()", "performance.now()");
  fs.writeFileSync(file, drifted);
  assert.throws(() => patchRequiredShellEnvironment(root), /intact shell environment startup function/);
  assert.equal(fs.readFileSync(file, "utf8"), drifted);
  fs.writeFileSync(file, FIXTURE);
  assert.deepEqual(patchRequiredShellEnvironment(root), { changed: true });
  const patched = fs.readFileSync(file, "utf8");
  assert.equal(patched.replace(DEFER, ""), FIXTURE);
  assert.deepEqual(patchRequiredShellEnvironment(root), { changed: false });
  fs.copyFileSync(file, path.join(buildDir, "early-bootstrap-2-2c3d.js"));
  assert.throws(() => patchRequiredShellEnvironment(root), /exactly one official shell environment module/);
  assert.equal(fs.readFileSync(file, "utf8"), patched);
});

test("deferral prevents browser initialization from losing child completion", async () => {
  async function startup(source) {
    const callbacks = [];
    let childExit = () => {};
    let completed = false;
    const context = {
      process: { platform: "linux" },
      setImmediate: (callback) => callbacks.push(callback),
      electron: { app: { isPackaged: true } },
      AbortController,
      spawnShell: () => new Promise((resolve) => { childExit = resolve; }),
      logger() {},
    };
    const load = vm.runInNewContext(`${source};load`, context);
    const result = load("startup", 5000);
    result.then(() => { completed = true; });
    // Chromium resets SIGCHLD after the initial JavaScript and its microtasks.
    await Promise.resolve();
    childExit = () => {};
    for (const callback of callbacks) callback();
    await Promise.resolve();
    childExit();
    // Observe settlement without an arbitrary wall-clock timeout. An unsettled
    // promise models the observed hang but holds no resources or live handles.
    await new Promise(setImmediate);
    return completed;
  }

  assert.equal(await startup(FIXTURE), false);
  assert.equal(await startup(applyShellEnvironmentStartup(FIXTURE)), true);
});

test("Linux shell spawn waits until the next event-loop turn", async () => {
  let tick;
  let spawned = 0;
  const context = {
    process: { platform: "linux" },
    setImmediate: (callback) => { tick = callback; },
    electron: { app: { isPackaged: true } },
    AbortController,
    spawnShell: async () => { spawned++; return { PATH: "/test/bin" }; },
    logger() {},
  };
  const load = vm.runInNewContext(`${applyShellEnvironmentStartup(FIXTURE)};load`, context);
  const result = load("startup", 5000);
  await Promise.resolve();
  assert.equal(spawned, 0);
  assert.equal(typeof tick, "function");
  tick();
  assert.deepEqual(await result, { PATH: "/test/bin" });
  assert.equal(spawned, 1);
});

test("other platforms retain immediate shell startup and failures propagate", async () => {
  const failure = new Error("shell unavailable");
  const context = {
    process: { platform: "darwin" },
    setImmediate() { throw new Error("unexpected deferral"); },
    electron: { app: { isPackaged: true } },
    AbortController,
    spawnShell: async () => { throw failure; },
  };
  const load = vm.runInNewContext(`${applyShellEnvironmentStartup(FIXTURE)};load`, context);
  await assert.rejects(load("startup", 5000), (error) => error === failure);
});

test("patch is idempotent and rejects changed, duplicate, or partial contracts", () => {
  const patched = applyShellEnvironmentStartup(FIXTURE);
  assert.equal(patched.replace(DEFER, ""), FIXTURE);
  assert.equal(applyShellEnvironmentStartup(patched), patched);
  assert.throws(() => applyShellEnvironmentStartup(FIXTURE.replace("Date.now()", "performance.now()")));
  assert.throws(() => applyShellEnvironmentStartup(FIXTURE.replace("async function(", "async function old(")));
  assert.throws(() => applyShellEnvironmentStartup(FIXTURE + FIXTURE));
  assert.throws(() => applyShellEnvironmentStartup(patched.replace("new Promise(setImmediate)", "Promise.resolve()")));
  assert.throws(() => applyShellEnvironmentStartup(DEFER + FIXTURE));
});

test("matches renamed minified bindings without depending on the original identifiers", () => {
  const renamed = FIXTURE.replace("load=async function(caller,timeout)", "$x=async function(a,b)")
    .replaceAll("started", "$s").replaceAll("electron", "$e");
  const patched = applyShellEnvironmentStartup(renamed);
  assert.equal(patched.replace(DEFER, ""), renamed);
  new vm.Script(patched);
});

test("applies to the signed official shell environment module", {
  skip: process.env.CODEX_SIGNED_EXTRACTED_APP == null,
}, (t) => {
  const signed = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, ".vite", "build");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "signed-shell-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const buildDir = path.join(root, ".vite", "build");
  fs.cpSync(signed, buildDir, { recursive: true });
  const names = fs.readdirSync(signed, { recursive: true }).filter((name) => name.endsWith(".js"));
  const read = (dir, name) => fs.readFileSync(path.join(dir, name), "utf8");
  // The production descriptor owns candidate selection across the whole tree.
  const [{ apply }] = descriptors;

  assert.deepEqual(apply(root), { changed: true });
  const changed = names.filter((name) => read(buildDir, name) !== read(signed, name));
  assert.equal(changed.length, 1);
  const patched = read(buildDir, changed[0]);
  // Compare as booleans so a failure never prints signed bundle contents.
  assert.ok(patched.replace(DEFER, "") === read(signed, changed[0]), "only the deferral is added");
  let parses = true;
  try {
    new vm.Script(patched);
  } catch {
    parses = false;
  }
  assert.ok(parses, "patched chunk parses");
  assert.deepEqual(apply(root), { changed: false });
  assert.ok(read(buildDir, changed[0]) === patched, "reapplication preserves the chunk");
});

test("only bare declarations may precede the shell loader start timestamp", () => {
  const prologue = "var limit;let timer,abort,started=Date.now();";
  assert.equal(FIXTURE.split(prologue).length, 2);
  assert.ok(applyShellEnvironmentStartup(FIXTURE).includes(`{${DEFER}${prologue}`));
  for (const drifted of [
    "var limit=probe();let timer,abort,started=Date.now();",
    "var limit;let timer=probe(),abort,started=Date.now();",
    "var limit;probe();let timer,abort,started=Date.now();",
    "var limit;let timer,abort,started=clock();",
  ]) {
    assert.throws(
      () => applyShellEnvironmentStartup(FIXTURE.replace(prologue, drifted)),
      /exactly one intact shell environment startup function/,
    );
  }
  assert.throws(
    () => applyShellEnvironmentStartup(FIXTURE + FIXTURE.replace("let load=", "let other=")),
    /exactly one intact shell environment startup function/,
  );
});

test("the yielding function must own the shell load evidence", (t) => {
  const notOwned = /does not own the shell load/;
  const loader = FIXTURE.replace("started=Date.now()", "started=clock()");
  const neighbor = "let other=async function(a,b){var c;let d,e=Date.now();electron.app.isPackaged||clean();return e};";
  for (const source of [loader + neighbor, neighbor + loader]) {
    assert.equal(matchesShellEnvironment(source), true);
    assert.throws(() => applyShellEnvironmentStartup(source), notOwned);
    // A deferral already misplaced on the neighbor is not accepted either.
    const misplaced = source.replace("var c;", `${DEFER}var c;`);
    assert.throws(() => applyShellEnvironmentStartup(misplaced), notOwned);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shell-owner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const buildDir = path.join(root, ".vite", "build");
  fs.mkdirSync(buildDir, { recursive: true });
  const file = path.join(buildDir, "early-bootstrap-1-0a1b.js");
  fs.writeFileSync(file, loader + neighbor);
  assert.throws(() => patchRequiredShellEnvironment(root), notOwned);
  assert.ok(fs.readFileSync(file, "utf8") === loader + neighbor);

  const wrapper = "let wrap=async function(a,b){let e=Date.now();electron.app.isPackaged||clean();" +
    `${loader}return e};`;
  assert.throws(() => applyShellEnvironmentStartup(wrapper), notOwned);

  const moved = (from, to) => {
    assert.equal(FIXTURE.split(from).length, 2);
    return FIXTURE.replace(from, to);
  };
  for (const source of [
    moved('logger("Failed to load shell env",record);', "") +
      'function report(){logger("Failed to load shell env")}',
    moved('logger("Failed to load shell env",record);', '/* "Failed to load shell env" */'),
    moved('let record={resultSource:"load"};', "let record=build();") +
      'function build(){let r={resultSource:"load"};return r}',
    moved("signal:abort.signal", "signal:other.signal"),
    moved("abort=new AbortController,", "abort=makeAbort(),") +
      "function makeAbort(){return new AbortController}",
  ]) {
    assert.equal(matchesShellEnvironment(source), true);
    assert.throws(() => applyShellEnvironmentStartup(source), notOwned);
  }
});
