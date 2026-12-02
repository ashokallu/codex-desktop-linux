"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const test = require("node:test");

// The model and MCP peer authority are fixtures; the app-server and its
// actual MCP item/turn notifications are real. No user profile is read.
const binary = process.env.CODEX_TASK_LIST_CLI_PROBE;
test("real app-server MCP calls recover after an account event", { skip: !binary, timeout: 30000 }, t => {
  assert.ok(path.isAbsolute(binary));
  assert.ok(fs.statSync(binary).isFile());
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-mcp-probe-"));
  t.after(() => {
    assert.equal(path.dirname(scratch), os.tmpdir());
    assert.match(path.basename(scratch), /^codex-task-mcp-probe-/);
    fs.rmSync(scratch, { recursive: true, force: false });
  });
  fs.mkdirSync(path.join(scratch, "home"), { mode: 0o700 });
  const flock = path.join(scratch, "flock");
  fs.copyFileSync("/usr/bin/flock", flock);
  fs.chmodSync(flock, 0o755);
  const result = spawnSync("bwrap", ["--unshare-all", "--clearenv", "--ro-bind", "/usr", "/usr",
    "--ro-bind", flock, "/usr/bin/flock", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind", binary, "/codex", "--dir", "/repo", "--dir", "/repo/linux-features",
    "--ro-bind", __dirname, "/repo/linux-features/live-task-list", "--bind", scratch, "/probe",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--setenv", "HOME", "/probe/home",
    "--setenv", "CODEX_HOME", "/probe/home/.codex", "--setenv", "PATH", "/usr/bin:/bin",
    "--setenv", "XDG_CONFIG_HOME", "/probe/home/.config", "--setenv", "XDG_CACHE_HOME", "/probe/home/.cache",
    "--setenv", "XDG_STATE_HOME", "/probe/home/.local/state", "--chdir", "/probe",
    "/usr/bin/node", "/repo/linux-features/live-task-list/real-mcp-app-server.fixture.js"],
  { encoding: "utf8", timeout: 25000, maxBuffer: 64 * 1024 });
  assert.equal(result.error?.code ?? null, null, "isolated MCP fixture must finish");
  assert.equal(result.status, 0, `isolated MCP fixture must succeed: ${result.stdout.trim()}`);
  const output = JSON.parse(result.stdout.trim());
  assert.equal(output.status, "completed");
  assert.equal(output.accountReset, true);
  assert.equal(output.sourceOk, true);
  assert.equal(output.observed[0]?.status, "inProgress");
  assert.equal(output.observed.at(-1)?.status, "completed");
});
