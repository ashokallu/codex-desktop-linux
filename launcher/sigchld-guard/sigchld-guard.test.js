"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const SOURCE = path.join(__dirname, "sigchld-guard.c");
const DRIVER = path.join(__dirname, "sigchld-guard-test-driver.c");
const GUARD_NAME = "libcodex-sigchld-guard.so";
const CFLAGS = ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror"];
const NOTICE = /codex-desktop sigchld-guard: kept the SA_RESTART SIGCHLD handler/;

function compiler() {
  for (const candidate of [process.env.CC, "cc", "gcc", "clang"]) {
    if (!candidate) continue;
    const probe = childProcess.spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  assert.fail("a C compiler (cc, gcc, or clang) is required to test the SIGCHLD guard");
}

function compile(cc, args) {
  const result = childProcess.spawnSync(cc, args, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

function buildFixtures(t) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sigchld-guard-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const cc = compiler();
  const guard = path.join(scratch, GUARD_NAME);
  const driver = path.join(scratch, "driver");
  const other = path.join(scratch, "libother-preload.so");
  const otherSource = path.join(scratch, "other.c");
  fs.writeFileSync(otherSource, "int codex_other_preload_marker(void) { return 1; }\n");
  compile(cc, [...CFLAGS, "-fPIC", "-shared", "-fvisibility=hidden", "-o", guard, SOURCE, "-ldl"]);
  compile(cc, [...CFLAGS, "-o", driver, DRIVER]);
  compile(cc, [...CFLAGS, "-fPIC", "-shared", "-o", other, otherSource]);
  return { guard, driver, other };
}

function run(driver, mode, env = {}) {
  const result = childProcess.spawnSync(driver, [mode], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
  assert.equal(result.status, 0, `${mode}: ${result.stderr}`);
  return { stdout: result.stdout.trim(), stderr: result.stderr };
}

test("guard keeps the SA_RESTART SIGCHLD handler when a no-op tries to replace it", (t) => {
  const { guard, driver } = buildFixtures(t);

  // Without the guard the driver reproduces the upstream fault exactly.
  assert.equal(run(driver, "libuv-first").stdout, "noop");

  const guarded = run(driver, "libuv-first", { LD_PRELOAD: guard });
  assert.equal(guarded.stdout, "libuv-like");
  assert.match(guarded.stderr, NOTICE);

  const quiet = run(driver, "libuv-first", { LD_PRELOAD: guard, CODEX_LINUX_SIGCHLD_GUARD_QUIET: "1" });
  assert.equal(quiet.stdout, "libuv-like");
  assert.equal(quiet.stderr, "");
});

test("guard passes through every other SIGCHLD disposition change", (t) => {
  const { guard, driver } = buildFixtures(t);
  for (const [mode, expected] of [
    ["noop-first", "libuv-like"],
    ["reset", "default"],
    ["ignore", "ignore"],
  ]) {
    assert.equal(run(driver, mode).stdout, expected, `${mode} without guard`);
    const guarded = run(driver, mode, { LD_PRELOAD: guard });
    assert.equal(guarded.stdout, expected, `${mode} with guard`);
    assert.equal(guarded.stderr, "", `${mode} must not trigger the guard`);
  }
});

test("guard lets the retained handler reap a child that exits after the no-op attempt", (t) => {
  const { guard, driver } = buildFixtures(t);
  // Without the guard nothing reaps the child: it stays a zombie until the
  // driver's explicit waitpid collects it and reports the child's PID.
  assert.match(run(driver, "reap").stdout, /^zombie waited=[1-9][0-9]*$/);
  const guarded = run(driver, "reap", { LD_PRELOAD: guard });
  assert.equal(guarded.stdout, "reaped previous=libuv-like");
});

test("guard removes only its own entry from LD_PRELOAD before children inherit it", (t) => {
  const { guard, driver, other } = buildFixtures(t);
  assert.equal(run(driver, "env").stdout, "<unset>");
  assert.equal(run(driver, "env", { LD_PRELOAD: guard }).stdout, "<unset>");
  assert.equal(run(driver, "env", { LD_PRELOAD: `${guard}:${other}` }).stdout, other);
  assert.equal(run(driver, "env", { LD_PRELOAD: `${other} ${guard}` }).stdout, other);
  assert.equal(run(driver, "env", { LD_PRELOAD: other }).stdout, other);
});
