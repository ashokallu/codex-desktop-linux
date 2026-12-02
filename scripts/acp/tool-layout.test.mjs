import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { resolveToolLayout } from "./tool-layout.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const repoRoot = path.resolve(here, "..", "..");

test("repository layout resolves the checkout's feature and core directories", () => {
  const layout = resolveToolLayout(pathToFileURL(path.join(here, "agy-owner-connect.mjs")).href, ["--json"]);
  assert.equal(layout.layout, "repository");
  assert.equal(layout.featureDir, path.join(repoRoot, "linux-features", "acp-task-ui"));
  assert.equal(layout.coreDir, here);
  assert.deepEqual(layout.argv, ["--json"]);
});

test("checkout layout wins when both checkout and installed markers exist", () => {
  const exists = file => file.startsWith('/opt/rosterloom/') || existsSync(file);
  for (const name of ['harness-updates.mjs', 'stage-adapters.mjs']) {
    const layout = resolveToolLayout(pathToFileURL(path.join(here, name)).href, [], { exists });
    assert.equal(layout.layout, 'repository');
    assert.equal(layout.featureDir, path.join(repoRoot, 'linux-features', 'acp-task-ui'));
    assert.equal(layout.coreDir, here);
  }
  const staged = '/opt/rosterloom/.codex-linux/features/acp-task-ui/acp';
  const installed = resolveToolLayout(pathToFileURL(path.join(staged, 'stage-adapters.mjs')).href, [], { exists });
  assert.equal(installed.layout, 'installed');
  assert.equal(installed.coreDir, staged);
});

test("installed layout is recognised from the staged acp directory, never from an absolute path", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-tool-layout-"));
  try {
    const feature = path.join(root, "opt", "features", "acp-task-ui");
    await mkdir(path.join(feature, "acp"), { recursive: true });
    await writeFile(path.join(feature, "host-runtime.mjs"), "export {};\n");
    await writeFile(path.join(feature, "acp", "core.mjs"), "export {};\n");
    const layout = resolveToolLayout(pathToFileURL(path.join(feature, "acp", "agy-owner-connect.mjs")).href,
      ["--authorities", "a:443", "--json"]);
    assert.equal(layout.layout, "installed");
    assert.equal(layout.featureDir, feature);
    assert.equal(layout.coreDir, path.join(feature, "acp"));
    assert.deepEqual(layout.argv, ["--authorities", "a:443", "--json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("--feature-dir and --core-dir override the layout and are removed from argv", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-tool-layout-override-"));
  try {
    const feature = path.join(root, "feature");
    await mkdir(path.join(feature, "acp"), { recursive: true });
    await writeFile(path.join(feature, "host-runtime.mjs"), "export {};\n");
    await writeFile(path.join(feature, "acp", "core.mjs"), "export {};\n");
    const layout = resolveToolLayout(pathToFileURL(path.join(here, "agy-live-smoke.mjs")).href,
      ["--model", "m", "--feature-dir", feature, "--json"]);
    assert.equal(layout.layout, "override");
    assert.equal(layout.featureDir, feature);
    assert.equal(layout.coreDir, path.join(feature, "acp"), "core defaults to the feature's staged acp directory");
    assert.deepEqual(layout.argv, ["--model", "m", "--json"]);
    const explicit = resolveToolLayout(pathToFileURL(path.join(here, "agy-live-smoke.mjs")).href,
      ["--feature-dir", feature, "--core-dir", here]);
    assert.equal(explicit.coreDir, here);
    assert.throws(() => resolveToolLayout(pathToFileURL(path.join(here, "x.mjs")).href,
      ["--feature-dir", "relative/dir"]), /absolute directory path/);
    assert.throws(() => resolveToolLayout(pathToFileURL(path.join(here, "x.mjs")).href,
      ["--feature-dir", root]), /has no host-runtime\.mjs/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("preferInstalled uses the installed feature from a checkout only when it exists", () => {
  const seen = [];
  // Real answers for the checkout, "absent" for the installed package.
  const exists = (file) => { seen.push(file); return file.startsWith(repoRoot) && existsSync(file); };
  const layout = resolveToolLayout(pathToFileURL(path.join(here, "installed-inventory-probe.mjs")).href, [],
    { exists, preferInstalled: true });
  assert.equal(layout.layout, "repository");
  assert.ok(seen.some((file) => file.startsWith("/opt/rosterloom/")), "the installed marker was consulted");
  // Only the installed package exists here; the checkout's own markers do not.
  const installed = resolveToolLayout(pathToFileURL(path.join(here, "installed-inventory-probe.mjs")).href, [],
    { exists: (file) => file.startsWith("/opt/rosterloom/"), preferInstalled: true });
  assert.equal(installed.layout, "installed");
  assert.equal(installed.featureDir, "/opt/rosterloom/.codex-linux/features/acp-task-ui");
  assert.equal(installed.coreDir, "/opt/rosterloom/.codex-linux/features/acp-task-ui/acp");
});

test("checkout inventory honors the launcher app directory without falling back to a legacy product", () => {
  const appDir = "/alternate/rosterloom";
  const feature = path.join(appDir, ".codex-linux/features/acp-task-ui");
  const probes = [];
  const layout = resolveToolLayout(import.meta.url, [], { preferInstalled: true, appDir, exists(file) {
    probes.push(file);
    return [path.join(feature, "host-runtime.mjs"), path.join(feature, "acp/core.mjs")].includes(file);
  } });
  assert.equal(layout.featureDir, feature);
  assert.equal(layout.coreDir, path.join(feature, "acp"));
  assert.ok(probes.every(file => !file.startsWith("/opt/codex-desktop/")));
});
