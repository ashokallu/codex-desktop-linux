#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");

const script = path.resolve(
  __dirname,
  "../../../.codex/skills/codex-desktop-custom-build/scripts/discover-state.sh",
);
const diagnosisContract = path.resolve(
  __dirname,
  "../../../.codex/skills/codex-desktop-custom-build/references/diagnose-recovery.md",
);

function run(repo, appDir, environment = {}) {
  return spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      CODEX_DESKTOP_CUSTOM_REPO: repo,
      CODEX_DESKTOP_APP_DIR: appDir,
      ...environment,
    },
  });
}

test("missing canonical repository returns an explicit drift packet", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-desktop-discovery-missing-"));
  try {
    const missing = path.join(root, "missing-repository");
    const result = run(missing, path.join(root, "missing-app"));
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.canonical_repository, null);
    assert.deepEqual(report.generated_artifacts, []);
    assert.ok(report.pending_verification.includes("canonical repository is unavailable"));
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test("reports live host surface and source-installed plugin identity", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-desktop-discovery-identity-"));
  try {
    const appDir = path.join(root, "installed-app");
    const sourcePlugin = path.join(
      root,
      "plugins/openai-bundled/plugins/computer-use",
    );
    const installedPlugin = path.join(
      appDir,
      "resources/plugins/openai-bundled/plugins/computer-use",
    );
    for (const plugin of [sourcePlugin, installedPlugin]) {
      fs.mkdirSync(path.join(plugin, ".codex-plugin"), {recursive: true});
      fs.mkdirSync(path.join(plugin, "skills/desktop-task-coordination"), {recursive: true});
      fs.writeFileSync(
        path.join(plugin, ".codex-plugin/plugin.json"),
        JSON.stringify({name: "computer-use", version: "0.4.0-test"}),
      );
      fs.writeFileSync(
        path.join(plugin, "skills/desktop-task-coordination/SKILL.md"),
        "test skill\n",
      );
    }

    const result = run(root, appDir, {
      XDG_SESSION_TYPE: "wayland",
      XDG_CURRENT_DESKTOP: "GNOME",
      WAYLAND_DISPLAY: "wayland-test",
      DISPLAY: "",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.host_surface.evidence_scope, "current-agent-process-and-os-release");
    assert.equal(report.host_surface.desktop.session_type, "wayland");
    assert.equal(report.host_surface.desktop.current_desktop, "GNOME");
    assert.equal(report.host_surface.desktop.wayland_display_present, true);
    assert.equal(report.host_surface.desktop.x11_display_present, false);
    assert.equal(report.packaged_coordination_skill.source_version, "0.4.0-test");
    assert.equal(report.packaged_coordination_skill.installed_version, "0.4.0-test");
    assert.equal(report.packaged_coordination_skill.version_match, true);
    assert.equal(report.packaged_coordination_skill.content_match, true);
    assert.equal(report.packaged_coordination_skill.materialized, true);
    assert.equal(report.packaged_coordination_skill.live_in_current_task, "unknown");

    const headlessResult = run(root, appDir, {
      XDG_SESSION_TYPE: "",
      XDG_CURRENT_DESKTOP: "",
      DESKTOP_SESSION: "",
      WAYLAND_DISPLAY: "",
      DISPLAY: "",
    });
    assert.equal(headlessResult.status, 0, headlessResult.stderr || headlessResult.stdout);
    const headless = JSON.parse(headlessResult.stdout).host_surface.desktop;
    assert.equal(headless.session_type, null);
    assert.equal(headless.current_desktop, null);
    assert.equal(headless.wayland_display_present, false);
    assert.equal(headless.x11_display_present, false);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test("feature settings retain structure while sensitive values are redacted", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-desktop-discovery-redact-"));
  try {
    const featureDir = path.join(root, "linux-features");
    fs.mkdirSync(featureDir, {recursive: true});
    fs.writeFileSync(path.join(featureDir, "features.json"), JSON.stringify({
      enabled: ["api-key-model-visibility"],
      settings: {
        provider: {
          password: "do-not-print", // pragma: allowlist secret
          apiKey: "do-not-print", // pragma: allowlist secret
          access_token: "do-not-print", // pragma: allowlist secret
          clientSecretValue: "do-not-print", // pragma: allowlist secret
          safeMode: true,
        },
        "api-key-model-visibility": {enabled: true},
      },
    }));
    const result = run(root, path.join(root, "missing-app"));
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const settings = JSON.parse(result.stdout).enabled_feature_config.settings;
    assert.equal(settings.provider.password, "<redacted>");
    assert.equal(settings.provider.apiKey, "<redacted>");
    assert.equal(settings.provider.access_token, "<redacted>");
    assert.equal(settings.provider.clientSecretValue, "<redacted>");
    assert.equal(settings.provider.safeMode, true);
    assert.deepEqual(settings["api-key-model-visibility"], {enabled: true});
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test("diagnosis contract requires allowlist-only process environment evidence", () => {
  const contract = fs.readFileSync(diagnosisContract, "utf8");
  assert.match(contract, /Process-environment evidence is allowlist-only/u);
  for (const forbidden of ["ps eww", "printenv", "broad `/proc/*/environ` decode"]) {
    assert.ok(contract.includes(forbidden), `missing forbidden environment-dump form: ${forbidden}`);
  }
  assert.match(contract, /require credential rotation before resuming/u);
});
