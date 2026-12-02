import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(featureDir, "../..");

test("all declared ACP core modes agree in app and update-builder staging", (t) => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "acp-pi-stage-mode-"));
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));

  const fixtureFeatureDir = path.join(fixtureRoot, "linux-features/acp-task-ui");
  const sourceDir = path.join(fixtureRoot, "scripts/acp");
  const appDir = path.join(fixtureRoot, "app");
  const builderDir = path.join(fixtureRoot, "update-builder");
  fs.mkdirSync(fixtureFeatureDir, { recursive: true });
  fs.mkdirSync(sourceDir, { recursive: true });
  const manifest = fs.readFileSync(path.join(featureDir, "acp-core-files.txt"), "utf8");
  const coreFiles = manifest.split(/\r?\n/u).filter(Boolean);
  fs.writeFileSync(path.join(fixtureFeatureDir, "acp-core-files.txt"), manifest);
  for (const relative of coreFiles) {
    const destination = path.join(sourceDir, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(repositoryRoot, 'scripts/acp', relative), destination);
  }
  fs.writeFileSync(path.join(fixtureFeatureDir, "stage-plugin.js"), "process.exit(0);\n");
  // Scope-gate staging is covered separately; this fixture checks payload modes.
  fs.mkdirSync(path.join(fixtureFeatureDir, "host-scope-gate"));
  fs.writeFileSync(path.join(fixtureFeatureDir, "host-scope-gate/stage-gate.mjs"), "process.exit(0);\n");
  const verifierDir = path.join(fixtureFeatureDir, "agy-peercred");
  fs.mkdirSync(verifierDir);
  for (const file of ["build-verifier.mjs", "verify.c"])
    fs.copyFileSync(path.join(featureDir, "agy-peercred", file), path.join(verifierDir, file));
  const pidfdDir = path.join(fixtureFeatureDir, "acp-pidfd-signal");
  fs.mkdirSync(pidfdDir);
  for (const file of ["build-helper.mjs", "pidfd-signal.c"])
    fs.copyFileSync(path.join(featureDir, "acp-pidfd-signal", file), path.join(pidfdDir, file));
  const taskListDir = path.join(fixtureRoot, "linux-features", "live-task-list");
  fs.mkdirSync(taskListDir, { recursive: true });
  for (const file of ["coordinator.js", "store.js", "store-worker.js"])
    fs.copyFileSync(path.join(repositoryRoot, "linux-features", "live-task-list", file), path.join(taskListDir, file));
  execFileSync("bash", [path.join(featureDir, "stage.sh")], {
    env: { ...process.env, SCRIPT_DIR: fixtureRoot, INSTALL_DIR: appDir, ARCH: process.arch },
  });
  execFileSync("bash", ["-c", `
    set -Eeuo pipefail
    source "$PACKAGE_COMMON"
    linux_feature_enabled() { return 0; }
    normalize_package_payload_permissions "$APP_DIR"
    stage_update_builder_acp_core_closure "$BUILDER_DIR"
    normalize_package_payload_permissions "$BUILDER_DIR"
  `], {
    env: {
      ...process.env,
      PACKAGE_COMMON: path.join(repositoryRoot, "scripts/lib/package-common.sh"),
      REPO_DIR: fixtureRoot,
      APP_DIR: appDir,
      BUILDER_DIR: builderDir,
    },
  });

  for (const root of [path.join(appDir, ".codex-linux/features/acp-task-ui/acp"),
    path.join(builderDir, "scripts/acp")]) {
    assert.equal(fs.statSync(path.join(root, "pi-rpc-launcher.mjs")).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(root, "pi-host-launcher.mjs")).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(root, "core.mjs")).mode & 0o777, 0o644);
    // The owner tool and its subcommands are executable; its helper is not.
    assert.equal(fs.statSync(path.join(root, "codex-desktop-acp")).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(root, "agy-owner-connect.mjs")).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(root, "tool-layout.mjs")).mode & 0o777, 0o644);
  }
  const stagedApp = path.join(appDir, ".codex-linux/features/acp-task-ui/acp");
  const stagedBuilder = path.join(builderDir, "scripts/acp");
  const mismatches = coreFiles.filter((relative) =>
    (fs.statSync(path.join(stagedApp, relative)).mode & 0o777) !==
    (fs.statSync(path.join(stagedBuilder, relative)).mode & 0o777));
  assert.deepEqual(mismatches, [], `app and update-builder mode mismatches: ${mismatches.join(', ')}`);
});
