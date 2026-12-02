"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const launcher = path.resolve(__dirname, "desktop-cli-launch.mjs");

test("desktop-cli-launch preserves a failure exit when spawnSync encounters a spawn error", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cli-launch-test-"));
  try {
    const app = path.join(temp, "app");
    const resources = path.join(app, "resources");
    fs.mkdirSync(resources, { recursive: true });

    // Target codex executable does not exist (spawn error ENOENT)
    const result = spawnSync(
      process.execPath,
      ["-e", "delete process.execve; import(process.argv[1]);", launcher, "--help"],
      {
        env: { ...process.env, CODEX_LINUX_APP_DIR: app },
        encoding: "utf8",
      }
    );

    assert.notEqual(result.status, 0, "spawn error (status null) must not exit 0");
    assert.equal(result.status, 1);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("desktop-cli-launch preserves a failure exit when spawnSync child terminates on signal", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cli-launch-test-"));
  try {
    const app = path.join(temp, "app");
    const resources = path.join(app, "resources");
    fs.mkdirSync(resources, { recursive: true });

    const codexScript = path.join(resources, "codex");
    fs.writeFileSync(codexScript, "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });

    const result = spawnSync(
      process.execPath,
      ["-e", "delete process.execve; import(process.argv[1]);", launcher, "--help"],
      {
        env: { ...process.env, CODEX_LINUX_APP_DIR: app },
        encoding: "utf8",
      }
    );

    assert.notEqual(result.status, 0, "signal termination (status null) must not exit 0");
    const expectedSigtermExit = 128 + (os.constants?.signals?.SIGTERM ?? 15);
    assert.equal(result.status, expectedSigtermExit, "SIGTERM must map to standard signal exit code");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("desktop-cli-launch preserves exit code 0 when spawnSync child succeeds", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cli-launch-test-"));
  try {
    const app = path.join(temp, "app");
    const resources = path.join(app, "resources");
    fs.mkdirSync(resources, { recursive: true });

    const codexScript = path.join(resources, "codex");
    fs.writeFileSync(codexScript, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const result = spawnSync(
      process.execPath,
      ["-e", "delete process.execve; import(process.argv[1]);", launcher, "--help"],
      {
        env: { ...process.env, CODEX_LINUX_APP_DIR: app },
        encoding: "utf8",
      }
    );

    assert.equal(result.status, 0, "successful child must exit 0");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
