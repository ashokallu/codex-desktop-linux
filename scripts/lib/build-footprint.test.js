"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { captureFootprint, readFootprint } = require("./build-footprint.js");
const space = require("../../.codex/skills/codex-desktop-custom-build/scripts/check-build-space.js");

function fixture(t, rendererBytes = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "footprint-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "source"), pkg = path.join(root, "package"), prebuiltRoot = path.join(root, "builder");
  for (const dir of [repo, path.join(pkg, "DEBIAN"), path.join(pkg, "usr/lib/chatgpt/resources"), prebuiltRoot])
    fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(pkg, "DEBIAN/control"), "Package: chatgpt\nVersion: 1.0\nArchitecture: amd64\nMaintainer: Test <test@example.invalid>\nDescription: footprint fixture\n");
  fs.writeFileSync(path.join(pkg, "usr/lib/chatgpt/resources/app.asar"), Buffer.alloc(8193, 1));
  if (rendererBytes > 0)
    fs.writeFileSync(path.join(pkg, "usr/lib/chatgpt/resources/webview.asar"), Buffer.alloc(rendererBytes, 2));
  // A maintainer script must never execute during measurement.
  fs.writeFileSync(path.join(pkg, "DEBIAN/postinst"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
  fs.writeFileSync(path.join(prebuiltRoot, "helper"), "binary");
  const featureConfig = path.join(repo, "features.json"); fs.writeFileSync(featureConfig, "{}");
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q"); git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  const upstreamDeb = path.join(root, "upstream.deb");
  execFileSync("dpkg-deb", ["--build", "--root-owner-group", pkg, upstreamDeb], { stdio: "pipe" });
  const upstreamSha256 = createHash("sha256").update(fs.readFileSync(upstreamDeb)).digest("hex");
  const input = { repo, upstreamDeb, upstreamSha256, featureConfig, prebuiltRoot };
  const record = captureFootprint(input), file = path.join(root, "footprint.json");
  fs.writeFileSync(file, JSON.stringify(record));
  return { root, repo, record, input, file, git };
}
test("new-upstream sizing reads data only and bounds all source/helper growth without compression", t => {
  const { record, file } = fixture(t);
  assert.equal(record.archive.asarBytes, 12288);
  assert.ok(record.archive.bytes >= record.archive.asarBytes);
  assert.ok(record.appBytes > record.archive.bytes + record.sourceBytes + record.builderBytes);
  assert.ok(record.packageBytes > record.appBytes);
  assert.deepEqual(readFootprint(file), record);
});
test("changed package, source, feature, and fabricated measurements are refused", t => {
  const { record, file, input, git } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ ...record, appBytes: 1 }));
  assert.throws(() => readFootprint(file), /FOOTPRINT_CHANGED/);
  fs.writeFileSync(file, JSON.stringify(record));
  fs.writeFileSync(input.featureConfig, "{\"changed\":true}");
  assert.throws(() => readFootprint(file), /CLEAN_COMMIT_REQUIRED/);
  git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "changed");
  assert.throws(() => readFootprint(file), /FOOTPRINT_CHANGED/);
  fs.appendFileSync(input.upstreamDeb, "changed");
  assert.throws(() => captureFootprint(input), /PACKAGE_CHANGED/);
});
test("storage guards use the signed bound instead of relabeling the old app", t => {
  const { root, repo, record, file, input } = fixture(t);
  const tmp = path.join(root, "tmp"), report = path.join(root, "report"), cache = path.join(root, "cache");
  for (const dir of [tmp, report, cache]) fs.mkdirSync(dir, { mode: 0o700 });
  const roles = Object.entries({ tmpdir: tmp, report_dir: report, cache_dir: cache,
    upstream_package: input.upstreamDeb, reference_app: input.prebuiltRoot,
    asar: path.join(input.prebuiltRoot, "helper"), signed_footprint: file }).map(([name, value]) => ({ name, path: value }));
  const result = space.buildReport({ phase: "full-inspection", repo, roles });
  assert.equal(result.high_water_bytes, Math.max(4 * space.GIB,
    2 * record.appBytes + 2 * record.archive.asarBytes + fs.statSync(input.upstreamDeb).blocks * 512));
  assert.throws(() => space.assertRequiredRoles("js-skill-validation", roles), /not valid/);
  fs.writeFileSync(file, JSON.stringify({ ...record, archive: { ...record.archive, asarBytes: 1 } }));
  assert.throws(() => space.buildReport({ phase: "full-inspection", repo, roles }), /FOOTPRINT_CHANGED/);
});

test("split archive sizing counts the signed renderer and reserves scratch for a larger reference renderer", t => {
  const { root, repo, record, file, input } = fixture(t, 1024 * 1024 + 1);
  assert.equal(record.archive.asarBytes, 12288 + 1024 * 1024 + 4096);
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp, { mode: 0o700 });
  const main = path.join(root, "app.asar");
  const renderer = path.join(root, "webview.asar");
  fs.writeFileSync(main, Buffer.alloc(4096));
  const paths = { tmpdir: tmp, report_dir: tmp, cache_dir: tmp,
    upstream_package: input.upstreamDeb, reference_app: input.prebuiltRoot,
    asar: main, signed_footprint: file };
  const highWater = (phase, values) => space.buildReport({ phase, repo,
    roles: Object.entries(values).map(([name, value]) => ({ name, path: value })),
  }).high_water_bytes;
  const cleanPaths = { ...paths, output_app: path.join(repo, "candidate"), transaction_parent: repo };
  const before = [highWater("full-inspection", paths), highWater("clean-app", cleanPaths)];

  fs.writeFileSync(renderer, "");
  fs.truncateSync(renderer, 3 * space.GIB);
  assert.ok(highWater("full-inspection", paths) > before[0]);
  assert.equal(highWater("clean-app", cleanPaths) - before[1],
    2 * (4096 + 3 * space.GIB - record.archive.asarBytes));
});
