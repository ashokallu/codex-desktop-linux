#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const guardPath = path.resolve(
  __dirname,
  "../../../.codex/skills/codex-desktop-custom-build/scripts/check-runtime-health.js",
);
const {
  GIB,
  evaluateSnapshot,
  parseArguments,
  parseAvailableMemory,
  parseProcStat,
  parseStatusRss,
  processKind,
  inspectRuntime,
} = require(guardPath);

function snapshot(processes = [], availableMemoryBytes = 8 * GIB) {
  return { processes, availableMemoryBytes };
}

function runtimeProcess(kind, rssBytes) {
  return { kind, rssBytes };
}

test("parses proc identity and memory without depending on process names", () => {
  const fields = ["S", "9", ...Array(17).fill("0"), "12345", ...Array(20).fill("0")];
  assert.deepEqual(parseProcStat(`42 (ChatGPT helper) ${fields.join(" ")}`), {
    parentPid: 9,
    startTicks: 12345,
    state: "S",
  });
  assert.equal(parseStatusRss("Name:\tChatGPT\nVmRSS:\t2048 kB\n"), 2 * 1024 * 1024);
  assert.equal(parseAvailableMemory("MemAvailable: 4096 kB\n"), 4 * 1024 * 1024);
});

test("classifies only exact app-root executables", () => {
  const root = "/opt/codex-desktop";
  assert.equal(processKind(`${root}/ChatGPT`, "ChatGPT\0", root), "main");
  assert.equal(
    processKind(`${root}/ChatGPT`, "ChatGPT\0--type=renderer\0", root),
    "renderer",
  );
  assert.equal(processKind(`${root}/resources/codex`, "codex\0", root), "codex");
  assert.equal(processKind("/tmp/ChatGPT", "ChatGPT\0", root), null);
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-census-'));
  const readFileSync = fs.readFileSync;
  let foreignReads = 0;
  try {
    const app = path.join(fixture, 'app'), proc = path.join(fixture, 'proc');
    fs.mkdirSync(app); fs.mkdirSync(proc);
    fs.writeFileSync(path.join(app, 'ChatGPT'), 'fixture');
    for (const pid of ['1', '2']) fs.mkdirSync(path.join(proc, pid));
    fs.symlinkSync(path.join(app, 'ChatGPT'), path.join(proc, '1/exe'));
    fs.symlinkSync(process.execPath, path.join(proc, '2/exe'));
    fs.writeFileSync(path.join(proc, '1/cmdline'), 'ChatGPT\0');
    fs.writeFileSync(path.join(proc, '1/stat'), '1 (ChatGPT) ' + ['S', '0', ...Array(17).fill('0'), '12345'].join(' '));
    fs.writeFileSync(path.join(proc, '1/status'), 'VmRSS: 1024 kB\n');
    fs.writeFileSync(path.join(proc, 'meminfo'), 'MemAvailable: 8388608 kB\n');
    fs.readFileSync = function (file, ...args) {
      if (String(file).startsWith(path.join(proc, '2') + path.sep)) foreignReads++;
      return readFileSync.call(this, file, ...args);
    };
    assert.equal(inspectRuntime(app, proc).processes.length, 1);
    assert.equal(foreignReads, 0, 'foreign command lines, stat and status are not sampled');
  } finally {
    fs.readFileSync = readFileSync;
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("blocks missing runtime and observed renderer, tree, or host-memory high water", () => {
  assert.deepEqual(
    evaluateSnapshot(snapshot(), { requireRunning: true }).reasons,
    ["required-main-not-running"],
  );
  assert.deepEqual(
    evaluateSnapshot(snapshot([
      runtimeProcess("main", GIB),
      runtimeProcess("renderer", 3 * GIB),
    ])).reasons,
    ["renderer-rss-high-water"],
  );
  assert.deepEqual(
    evaluateSnapshot(snapshot([
      runtimeProcess("main", 17 * GIB),
      runtimeProcess("renderer", 3 * GIB),
    ])).reasons,
    ["renderer-rss-high-water", "app-tree-rss-high-water"],
  );
  assert.deepEqual(
    evaluateSnapshot(snapshot([runtimeProcess("main", GIB)], GIB)).reasons,
    ["host-available-memory-low"],
  );
});

test("whole-app RSS allows the former limit and blocks at exactly 20 GiB", () => {
  for (const totalRssBytes of [10 * GIB, 20 * GIB - 1, 20 * GIB, 20 * GIB + 1]) {
    const result = evaluateSnapshot(snapshot([
      runtimeProcess("main", GIB),
      runtimeProcess("renderer", GIB),
      runtimeProcess("codex", totalRssBytes - 2 * GIB),
    ]), { requireRunning: true });
    const blocked = totalRssBytes >= 20 * GIB;
    assert.equal(result.ok, !blocked);
    assert.equal(result.attentionRequired, blocked);
    assert.deepEqual(result.reasons, blocked ? ["app-tree-rss-high-water"] : []);
  }
});

test("accepts one healthy exact runtime and rejects unsafe CLI arguments", () => {
  const result = evaluateSnapshot(snapshot([
    runtimeProcess("main", 512 * 1024 * 1024),
    runtimeProcess("renderer", 768 * 1024 * 1024),
  ]), { requireRunning: true });
  assert.equal(result.ok, true);
  assert.equal(result.attentionRequired, false);
  assert.throws(() => parseArguments([]), /--app-root/u);
  assert.throws(
    () => parseArguments(["--app-root", "/opt/codex-desktop", "--phase", "unsafe phase"]),
    /safe label/u,
  );
});

test("CLI fails closed when the required exact app root is not running", () => {
  const result = childProcess.spawnSync(process.execPath, [
    guardPath,
    "--app-root", "/usr",
    "--phase", "fixture",
    "--require-running",
  ], { encoding: "utf8" });
  assert.equal(result.status, 2);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.attention_required, true);
  assert.equal(report.thresholds.max_app_rss_bytes, 20 * GIB);
  assert.equal(report.thresholds.max_renderer_rss_bytes, 3 * GIB);
  assert.equal(report.thresholds.min_available_memory_bytes, 2 * GIB);
  assert.ok(report.reasons.includes("required-main-not-running"));
});
