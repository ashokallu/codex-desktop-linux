"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

const repo = path.resolve(__dirname, "..");
const fixture = "/tmp/chatgpt_makefile_regression_amd64.deb";

for (const target of [
  "rebuild",
  "rebuild-install",
  "inspect-upstream",
  "build-app",
  "build-app-fresh",
  "rebuild-next",
]) {
  test(`${target} clears the exported package variable before passing the positional package`, () => {
    const result = childProcess.spawnSync("make", [
      "--no-print-directory",
      "-n",
      target,
      `UPSTREAM_DEB=${fixture}`,
    ], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /UPSTREAM_DEB=""/u);
    assert.equal(result.stdout.split(fixture).length - 1, 1);
  });
}
