#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const GIB = 1024 ** 3;
const DEFAULT_MAX_RENDERER_RSS_BYTES = 3 * GIB;
const DEFAULT_MAX_APP_RSS_BYTES = 20 * GIB;
const DEFAULT_MIN_AVAILABLE_MEMORY_BYTES = 2 * GIB;

function parseArguments(argv) {
  const result = {
    appRoot: null,
    phase: "unspecified",
    requireRunning: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--app-root") result.appRoot = argv[++index] ?? null;
    else if (argument === "--phase") result.phase = argv[++index] ?? null;
    else if (argument === "--require-running") result.requireRunning = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (typeof result.appRoot !== "string" || !path.isAbsolute(result.appRoot)) {
    throw new Error("--app-root must be an absolute path");
  }
  if (
    typeof result.phase !== "string" ||
    result.phase.length === 0 ||
    result.phase.length > 128 ||
    !/^[A-Za-z0-9._:-]+$/u.test(result.phase)
  ) {
    throw new Error("--phase must be a non-empty safe label");
  }
  return result;
}

function parseProcStat(source) {
  const close = source.lastIndexOf(")");
  if (close < 0) throw new Error("malformed proc stat");
  const fields = source.slice(close + 2).trim().split(/\s+/u);
  const parentPid = Number(fields[1]);
  const startTicks = Number(fields[19]);
  if (!Number.isSafeInteger(parentPid) || parentPid < 0) {
    throw new Error("malformed proc parent pid");
  }
  if (!Number.isSafeInteger(startTicks) || startTicks <= 0) {
    throw new Error("malformed proc start ticks");
  }
  return { parentPid, startTicks, state: fields[0] };
}

function parseStatusRss(source) {
  const match = source.match(/^VmRSS:\s+(\d+)\s+kB$/mu);
  if (match == null) return 0;
  const kib = Number(match[1]);
  if (!Number.isSafeInteger(kib) || kib < 0) throw new Error("malformed VmRSS");
  return kib * 1024;
}

function parseAvailableMemory(source) {
  const match = source.match(/^MemAvailable:\s+(\d+)\s+kB$/mu);
  if (match == null) throw new Error("MemAvailable is unavailable");
  const kib = Number(match[1]);
  if (!Number.isSafeInteger(kib) || kib < 0) throw new Error("malformed MemAvailable");
  return kib * 1024;
}

function processKind(executable, commandLine, appRoot) {
  const chatGpt = path.join(appRoot, "ChatGPT");
  if (executable === chatGpt) {
    if (commandLine.includes("--type=renderer")) return "renderer";
    if (commandLine.includes("--type=")) return "electron-helper";
    return "main";
  }
  if (executable === path.join(appRoot, "resources", "codex")) return "codex";
  if (executable.startsWith(`${appRoot}${path.sep}`)) return "owned-helper";
  return null;
}

function evaluateSnapshot(
  snapshot,
  {
    requireRunning = false,
    maxRendererRssBytes = DEFAULT_MAX_RENDERER_RSS_BYTES,
    maxAppRssBytes = DEFAULT_MAX_APP_RSS_BYTES,
    minAvailableMemoryBytes = DEFAULT_MIN_AVAILABLE_MEMORY_BYTES,
  } = {},
) {
  const main = snapshot.processes.filter(({ kind }) => kind === "main");
  const renderers = snapshot.processes.filter(({ kind }) => kind === "renderer");
  const totalRssBytes = snapshot.processes.reduce((total, process) => total + process.rssBytes, 0);
  const maxRendererRssBytesObserved = renderers.reduce(
    (maximum, process) => Math.max(maximum, process.rssBytes),
    0,
  );
  const reasons = [];
  if (main.length > 1) reasons.push("multiple-main-processes");
  if (requireRunning && main.length !== 1) reasons.push("required-main-not-running");
  if (maxRendererRssBytesObserved >= maxRendererRssBytes) {
    reasons.push("renderer-rss-high-water");
  }
  if (totalRssBytes >= maxAppRssBytes) reasons.push("app-tree-rss-high-water");
  if (snapshot.availableMemoryBytes < minAvailableMemoryBytes) {
    reasons.push("host-available-memory-low");
  }
  return {
    ok: reasons.length === 0,
    attentionRequired: reasons.length > 0,
    reasons,
    mainCount: main.length,
    rendererCount: renderers.length,
    totalRssBytes,
    maxRendererRssBytesObserved,
  };
}

function inspectRuntime(appRoot, procRoot = "/proc") {
  const resolvedRoot = fs.realpathSync(appRoot);
  const processes = [];
  // Dirent fallback lstat can race a PID exit before the per-process catch.
  for (const name of fs.readdirSync(procRoot)) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    const processRoot = path.join(procRoot, name);
    let executable;
    let commandLine;
    let stat;
    let rssBytes;
    try {
      executable = fs.realpathSync(path.join(processRoot, "exe"));
      if (processKind(executable, "", resolvedRoot) == null) continue;
      commandLine = executable === path.join(resolvedRoot, "ChatGPT")
        ? fs.readFileSync(path.join(processRoot, "cmdline")).toString("utf8")
        : "";
      stat = parseProcStat(fs.readFileSync(path.join(processRoot, "stat"), "utf8"));
      rssBytes = parseStatusRss(fs.readFileSync(path.join(processRoot, "status"), "utf8"));
    } catch {
      continue;
    }
    const kind = processKind(executable, commandLine, resolvedRoot);
    if (kind == null) continue;
    processes.push({
      pid,
      parentPid: stat.parentPid,
      startTicks: stat.startTicks,
      state: stat.state,
      kind,
      executable,
      rssBytes,
    });
  }
  processes.sort((left, right) => left.pid - right.pid);
  return {
    appRoot: resolvedRoot,
    availableMemoryBytes: parseAvailableMemory(
      fs.readFileSync(path.join(procRoot, "meminfo"), "utf8"),
    ),
    processes,
  };
}

