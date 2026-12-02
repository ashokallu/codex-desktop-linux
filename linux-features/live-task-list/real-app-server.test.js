"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const test = require("node:test");

// An explicit binary opt-in keeps the normal suite independent of the user's
// installation. The fixture has a private profile and a network namespace;
// its model and policy responses are synthetic, not production authorization.
const binary = process.env.CODEX_TASK_LIST_CLI_PROBE;
test("the real app server can call the internal task-list ingress", { skip: !binary, timeout: 30000 }, t => {
  assert.ok(path.isAbsolute(binary));
  assert.ok(fs.statSync(binary).isFile());
  for (const policy of ["deny", "allow"]) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-cli-probe-"));
    t.after(() => {
      assert.equal(path.dirname(scratch), os.tmpdir());
      assert.match(path.basename(scratch), /^codex-task-cli-probe-/);
      fs.rmSync(scratch, { recursive: true, force: false });
    });
    fs.mkdirSync(path.join(scratch, "home"), { mode: 0o700 });
    // The user namespace maps host root-owned files to nobody, which the
    // production lock helper correctly rejects. Give this isolated fixture
    // its own user-owned copy of the system helper instead of weakening the
    // store's executable ownership check.
    const flock = path.join(scratch, "flock");
    fs.copyFileSync("/usr/bin/flock", flock);
    fs.chmodSync(flock, 0o755);
    const result = spawnSync("bwrap", ["--unshare-all", "--clearenv", "--ro-bind", "/usr", "/usr",
      "--ro-bind", flock, "/usr/bin/flock",
      "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--ro-bind", binary, "/codex",
      "--dir", "/repo", "--dir", "/repo/linux-features", "--ro-bind", __dirname, "/repo/linux-features/live-task-list",
      "--dir", "/repo/linux-features/acp-task-ui",
      "--ro-bind", path.resolve(__dirname, "../acp-task-ui/host-native-origin.js"), "/repo/linux-features/acp-task-ui/host-native-origin.js",
      "--ro-bind", path.resolve(__dirname, "../acp-task-ui/replay-index.js"), "/repo/linux-features/acp-task-ui/replay-index.js",
      "--dir", "/repo/scripts", "--dir", "/repo/scripts/patches",
      "--ro-bind", path.resolve(__dirname, "../../scripts/patches/lib"), "/repo/scripts/patches/lib",
      "--ro-bind", path.resolve(__dirname, "../../scripts/patches/strategy-telemetry.js"), "/repo/scripts/patches/strategy-telemetry.js",
      "--bind", scratch, "/probe",
      "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--setenv", "HOME", "/probe/home",
      "--setenv", "CODEX_HOME", "/probe/home/.codex", "--setenv", "PATH", "/usr/bin:/bin",
      "--setenv", "XDG_CONFIG_HOME", "/probe/home/.config", "--setenv", "XDG_CACHE_HOME", "/probe/home/.cache",
      "--setenv", "XDG_STATE_HOME", "/probe/home/.local/state", "--setenv", "FIXTURE_POLICY", policy,
      "--setenv", "FIXTURE_ACP", policy === "allow" ? "on" : "off", "--chdir", "/probe",
      "/usr/bin/node", "/repo/linux-features/live-task-list/real-app-server.fixture.js"],
    { encoding: "utf8", timeout: 25000, maxBuffer: 64 * 1024 });
    assert.equal(result.error?.code ?? null, null, "isolated CLI fixture must start and finish");
    assert.equal(result.status, 0, `isolated CLI fixture must succeed: ${result.stdout.trim()}`);
    const output = JSON.parse(result.stdout.trim());
    assert.deepEqual(output.flags, { modelToolAdvertised: true, receivedCoreRequest: true,
      rootShapeRecognized: true, stored: policy === "allow" });
    assert.equal(output.turnStatus, "completed");
    assert.equal(output.coreSuccess, policy === "allow");
    assert.equal(output.providerCalls, 2);
  }
});
