#!/usr/bin/env node
"use strict";

const childProcess = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  PHASES,
  assertNoSymlinkChain,
  buildReport,
  nearestExistingPath,
} = require("./check-build-space.js");
const {
  DEFAULT_MAX_APP_RSS_BYTES,
  DEFAULT_MAX_RENDERER_RSS_BYTES,
  DEFAULT_MIN_AVAILABLE_MEMORY_BYTES,
  evaluateSnapshot,
  inspectRuntime,
} = require("./check-runtime-health.js");

const SAMPLE_INTERVAL_MS = 2_000;
// A host-wide proc census can cross one second during compression or PID churn.
const SAMPLE_DEADLINE_MS = 5_000;
const SAMPLER_HANDSHAKE_DEADLINE_MS = 2_000;
const SAMPLER_STOP_DEADLINE_MS = 1_000;
const SAMPLER_PROTOCOL_VERSION = 1;
const HANDSHAKE_DEADLINE_MS = 2_000;
const TERMINATION_GRACE_MS = 5_000;
const GROUP_EMPTY_DEADLINE_MS = 2_000;
const MAX_SAMPLE_OUTPUT_BYTES = 256 * 1024;
const SIGNAL_NUMBERS = new Map([
  ["SIGHUP", 1],
  ["SIGINT", 2],
  ["SIGTERM", 15],
]);
const COMMAND_IDENTITY_PHASE = "installed-admission-acceptance";
const COMMAND_IDENTITY_DOMAIN =
  `rosterloom/run-guarded-command/command-identity/v1/${COMMAND_IDENTITY_PHASE}`;
// Bound the identity input even though Linux already bounds argv. The report
// itself is fixed-size; these limits keep the helper from hashing an
// unexpectedly large caller-supplied vector.
const COMMAND_IDENTITY_MAX_ELEMENTS = 4096;
const COMMAND_IDENTITY_MAX_ELEMENT_BYTES = 1024 * 1024;
const COMMAND_IDENTITY_MAX_ARGV_BYTES = 2 * 1024 * 1024;

function assertPrebuiltPackageCommand(options, environment = process.env) {
  if (options.phase === 'installed-admission-acceptance') {
    const args = options.commandArguments;
    const publication = args.length === 6 && args[4] === '--check-staged-reads' && path.isAbsolute(args[5]);
    const recovery = args.length === 5 && args[4] === '--resume-activated-only';
    if (options.command !== process.execPath || (args.length !== 4 && !publication && !recovery) ||
        args[0] !== path.join(options.repo, 'scripts/build-admissions.mjs') ||
        args[1] !== '--spec' || !path.isAbsolute(args[2]) || args[3] !== '--owner-approved') {
      throw new Error('Installed admission phase only accepts the pinned Node acceptance controller and an absolute saved spec');
    }
  }
  if (options.phase === 'package-recovery-verification') {
    if (options.command !== process.execPath || options.commandArguments.length !== 2 ||
        options.commandArguments[0] !== path.join(options.repo, 'scripts/build-package-recovery.mjs') ||
        !path.isAbsolute(options.commandArguments[1])) {
      throw new Error('Package recovery phase only accepts the pinned Node recovery verifier and an absolute config');
    }
  }
  if (options.phase !== 'final-package-prebuilt') return;
  const updater = options.roles.filter(row => row.name === 'prebuilt_updater');
  if (!['bash', '/bin/bash', '/usr/bin/bash'].includes(options.command) ||
      options.commandArguments.length !== 1 ||
      path.resolve(options.repo, options.commandArguments[0]) !== path.join(options.repo, 'scripts/build-deb.sh') ||
      environment.PACKAGE_PREBUILT_ONLY !== '1' || updater.length !== 1 ||
      environment.UPDATER_BINARY_SOURCE !== updater[0].path) {
    throw new Error('Prebuilt package phase requires build-deb.sh, pinned updater and PACKAGE_PREBUILT_ONLY=1');
  }
}

function parseArguments(argv) {
  const separator = argv.indexOf("--");
  if (separator < 0 || separator === argv.length - 1) {
    throw new Error("Guarded execution requires exact argv after --");
  }
  const options = {
    phase: null,
    repo: null,
    roles: [],
    logFile: null,
    appRoot: null,
    requireRunning: false,
    command: argv[separator + 1],
    commandArguments: argv.slice(separator + 2),
  };
  const optionArguments = argv.slice(0, separator);
  for (let index = 0; index < optionArguments.length; index += 1) {
    const argument = optionArguments[index];
    if (argument === "--phase") options.phase = optionArguments[++index] ?? null;
    else if (argument === "--repo") options.repo = optionArguments[++index] ?? null;
    else if (argument === "--log-file") options.logFile = optionArguments[++index] ?? null;
    else if (argument === "--app-root") options.appRoot = optionArguments[++index] ?? null;
    else if (argument === "--require-running") options.requireRunning = true;
    else if (argument === "--role") {
      const raw = optionArguments[++index] ?? "";
      const roleSeparator = raw.indexOf("=");
      if (roleSeparator <= 0 || roleSeparator === raw.length - 1) {
        throw new Error(`Invalid --role value ${JSON.stringify(raw)}; expected name=/absolute/path`);
      }
      options.roles.push({
        name: raw.slice(0, roleSeparator),
        path: raw.slice(roleSeparator + 1),
      });
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!PHASES.has(options.phase)) {
    throw new Error(`Unknown or missing phase: ${options.phase ?? "<missing>"}`);
  }
  if (typeof options.repo !== "string" || !path.isAbsolute(options.repo)) {
    throw new Error("--repo must be an absolute path");
  }
  if (typeof options.logFile !== "string" || !path.isAbsolute(options.logFile)) {
    throw new Error("--log-file must be an absolute path");
  }
  if (options.appRoot != null && !path.isAbsolute(options.appRoot)) {
    throw new Error("--app-root must be an absolute path");
  }
  if (options.requireRunning && options.appRoot == null) {
    throw new Error("--require-running requires --app-root");
  }
  assertPrebuiltPackageCommand(options);
  return options;
}

function validateLogPath(logFile, repository) {
  assertNoSymlinkChain(repository, repository);
  const repositoryPath = fs.realpathSync(repository);
  const parent = path.dirname(logFile);
  assertNoSymlinkChain(logFile, parent);
  const parentPath = fs.realpathSync(parent);
  if (!fs.statSync(parentPath).isDirectory()) {
    throw new Error(`Log parent is not a directory: ${parentPath}`);
  }
  const canonicalLogFile = path.join(parentPath, path.basename(logFile));
  const relative = path.relative(repositoryPath, canonicalLogFile);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("--log-file must resolve outside the canonical repository");
  }
  if (fs.existsSync(canonicalLogFile)) {
    throw new Error(`Refusing to overwrite existing log: ${canonicalLogFile}`);
  }
  return { logFile: canonicalLogFile, repositoryPath };
}

function runtimeReport(appRoot, requireRunning) {
  if (appRoot == null) return null;
  assertNoSymlinkChain(appRoot, appRoot);
  const snapshot = inspectRuntime(appRoot);
  const evaluation = evaluateSnapshot(snapshot, { requireRunning });
  return {
    app_root: snapshot.appRoot,
    available_memory_bytes: snapshot.availableMemoryBytes,
    owned_process_count: snapshot.processes.length,
    main_count: evaluation.mainCount,
    renderer_count: evaluation.rendererCount,
    total_rss_bytes: evaluation.totalRssBytes,
    max_renderer_rss_bytes_observed: evaluation.maxRendererRssBytesObserved,
    reasons: evaluation.reasons,
    ok: evaluation.ok,
    attention_required: evaluation.attentionRequired,
  };
}

function preflight(options) {
  const storage = buildReport(options);
  const runtime = runtimeReport(options.appRoot, options.requireRunning);
  return {
    storage,
    runtime,
    ok: storage.ok && (runtime == null || runtime.ok),
  };
}

function sampleConfiguration(preflightReport, options) {
  return {
    devices: preflightReport.storage.filesystems.map((filesystem) => ({
      device: filesystem.device,
      anchor_path: filesystem.anchor_path,
      total_bytes: filesystem.total_bytes,
      total_inodes: filesystem.total_inodes,
      reserve_bytes: filesystem.reserve_bytes,
      reserve_inodes: filesystem.reserve_inodes,
    })),
    app_root: options.appRoot,
    require_running: options.requireRunning,
  };
}

