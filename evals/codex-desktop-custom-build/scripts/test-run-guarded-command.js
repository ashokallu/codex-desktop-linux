#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { EventEmitter } = require("node:events");

const runnerPath = path.resolve(
  __dirname,
  "../../../.codex/skills/codex-desktop-custom-build/scripts/run-guarded-command.js",
);
const {
  assertPrebuiltPackageCommand,
  SAMPLER_PROTOCOL_VERSION,
  classifyPostcheck,
  classifySamplerResponse,
  createPostcheckReport,
  parseArguments,
  runGuardedCommand,
  runtimeReport,
  safeNonnegativeDifference,
  signalOwnedGroup,
  startSampler,
  validateLogPath,
} = require(runnerPath);
const { buildReport } = require(path.resolve(
  __dirname,
  "../../../.codex/skills/codex-desktop-custom-build/scripts/check-build-space.js",
));

test('installed admission guard accepts only the fixed activated-only recovery flag', () => {
  const repo = '/fixture/repo';
  const options = { phase: 'installed-admission-acceptance', repo, command: process.execPath,
    commandArguments: [path.join(repo, 'scripts/build-admissions.mjs'), '--spec', '/fixture/spec.json',
      '--owner-approved', '--resume-activated-only'] };
  assert.doesNotThrow(() => assertPrebuiltPackageCommand(options));
  for (const args of [[...options.commandArguments, '--activate'],
    [...options.commandArguments.slice(0, 4), '--unexpected']]) {
    assert.throws(() => assertPrebuiltPackageCommand({ ...options, commandArguments: args }));
  }
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-guarded-command-"));
  const repo = path.join(root, "repo");
  const temporary = path.join(root, "tmp");
  const evaluation = path.join(repo, "evaluation");
  fs.mkdirSync(evaluation, { recursive: true });
  fs.mkdirSync(temporary);
  return {
    root,
    options: {
      phase: "js-skill-validation",
      repo,
      roles: [
        { name: "tmpdir", path: temporary },
        { name: "eval_workspace", path: evaluation },
      ],
      logFile: path.join(root, "command.log"),
      appRoot: null,
      requireRunning: false,
      command: process.execPath,
      commandArguments: ["-e", "process.exit(0)"],
    },
  };
}

test("completion arithmetic remains exact across safe-integer boundaries", () => {
  assert.equal(safeNonnegativeDifference(10, 4, 3), 3);
  assert.equal(safeNonnegativeDifference(3, 4), 0);
  assert.equal(
    safeNonnegativeDifference(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    0,
  );
  assert.equal(safeNonnegativeDifference(-1, 0), null);
});

function greenPreflight(options) {
  const storage = buildReport(options);
  return {
    storage,
    runtime: null,
    ok: storage.ok,
  };
}

function failedPreflight(options) {
  const report = greenPreflight(options);
  const filesystem = report.storage.filesystems[0];
  filesystem.available_bytes = 0;
  filesystem.estimated_post_phase_bytes = -filesystem.additional_peak_bytes;
  filesystem.bytes_ok = false;
  filesystem.ok = false;
  report.storage.ok = false;
  report.storage.attention_required = true;
  report.storage.message = `Storage guard blocked ${options.phase}; no materializing command is authorized.`;
  report.ok = false;
  return {
    ...report,
  };
}

function failedSample(reason = "sample-resource-violation", report = null) {
  return {
    promise: Promise.resolve({
      ok: false,
      kind: reason === "sample-resource-violation" ? "resource-violation" : "monitor-failure",
      reason,
      report,
      breachSource: reason === "sample-resource-violation" ? "live-sample" : undefined,
    }),
    cancel() {},
  };
}

function healthySample() {
  return {
    promise: Promise.resolve({
      ok: true,
      kind: "healthy",
      request_id: 1,
      report: {
        schema_version: 1,
        filesystems: [],
        runtime: null,
        ok: true,
        attention_required: false,
      },
    }),
    cancel() {},
  };
}

function warmSamplerFromFactory(sampleFactory) {
  const fault = new Promise(() => {});
  return {
    ready: Promise.resolve({ ok: true, protocol_version: SAMPLER_PROTOCOL_VERSION }),
    fault,
    request: sampleFactory,
    async stop() {
      return {
        ok: true,
        reaped: true,
        timed_out: false,
        worker_exit_code: 0,
        worker_signal: null,
        error: null,
      };
    },
    snapshot() {
      return {
        protocol_version: SAMPLER_PROTOCOL_VERSION,
        last_request_id: null,
        last_healthy_sample: null,
        failure: null,
        stderr: null,
        worker_exit_code: 0,
        worker_signal: null,
      };
    },
  };
}

function spawnSamplerScript(source, spawnOptions) {
  return childProcess.spawn(process.execPath, ["-e", source], spawnOptions);
}

function failAfterLogMatches(logFile, pattern, report = null) {
  const deadline = Date.now() + 2_000;
  return () => {
    const ready = fs.existsSync(logFile) && pattern.test(fs.readFileSync(logFile, "utf8"));
    return ready
      ? failedSample("sample-resource-violation", report)
      : Date.now() >= deadline
        ? failedSample("test-readiness-timeout")
        : healthySample();
  };
}

function emitSignalsAfterLogMatches(logFile, pattern, signals) {
  let nextTimer = null;
  const deadline = Date.now() + 2_000;
  const poll = setInterval(() => {
    const ready = fs.existsSync(logFile) && pattern.test(fs.readFileSync(logFile, "utf8"));
    if (!ready && Date.now() < deadline) return;
    clearInterval(poll);
    const emitNext = (index) => {
      if (index >= signals.length) return;
      process.emit(signals[index]);
      nextTimer = setTimeout(() => emitNext(index + 1), 20);
    };
    emitNext(0);
  }, 5);
  return () => {
    clearInterval(poll);
    if (nextTimer != null) clearTimeout(nextTimer);
  };
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

async function stopFixtureProcess(child) {
  if (child.exitCode != null || child.signalCode != null) return;
  const terminal = new Promise((resolve) => child.once("exit", resolve));
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
  await terminal;
}

test("runs exact argv without a shell and writes child output only to the exclusive log", async () => {
  const { root, options } = fixture();
  try {
    options.commandArguments = [
      "-e",
      "console.log(JSON.stringify(process.argv.slice(1)))",
      "two words",
      "$literal",
      "semi;colon",
    ];
    const result = await runGuardedCommand(options);
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.equal(result.report.state, "completed");
    assert.equal(result.report.process_group_empty, true);
    assert.equal(result.report.sampler_teardown.ok, true);
    assert.equal(result.report.sampler_teardown.reaped, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(options.logFile, "utf8")), [
      "two words",
      "$literal",
      "semi;colon",
    ]);
    assert.equal(fs.statSync(options.logFile).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("accepts a declared role path that is created during the guarded command", async () => {
  const { root, options } = fixture();
  const evaluation = options.roles.find(({ name }) => name === "eval_workspace").path;
  try {
    fs.rmSync(evaluation, { recursive: true, force: true });
    options.commandArguments = [
      "-e",
      `require("node:fs").mkdirSync(${JSON.stringify(evaluation)}, { recursive: true })`,
    ];
    const result = await runGuardedCommand(options, { sampleIntervalMs: 1_000 });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    const beforeRole = result.report.preflight.storage.roles.find(({ name }) => name === "eval_workspace");
    const afterRole = result.report.postcheck.storage.roles.find(({ name }) => name === "eval_workspace");
    assert.equal(beforeRole.existing_path, options.repo);
    assert.equal(afterRole.existing_path, evaluation);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("preserves an ordinary child exit without misclassifying it as a guard alert", async () => {
  const { root, options } = fixture();
  try {
    options.commandArguments = ["-e", "process.exit(3)"];
    const result = await runGuardedCommand(options, { preflight: greenPreflight });
    assert.equal(result.exitCode, 3, JSON.stringify(result.report));
    assert.equal(result.report.state, "command-failed");
    assert.equal(result.report.attention_required, false);
    assert.equal(result.report.process_group_empty, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("blocks before log creation or spawn when comprehensive preflight fails", async () => {
  const { root, options } = fixture();
  const marker = path.join(root, "spawned");
  try {
    options.commandArguments = ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes")`];
    const result = await runGuardedCommand(options, { preflight: failedPreflight });
    assert.equal(result.exitCode, 2);
    assert.equal(result.report.state, "preflight-blocked");
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.existsSync(options.logFile), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fails closed and reaps a detached launcher that never handshakes", async () => {
  const { root, options } = fixture();
  try {
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      handshakeDeadlineMs: 25,
      terminationOptions: { graceMs: 100, emptyDeadlineMs: 500 },
      spawnLauncher(_command, _arguments, spawnOptions) {
        return childProcess.spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          spawnOptions,
        );
      },
    });
    assert.equal(result.exitCode, 2);
    assert.match(result.report.failure, /handshake timed out/u);
    assert.equal(result.report.process_group_empty, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("classifies malformed, stale, and schema-invalid sampler responses as monitor failures", () => {
  const configuration = { devices: [], app_root: null, require_running: false };
  assert.equal(
    classifySamplerResponse("not-an-object", 1, configuration).reason,
    "sampler-malformed-response",
  );
  assert.equal(
    classifySamplerResponse({
      type: "sample_result",
      protocol_version: SAMPLER_PROTOCOL_VERSION,
      request_id: 2,
      report: {},
      error: null,
    }, 1, configuration).reason,
    "sampler-request-id-mismatch",
  );
  assert.equal(
    classifySamplerResponse({
      type: "sample_result",
      protocol_version: SAMPLER_PROTOCOL_VERSION,
      request_id: 1,
      report: {},
      error: null,
    }, 1, configuration).reason,
    "invalid-sample-schema-version",
  );
  const runtimeConfiguration = {
    devices: [],
    app_root: "/opt/rosterloom",
    require_running: true,
  };
  assert.equal(
    classifySamplerResponse({
      type: "sample_result",
      protocol_version: SAMPLER_PROTOCOL_VERSION,
      request_id: 1,
      report: {
        schema_version: 1,
        filesystems: [],
        runtime: {
          app_root: runtimeConfiguration.app_root,
          available_memory_bytes: 8 * 1024 ** 3,
          owned_process_count: 1,
          main_count: 1,
          renderer_count: 0,
          total_rss_bytes: 0,
          max_renderer_rss_bytes_observed: 0,
          reasons: ["host-available-memory-low"],
          ok: true,
          attention_required: false,
        },
        ok: true,
        attention_required: false,
      },
      error: null,
    }, 1, runtimeConfiguration).reason,
    "inconsistent-runtime-reasons",
  );
  const runtimeBreach = {
    schema_version: 1,
    filesystems: [],
    runtime: {
      app_root: runtimeConfiguration.app_root,
      available_memory_bytes: 1024 ** 3,
      owned_process_count: 1,
      main_count: 1,
      renderer_count: 0,
      total_rss_bytes: 0,
      max_renderer_rss_bytes_observed: 0,
      reasons: ["host-available-memory-low"],
      ok: false,
      attention_required: true,
    },
    ok: false,
    attention_required: true,
  };
  assert.equal(
    classifySamplerResponse({
      type: "sample_result",
      protocol_version: SAMPLER_PROTOCOL_VERSION,
      request_id: 1,
      report: runtimeBreach,
      error: null,
    }, 1, runtimeConfiguration).kind,
    "resource-violation",
  );
});

test("live sampler applies the 20 GiB whole-app boundary", () => {
  const configuration = { devices: [], app_root: "/opt/rosterloom", require_running: true };
  for (const totalRssBytes of [10 * 1024 ** 3, 20 * 1024 ** 3 - 1, 20 * 1024 ** 3, 20 * 1024 ** 3 + 1]) {
    const blocked = totalRssBytes >= 20 * 1024 ** 3;
    const result = classifySamplerResponse({
      type: "sample_result",
      protocol_version: SAMPLER_PROTOCOL_VERSION,
      request_id: 1,
      error: null,
      report: {
        schema_version: 1,
        filesystems: [],
        runtime: {
          app_root: configuration.app_root,
          available_memory_bytes: 8 * 1024 ** 3,
          owned_process_count: 3,
          main_count: 1,
          renderer_count: 1,
          total_rss_bytes: totalRssBytes,
          max_renderer_rss_bytes_observed: 1024 ** 3,
          reasons: blocked ? ["app-tree-rss-high-water"] : [],
          ok: !blocked,
          attention_required: blocked,
        },
        ok: !blocked,
        attention_required: blocked,
      },
    }, 1, configuration);
    assert.equal(result.kind, blocked ? "resource-violation" : "healthy");
  }
});

test("preserves a schema-valid live resource breach", () => {
  const configuration = {
    devices: [{
      device: "1",
      anchor_path: "/tmp",
      total_bytes: 100,
      total_inodes: 100,
      reserve_bytes: 20,
      reserve_inodes: 10,
    }],
    app_root: null,
    require_running: false,
  };
  const report = {
    schema_version: 1,
    filesystems: [{
      device: "1",
      anchor_path: "/tmp",
      available_bytes: 19,
      available_inodes: 100,
      reserve_bytes: 20,
      reserve_inodes: 10,
      bytes_ok: false,
      inodes_ok: true,
    }],
    runtime: null,
    ok: false,
    attention_required: true,
  };
  const result = classifySamplerResponse({
    type: "sample_result",
    protocol_version: SAMPLER_PROTOCOL_VERSION,
    request_id: 1,
    report,
    error: null,
  }, 1, configuration);
  assert.equal(result.kind, "resource-violation");
  assert.equal(result.breachSource, "live-sample");
  assert.deepEqual(result.report, report);
});

test("enforces the warm sampler deadline under deterministic response delay", async () => {
  const delayed = startSampler(
    { devices: [], app_root: null, require_running: false },
    {
      spawnSampler(_command, _arguments, spawnOptions) {
        return childProcess.spawn(process.execPath, ["-e", [
          `process.send({ type: "sampler_ready", protocol_version: ${SAMPLER_PROTOCOL_VERSION}, worker_pid: process.pid });`,
          "process.on('message', (message) => {",
          "  if (message.type === 'sample') setTimeout(() => process.send({ type: 'sample_result', protocol_version: message.protocol_version, request_id: message.request_id, report: { schema_version: 1, filesystems: [], runtime: null, ok: true, attention_required: false }, error: null }), 1100);",
          `  if (message.type === 'shutdown') process.send({ type: "sampler_stopping", protocol_version: ${SAMPLER_PROTOCOL_VERSION}, worker_pid: process.pid }, () => process.exit(0));`,
          "});",
        ].join(" ")], spawnOptions);
      },
    },
  );
  assert.equal((await delayed.ready).ok, true);
  const tolerated = await delayed.request().promise;
  assert.equal(tolerated.ok, true, 'a response later than the former one-second bound is accepted');
  assert.ok(tolerated.elapsed_ms >= 1000);
  assert.equal((await delayed.stop()).ok, true);
  const sampler = startSampler(
    { devices: [], app_root: null, require_running: false },
    {
      deadlineMs: 20,
      stopDeadlineMs: 100,
      spawnSampler(_command, _arguments, spawnOptions) {
        return childProcess.spawn(process.execPath, ["-e", [
          `process.send({ type: "sampler_ready", protocol_version: ${SAMPLER_PROTOCOL_VERSION}, worker_pid: process.pid });`,
          "process.on('message', (message) => {",
          "  if (message.type === 'sample') setTimeout(() => process.send({ type: 'sample_result', protocol_version: message.protocol_version, request_id: message.request_id, report: null, error: null }), 100);",
          `  if (message.type === 'shutdown') process.send({ type: "sampler_stopping", protocol_version: ${SAMPLER_PROTOCOL_VERSION}, worker_pid: process.pid }, () => process.exit(0));`,
          "});",
        ].join(" ")], spawnOptions);
      },
    },
  );
  assert.equal((await sampler.ready).ok, true);
  const result = await sampler.request().promise;
  assert.equal(result.kind, "monitor-failure");
  assert.equal(result.reason, "sampler-timeout");
  const teardown = await sampler.stop();
  assert.equal(teardown.reaped, true);
});

test("does not release the guarded command before the sampler handshake", async () => {
  const { root, options } = fixture();
  let releaseReady;
  let launcherSpawned = false;
  try {
    const sampler = warmSamplerFromFactory(healthySample);
    sampler.ready = new Promise((resolve) => { releaseReady = resolve; });
    const running = runGuardedCommand(options, {
      preflight: greenPreflight,
      startSampler: () => sampler,
      spawnLauncher(...arguments_) {
        launcherSpawned = true;
        return childProcess.spawn(...arguments_);
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(launcherSpawned, false);
    releaseReady({ ok: true, protocol_version: SAMPLER_PROTOCOL_VERSION });
    const result = await running;
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.equal(launcherSpawned, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("classifies sampler spawn and post-handshake crash as monitor failures", async () => {
  const configuration = { devices: [], app_root: null, require_running: false };
  const failedSpawn = startSampler(configuration, {
    handshakeDeadlineMs: 100,
    stopDeadlineMs: 100,
    spawnSampler(_command, _arguments, spawnOptions) {
      return childProcess.spawn("/definitely/missing/codex-sampler", [], spawnOptions);
    },
  });
  assert.equal((await failedSpawn.ready).reason, "sampler-spawn-failure");
  assert.equal((await failedSpawn.stop()).reaped, true);

  const crashed = startSampler(configuration, {
    stopDeadlineMs: 100,
    spawnSampler(_command, _arguments, spawnOptions) {
      return spawnSamplerScript([
        `process.send({ type: "sampler_ready", protocol_version: ${SAMPLER_PROTOCOL_VERSION}, worker_pid: process.pid });`,
        "process.on('message', (message) => { if (message.type === 'sample') process.exit(7); });",
      ].join(" "), spawnOptions);
    },
  });
  assert.equal((await crashed.ready).ok, true);
  const crashResult = await crashed.request().promise;
  assert.equal(crashResult.kind, "monitor-failure");
  assert.equal(crashResult.reason, "sampler-process-failure");
  assert.equal((await crashed.stop()).reaped, true);

  const unexpectedCleanExit = startSampler(configuration, {
    stopDeadlineMs: 100,
    spawnSampler(_command, _arguments, spawnOptions) {
      return spawnSamplerScript([
        `process.send({ type: "sampler_ready", protocol_version: ${SAMPLER_PROTOCOL_VERSION}, worker_pid: process.pid }, () => process.exit(0));`,
      ].join(" "), spawnOptions);
    },
  });
  assert.equal((await unexpectedCleanExit.ready).ok, true);
  assert.equal((await unexpectedCleanExit.fault).reason, "sampler-process-failure");
  const unexpectedTeardown = await unexpectedCleanExit.stop();
  assert.equal(unexpectedTeardown.reaped, true);
  assert.equal(unexpectedTeardown.shutdown_acknowledged, false);
});

test("bounds sampler teardown when a killed worker never reports close", async () => {
  const worker = new EventEmitter();
  worker.pid = 4242;
  worker.connected = true;
  worker.stderr = new EventEmitter();
  worker.send = (_message, callback) => callback?.(null);
  worker.kill = () => true;
  const sampler = startSampler(
    { devices: [], app_root: null, require_running: false },
    {
      stopDeadlineMs: 10,
      spawnSampler() {
        queueMicrotask(() => worker.emit("message", {
          type: "sampler_ready",
          protocol_version: SAMPLER_PROTOCOL_VERSION,
          worker_pid: worker.pid,
        }));
        return worker;
      },
    },
  );
  assert.equal((await sampler.ready).ok, true);
  const startedAt = Date.now();
  const teardown = await sampler.stop();
  assert.equal(teardown.ok, false);
  assert.equal(teardown.reaped, false);
  assert.equal(teardown.timed_out, true);
  assert.equal(teardown.reap_timed_out, true);
  assert.ok(Date.now() - startedAt < 200, JSON.stringify(teardown));
});

test("sampler fault during launcher handshake prevents command release", async () => {
  const { root, options } = fixture();
  let failure = null;
  let resolveFault;
  const fault = new Promise((resolve) => { resolveFault = resolve; });
  const sampler = warmSamplerFromFactory(healthySample);
  sampler.fault = fault;
  sampler.snapshot = () => ({
    protocol_version: SAMPLER_PROTOCOL_VERSION,
    last_request_id: null,
    last_healthy_sample: null,
    failure,
    stderr: null,
    worker_exit_code: 7,
    worker_signal: null,
  });
  try {
    setTimeout(() => {
      failure = {
        ok: false,
        kind: "monitor-failure",
        reason: "sampler-process-failure",
        stage: "sampling",
      };
      resolveFault(failure);
    }, 10);
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      startSampler: () => sampler,
      spawnLauncher(_command, _arguments, spawnOptions) {
        return childProcess.spawn(process.execPath, ["-e", [
          "const fs = require('node:fs');",
          "const text = fs.readFileSync('/proc/self/stat', 'utf8');",
          "const fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\\s+/u);",
          "setTimeout(() => process.send({ type: 'ready', binding: { pid: process.pid, startTicks: Number(fields[19]), processGroupId: Number(fields[2]), sessionId: Number(fields[3]) } }), 100);",
          "setInterval(() => {}, 1000);",
        ].join(" ")], spawnOptions);
      },
      terminationOptions: { graceMs: 100, emptyDeadlineMs: 500 },
    });
    assert.equal(result.exitCode, 2, JSON.stringify(result.report));
    assert.equal(result.report.state, "monitor-failure");
    assert.equal(result.report.monitor_failure.reason, "sampler-process-failure");
    assert.equal(fs.readFileSync(options.logFile, "utf8"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("unsolicited duplicate response fails while cancellation-induced late response is ignored", async () => {
  const configuration = { devices: [], app_root: null, require_running: false };
  const report = {
    schema_version: 1,
    filesystems: [],
    runtime: null,
    ok: true,
    attention_required: false,
  };
  const duplicate = startSampler(configuration, {
    stopDeadlineMs: 100,
    spawnSampler(_command, _arguments, spawnOptions) {
      return spawnSamplerScript([
        `const report = ${JSON.stringify(report)};`,
        `process.send({ type: "sampler_ready", protocol_version: ${SAMPLER_PROTOCOL_VERSION}, worker_pid: process.pid });`,
        "process.on('message', (message) => {",
        "  if (message.type === 'sample') {",
        "    const response = { type: 'sample_result', protocol_version: message.protocol_version, request_id: message.request_id, report, error: null };",
        "    process.send(response, () => process.send(response));",
        "  }",
        `  if (message.type === 'shutdown') process.send({ type: "sampler_stopping", protocol_version: ${SAMPLER_PROTOCOL_VERSION}, worker_pid: process.pid }, () => process.exit(0));`,
        "});",
      ].join(" "), spawnOptions);
    },
  });
  assert.equal((await duplicate.ready).ok, true);
  assert.equal((await duplicate.request().promise).ok, true);
  assert.equal((await duplicate.fault).reason, "sampler-unsolicited-response");
  assert.equal((await duplicate.stop()).reaped, true);

  const delayed = startSampler(configuration, {
    deadlineMs: 100,
    stopDeadlineMs: 100,
    spawnSampler(_command, _arguments, spawnOptions) {
      return spawnSamplerScript([
        `const report = ${JSON.stringify(report)};`,
        `process.send({ type: "sampler_ready", protocol_version: ${SAMPLER_PROTOCOL_VERSION}, worker_pid: process.pid });`,
        "process.on('message', (message) => {",
        "  if (message.type === 'sample') setTimeout(() => process.send({ type: 'sample_result', protocol_version: message.protocol_version, request_id: message.request_id, report, error: null }), 20);",
        `  if (message.type === 'shutdown') process.send({ type: "sampler_stopping", protocol_version: ${SAMPLER_PROTOCOL_VERSION}, worker_pid: process.pid }, () => process.exit(0));`,
        "});",
      ].join(" "), spawnOptions);
    },
  });
  assert.equal((await delayed.ready).ok, true);
  const cancelled = delayed.request();
  cancelled.cancel();
  assert.equal((await cancelled.promise).cancelled, true);
  const noFault = await Promise.race([
    delayed.fault.then(() => false),
    new Promise((resolve) => setTimeout(() => resolve(true), 50)),
  ]);
  assert.equal(noFault, true);
  assert.equal((await delayed.stop()).ok, true);
});

test("refuses to signal when process-group ownership is ambiguous", () => {
  let killed = false;
  assert.throws(
    () => signalOwnedGroup(
      { pid: 10, startTicks: 20, processGroupId: 10, sessionId: 10 },
      "SIGTERM",
      {
        verifyOwnedGroup() {
          throw new Error("Ambiguous process-group identity 10");
        },
        kill() {
          killed = true;
        },
      },
    ),
    /Ambiguous process-group identity/u,
  );
  assert.equal(killed, false);
});

test("treats a launcher exit without a terminal command result as infrastructure attention", async () => {
  const { root, options } = fixture();
  try {
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      spawnLauncher(_command, _arguments, spawnOptions) {
        return childProcess.spawn(
          process.execPath,
          [
            "-e",
            [
              "const fs = require('node:fs');",
              "const text = fs.readFileSync('/proc/self/stat', 'utf8');",
              "const fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\\s+/u);",
              "process.send({ type: 'ready', binding: { pid: process.pid, startTicks: Number(fields[19]), processGroupId: Number(fields[2]), sessionId: Number(fields[3]) } });",
              "process.on('message', (message) => { if (message?.type === 'start') setTimeout(() => process.exit(0), 20); });",
            ].join(" "),
          ],
          spawnOptions,
        );
      },
    });
    assert.equal(result.exitCode, 2, JSON.stringify(result.report));
    assert.equal(result.report.state, "attention-required");
    assert.match(result.report.failure, /without a terminal command result/u);
    assert.equal(result.report.process_group_empty, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("live resource breach owns command descendants and overrides the child result", async () => {
  const { root, options } = fixture();
  const monitorReport = {
    ok: false,
    attention_required: true,
    filesystems: [{ device: "1", bytes_ok: false, inodes_ok: true }],
  };
  try {
    options.commandArguments = [
      "-e",
      [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        "console.log(child.pid);",
        "setInterval(() => {}, 1000);",
      ].join(" "),
    ];
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      sampleIntervalMs: 10,
      startSampler: () => warmSamplerFromFactory(
        failAfterLogMatches(options.logFile, /^\d+/u, monitorReport),
      ),
      terminationOptions: { graceMs: 250, emptyDeadlineMs: 750 },
    });
    assert.equal(result.exitCode, 3, JSON.stringify(result.report));
    assert.equal(result.report.state, "resource-violation");
    assert.equal(result.report.process_group_empty, true);
    assert.deepEqual(result.report.monitor_sample, monitorReport);
    assert.match(fs.readFileSync(options.logFile, "utf8"), /^\d+/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sampler infrastructure failure exits two without resource evidence", async () => {
  const { root, options } = fixture();
  try {
    options.commandArguments = ["-e", "setInterval(() => {}, 1000)"];
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      sampleIntervalMs: 10,
      startSampler: () => warmSamplerFromFactory(
        () => failedSample("sampler-timeout"),
      ),
      terminationOptions: { graceMs: 250, emptyDeadlineMs: 750 },
    });
    assert.equal(result.exitCode, 2, JSON.stringify(result.report));
    assert.equal(result.report.state, "monitor-failure");
    assert.equal(result.report.monitor_failure.reason, "sampler-timeout");
    assert.equal(result.report.resource_breach_source, null);
    assert.equal(result.report.resource_breach_evidence, null);
    assert.equal(result.report.process_group_empty, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("escalates after grace when the guarded command ignores SIGTERM", async () => {
  const { root, options } = fixture();
  try {
    options.commandArguments = [
      "-e",
      "console.log('ready'); process.on('SIGTERM', () => console.log('ignored')); setInterval(() => {}, 1000)",
    ];
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      sampleIntervalMs: 10,
      startSampler: () => warmSamplerFromFactory(
        failAfterLogMatches(options.logFile, /^ready$/mu),
      ),
      terminationOptions: { graceMs: 50, emptyDeadlineMs: 750 },
    });
    assert.equal(result.exitCode, 3, JSON.stringify(result.report));
    assert.equal(result.report.termination_escalated, true);
    assert.equal(result.report.process_group_empty, true);
    assert.match(fs.readFileSync(options.logFile, "utf8"), /^ready$/mu);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("never signals an unrelated process group during monitor termination", async () => {
  const { root, options } = fixture();
  const unrelated = childProcess.spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore" },
  );
  try {
    options.commandArguments = ["-e", "setInterval(() => {}, 1000)"];
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      sampleIntervalMs: 150,
      startSampler: () => warmSamplerFromFactory(() => failedSample()),
      terminationOptions: { graceMs: 250, emptyDeadlineMs: 750 },
    });
    assert.equal(result.exitCode, 3, JSON.stringify(result.report));
    assert.equal(processExists(unrelated.pid), true);
  } finally {
    await stopFixtureProcess(unrelated);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("cancels and reaps an in-flight sampler when the command completes", async () => {
  const { root, options } = fixture();
  let cancelled = false;
  try {
    options.commandArguments = ["-e", "setTimeout(() => process.exit(0), 30)"];
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      sampleIntervalMs: 1,
      startSampler: () => warmSamplerFromFactory(() => {
        let resolve;
        const promise = new Promise((resolver) => {
          resolve = resolver;
        });
        return {
          promise,
          cancel() {
            cancelled = true;
            resolve({ cancelled: true });
          },
        };
      }),
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.equal(cancelled, true);
    assert.equal(result.report.process_group_empty, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a latched sampler failure overrides a simultaneously completed command", async () => {
  const { root, options } = fixture();
  const samplerFailure = {
    ok: false,
    kind: "monitor-failure",
    reason: "sampler-process-failure",
    stage: "sampling",
  };
  try {
    const sampler = warmSamplerFromFactory(healthySample);
    sampler.snapshot = () => ({
      protocol_version: SAMPLER_PROTOCOL_VERSION,
      last_request_id: null,
      last_healthy_sample: null,
      failure: samplerFailure,
      stderr: null,
      worker_exit_code: 7,
      worker_signal: null,
    });
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      startSampler: () => sampler,
    });
    assert.equal(result.exitCode, 2, JSON.stringify(result.report));
    assert.equal(result.report.state, "monitor-failure");
    assert.equal(result.report.monitor_failure.reason, "sampler-process-failure");
    assert.equal(result.report.command_exit_code, 0);
    assert.equal(result.report.resource_breach_source, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("forwards the first external signal and returns its conventional status", async () => {
  const { root, options } = fixture();
  let signalTimer;
  try {
    options.commandArguments = ["-e", "setInterval(() => {}, 1000)"];
    signalTimer = setTimeout(() => process.emit("SIGINT"), 30);
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      sampleIntervalMs: 1_000,
      terminationOptions: { graceMs: 250, emptyDeadlineMs: 750 },
    });
    assert.equal(result.exitCode, 130, JSON.stringify(result.report));
    assert.equal(result.report.forwarded_signal, "SIGINT");
    assert.equal(result.report.process_group_empty, true);
  } finally {
    clearTimeout(signalTimer);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("malformed or status-only postchecks remain monitor failures", () => {
  const { root, options } = fixture();
  try {
    const before = greenPreflight(options);
    const configuration = {
      devices: before.storage.filesystems.map((filesystem) => ({
        device: filesystem.device,
        anchor_path: filesystem.anchor_path,
        total_bytes: filesystem.total_bytes,
        total_inodes: filesystem.total_inodes,
        reserve_bytes: filesystem.reserve_bytes,
        reserve_inodes: filesystem.reserve_inodes,
      })),
      app_root: null,
      require_running: false,
    };
    const malformed = structuredClone(before);
    malformed.storage.filesystems[0].available_bytes = "unknown";
    assert.equal(
      classifyPostcheck(malformed, true, before, configuration, options).kind,
      "monitor-failure",
    );

    const statusOnlyFailure = structuredClone(before);
    statusOnlyFailure.storage.ok = false;
    statusOnlyFailure.storage.attention_required = true;
    statusOnlyFailure.ok = false;
    const result = classifyPostcheck(statusOnlyFailure, true, before, configuration, options);
    assert.equal(result.kind, "monitor-failure");
    assert.equal(result.reason, "invalid-postcheck-storage-schema");

    const unrelatedExistingPath = structuredClone(before);
    unrelatedExistingPath.storage.roles[1].existing_path = path.join(root, "sibling");
    const unrelated = classifyPostcheck(
      unrelatedExistingPath,
      true,
      before,
      configuration,
      options,
    );
    assert.equal(unrelated.kind, "monitor-failure");
    assert.equal(unrelated.reason, "invalid-postcheck-storage-schema");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("terminal postcheck does not reserve a second phase envelope after success", () => {
  const { root, options } = fixture();
  try {
    const before = greenPreflight(options);
    const afterProjection = structuredClone(before);
    const baseline = before.storage.filesystems[0];
    const observed = afterProjection.storage.filesystems[0];
    baseline.available_bytes = baseline.reserve_bytes + baseline.additional_peak_bytes + 128;
    observed.available_bytes = observed.reserve_bytes + observed.additional_peak_bytes - 1;
    observed.estimated_post_phase_bytes = observed.available_bytes - observed.additional_peak_bytes;
    observed.bytes_ok = false;
    observed.ok = false;
    afterProjection.storage.ok = false;
    afterProjection.storage.attention_required = true;
    afterProjection.storage.message =
      `Storage guard blocked ${options.phase}; no materializing command is authorized.`;
    afterProjection.ok = false;

    const postcheck = createPostcheckReport(afterProjection, before, options);
    const configuration = {
      devices: before.storage.filesystems.map((filesystem) => ({
        device: filesystem.device,
        anchor_path: filesystem.anchor_path,
        total_bytes: filesystem.total_bytes,
        total_inodes: filesystem.total_inodes,
        reserve_bytes: filesystem.reserve_bytes,
        reserve_inodes: filesystem.reserve_inodes,
      })),
      app_root: null,
      require_running: false,
    };
    assert.equal(afterProjection.storage.ok, false);
    assert.equal(postcheck.storage.assessment, "terminal-completion");
    assert.equal(postcheck.storage.filesystems[0].reserve_bytes_ok, true);
    assert.equal(postcheck.storage.filesystems[0].envelope_bytes_ok, true);
    assert.equal(postcheck.storage.ok, true);
    assert.equal(postcheck.ok, true);
    assert.equal(classifyPostcheck(postcheck, true, before, configuration, options).kind, null);

    const tamperedArithmetic = structuredClone(postcheck);
    tamperedArithmetic.storage.filesystems[0].observed_consumption_bytes += 1;
    assert.equal(
      classifyPostcheck(tamperedArithmetic, true, before, configuration, options).reason,
      "inconsistent-postcheck-storage-completion",
    );
    const tamperedProjection = structuredClone(postcheck);
    tamperedProjection.storage.projection.roles[1].existing_path = path.join(root, "sibling");
    assert.equal(
      classifyPostcheck(tamperedProjection, true, before, configuration, options).reason,
      "postcheck-storage-role-existing_path-mismatch",
    );
    const statusOnlyFailure = structuredClone(postcheck);
    statusOnlyFailure.storage.ok = false;
    statusOnlyFailure.storage.attention_required = true;
    statusOnlyFailure.ok = false;
    assert.equal(
      classifyPostcheck(statusOnlyFailure, true, before, configuration, options).reason,
      "inconsistent-postcheck-storage-completion-status",
    );

    const overrunProjection = structuredClone(afterProjection);
    const overrun = overrunProjection.storage.filesystems[0];
    overrun.available_bytes = overrun.reserve_bytes + 1;
    overrun.estimated_post_phase_bytes = overrun.available_bytes - overrun.additional_peak_bytes;
    const overrunPostcheck = createPostcheckReport(overrunProjection, before, options);
    assert.equal(overrunPostcheck.storage.filesystems[0].reserve_bytes_ok, true);
    assert.equal(overrunPostcheck.storage.filesystems[0].envelope_bytes_ok, false);
    assert.equal(overrunPostcheck.storage.ok, false);
    assert.equal(
      classifyPostcheck(overrunPostcheck, true, before, configuration, options).kind,
      "resource-violation",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("guarded command accepts a terminal completion when only the rerun projection is red", async () => {
  const { root, options } = fixture();
  try {
    const before = greenPreflight(options);
    const afterProjection = structuredClone(before);
    const baseline = before.storage.filesystems[0];
    const observed = afterProjection.storage.filesystems[0];
    baseline.available_bytes = baseline.reserve_bytes + baseline.additional_peak_bytes + 128;
    observed.available_bytes = observed.reserve_bytes + observed.additional_peak_bytes - 1;
    observed.estimated_post_phase_bytes = observed.available_bytes - observed.additional_peak_bytes;
    observed.bytes_ok = false;
    observed.ok = false;
    afterProjection.storage.ok = false;
    afterProjection.storage.attention_required = true;
    afterProjection.storage.message =
      `Storage guard blocked ${options.phase}; no materializing command is authorized.`;
    afterProjection.ok = false;
    let calls = 0;
    const result = await runGuardedCommand(options, {
      preflight() {
        calls += 1;
        return calls === 1 ? before : afterProjection;
      },
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.equal(result.report.state, "completed");
    assert.equal(result.report.postcheck.storage.projection.ok, false);
    assert.equal(result.report.postcheck.storage.ok, true);
    assert.equal(result.report.postcheck.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("schema-valid postcheck breach overrides forwarded signal status", async () => {
  const { root, options } = fixture();
  let calls = 0;
  let signalTimer;
  try {
    options.commandArguments = ["-e", "setInterval(() => {}, 1000)"];
    signalTimer = setTimeout(() => process.emit("SIGINT"), 30);
    const result = await runGuardedCommand(options, {
      preflight(currentOptions) {
        calls += 1;
        return calls === 1 ? greenPreflight(currentOptions) : failedPreflight(currentOptions);
      },
      sampleIntervalMs: 1_000,
      terminationOptions: { graceMs: 250, emptyDeadlineMs: 750 },
    });
    assert.equal(result.exitCode, 3, JSON.stringify(result.report));
    assert.equal(result.report.state, "resource-violation");
    assert.equal(result.report.forwarded_signal, "SIGINT");
    assert.equal(result.report.resource_breach_source, "postcheck");
    assert.equal(result.report.process_group_empty, true);
  } finally {
    clearTimeout(signalTimer);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a repeated external termination signal triggers revalidated escalation", async () => {
  const { root, options } = fixture();
  let cancelSignals = () => {};
  try {
    options.commandArguments = [
      "-e",
      "console.log('ready'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
    ];
    cancelSignals = emitSignalsAfterLogMatches(
      options.logFile,
      /^ready$/mu,
      ["SIGTERM", "SIGTERM"],
    );
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      sampleIntervalMs: 1_000,
      terminationOptions: { graceMs: 1_000, emptyDeadlineMs: 750 },
    });
    assert.equal(result.exitCode, 143, JSON.stringify(result.report));
    assert.equal(result.report.termination_escalated, true);
    assert.equal(result.report.process_group_empty, true);
    assert.match(fs.readFileSync(options.logFile, "utf8"), /^ready$/mu);
  } finally {
    cancelSignals();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("terminates lingering same-session descendants before preserving child success", async () => {
  const { root, options } = fixture();
  try {
    options.commandArguments = [
      "-e",
      [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        "console.log(child.pid);",
        "child.unref();",
      ].join(" "),
    ];
    const result = await runGuardedCommand(options, {
      preflight: greenPreflight,
      sampleIntervalMs: 1_000,
      terminationOptions: { graceMs: 250, emptyDeadlineMs: 750 },
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.equal(result.report.process_group_empty, true);
    assert.equal(result.report.termination_escalated, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("schema-valid postcheck breach overrides an otherwise successful child", async () => {
  const { root, options } = fixture();
  let calls = 0;
  try {
    const result = await runGuardedCommand(options, {
      preflight(currentOptions) {
        calls += 1;
        return calls === 1 ? greenPreflight(currentOptions) : failedPreflight(currentOptions);
      },
    });
    assert.equal(result.exitCode, 3, JSON.stringify(result.report));
    assert.equal(result.report.state, "resource-violation");
    assert.equal(result.report.resource_breach_source, "postcheck");
    assert.deepEqual(result.report.resource_breach_evidence, result.report.postcheck);
    assert.equal(result.report.monitor_failure, null);
    assert.equal(result.report.postcheck.ok, false);
    assert.equal(result.report.process_group_empty, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("postcheck inspection failure exits two without resource-breach evidence", async () => {
  const { root, options } = fixture();
  let calls = 0;
  try {
    const result = await runGuardedCommand(options, {
      preflight(currentOptions) {
        calls += 1;
        if (calls === 1) return greenPreflight(currentOptions);
        throw new Error("postcheck collector unavailable");
      },
    });
    assert.equal(result.exitCode, 2, JSON.stringify(result.report));
    assert.equal(result.report.state, "monitor-failure");
    assert.equal(result.report.monitor_failure.reason, "postcheck-trust-failure");
    assert.equal(result.report.resource_breach_source, null);
    assert.equal(result.report.resource_breach_evidence, null);
    assert.match(result.report.postcheck.error, /collector unavailable/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rejects existing, in-repository, and symlink-redirected log paths", () => {
  const { root, options } = fixture();
  const outside = path.join(root, "outside");
  const redirected = path.join(root, "redirected");
  fs.mkdirSync(outside);
  try {
    fs.writeFileSync(options.logFile, "keep");
    assert.throws(() => validateLogPath(options.logFile, options.repo), /overwrite/u);
    assert.throws(
      () => validateLogPath(path.join(options.repo, "inside.log"), options.repo),
      /outside/u,
    );
    fs.symlinkSync(options.repo, redirected);
    assert.throws(
      () => validateLogPath(path.join(redirected, "redirected.log"), options.repo),
      /symlink/u,
    );
    assert.equal(fs.readFileSync(options.logFile, "utf8"), "keep");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rejects missing exact argv, relative paths, and a symlinked runtime root", () => {
  const { root, options } = fixture();
  const runtime = path.join(root, "runtime");
  const runtimeLink = path.join(root, "runtime-link");
  fs.mkdirSync(runtime);
  fs.symlinkSync(runtime, runtimeLink);
  try {
    assert.throws(() => parseArguments([]), /exact argv/u);
    assert.throws(
      () => parseArguments([
        "--phase", options.phase,
        "--repo", "relative-repo",
        "--log-file", options.logFile,
        "--", process.execPath,
      ]),
      /--repo must be an absolute path/u,
    );
    assert.throws(() => runtimeReport(runtimeLink, false), /symlink/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