function main() {
  try {
    const options = parseArguments(process.argv.slice(2));
    const snapshot = inspectRuntime(options.appRoot);
    const evaluation = evaluateSnapshot(snapshot, options);
    const report = {
      schema_version: 1,
      checked_at: new Date().toISOString(),
      phase: options.phase,
      app_root: snapshot.appRoot,
      thresholds: {
        max_renderer_rss_bytes: DEFAULT_MAX_RENDERER_RSS_BYTES,
        max_app_rss_bytes: DEFAULT_MAX_APP_RSS_BYTES,
        min_available_memory_bytes: DEFAULT_MIN_AVAILABLE_MEMORY_BYTES,
      },
      available_memory_bytes: snapshot.availableMemoryBytes,
      owned_process_count: snapshot.processes.length,
      main_and_renderers: snapshot.processes
        .filter(({ kind }) => kind === "main" || kind === "renderer")
        .map((process) => ({
          pid: process.pid,
          parent_pid: process.parentPid,
          start_ticks: process.startTicks,
          state: process.state,
          kind: process.kind,
          executable: process.executable,
          rss_bytes: process.rssBytes,
        })),
      main_count: evaluation.mainCount,
      renderer_count: evaluation.rendererCount,
      total_rss_bytes: evaluation.totalRssBytes,
      max_renderer_rss_bytes_observed: evaluation.maxRendererRssBytesObserved,
      reasons: evaluation.reasons,
      ok: evaluation.ok,
      attention_required: evaluation.attentionRequired,
      message: evaluation.ok
        ? "Running Desktop runtime health guard passed."
        : `Running Desktop runtime health guard blocked: ${evaluation.reasons.join(", ")}`,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(evaluation.ok ? 0 : 2);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      schema_version: 1,
      ok: false,
      attention_required: true,
      message: error instanceof Error ? error.message : String(error),
    }, null, 2)}\n`);
    process.exit(2);
  }
}

if (require.main === module) main();

module.exports = {
  DEFAULT_MAX_APP_RSS_BYTES,
  DEFAULT_MAX_RENDERER_RSS_BYTES,
  DEFAULT_MIN_AVAILABLE_MEMORY_BYTES,
  GIB,
  evaluateSnapshot,
  inspectRuntime,
  parseArguments,
  parseAvailableMemory,
  parseProcStat,
  parseStatusRss,
  processKind,
};