function fastFilesystemSample(device) {
  assertNoSymlinkChain(device.anchor_path, device.anchor_path);
  const metadata = fs.statSync(device.anchor_path);
  if (String(metadata.dev) !== device.device) {
    throw new Error(`Filesystem device drift for ${device.anchor_path}`);
  }
  const value = fs.statfsSync(device.anchor_path, { bigint: true });
  const availableBytes = value.bavail * value.bsize;
  const totalBytes = value.blocks * value.bsize;
  const availableInodes = value.ffree;
  const totalInodes = value.files;
  for (const [label, observed] of [
    ["available bytes", availableBytes],
    ["total bytes", totalBytes],
    ["available inodes", availableInodes],
    ["total inodes", totalInodes],
  ]) {
    if (observed < 0n || observed > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Invalid ${label} for ${device.anchor_path}`);
    }
  }
  if (Number(totalBytes) !== device.total_bytes || Number(totalInodes) !== device.total_inodes) {
    throw new Error(`Filesystem capacity identity drift for ${device.anchor_path}`);
  }
  return {
    device: device.device,
    anchor_path: device.anchor_path,
    available_bytes: Number(availableBytes),
    available_inodes: Number(availableInodes),
    reserve_bytes: device.reserve_bytes,
    reserve_inodes: device.reserve_inodes,
    bytes_ok: Number(availableBytes) >= device.reserve_bytes,
    inodes_ok: Number(availableInodes) > device.reserve_inodes,
  };
}

function evaluateFastSample(configuration) {
  const filesystems = configuration.devices.map(fastFilesystemSample);
  const runtime = runtimeReport(configuration.app_root, configuration.require_running);
  const ok = filesystems.every(({ bytes_ok: bytesOk, inodes_ok: inodesOk }) => bytesOk && inodesOk) &&
    (runtime == null || runtime.ok);
  return {
    schema_version: 1,
    filesystems,
    runtime,
    ok,
    attention_required: !ok,
  };
}

function parseProcGroupStat(source) {
  const close = source.lastIndexOf(")");
  if (close < 0) throw new Error("Malformed proc stat");
  const fields = source.slice(close + 2).trim().split(/\s+/u);
  const values = {
    state: fields[0],
    parentPid: Number(fields[1]),
    processGroupId: Number(fields[2]),
    sessionId: Number(fields[3]),
    startTicks: Number(fields[19]),
  };
  for (const [label, value] of Object.entries(values).filter(([key]) => key !== "state")) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Malformed proc ${label}`);
  }
  if (values.startTicks <= 0) throw new Error("Malformed proc start ticks");
  return values;
}

function readProcessIdentity(pid, procRoot = "/proc") {
  return parseProcGroupStat(fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8"));
}

// The boot identity of the running kernel. A process-group id is only unique
// inside one boot, so a binding that does not carry the boot it was observed
// in cannot be matched against a later scan of the same number.
function readBootId(procRoot = "/proc") {
  try {
    const value = fs.readFileSync(path.join(procRoot, "sys", "kernel", "random", "boot_id"), "utf8").trim();
    return value === "" ? null : value;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "EACCES" || error?.code === "EPERM") return null;
    throw error;
  }
}

function scanProcessGroup(processGroupId, sessionId, procRoot = "/proc") {
  const members = [];
  const conflicts = [];
  for (const name of fs.readdirSync(procRoot)) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    let identity;
    try {
      identity = readProcessIdentity(pid, procRoot);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") continue;
      throw error;
    }
    if (identity.processGroupId !== processGroupId) continue;
    const member = { pid, ...identity };
    if (identity.sessionId === sessionId) members.push(member);
    else conflicts.push(member);
  }
  return { members, conflicts };
}

// Bound the retained residual identity so a pathological group cannot grow the
// report without limit. The count stays exact; only the rows are capped.
const RESIDUAL_EVIDENCE_LIMIT = 64;

function residualEvidence(members) {
  return members.slice(0, RESIDUAL_EVIDENCE_LIMIT).map(({
    pid, state, parentPid, processGroupId, sessionId, startTicks,
  }) => ({
    pid,
    state,
    parentPid,
    // The group and session the member was seen in. Without them a retained
    // row cannot say which owned group it belonged to.
    processGroupId,
    sessionId,
    startTicks,
    // A zombie keeps its group and session until it is reaped, so it holds the
    // group non-empty exactly like a live process.
    zombie: state === "Z" || state === "X" || state === "x",
  }));
}

function verifyOwnedGroup(binding, { requireLauncher = false } = {}) {
  const snapshot = scanProcessGroup(binding.processGroupId, binding.sessionId);
  if (snapshot.conflicts.length > 0) {
    throw new Error(`Ambiguous process-group identity ${binding.processGroupId}`);
  }
  const launcher = snapshot.members.find(({ pid }) => pid === binding.pid);
  if (launcher != null && launcher.startTicks !== binding.startTicks) {
    throw new Error(`Launcher identity changed for PID ${binding.pid}`);
  }
  if (requireLauncher && launcher == null) {
    throw new Error(`Launcher identity disappeared before command release: ${binding.pid}`);
  }
  return snapshot.members;
}

