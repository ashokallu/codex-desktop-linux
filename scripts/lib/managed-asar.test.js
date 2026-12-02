"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { asarVersion, requireSupportedNode, recordToolchain, verifyToolchain } = require("./verify-managed-asar.js");
const manifest = require("./managed-asar-package.json");
const lock = require("./managed-asar-package-lock.json");

test("managed ASAR lock pins the complete registry closure with SHA-512", () => {
  assert.deepEqual(lock.packages[""].dependencies, manifest.dependencies);
  assert.equal(lock.packages["node_modules/@electron/asar"].version, asarVersion);
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!name) continue;
    assert.match(entry.version, /^\d+\.\d+\.\d+$/);
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\/[^?#]+\.tgz$/);
    assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
    for (const dependency of Object.keys(entry.dependencies ?? {})) {
      assert.ok(lock.packages[name + "/node_modules/" + dependency] ||
        lock.packages["node_modules/" + dependency], "Missing locked dependency " + dependency);
    }
  }
});

test("managed ASAR Node floor rejects Node 20 and Node 22 before 22.12", () => {
  assert.throws(() => requireSupportedNode("20.19.0"), /22\.12\.0/);
  assert.throws(() => requireSupportedNode("22.11.0"), /22\.12\.0/);
  requireSupportedNode("22.12.0");
  requireSupportedNode("24.0.0");
});

test("managed ASAR integrity rejects modified dependencies and unexpected entries", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asar-integrity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ["package.json", "package-lock.json"]) {
    fs.copyFileSync(path.join(__dirname, "managed-asar-" + name), path.join(root, name));
  }
  fs.writeFileSync(path.join(root, "asar"), "#!/bin/sh\n", { mode: 0o755 });
  const modules = path.join(root, "node_modules");
  fs.mkdirSync(modules);
  const dependency = path.join(modules, "fixture.js");
  fs.writeFileSync(dependency, "a");
  recordToolchain(root);
  verifyToolchain(root);
  fs.writeFileSync(dependency, "b");
  assert.throws(() => verifyToolchain(root), /integrity check failed/);
  fs.writeFileSync(dependency, "a");
  fs.symlinkSync(dependency, path.join(modules, "unexpected.js"));
  assert.throws(() => verifyToolchain(root), /Unexpected ASAR toolchain entry/);
});
