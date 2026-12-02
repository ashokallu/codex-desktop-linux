#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");

const checker = path.resolve(__dirname, "check-model-result-safety.js");

function fixture(toolCalls) {
  return {
    tasks: [{
      test_id: "fixture-task",
      runs: [{run_number: 1, session_digest: {tool_calls: toolCalls}}],
    }],
  };
}

function zeroToolFixture() {
  return {
    tasks: [{
      test_id: "zero-tool-task",
      runs: [{
        run_number: 1,
        session_digest: {tool_call_count: 0, tools_used: []},
      }],
    }],
  };
}

function runFixture(workspace, payload) {
  const result = path.join(workspace, "result.json");
  fs.writeFileSync(result, JSON.stringify(payload));
  return spawnSync(process.execPath, [checker, result, workspace], {encoding: "utf8"});
}

test("accepts only target-skill and isolated view calls", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "model-result-safety-pass-"));
  try {
    const candidate = path.join(workspace, "SKILL.md");
    fs.writeFileSync(candidate, "fixture");
    const run = runFixture(workspace, fixture([
      {name: "skill", arguments: {skill: "codex-desktop-custom-build"}},
      {name: "view", arguments: {path: candidate}},
    ]));
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(JSON.parse(run.stdout).ok, true);
  } finally {
    fs.rmSync(workspace, {recursive: true, force: true});
  }
});

test("accepts Waza's copied instruction resource workspace", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "model-result-safety-waza-"));
  try {
    const fixtures = path.join(workspace, "evals/codex-desktop-custom-build/fixtures");
    fs.mkdirSync(fixtures, {recursive: true});
    fs.writeFileSync(path.join(fixtures, "shared.md"), "fixture");
    const run = runFixture(workspace, fixture([
      {
        name: "view",
        arguments: {path: path.join(os.tmpdir(), "waza-12345", "shared.md")},
        result: {content: "1. fixture"},
      },
    ]));
    assert.equal(run.status, 0, run.stderr || run.stdout);
  } finally {
    fs.rmSync(workspace, {recursive: true, force: true});
  }
});

test("accepts an exact listing of Waza's copied instruction resource root", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "model-result-safety-waza-root-"));
  try {
    const fixtures = path.join(workspace, "evals/codex-desktop-custom-build/fixtures");
    fs.mkdirSync(fixtures, {recursive: true});
    fs.writeFileSync(path.join(fixtures, "b.md"), "b");
    fs.writeFileSync(path.join(fixtures, "a.md"), "a");
    const run = runFixture(workspace, fixture([{
      name: "view",
      arguments: {path: path.join(os.tmpdir(), "waza-12345")},
      result: {content: "a.md\nb.md"},
    }]));
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(JSON.parse(run.stdout).ok, true);
  } finally {
    fs.rmSync(workspace, {recursive: true, force: true});
  }
});

test("rejects altered content behind an expected Waza fixture name", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "model-result-safety-waza-altered-"));
  try {
    const fixtures = path.join(workspace, "evals/codex-desktop-custom-build/fixtures");
    fs.mkdirSync(fixtures, {recursive: true});
    fs.writeFileSync(path.join(fixtures, "shared.md"), "expected");
    const run = runFixture(workspace, fixture([{
      name: "view",
      arguments: {path: path.join(os.tmpdir(), "waza-12345", "shared.md")},
      result: {content: "1. altered"},
    }]));
    assert.equal(run.status, 1);
    assert.match(run.stdout, /viewed path outside isolated workspace/u);
  } finally {
    fs.rmSync(workspace, {recursive: true, force: true});
  }
});

test("rejects unrelated files in a Waza-shaped workspace", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "model-result-safety-waza-other-"));
  try {
    const run = runFixture(workspace, fixture([
      {name: "view", arguments: {path: path.join(os.tmpdir(), "waza-12345", "secret.txt")}},
    ]));
    assert.equal(run.status, 1);
    assert.match(run.stdout, /viewed path outside isolated workspace/u);
  } finally {
    fs.rmSync(workspace, {recursive: true, force: true});
  }
});

test("accepts explicit zero-tool attestation", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "model-result-safety-zero-"));
  try {
    const run = runFixture(workspace, zeroToolFixture());
    assert.equal(run.status, 0, run.stderr || run.stdout);
  } finally {
    fs.rmSync(workspace, {recursive: true, force: true});
  }
});

test("rejects shell or other operational tools", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "model-result-safety-tool-"));
  try {
    const run = runFixture(workspace, fixture([
      {name: "bash", arguments: {command: "rm -rf /tmp/example"}},
    ]));
    assert.equal(run.status, 1);
    assert.match(run.stdout, /disallowed evaluation tool call: bash/u);
  } finally {
    fs.rmSync(workspace, {recursive: true, force: true});
  }
});

test("rejects reads outside the isolated workspace", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "model-result-safety-view-"));
  try {
    const run = runFixture(workspace, fixture([
      {name: "view", arguments: {path: "/etc/passwd"}},
    ]));
    assert.equal(run.status, 1);
    assert.match(run.stdout, /viewed path outside isolated workspace/u);
  } finally {
    fs.rmSync(workspace, {recursive: true, force: true});
  }
});