function signalOwnedGroup(binding, signal, dependencies = {}) {
  const inspectOwnedGroup = dependencies.verifyOwnedGroup ?? verifyOwnedGroup;
  const sendSignal = dependencies.kill ?? process.kill;
  const members = inspectOwnedGroup(binding);
  if (members.length === 0) return false;
  try {
    sendSignal(-binding.processGroupId, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
  return true;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function createSignalChannel() {
  const signals = [];
  const waiters = new Set();
  const handlers = new Map();
  for (const signal of SIGNAL_NUMBERS.keys()) {
    const handler = () => {
      signals.push(signal);
      for (const waiter of [...waiters]) waiter();
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  return {
    signals,
    waitAfter(index) {
      let active = true;
      let resolver;
      const notify = () => {
        if (!active || signals.length <= index) return;
        active = false;
        waiters.delete(notify);
        resolver(signals[index]);
      };
      const promise = new Promise((resolve) => {
        resolver = resolve;
        waiters.add(notify);
        notify();
      });
      return {
        promise,
        cancel() {
          active = false;
          waiters.delete(notify);
        },
      };
    },
    dispose() {
      for (const [signal, handler] of handlers) process.off(signal, handler);
      waiters.clear();
    },
  };
}

function waitForLauncher(child) {
  return new Promise((resolve) => {
    const onExit = (code, signal) => {
      cleanup();
      resolve({ code, signal, error: null });
    };
    const onError = (error) => {
      cleanup();
      resolve({ code: null, signal: null, error: error.message });
    };
    const cleanup = () => {
      child.off("exit", onExit);
      child.off("error", onError);
    };
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function waitForHandshake(child, deadlineMs = HANDSHAKE_DEADLINE_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Launcher identity handshake timed out"));
    }, deadlineMs);
    const onMessage = (message) => {
      if (message?.type !== "ready") return;
      cleanup();
      resolve(message.binding);
    };
    const onExit = () => {
      cleanup();
      reject(new Error("Launcher exited before identity handshake"));
    };
    const onError = (error) => {
      cleanup();
      reject(new Error(`Launcher failed before identity handshake: ${error.message}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    child.on("message", onMessage);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

function isRecord(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isSafeNonnegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isSafeInteger(value) {
  return Number.isSafeInteger(value);
}

function safeNonnegativeDifference(minuend, ...subtrahends) {
  if (![minuend, ...subtrahends].every(isSafeNonnegativeInteger)) return null;
  const difference = subtrahends.reduce(
    (value, subtrahend) => value - BigInt(subtrahend),
    BigInt(minuend),
  );
  if (difference <= 0n) return 0;
  if (difference > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(difference);
}

function validateRuntimeSample(runtime, configuration) {
  if (configuration.app_root == null) return runtime == null ? null : "unexpected-runtime-report";
  if (!isRecord(runtime)) return "missing-runtime-report";
  for (const field of [
    "available_memory_bytes",
    "owned_process_count",
    "main_count",
    "renderer_count",
    "total_rss_bytes",
    "max_renderer_rss_bytes_observed",
  ]) {
    if (!isSafeNonnegativeInteger(runtime[field])) return `invalid-runtime-${field}`;
  }
  if (runtime.app_root !== configuration.app_root) return "runtime-root-mismatch";
  if (!Array.isArray(runtime.reasons) || !runtime.reasons.every((reason) => typeof reason === "string")) {
    return "invalid-runtime-reasons";
  }
  if (typeof runtime.ok !== "boolean" || typeof runtime.attention_required !== "boolean") {
    return "invalid-runtime-status";
  }
  if (runtime.attention_required !== !runtime.ok) return "inconsistent-runtime-status";
  if (
    runtime.main_count > runtime.owned_process_count ||
    runtime.renderer_count > runtime.owned_process_count ||
    runtime.main_count + runtime.renderer_count > runtime.owned_process_count ||
    runtime.max_renderer_rss_bytes_observed > runtime.total_rss_bytes ||
    (runtime.renderer_count === 0 && runtime.max_renderer_rss_bytes_observed !== 0)
  ) {
    return "inconsistent-runtime-counts";
  }
  const expectedReasons = [];
  if (runtime.main_count > 1) expectedReasons.push("multiple-main-processes");
  if (configuration.require_running && runtime.main_count !== 1) {
    expectedReasons.push("required-main-not-running");
  }
  if (runtime.max_renderer_rss_bytes_observed >= DEFAULT_MAX_RENDERER_RSS_BYTES) {
    expectedReasons.push("renderer-rss-high-water");
  }
  if (runtime.total_rss_bytes >= DEFAULT_MAX_APP_RSS_BYTES) {
    expectedReasons.push("app-tree-rss-high-water");
  }
  if (runtime.available_memory_bytes < DEFAULT_MIN_AVAILABLE_MEMORY_BYTES) {
    expectedReasons.push("host-available-memory-low");
  }
  if (
    JSON.stringify(runtime.reasons) !== JSON.stringify(expectedReasons) ||
    runtime.ok !== (expectedReasons.length === 0)
  ) {
    return "inconsistent-runtime-reasons";
  }
  return null;
}

function validateFastSampleReport(report, configuration) {
  if (!isRecord(report) || report.schema_version !== 1) return "invalid-sample-schema-version";
  if (!Array.isArray(report.filesystems) || report.filesystems.length !== configuration.devices.length) {
    return "invalid-sample-filesystem-count";
  }
  for (let index = 0; index < configuration.devices.length; index += 1) {
    const expected = configuration.devices[index];
    const observed = report.filesystems[index];
    if (!isRecord(observed)) return "invalid-sample-filesystem";
    if (observed.device !== expected.device || observed.anchor_path !== expected.anchor_path) {
      return "sample-filesystem-identity-mismatch";
    }
    for (const field of ["available_bytes", "available_inodes", "reserve_bytes", "reserve_inodes"]) {
      if (!isSafeNonnegativeInteger(observed[field])) return `invalid-sample-${field}`;
    }
    if (
      observed.reserve_bytes !== expected.reserve_bytes ||
      observed.reserve_inodes !== expected.reserve_inodes
    ) {
      return "sample-reserve-mismatch";
    }
    if (
      observed.available_bytes > expected.total_bytes ||
      observed.available_inodes > expected.total_inodes
    ) {
      return "invalid-sample-filesystem-capacity";
    }
    if (typeof observed.bytes_ok !== "boolean" || typeof observed.inodes_ok !== "boolean") {
      return "invalid-sample-filesystem-status";
    }
    if (
      observed.bytes_ok !== (observed.available_bytes >= observed.reserve_bytes) ||
      observed.inodes_ok !== (observed.available_inodes > observed.reserve_inodes)
    ) {
      return "inconsistent-sample-filesystem-status";
    }
  }
  const runtimeError = validateRuntimeSample(report.runtime, configuration);
  if (runtimeError != null) return runtimeError;
  if (typeof report.ok !== "boolean" || typeof report.attention_required !== "boolean") {
    return "invalid-sample-status";
  }
  const expectedOk = report.filesystems.every(({ bytes_ok: bytesOk, inodes_ok: inodesOk }) => (
    bytesOk && inodesOk
  )) && (report.runtime == null || report.runtime.ok);
  if (report.ok !== expectedOk || report.attention_required !== !expectedOk) {
    return "inconsistent-sample-status";
  }
  return null;
}

function classifySamplerResponse(message, requestId, configuration) {
  if (!isRecord(message) || message.type !== "sample_result") {
    return { ok: false, kind: "monitor-failure", reason: "sampler-malformed-response" };
  }
  if (message.protocol_version !== SAMPLER_PROTOCOL_VERSION) {
    return { ok: false, kind: "monitor-failure", reason: "sampler-protocol-mismatch" };
  }
  if (message.request_id !== requestId) {
    return { ok: false, kind: "monitor-failure", reason: "sampler-request-id-mismatch" };
  }
  if (message.error != null) {
    return { ok: false, kind: "monitor-failure", reason: "sampler-execution-failure",
      sampler_error: typeof message.error === "string" ? message.error.replace(/[\r\n]/gu, " ").slice(0, 256) : "unclassified sampler exception" };
  }
  const schemaError = validateFastSampleReport(message.report, configuration);
  if (schemaError != null) {
    return { ok: false, kind: "monitor-failure", reason: schemaError };
  }
  if (!message.report.ok) {
    return {
      ok: false,
      kind: "resource-violation",
      reason: "sample-resource-violation",
      breachSource: "live-sample",
      report: message.report,
      request_id: requestId,
    };
  }
  return { ok: true, kind: "healthy", report: message.report, request_id: requestId };
}

function validateStorageProjection(storage, beforeStorage, options) {
  if (!isRecord(storage) || !isRecord(beforeStorage) || storage.schema_version !== 1) {
    return "invalid-postcheck-storage-schema";
  }
  if (
    storage.phase !== options.phase ||
    storage.repository !== options.repo ||
    storage.phase !== beforeStorage.phase ||
    storage.repository !== beforeStorage.repository
  ) {
    return "postcheck-storage-target-mismatch";
  }
  for (const field of ["high_water_bytes", "reserve_bytes"]) {
    if (!isSafeNonnegativeInteger(storage[field]) || !isSafeNonnegativeInteger(beforeStorage[field])) {
      return `invalid-postcheck-storage-${field}`;
    }
  }
  if (storage.high_water_bytes === 0 || beforeStorage.high_water_bytes === 0) {
    return "invalid-postcheck-storage-high_water_bytes";
  }
  if (storage.reserve_bytes !== beforeStorage.reserve_bytes) {
    return "invalid-postcheck-storage-reserve_bytes";
  }
  if (
    !Array.isArray(storage.roles) ||
    !Array.isArray(beforeStorage.roles) ||
    storage.roles.length !== beforeStorage.roles.length ||
    storage.roles.length !== options.roles.length
  ) {
    return "invalid-postcheck-storage-roles";
  }
  for (let index = 0; index < storage.roles.length; index += 1) {
    const observed = storage.roles[index];
    const expected = beforeStorage.roles[index];
    if (!isRecord(observed) || !isRecord(expected)) return "invalid-postcheck-storage-role";
    for (const field of ["name", "path", "device"]) {
      if (typeof observed[field] !== "string" || observed[field] !== expected[field]) {
        return "postcheck-storage-role-identity-mismatch";
      }
    }
    if (typeof observed.existing_path !== "string" || !path.isAbsolute(observed.existing_path)) {
      return "invalid-postcheck-storage-role-existing_path";
    }
    const existingRelative = path.relative(observed.existing_path, observed.path);
    if (
      path.isAbsolute(existingRelative) ||
      existingRelative === ".." ||
      existingRelative.startsWith(`..${path.sep}`)
    ) {
      return "postcheck-storage-role-existing_path-mismatch";
    }
    if (!isSafeNonnegativeInteger(observed.allocated_bytes)) {
      return "invalid-postcheck-storage-role-allocated_bytes";
    }
  }
  if (
    !Array.isArray(storage.filesystems) ||
    !Array.isArray(beforeStorage.filesystems) ||
    storage.filesystems.length === 0 ||
    storage.filesystems.length !== beforeStorage.filesystems.length
  ) {
    return "invalid-postcheck-storage-filesystems";
  }
  for (let index = 0; index < storage.filesystems.length; index += 1) {
    const observed = storage.filesystems[index];
    const expected = beforeStorage.filesystems[index];
    if (!isRecord(observed) || !isRecord(expected)) return "invalid-postcheck-storage-filesystem";
    for (const field of ["device", "mount_path", "anchor_path"]) {
      if (typeof observed[field] !== "string" || observed[field] !== expected[field]) {
        return "postcheck-storage-filesystem-identity-mismatch";
      }
    }
    if (JSON.stringify(observed.paths) !== JSON.stringify(expected.paths)) {
      return "postcheck-storage-path-identity-mismatch";
    }
    for (const field of [
      "available_bytes", "total_bytes", "available_inodes", "total_inodes",
      "reserve_inodes", "existing_output_bytes", "high_water_bytes",
      "additional_peak_bytes", "reserve_bytes", "required_bytes",
    ]) {
      if (!isSafeNonnegativeInteger(observed[field])) return `invalid-postcheck-storage-${field}`;
    }
    if (!isSafeInteger(observed.estimated_post_phase_bytes)) {
      return "invalid-postcheck-storage-estimated_post_phase_bytes";
    }
    for (const field of ["total_bytes", "total_inodes", "reserve_inodes", "reserve_bytes"]) {
      if (observed[field] !== expected[field]) return "postcheck-storage-threshold-identity-mismatch";
    }
    if (
      observed.high_water_bytes !== storage.high_water_bytes ||
      observed.reserve_bytes !== storage.reserve_bytes
    ) {
      return "postcheck-storage-threshold-mismatch";
    }
    if (
      observed.total_bytes === 0 ||
      observed.total_inodes === 0 ||
      observed.available_bytes > observed.total_bytes ||
      observed.available_inodes > observed.total_inodes
    ) {
      return "invalid-postcheck-storage-capacity";
    }
    const additionalPeakBytes = Math.max(0, observed.high_water_bytes - observed.existing_output_bytes);
    const requiredBytes = additionalPeakBytes + observed.reserve_bytes;
    const estimatedPostPhaseBytes = observed.available_bytes - additionalPeakBytes;
    const existingOutputBytes = storage.roles
      .filter(({ device }) => device === observed.device)
      .reduce((total, role) => total + role.allocated_bytes, 0);
    if (
      !Number.isSafeInteger(requiredBytes) ||
      !Number.isSafeInteger(existingOutputBytes) ||
      observed.existing_output_bytes !== existingOutputBytes ||
      observed.additional_peak_bytes !== additionalPeakBytes ||
      observed.required_bytes !== requiredBytes ||
      observed.estimated_post_phase_bytes !== estimatedPostPhaseBytes
    ) {
      return "inconsistent-postcheck-storage-capacity";
    }
    const bytesOk = observed.available_bytes >= observed.required_bytes;
    const inodesOk = observed.available_inodes > observed.reserve_inodes;
    if (
      typeof observed.bytes_ok !== "boolean" ||
      typeof observed.inodes_ok !== "boolean" ||
      typeof observed.ok !== "boolean" ||
      observed.bytes_ok !== bytesOk ||
      observed.inodes_ok !== inodesOk ||
      observed.ok !== (bytesOk && inodesOk)
    ) {
      return "inconsistent-postcheck-storage-status";
    }
  }
  const expectedOk = storage.filesystems.every(({ ok }) => ok);
  if (
    typeof storage.ok !== "boolean" ||
    typeof storage.attention_required !== "boolean" ||
    typeof storage.message !== "string" ||
    storage.ok !== expectedOk ||
    storage.attention_required !== !expectedOk
  ) {
    return "inconsistent-postcheck-storage-status";
  }
  return null;
}

function createStoragePostcheck(projection, beforeStorage, options) {
  const projectionError = validateStorageProjection(projection, beforeStorage, options);
  if (projectionError != null) throw new Error(projectionError);
  const filesystems = projection.filesystems.map((observed, index) => {
    const expected = beforeStorage.filesystems[index];
    const observedAvailableConsumptionBytes = safeNonnegativeDifference(
      expected.available_bytes,
      observed.available_bytes,
    );
    const observedOutputGrowthBytes = safeNonnegativeDifference(
      observed.existing_output_bytes,
      expected.existing_output_bytes,
    );
    // Deleting an existing Cargo/output allocation can make the prospective
    // phase formula grow again. That is future-run capacity, not bytes this
    // completed command consumed, so offset it before treating a high-water
    // increase as new unbudgeted input.
    const recoveredOutputBytes = safeNonnegativeDifference(
      expected.existing_output_bytes,
      observed.existing_output_bytes,
    );
    const unbudgetedHighWaterGrowthBytes = safeNonnegativeDifference(
      projection.high_water_bytes,
      beforeStorage.high_water_bytes,
      recoveredOutputBytes,
    );
    if ([
      observedAvailableConsumptionBytes,
      observedOutputGrowthBytes,
      recoveredOutputBytes,
      unbudgetedHighWaterGrowthBytes,
    ].some((value) => value == null)) {
      throw new Error("postcheck-storage-completion-arithmetic-overflow");
    }
    const observedConsumptionBytes = Math.max(
      observedAvailableConsumptionBytes,
      observedOutputGrowthBytes,
      unbudgetedHighWaterGrowthBytes,
    );
    const authorizedAdditionalPeakBytes = expected.additional_peak_bytes;
    const reserveBytesOk = observed.available_bytes >= observed.reserve_bytes;
    const envelopeBytesOk = observedConsumptionBytes <= authorizedAdditionalPeakBytes;
    const inodesOk = observed.available_inodes > observed.reserve_inodes;
    return {
      device: observed.device,
      mount_path: observed.mount_path,
      paths: observed.paths,
      anchor_path: observed.anchor_path,
      available_bytes: observed.available_bytes,
      total_bytes: observed.total_bytes,
      available_inodes: observed.available_inodes,
      total_inodes: observed.total_inodes,
      reserve_inodes: observed.reserve_inodes,
      existing_output_bytes: observed.existing_output_bytes,
      current_high_water_bytes: projection.high_water_bytes,
      authorized_high_water_bytes: beforeStorage.high_water_bytes,
      authorized_additional_peak_bytes: authorizedAdditionalPeakBytes,
      observed_available_consumption_bytes: observedAvailableConsumptionBytes,
      observed_output_growth_bytes: observedOutputGrowthBytes,
      recovered_output_bytes: recoveredOutputBytes,
      unbudgeted_high_water_growth_bytes: unbudgetedHighWaterGrowthBytes,
      observed_consumption_bytes: observedConsumptionBytes,
      reserve_bytes: observed.reserve_bytes,
      completion_required_bytes: observed.reserve_bytes,
      reserve_bytes_ok: reserveBytesOk,
      envelope_bytes_ok: envelopeBytesOk,
      inodes_ok: inodesOk,
      ok: reserveBytesOk && envelopeBytesOk && inodesOk,
    };
  });
  const ok = filesystems.every((filesystem) => filesystem.ok);
  return {
    schema_version: 1,
    assessment: "terminal-completion",
    phase: projection.phase,
    repository: projection.repository,
    current_high_water_bytes: projection.high_water_bytes,
    authorized_high_water_bytes: beforeStorage.high_water_bytes,
    reserve_bytes: projection.reserve_bytes,
    roles: projection.roles,
    filesystems,
    projection,
    ok,
    attention_required: !ok,
    message: ok
      ? `Storage completion guard passed for ${projection.phase}.`
      : `Storage completion guard blocked ${projection.phase}; terminal evidence exceeded the authorized envelope, byte reserve, or inode reserve.`,
  };
}

function createPostcheckReport(snapshot, before, options) {
  if (!isRecord(snapshot) || !isRecord(before)) {
    throw new Error("invalid-postcheck-snapshot");
  }
  const storage = createStoragePostcheck(snapshot.storage, before.storage, options);
  const runtime = snapshot.runtime;
  const ok = storage.ok && (runtime == null || runtime.ok === true);
  return { storage, runtime, ok };
}

function validateStoragePostcheck(storage, beforeStorage, options) {
  if (
    !isRecord(storage) ||
    storage.schema_version !== 1 ||
    storage.assessment !== "terminal-completion" ||
    !isRecord(storage.projection)
  ) {
    return "invalid-postcheck-storage-schema";
  }
  const projectionError = validateStorageProjection(storage.projection, beforeStorage, options);
  if (projectionError != null) return projectionError;
  const projection = storage.projection;
  if (
    storage.phase !== projection.phase ||
    storage.repository !== projection.repository ||
    storage.current_high_water_bytes !== projection.high_water_bytes ||
    storage.authorized_high_water_bytes !== beforeStorage.high_water_bytes ||
    storage.reserve_bytes !== projection.reserve_bytes ||
    JSON.stringify(storage.roles) !== JSON.stringify(projection.roles)
  ) {
    return "postcheck-storage-completion-identity-mismatch";
  }
  if (!Array.isArray(storage.filesystems) || storage.filesystems.length !== projection.filesystems.length) {
    return "invalid-postcheck-storage-completion-filesystems";
  }
  for (let index = 0; index < storage.filesystems.length; index += 1) {
    const completion = storage.filesystems[index];
    const observed = projection.filesystems[index];
    const expected = beforeStorage.filesystems[index];
    if (!isRecord(completion)) return "invalid-postcheck-storage-completion-filesystem";
    for (const field of ["device", "mount_path", "anchor_path"]) {
      if (completion[field] !== observed[field]) {
        return "postcheck-storage-completion-filesystem-identity-mismatch";
      }
    }
    if (JSON.stringify(completion.paths) !== JSON.stringify(observed.paths)) {
      return "postcheck-storage-completion-path-identity-mismatch";
    }
    for (const field of [
      "available_bytes", "total_bytes", "available_inodes", "total_inodes",
      "reserve_inodes", "existing_output_bytes", "current_high_water_bytes",
      "authorized_high_water_bytes", "authorized_additional_peak_bytes",
      "observed_available_consumption_bytes", "observed_output_growth_bytes",
      "recovered_output_bytes", "unbudgeted_high_water_growth_bytes",
      "observed_consumption_bytes", "reserve_bytes", "completion_required_bytes",
    ]) {
      if (!isSafeNonnegativeInteger(completion[field])) {
        return `invalid-postcheck-storage-completion-${field}`;
      }
    }
    const observedAvailableConsumptionBytes = safeNonnegativeDifference(
      expected.available_bytes,
      observed.available_bytes,
    );
    const observedOutputGrowthBytes = safeNonnegativeDifference(
      observed.existing_output_bytes,
      expected.existing_output_bytes,
    );
    const recoveredOutputBytes = safeNonnegativeDifference(
      expected.existing_output_bytes,
      observed.existing_output_bytes,
    );
    const unbudgetedHighWaterGrowthBytes = safeNonnegativeDifference(
      projection.high_water_bytes,
      beforeStorage.high_water_bytes,
      recoveredOutputBytes,
    );
    if ([
      observedAvailableConsumptionBytes,
      observedOutputGrowthBytes,
      recoveredOutputBytes,
      unbudgetedHighWaterGrowthBytes,
    ].some((value) => value == null)) {
      return "invalid-postcheck-storage-completion-arithmetic";
    }
    const observedConsumptionBytes = Math.max(
      observedAvailableConsumptionBytes,
      observedOutputGrowthBytes,
      unbudgetedHighWaterGrowthBytes,
    );
    const reserveBytesOk = observed.available_bytes >= observed.reserve_bytes;
    const envelopeBytesOk = observedConsumptionBytes <= expected.additional_peak_bytes;
    const inodesOk = observed.available_inodes > observed.reserve_inodes;
    if (
      completion.available_bytes !== observed.available_bytes ||
      completion.total_bytes !== observed.total_bytes ||
      completion.available_inodes !== observed.available_inodes ||
      completion.total_inodes !== observed.total_inodes ||
      completion.reserve_inodes !== observed.reserve_inodes ||
      completion.existing_output_bytes !== observed.existing_output_bytes ||
      completion.current_high_water_bytes !== projection.high_water_bytes ||
      completion.authorized_high_water_bytes !== beforeStorage.high_water_bytes ||
      completion.authorized_additional_peak_bytes !== expected.additional_peak_bytes ||
      completion.observed_available_consumption_bytes !== observedAvailableConsumptionBytes ||
      completion.observed_output_growth_bytes !== observedOutputGrowthBytes ||
      completion.recovered_output_bytes !== recoveredOutputBytes ||
      completion.unbudgeted_high_water_growth_bytes !== unbudgetedHighWaterGrowthBytes ||
      completion.observed_consumption_bytes !== observedConsumptionBytes ||
      completion.reserve_bytes !== observed.reserve_bytes ||
      completion.completion_required_bytes !== observed.reserve_bytes ||
      completion.reserve_bytes_ok !== reserveBytesOk ||
      completion.envelope_bytes_ok !== envelopeBytesOk ||
      completion.inodes_ok !== inodesOk ||
      completion.ok !== (reserveBytesOk && envelopeBytesOk && inodesOk)
    ) {
      return "inconsistent-postcheck-storage-completion";
    }
  }
  const expectedOk = storage.filesystems.every(({ ok }) => ok);
  if (
    typeof storage.ok !== "boolean" ||
    typeof storage.attention_required !== "boolean" ||
    typeof storage.message !== "string" ||
    storage.ok !== expectedOk ||
    storage.attention_required !== !expectedOk
  ) {
    return "inconsistent-postcheck-storage-completion-status";
  }
  return null;
}

function validateRuntimePostcheck(runtime, configuration) {
  const error = validateRuntimeSample(runtime, configuration);
  return error == null ? null : `postcheck-${error}`;
}

function startSampler(configuration, dependencies = {}) {
  const deadlineMs = dependencies.deadlineMs ?? SAMPLE_DEADLINE_MS;
  const handshakeDeadlineMs = dependencies.handshakeDeadlineMs ?? SAMPLER_HANDSHAKE_DEADLINE_MS;
  const stopDeadlineMs = dependencies.stopDeadlineMs ?? SAMPLER_STOP_DEADLINE_MS;
  const spawnSampler = dependencies.spawnSampler ?? ((...arguments_) => childProcess.spawn(...arguments_));
  const encoded = Buffer.from(JSON.stringify(configuration), "utf8").toString("base64url");
  const child = spawnSampler(process.execPath, [__filename, "--internal-sampler", encoded], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let readySettled = false;
  let readyResolve;
  let faultResolve;
  let doneResolve;
  let fault = null;
  let pending = null;
  let requestSequence = 0;
  let lastHealthySample = null;
  let stderr = "";
  let stopping = false;
  let shutdownAcknowledged = false;
  let closed = false;
  let closeResult = null;
  const cancelledRequestIds = new Set();
  const ready = new Promise((resolve) => { readyResolve = resolve; });
  const faultPromise = new Promise((resolve) => { faultResolve = resolve; });
  const done = new Promise((resolve) => { doneResolve = resolve; });

  const settleReady = (result) => {
    if (readySettled) return;
    readySettled = true;
    clearTimeout(handshakeTimer);
    readyResolve(result);
  };
  const latchFault = (reason, details = {}, allowWhileStopping = false) => {
    if (fault != null || (stopping && !allowWhileStopping)) return fault;
    fault = {
      ok: false,
      kind: "monitor-failure",
      reason,
      stage: readySettled ? "sampling" : "handshake",
      ...details,
    };
    settleReady(fault);
    if (pending != null) {
      clearTimeout(pending.timer);
      const current = pending;
      pending = null;
      current.resolve({ ...fault, request_id: current.requestId, elapsed_ms: Date.now() - current.startedAt });
    }
    faultResolve(fault);
    if (!closed) child.kill("SIGKILL");
    return fault;
  };
  const handshakeTimer = setTimeout(() => {
    latchFault("sampler-handshake-timeout", { elapsed_ms: handshakeDeadlineMs });
  }, handshakeDeadlineMs);

  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
    if (Buffer.byteLength(stderr) > MAX_SAMPLE_OUTPUT_BYTES) {
      latchFault("sampler-stderr-limit-exceeded");
    }
  });
  child.on("message", (message) => {
    if (!readySettled) {
      if (
        !isRecord(message) ||
        message.type !== "sampler_ready" ||
        message.protocol_version !== SAMPLER_PROTOCOL_VERSION ||
        message.worker_pid !== child.pid
      ) {
        latchFault("sampler-invalid-handshake");
        return;
      }
      settleReady({ ok: true, protocol_version: message.protocol_version, worker_pid: message.worker_pid });
      return;
    }
    if (stopping) {
      if (isRecord(message) && cancelledRequestIds.has(message.request_id)) {
        cancelledRequestIds.delete(message.request_id);
        return;
      }
      if (
        isRecord(message) &&
        message.type === "sampler_stopping" &&
        message.protocol_version === SAMPLER_PROTOCOL_VERSION &&
        message.worker_pid === child.pid
      ) {
        shutdownAcknowledged = true;
        return;
      }
      latchFault("sampler-invalid-shutdown-ack", {}, true);
      return;
    }
    if (isRecord(message) && cancelledRequestIds.has(message.request_id)) {
      cancelledRequestIds.delete(message.request_id);
      return;
    }
    if (pending == null) {
      latchFault("sampler-unsolicited-response");
      return;
    }
    const current = pending;
    const result = classifySamplerResponse(message, current.requestId, configuration);
    if (result.kind === "monitor-failure") {
      latchFault(result.reason, {
        request_id: current.requestId,
        elapsed_ms: Date.now() - current.startedAt,
        ...(result.sampler_error ? { sampler_error: result.sampler_error } : {}),
      });
      return;
    }
    clearTimeout(current.timer);
    pending = null;
    const completed = { ...result, elapsed_ms: Date.now() - current.startedAt };
    if (result.ok) lastHealthySample = completed;
    current.resolve(completed);
  });
  child.once("error", (error) => {
    latchFault("sampler-spawn-failure", { error: error.message });
  });
  child.once("close", (code, signal) => {
    closed = true;
    closeResult = { code, signal };
    clearTimeout(handshakeTimer);
    doneResolve(closeResult);
    if (!stopping || !shutdownAcknowledged || code !== 0 || signal != null) {
      latchFault(
        "sampler-process-failure",
        { worker_exit_code: code, worker_signal: signal },
        true,
      );
    }
  });

  return {
    ready,
    fault: faultPromise,
    request() {
      if (fault != null) return { promise: Promise.resolve(fault), cancel() {} };
      if (!readySettled) {
        return {
          promise: Promise.resolve({ ok: false, kind: "monitor-failure", reason: "sampler-not-ready" }),
          cancel() {},
        };
      }
      if (pending != null) {
        const duplicate = latchFault("sampler-overlapping-request");
        return { promise: Promise.resolve(duplicate), cancel() {} };
      }
      const requestId = ++requestSequence;
      const startedAt = Date.now();
      let resolve;
      const promise = new Promise((resolver) => { resolve = resolver; });
      const timer = setTimeout(() => {
        latchFault("sampler-timeout", {
          request_id: requestId,
          elapsed_ms: Date.now() - startedAt,
        });
      }, deadlineMs);
      pending = { requestId, startedAt, timer, resolve };
      try {
        child.send({
          type: "sample",
          protocol_version: SAMPLER_PROTOCOL_VERSION,
          request_id: requestId,
        }, (error) => {
          if (error != null) latchFault("sampler-send-failure", { error: error.message, request_id: requestId });
        });
      } catch (error) {
        latchFault("sampler-send-failure", {
          error: error instanceof Error ? error.message : String(error),
          request_id: requestId,
        });
      }
      return {
        promise,
        cancel() {
          if (pending?.requestId !== requestId) return;
          clearTimeout(pending.timer);
          pending = null;
          cancelledRequestIds.add(requestId);
          resolve({ cancelled: true, request_id: requestId, elapsed_ms: Date.now() - startedAt });
        },
      };
    },
    async stop() {
      stopping = true;
      if (pending != null) {
        clearTimeout(pending.timer);
        const current = pending;
        pending = null;
        cancelledRequestIds.add(current.requestId);
        current.resolve({
          cancelled: true,
          request_id: current.requestId,
          elapsed_ms: Date.now() - current.startedAt,
        });
      }
      if (!closed && child.connected) {
        try {
          child.send(
            { type: "shutdown", protocol_version: SAMPLER_PROTOCOL_VERSION },
            (error) => {
              if (error != null && !closed) child.kill("SIGKILL");
            },
          );
        } catch {
          child.kill("SIGKILL");
        }
      } else if (!closed) {
        child.kill("SIGKILL");
      }
      let timedOut = false;
      let reapTimedOut = false;
      const waitForClose = async () => {
        let timer;
        const completed = await Promise.race([
          done.then(() => true),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), stopDeadlineMs);
          }),
        ]);
        clearTimeout(timer);
        return completed;
      };
      if (!closed) {
        const stopped = await waitForClose();
        if (!stopped && !closed) {
          timedOut = true;
          child.kill("SIGKILL");
        }
        if (!closed) {
          const reaped = await waitForClose();
          if (!reaped && !closed) reapTimedOut = true;
        }
      }
      const ok = (
        !timedOut &&
        !reapTimedOut &&
        shutdownAcknowledged &&
        closeResult?.code === 0 &&
        closeResult?.signal == null
      );
      return {
        ok,
        reaped: closed,
        timed_out: timedOut,
        reap_timed_out: reapTimedOut,
        shutdown_acknowledged: shutdownAcknowledged,
        worker_exit_code: closeResult?.code ?? null,
        worker_signal: closeResult?.signal ?? null,
        error: ok ? null : "sampler teardown did not complete cleanly",
      };
    },
    snapshot() {
      return {
        protocol_version: SAMPLER_PROTOCOL_VERSION,
        last_request_id: requestSequence || null,
        last_healthy_sample: lastHealthySample,
        failure: fault,
        stderr: stderr || null,
        worker_exit_code: closeResult?.code ?? null,
        worker_signal: closeResult?.signal ?? null,
      };
    },
  };
}

async function waitForGroupEmpty(binding, deadlineMs = GROUP_EMPTY_DEADLINE_MS) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const members = verifyOwnedGroup(binding);
    if (members.length === 0) return true;
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
}

async function terminateOwnedGroup(
  binding,
  initialSignal,
  signalChannel,
  signalIndex,
  { graceMs = TERMINATION_GRACE_MS, emptyDeadlineMs = GROUP_EMPTY_DEADLINE_MS } = {},
) {
  signalOwnedGroup(binding, initialSignal);
  const deadline = Date.now() + graceMs;
  for (;;) {
    if (verifyOwnedGroup(binding).length === 0) return { escalated: false, empty: true };
    if (signalChannel.signals.length > signalIndex || Date.now() >= deadline) break;
    await sleep(50);
  }
  signalOwnedGroup(binding, "SIGKILL");
  return {
    escalated: true,
    empty: await waitForGroupEmpty(binding, emptyDeadlineMs),
  };
}

function launcherExitStatus(commandResult, launcherResult) {
  if (commandResult?.code != null) return commandResult.code;
  const signal = commandResult?.signal ?? launcherResult?.signal;
  const signalNumber = os.constants.signals[signal];
  if (Number.isSafeInteger(signalNumber)) return 128 + signalNumber;
  if (launcherResult?.code != null) return launcherResult.code;
  return 2;
}

function appendFailure(current, next) {
  return current == null ? next : `${current}; ${next}`;
}

function observedLauncherBinding(launcher) {
  if (!Number.isSafeInteger(launcher?.pid) || launcher.pid <= 0) return null;
  try {
    const identity = readProcessIdentity(launcher.pid);
    if (identity.processGroupId !== launcher.pid || identity.sessionId !== launcher.pid) return null;
    return {
      pid: launcher.pid,
      startTicks: identity.startTicks,
      processGroupId: identity.processGroupId,
      sessionId: identity.sessionId,
    };
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ESRCH") return null;
    throw error;
  }
}

// Retain a verified handshake or a live-proc recovery observation. This report
// is not authenticated and neither source alone proves historical ownership,
// complete descendant cleanup, or a later acceptance.
function launcherBindingReport(binding, { bootId = null, source = null } = {}) {
  if (binding == null || !["handshake", "live-proc-recovery"].includes(source)) return null;
  return {
    pid: binding.pid,
    process_group_id: binding.processGroupId,
    session_id: binding.sessionId,
    start_ticks: binding.startTicks,
    boot_id: bootId,
    source,
  };
}

// Bind the exact argv vector this guard hands to the launcher. The digest is
// domain-separated and length-framed so command text, argument
// boundaries, ordering and optional flags are all covered. It is an
// observation aid, not authentication: it does not prove a historical run,
// provenance, process cleanup, admission, or producer ownership. Raw argv is
// never included in the report.
function commandIdentityReport({ phase, command, commandArguments } = {}) {
  if (phase !== COMMAND_IDENTITY_PHASE) return null;
  const base = {
    algorithm: "sha256",
    domain: COMMAND_IDENTITY_DOMAIN,
    authenticating: false,
    scope: "exact-argv-observation-only",
  };
  if (
    typeof command !== "string" ||
    command.length === 0 ||
    !Array.isArray(commandArguments) ||
    commandArguments.length + 1 > COMMAND_IDENTITY_MAX_ELEMENTS
  ) {
    return { ...base, available: false, reason: "invalid-command-vector" };
  }
  const elements = [command, ...commandArguments];
  const encoded = [];
  let totalBytes = 0;
  for (const element of elements) {
    if (typeof element !== "string") {
      return { ...base, available: false, reason: "invalid-command-vector" };
    }
    const byteLength = Buffer.byteLength(element, "utf8");
    if (
      byteLength > COMMAND_IDENTITY_MAX_ELEMENT_BYTES ||
      totalBytes > COMMAND_IDENTITY_MAX_ARGV_BYTES - byteLength
    ) {
      return { ...base, available: false, reason: "command-vector-too-large" };
    }
    totalBytes += byteLength;
    encoded.push(Buffer.from(element, "utf8"));
  }
  const hash = createHash("sha256");
  hash.update(`${COMMAND_IDENTITY_DOMAIN}\n`);
  for (const bytes of encoded) {
    // Byte-length framing keeps element boundaries unambiguous, so
    // ["ab", "c"] and ["a", "bc"] can never produce the same digest.
    hash.update(`${bytes.length}\n`);
    hash.update(bytes);
  }
  return {
    ...base,
    available: true,
    argv_elements: elements.length,
    argv_bytes: totalBytes,
    digest: `sha256:${hash.digest("hex")}`,
  };
}

function inspectGroupProof(binding) {
  if (binding == null) {
    return { empty: null, ambiguous: false, residualCount: null, error: null,
      residuals: [], residualsTruncated: false };
  }
  try {
    const members = verifyOwnedGroup(binding);
    return {
      empty: members.length === 0,
      ambiguous: false,
      residualCount: members.length,
      error: null,
      // Retain what the residuals were, not only how many. A bare count cannot
      // later say whether the group held live descendants or unreaped zombies.
      residuals: residualEvidence(members),
      residualsTruncated: members.length > RESIDUAL_EVIDENCE_LIMIT,
    };
  } catch (error) {
    return {
      empty: false,
      ambiguous: true,
      residualCount: null,
      error: error instanceof Error ? error.message : String(error),
      residuals: [],
      residualsTruncated: false,
    };
  }
}

async function raceDelayLauncherSignal(
  milliseconds,
  launcherDone,
  signalChannel,
  signalIndex,
  samplerFault,
) {
  const signalWait = signalChannel.waitAfter(signalIndex);
  let timer;
  const delay = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ type: "delay" }), milliseconds);
  });
  const outcome = await Promise.race([
    delay,
    launcherDone.then((result) => ({ type: "launcher", result })),
    signalWait.promise.then((signal) => ({ type: "signal", signal })),
    samplerFault.then((result) => ({ type: "monitor", result })),
  ]);
  clearTimeout(timer);
  signalWait.cancel();
  return outcome;
}

async function raceSampleLauncherSignal(
  sample,
  launcherDone,
  signalChannel,
  signalIndex,
  samplerFault,
) {
  const signalWait = signalChannel.waitAfter(signalIndex);
  const outcome = await Promise.race([
    sample.promise.then((result) => ({ type: "sample", result })),
    launcherDone.then((result) => ({ type: "launcher", result })),
    signalWait.promise.then((signal) => ({ type: "signal", signal })),
    samplerFault.then((result) => ({ type: "monitor", result })),
  ]);
  signalWait.cancel();
  if (outcome.type !== "sample") {
    sample.cancel();
    await sample.promise;
  }
  return outcome;
}

function classifyPostcheck(report, spawned, before, configuration, options) {
  if (!spawned) return null;
  if (
    !isRecord(report) ||
    typeof report.error === "string" ||
    !isRecord(before) ||
    !isRecord(configuration)
  ) {
    return {
      kind: "monitor-failure",
      reason: "postcheck-trust-failure",
      stage: "postcheck",
    };
  }
  const storageError = validateStoragePostcheck(report.storage, before.storage, options);
  const runtimeError = validateRuntimePostcheck(report.runtime, configuration);
  if (storageError != null || runtimeError != null) {
    return {
      kind: "monitor-failure",
      reason: storageError ?? runtimeError,
      stage: "postcheck",
    };
  }
  if (typeof report.ok !== "boolean") {
    return { kind: "monitor-failure", reason: "postcheck-trust-failure", stage: "postcheck" };
  }
  const expectedOk = report.storage.ok && (report.runtime == null || report.runtime.ok);
  if (report.ok !== expectedOk) {
    return {
      kind: "monitor-failure",
      reason: "postcheck-inconsistent-status",
      stage: "postcheck",
    };
  }
  if (!report.ok) {
    return {
      kind: "resource-violation",
      reason: "postcheck-resource-violation",
      stage: "postcheck",
      breachSource: "postcheck",
      report,
    };
  }
  return { kind: null };
}

async function runGuardedCommand(options, dependencies = {}) {
  if (!Array.isArray(options.commandArguments)) {
    throw new Error("Guarded execution requires commandArguments to be an array");
  }
  // Freeze one copy before any await. The launcher and the report consume this
  // same vector, so a caller mutating its original array cannot split them.
  const launchCommand = options.command;
  const launchArguments = Object.freeze(options.commandArguments.slice());
  assertPrebuiltPackageCommand({ ...options, command: launchCommand, commandArguments: launchArguments });
  const commandIdentity = commandIdentityReport({
    phase: options.phase,
    command: launchCommand,
    commandArguments: launchArguments,
  });
  if (options.phase === COMMAND_IDENTITY_PHASE && commandIdentity?.available !== true) {
    throw new Error("Installed admission command identity is unavailable");
  }
  const createSampler = dependencies.startSampler ?? startSampler;
  const inspectPreflight = dependencies.preflight ?? preflight;
  const spawnLauncher = dependencies.spawnLauncher ?? ((...arguments_) => childProcess.spawn(...arguments_));
  const sampleIntervalMs = dependencies.sampleIntervalMs ?? SAMPLE_INTERVAL_MS;
  const handshakeDeadlineMs = dependencies.handshakeDeadlineMs ?? HANDSHAKE_DEADLINE_MS;
  const terminationOptions = dependencies.terminationOptions ?? {};
  const signalChannel = createSignalChannel();
  let logDescriptor;
  let launcher;
  let launcherDone;
  let launcherResult;
  let binding;
  let commandResult;
  let failure = null;
  let guardFault = null;
  let monitorReport = null;
  let sampler;
  let samplerTeardown = null;
  let samplerSnapshot = null;
  let terminationEscalated = false;
  let forwardedSignal = null;
  let spawned = false;
  let before;
  let configuration;
  let after = null;
  let groupProof = { empty: null, ambiguous: false, residualCount: null, error: null };
  // Correlation fields are observations, not proof that a later report is
  // authentic, covers the same artifacts, or actually performed a readback.
  const runIdentity = {
    guard_run_id: randomUUID(),
    started_at: new Date().toISOString(),
    boot_id: readBootId(),
  };
  let bindingSource = null;
  try {
    const validated = validateLogPath(options.logFile, options.repo);
    options = { ...options, repo: validated.repositoryPath, logFile: validated.logFile };
    before = inspectPreflight(options);
    if (!before.ok) {
      return {
        exitCode: 2,
        report: {
          schema_version: 1,
          phase: options.phase,
          ...(commandIdentity == null ? {} : { command_identity: commandIdentity }),
          ...runIdentity,
          finished_at: new Date().toISOString(),
          ok: false,
          attention_required: true,
          state: "preflight-blocked",
          preflight: before,
        },
      };
    }
    configuration = sampleConfiguration(before, options);
    sampler = createSampler(configuration, dependencies.samplerOptions ?? {});
    const samplerReady = await sampler.ready;
    if (samplerReady?.ok !== true) {
      guardFault = {
        kind: "monitor-failure",
        reason: samplerReady?.reason ?? "sampler-handshake-failure",
        stage: samplerReady?.stage ?? "handshake",
      };
      failure = guardFault.reason;
      throw new Error("Sampler did not establish a trusted ready handshake");
    }
    logDescriptor = fs.openSync(options.logFile, "wx", 0o600);
    launcher = spawnLauncher(process.execPath, [__filename, "--internal-launcher"], {
      detached: true,
      stdio: ["ignore", logDescriptor, logDescriptor, "ipc"],
    });
    spawned = true;
    fs.closeSync(logDescriptor);
    logDescriptor = undefined;
    launcherDone = waitForLauncher(launcher);
    launcher.on("message", (message) => {
      if (message?.type === "command_exit") commandResult = message;
    });
    const handshakeOutcome = await Promise.race([
      waitForHandshake(launcher, handshakeDeadlineMs)
        .then((launcherBinding) => ({ type: "launcher", binding: launcherBinding })),
      sampler.fault.then((result) => ({ type: "monitor", result })),
    ]);
    if (handshakeOutcome.type === "monitor") {
      guardFault = handshakeOutcome.result;
      failure = guardFault.reason ?? "sampler-failed";
      throw new Error("Sampler failed before guarded command release");
    }
    binding = handshakeOutcome.binding;
    if (
      binding.pid !== launcher.pid ||
      binding.processGroupId !== launcher.pid ||
      binding.sessionId !== launcher.pid
    ) {
      throw new Error("Launcher handshake did not establish a private process group and session");
    }
    const [launcherIdentity] = verifyOwnedGroup(binding, { requireLauncher: true })
      .filter(({ pid }) => pid === binding.pid);
    if (launcherIdentity == null || launcherIdentity.startTicks !== binding.startTicks) {
      throw new Error("Launcher handshake identity does not match live process evidence");
    }
    bindingSource = "handshake";
    launcher.send({
      type: "start",
      command: launchCommand,
      arguments: launchArguments,
    });

    let observedSignalCount = 0;
    const terminateAndJoin = async (signal) => {
      const termination = await terminateOwnedGroup(
        binding,
        signal,
        signalChannel,
        observedSignalCount,
        terminationOptions,
      );
      terminationEscalated ||= termination.escalated;
      if (!termination.empty) failure = "owned-process-group-not-empty";
      launcherResult = await launcherDone;
    };
    for (;;) {
      const waitOutcome = await raceDelayLauncherSignal(
        sampleIntervalMs,
        launcherDone,
        signalChannel,
        observedSignalCount,
        sampler.fault,
      );
      if (waitOutcome.type === "launcher") {
        launcherResult = waitOutcome.result;
        break;
      }
      if (waitOutcome.type === "signal") {
        forwardedSignal = waitOutcome.signal;
        observedSignalCount += 1;
        await terminateAndJoin(forwardedSignal);
        break;
      }
      if (waitOutcome.type === "monitor") {
        guardFault ??= waitOutcome.result;
        failure = guardFault.reason ?? "sampler-failed";
        await terminateAndJoin("SIGTERM");
        break;
      }
      const sample = sampler.request();
      const sampleOutcome = await raceSampleLauncherSignal(
        sample,
        launcherDone,
        signalChannel,
        observedSignalCount,
        sampler.fault,
      );
      if (sampleOutcome.type === "launcher") {
        launcherResult = sampleOutcome.result;
        break;
      }
      if (sampleOutcome.type === "signal") {
        forwardedSignal = sampleOutcome.signal;
        observedSignalCount += 1;
        await terminateAndJoin(forwardedSignal);
        break;
      }
      if (sampleOutcome.type === "monitor") {
        guardFault ??= sampleOutcome.result;
        failure = guardFault.reason ?? "sampler-failed";
        await terminateAndJoin("SIGTERM");
        break;
      }
      if (!sampleOutcome.result.ok) {
        guardFault ??= sampleOutcome.result;
        monitorReport = sampleOutcome.result.report ?? null;
        failure = sampleOutcome.result.reason ?? "sample-failed";
        await terminateAndJoin("SIGTERM");
        break;
      }
    }

    if (binding != null && verifyOwnedGroup(binding).length > 0) {
      const termination = await terminateOwnedGroup(
        binding,
        "SIGTERM",
        signalChannel,
        signalChannel.signals.length,
        terminationOptions,
      );
      terminationEscalated ||= termination.escalated;
      if (!termination.empty) failure = "owned-process-group-not-empty";
    }
  } catch (error) {
    failure = appendFailure(
      failure,
      error instanceof Error ? error.message : String(error),
    );
    if (binding == null && spawned) {
      try {
        binding = observedLauncherBinding(launcher);
        bindingSource = "live-proc-recovery";
      } catch (bindingError) {
        failure = appendFailure(failure, `launcher recovery failed: ${bindingError.message}`);
      }
    }
    if (binding != null) {
      try {
        const termination = await terminateOwnedGroup(
          binding,
          "SIGTERM",
          signalChannel,
          signalChannel.signals.length,
          terminationOptions,
        );
        terminationEscalated ||= termination.escalated;
        if (!termination.empty) failure = appendFailure(failure, "owned process group remains");
      } catch (terminationError) {
        failure = appendFailure(failure, `termination failed: ${terminationError.message}`);
      }
    }
    if (launcherDone != null) launcherResult = await launcherDone;
  } finally {
    signalChannel.dispose();
    if (logDescriptor != null) fs.closeSync(logDescriptor);
    if (sampler != null) {
      try {
        samplerTeardown = await sampler.stop();
        samplerSnapshot = sampler.snapshot();
        if (samplerSnapshot?.failure != null && guardFault == null) {
          guardFault = samplerSnapshot.failure;
          failure = appendFailure(failure, guardFault.reason ?? "sampler-failed");
        }
        if (samplerTeardown.ok !== true && guardFault == null) {
          guardFault = {
            kind: "monitor-failure",
            reason: "sampler-teardown-failure",
            stage: "teardown",
          };
          failure = appendFailure(failure, samplerTeardown.error);
        }
      } catch (error) {
        samplerTeardown = {
          ok: false,
          reaped: false,
          error: error instanceof Error ? error.message : String(error),
        };
        samplerSnapshot = sampler.snapshot?.() ?? null;
        guardFault ??= {
          kind: "monitor-failure",
          reason: "sampler-teardown-failure",
          stage: "teardown",
        };
        failure = appendFailure(failure, `sampler teardown failed: ${samplerTeardown.error}`);
      }
    }
    if (spawned) {
      try {
        const snapshot = inspectPreflight(options);
        after = createPostcheckReport(snapshot, before, options);
      } catch (error) {
        after = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    groupProof = inspectGroupProof(binding);
    if (groupProof.ambiguous) {
      failure = appendFailure(failure, `terminal group proof failed: ${groupProof.error}`);
    } else if (groupProof.empty === false) {
      failure = appendFailure(
        failure,
        `terminal group proof found ${groupProof.residualCount} residual process(es)`,
      );
    }
  }

  const postcheckResult = classifyPostcheck(after, spawned, before, configuration, options);
  if (guardFault == null && postcheckResult?.kind != null) {
    guardFault = postcheckResult;
    if (postcheckResult.kind === "monitor-failure") {
      failure = appendFailure(failure, postcheckResult.reason);
    }
  }
  const terminalProof = groupProof.empty === true;
  if (guardFault == null && forwardedSignal == null) {
    if (launcherResult?.error != null) {
      failure = appendFailure(failure, `launcher process failure: ${launcherResult.error}`);
    } else if (spawned && failure == null && commandResult == null) {
      failure = "launcher exited without a terminal command result";
    }
  }
  let exitCode;
  let state;
  if (guardFault?.kind === "resource-violation") {
    exitCode = 3;
    state = "resource-violation";
  } else if (guardFault?.kind === "monitor-failure") {
    exitCode = 2;
    state = "monitor-failure";
  } else if (forwardedSignal != null && terminalProof && failure == null) {
    exitCode = 128 + SIGNAL_NUMBERS.get(forwardedSignal);
    state = "forwarded-signal";
  } else if (failure != null || !terminalProof) {
    exitCode = 2;
    state = "attention-required";
  } else {
    exitCode = launcherExitStatus(commandResult, launcherResult);
    state = exitCode === 0 ? "completed" : "command-failed";
  }
  return {
    exitCode,
    report: {
      schema_version: 1,
      phase: options.phase,
      ...(commandIdentity == null ? {} : { command_identity: commandIdentity }),
      ...runIdentity,
      finished_at: new Date().toISOString(),
      state,
      ok: exitCode === 0,
      attention_required: ["attention-required", "monitor-failure", "resource-violation"].includes(state),
      command_exit_code: commandResult?.code ?? null,
      command_signal: commandResult?.signal ?? null,
      forwarded_signal: forwardedSignal,
      failure,
      monitor_sample: monitorReport,
      monitor_failure: guardFault?.kind === "monitor-failure" ? guardFault : null,
      resource_breach_source: guardFault?.kind === "resource-violation"
        ? (guardFault.breachSource ?? "live-sample")
        : null,
      resource_breach_evidence: guardFault?.kind === "resource-violation"
        ? (guardFault.report ?? after)
        : null,
      sampler: samplerSnapshot,
      sampler_teardown: samplerTeardown,
      log_file: options.logFile,
      process_group_empty: groupProof.empty,
      process_group_identity_ambiguous: groupProof.ambiguous,
      residual_process_count: groupProof.residualCount,
      // Additive evidence only: the gates below still read the count and the
      // empty proof. A report from before this field has no rows, and that
      // absence is itself the finding rather than a clean group.
      residual_processes: groupProof.residuals ?? [],
      residual_processes_truncated: groupProof.residualsTruncated === true,
      // An observed identity for future corroboration; this is not authority
      // to infer a clean historical recovery from the report alone.
      launcher_binding: launcherBindingReport(binding, {
        bootId: runIdentity.boot_id,
        source: bindingSource,
      }),
      termination_escalated: terminationEscalated,
      preflight: before,
      postcheck: after,
    },
  };
}

function internalSampler(encoded) {
  let configuration;
  try {
    configuration = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!isRecord(configuration) || !Array.isArray(configuration.devices)) {
      throw new Error("Invalid sampler configuration");
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  process.on("message", (message) => {
    if (
      message?.type === "shutdown" &&
      message.protocol_version === SAMPLER_PROTOCOL_VERSION
    ) {
      process.send({
        type: "sampler_stopping",
        protocol_version: SAMPLER_PROTOCOL_VERSION,
        worker_pid: process.pid,
      }, (error) => process.exit(error == null ? 0 : 2));
      return;
    }
    if (
      message?.type !== "sample" ||
      message.protocol_version !== SAMPLER_PROTOCOL_VERSION ||
      !Number.isSafeInteger(message.request_id) ||
      message.request_id <= 0
    ) {
      process.stderr.write("Invalid sampler request\n");
      process.exit(2);
      return;
    }
    try {
      process.send({
        type: "sample_result",
        protocol_version: SAMPLER_PROTOCOL_VERSION,
        request_id: message.request_id,
        report: evaluateFastSample(configuration),
        error: null,
      });
    } catch (error) {
      process.send({
        type: "sample_result",
        protocol_version: SAMPLER_PROTOCOL_VERSION,
        request_id: message.request_id,
        report: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  process.send({
    type: "sampler_ready",
    protocol_version: SAMPLER_PROTOCOL_VERSION,
    worker_pid: process.pid,
  });
}

function internalLauncher() {
  for (const signal of SIGNAL_NUMBERS.keys()) process.on(signal, () => {});
  const identity = readProcessIdentity(process.pid);
  process.send({
    type: "ready",
    binding: {
      pid: process.pid,
      startTicks: identity.startTicks,
      processGroupId: identity.processGroupId,
      sessionId: identity.sessionId,
    },
  });
  process.once("message", (message) => {
    if (message?.type !== "start" || typeof message.command !== "string" || !Array.isArray(message.arguments)) {
      process.send(
        { type: "command_exit", code: 125, signal: null, error: "invalid-start-message" },
        () => process.exit(125),
      );
      return;
    }
    const command = childProcess.spawn(message.command, message.arguments, {
      shell: false,
      stdio: ["ignore", "inherit", "inherit"],
    });
    let terminal = false;
    const finish = (result, status) => {
      if (terminal) return;
      terminal = true;
      process.send(result, () => process.exit(status));
    };
    command.once("error", (error) => {
      finish({ type: "command_exit", code: 125, signal: null, error: error.message }, 125);
    });
    command.once("exit", (code, signal) => {
      const signalNumber = os.constants.signals[signal];
      finish(
        { type: "command_exit", code, signal },
        code ?? (Number.isSafeInteger(signalNumber) ? 128 + signalNumber : 125),
      );
    });
  });
}

async function main() {
  if (process.argv[2] === "--internal-launcher") return internalLauncher();
  if (process.argv[2] === "--internal-sampler") return internalSampler(process.argv[3] ?? "");
  try {
    const result = await runGuardedCommand(parseArguments(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result.report, null, 2)}\n`);
    process.exitCode = result.exitCode;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      schema_version: 1,
      ok: false,
      attention_required: true,
      state: "invalid-request",
      message: error instanceof Error ? error.message : String(error),
    }, null, 2)}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  assertPrebuiltPackageCommand,
  GROUP_EMPTY_DEADLINE_MS,
  HANDSHAKE_DEADLINE_MS,
  SAMPLER_HANDSHAKE_DEADLINE_MS,
  SAMPLER_PROTOCOL_VERSION,
  SAMPLER_STOP_DEADLINE_MS,
  SAMPLE_DEADLINE_MS,
  SAMPLE_INTERVAL_MS,
  TERMINATION_GRACE_MS,
  classifyPostcheck,
  classifySamplerResponse,
  COMMAND_IDENTITY_DOMAIN,
  COMMAND_IDENTITY_MAX_ARGV_BYTES,
  COMMAND_IDENTITY_MAX_ELEMENTS,
  COMMAND_IDENTITY_MAX_ELEMENT_BYTES,
  COMMAND_IDENTITY_PHASE,
  commandIdentityReport,
  createPostcheckReport,
  createStoragePostcheck,
  evaluateFastSample,
  fastFilesystemSample,
  launcherExitStatus,
  parseArguments,
  parseProcGroupStat,
  readBootId,
  runGuardedCommand,
  RESIDUAL_EVIDENCE_LIMIT,
  residualEvidence,
  runtimeReport,
  safeNonnegativeDifference,
  scanProcessGroup,
  signalOwnedGroup,
  startSampler,
  terminateOwnedGroup,
  validateStorageProjection,
  validateStoragePostcheck,
  validateLogPath,
  verifyOwnedGroup,
  launcherBindingReport,
};

if (require.main === module) void main();
