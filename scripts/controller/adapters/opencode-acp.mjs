#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { AcpControlCore } from "../../acp/core.mjs";
import { startConfiguredOpenCodeWorktreeAcp } from "../../acp/opencode-adapter.mjs";
import { primaryFailure, releaseAfterPrompt } from "./opencode-supervision.mjs";

const REQUIRED_CAPABILITIES = Object.freeze([
  "session.cancel",
  "session.close",
  "session.new",
  "session.prompt",
  "session.resume",
  "session.update",
]);
const CANCEL_ACTIVITY_TYPES = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call"]);
const MAX_UPDATE_COUNT = 4096;
const MAX_UPDATE_BYTES = 2 * 1024 * 1024;
const CANCEL_ACTIVITY_TIMEOUT_MS = 20_000;
const ACP_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const ACP_PROMPT_REQUEST_TIMEOUT_MS = 90_000;
const ACP_RELEASE_REQUEST_TIMEOUT_MS = 30_000;
const CONTROLLER_GRACE_REQUIRED_MS = 135_000;

const clock = Object.freeze({
  schedule(callback, delayMs) {
    return setTimeout(callback, delayMs);
  },
  cancel(token) {
    clearTimeout(token);
  },
});

function parseArgs(argv) {
  const options = {
    activityFile: null,
    authFile: null,
    binary: null,
    launchFile: null,
    mode: "run",
    model: undefined,
    promptFile: null,
    runtimeFile: null,
    runtimeRoot: null,
    supervisionFile: null,
    worktree: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--activity-file") options.activityFile = argv[++index] ?? null;
    else if (argument === "--auth-file") options.authFile = argv[++index] ?? null;
    else if (argument === "--launch-file") options.launchFile = argv[++index] ?? null;
    else if (argument === "--mode") options.mode = argv[++index] ?? null;
    else if (argument === "--model") options.model = argv[++index] ?? null;
    else if (argument === "--opencode-bin") options.binary = argv[++index] ?? null;
    else if (argument === "--prompt-file") options.promptFile = argv[++index] ?? null;
    else if (argument === "--runtime-file") options.runtimeFile = argv[++index] ?? null;
    else if (argument === "--runtime-root") options.runtimeRoot = argv[++index] ?? null;
    else if (argument === "--supervision-file") options.supervisionFile = argv[++index] ?? null;
    else if (argument === "--worktree") options.worktree = argv[++index] ?? null;
    else throw new Error(`unknown argument: ${String(argument)}`);
  }
  for (const [name, value] of [
    ["--auth-file", options.authFile],
    ["--launch-file", options.launchFile],
    ["--opencode-bin", options.binary],
    ["--prompt-file", options.promptFile],
    ["--runtime-file", options.runtimeFile],
    ["--runtime-root", options.runtimeRoot],
    ["--supervision-file", options.supervisionFile],
    ["--worktree", options.worktree],
  ]) {
    if (typeof value !== "string" || !isAbsolute(value)) throw new Error(`${name} must name an absolute path`);
  }
  if (!new Set(["run", "cancel"]).has(options.mode)) {
    throw new Error("--mode must be run or cancel");
  }
  if (options.activityFile !== null && (typeof options.activityFile !== "string" || !isAbsolute(options.activityFile))) {
    throw new Error("--activity-file must name an absolute path");
  }
  return Object.freeze(options);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function selectedModel(job) {
  return job.configSelections.find(({ id }) => id === "model")?.currentValue ?? null;
}

function successfulTerminal(value) {
  return value?.outcome === "SUCCEEDED"
    && value.completeness === "COMPLETE"
    && value.stopReason === "NORMAL_COMPLETION"
    && value.reason === "END_TURN"
    && value.admissible === true;
}

function cancelledTerminal(value) {
  return value?.outcome === "CANCELLED"
    && value.completeness === "COMPLETE"
    && value.stopReason === "CANCEL_REQUESTED"
    && value.reason === "CANCELLED_BY_PARENT"
    && value.admissible === false;
}

function cleanupConfirmed(value) {
  return value?.status === "CONFIRMED_EMPTY"
    && value.remainingMembers === 0
    && value.escalated === false
    && value.runRootRemoved === true
    && value.providerEgress?.closed === true
    && value.providerEgress?.socketRemoved === true
    && value.providerEgress?.remainingPeers === 0
    && value.providerEgress?.acceptedConnections >= 1
    && value.providerEgress?.upstreamErrors === 0
    && value.providerEgress?.overflow === false;
}

function validUsdCost(value, ceilingUsd = Infinity) {
  return value?.currency === "USD"
    && Number.isFinite(value.amount)
    && value.amount >= 0
    && value.amount <= ceilingUsd;
}

function createObservedTransport(transport, onMessage) {
  return Object.freeze({
    send(frame) {
      transport.send(frame);
    },
    onMessage(handler) {
      transport.onMessage((frame) => {
        handler(frame);
        onMessage();
      });
    },
    onClose(handler) {
      transport.onClose(handler);
    },
    close(reason) {
      transport.close(reason);
    },
  });
}

function updateKind(update) {
  return typeof update?.sessionUpdate === "string" ? update.sessionUpdate : "unknown";
}

function usageCost(updates, jobId) {
  return updates
    .filter((record) => record.jobId === jobId && record.update?.sessionUpdate === "usage_update")
    .at(-1)?.update?.cost ?? null;
}

function safeFailure(error) {
  return {
    terminalState: "FAILED",
    code: typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
      ? error.code
      : "OPENCODE_ADAPTER_FAILED",
    message: error instanceof Error ? error.message : "OpenCode controller adapter failed",
  };
}

function validateRequestedCapabilities(value) {
  if (
    !Array.isArray(value)
    || JSON.stringify([...new Set(value)].sort()) !== JSON.stringify(["read", "write"])
  ) {
    const error = new Error("OpenCode worktree role requires exactly read and write capabilities");
    error.code = "CAPABILITY_MISMATCH";
    throw error;
  }
  return Object.freeze(["read", "write"]);
}

function requireOwnedArtifactPath(path, promptPath, basename) {
  const expected = join(dirname(promptPath), basename);
  if (resolve(path) !== expected || realpathSync(dirname(path)) !== dirname(promptPath)) {
    const error = new Error(`${basename} must stay in the controller-owned artifact directory`);
    error.code = "AUTHORITY_DENIED";
    throw error;
  }
  return expected;
}

function processIdentity(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(") ");
    if (close < 0) throw new Error("malformed process stat");
    const fields = raw.slice(close + 2).trim().split(/\s+/);
    return Object.freeze({
      pid,
      startTicks: fields[19],
      executable: realpathSync(`/proc/${pid}/exe`),
    });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  }
}

function validateProcessIdentity(value, label) {
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(["executable", "pid", "startTicks"])
    || !Number.isInteger(value.pid)
    || value.pid < 1
    || typeof value.startTicks !== "string"
    || !/^\d+$/.test(value.startTicks)
    || typeof value.executable !== "string"
    || !isAbsolute(value.executable)
  ) {
    throw new Error(`${label} process identity is malformed`);
  }
  return Object.freeze({ pid: value.pid, startTicks: value.startTicks, executable: value.executable });
}

function sameProcess(left, right) {
  return left !== null
    && right !== null
    && left.pid === right.pid
    && left.startTicks === right.startTicks
    && left.executable === right.executable;
}

function assertControllerAlive(expected) {
  if (interruptionReason !== null || !sameProcess(expected, processIdentity(expected.pid))) {
    interruptionReason ??= "CONTROLLER_LOST";
    const error = new Error("controller authority was lost during adapter startup");
    error.code = "CONTROLLER_LOST";
    throw error;
  }
}

function readLaunchRecord(path) {
  let fd;
  try {
    const pathStatus = lstatSync(path);
    if (!pathStatus.isFile() || pathStatus.isSymbolicLink() || pathStatus.size < 1 || pathStatus.size > 4_096) {
      throw new Error("controller launch record must be a bounded regular file");
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const descriptorStatus = fstatSync(fd);
    if (descriptorStatus.dev !== pathStatus.dev || descriptorStatus.ino !== pathStatus.ino) {
      throw new Error("controller launch record identity changed while reading");
    }
    const bytes = readFileSync(fd);
    const value = JSON.parse(bytes.toString("utf8"));
    if (
      !value
      || typeof value !== "object"
      || Array.isArray(value)
      || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(["child", "itemId", "parent", "schemaVersion"])
      || value.schemaVersion !== 1
      || typeof value.itemId !== "string"
      || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(value.itemId)
    ) {
      throw new Error("controller launch record is malformed");
    }
    return Object.freeze({
      schemaVersion: 1,
      itemId: value.itemId,
      parent: validateProcessIdentity(value.parent, "launch parent"),
      child: validateProcessIdentity(value.child, "launch child"),
      sha256: sha256(bytes),
    });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function waitForLaunchRecord(path, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      return readLaunchRecord(path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
  throw new Error("controller launch record was not published before startup deadline");
}

let adapter = null;
let core = null;
let jobId = null;
let released = false;
let shuttingDown = false;
let interruptionReason = null;
let externalCancellationReceipt = null;
let parentWatch = null;
let supervisionFile = null;
let supervisionWritten = false;
let controllerBinding = null;

function interrupt(reason) {
  if (shuttingDown) return;
  interruptionReason ??= reason;
  try {
    if (core && jobId && core.observe(jobId).phase === "TURN_ACTIVE") {
      externalCancellationReceipt ??= core.cancel(jobId);
    }
    else adapter?.transport.close("controller adapter interrupted");
  } catch {
    try { adapter?.transport.close("controller adapter interrupt failed"); } catch {}
  }
}

process.once("SIGINT", () => interrupt("SIGINT"));
process.once("SIGTERM", () => interrupt("SIGTERM"));

function writeSupervision(value) {
  if (!supervisionFile || supervisionWritten) return;
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  let fd;
  let directoryFd;
  try {
    fd = openSync(
      supervisionFile,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written, written);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    directoryFd = openSync(dirname(supervisionFile), constants.O_RDONLY | constants.O_DIRECTORY);
    fsyncSync(directoryFd);
    supervisionWritten = true;
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (directoryFd !== undefined) closeSync(directoryFd);
  }
}

function writeRuntimeIdentity(path, value) {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  let fd;
  let directoryFd;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written, written);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    directoryFd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
    fsyncSync(directoryFd);
    return sha256(bytes);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (directoryFd !== undefined) closeSync(directoryFd);
  }
}

try {
  const options = parseArgs(process.argv.slice(2));
  const allowedPaths = JSON.parse(process.env.CODEX_CONTROLLER_ALLOWED_PATHS ?? "null");
  validateRequestedCapabilities(JSON.parse(process.env.CODEX_CONTROLLER_REQUESTED_CAPABILITIES ?? "null"));
  const promptPath = realpathSync(options.promptFile);
  const launchFile = requireOwnedArtifactPath(options.launchFile, promptPath, "adapter-launch.json");
  const runtimeFile = requireOwnedArtifactPath(options.runtimeFile, promptPath, "adapter-runtime.json");
  const runtimeRoot = requireOwnedArtifactPath(options.runtimeRoot, promptPath, "adapter-runtime");
  supervisionFile = requireOwnedArtifactPath(
    options.supervisionFile,
    promptPath,
    "adapter-supervision.json",
  );
  const activityFile = options.activityFile === null
    ? null
    : requireOwnedArtifactPath(options.activityFile, promptPath, "provider-activity");
  const prompt = readFileSync(promptPath, "utf8");
  if (prompt.length === 0 || prompt.length > 20_000) throw new Error("prompt must contain 1 to 20000 characters");
  const suppliedParentIdentity = validateProcessIdentity(
    JSON.parse(process.env.CODEX_CONTROLLER_PARENT_IDENTITY ?? "null"),
    "controller parent",
  );
  const initialParentIdentity = processIdentity(suppliedParentIdentity.pid);
  if (process.ppid !== suppliedParentIdentity.pid || !sameProcess(suppliedParentIdentity, initialParentIdentity)) {
    throw new Error("controller parent identity does not match the launching process");
  }
  const launch = await waitForLaunchRecord(launchFile);
  const selfIdentity = processIdentity(process.pid);
  if (
    launch.itemId !== basename(dirname(promptPath))
    || !sameProcess(launch.parent, suppliedParentIdentity)
    || !sameProcess(launch.child, selfIdentity)
  ) {
    throw new Error("controller launch handshake identity mismatch");
  }
  controllerBinding = Object.freeze({
    itemId: launch.itemId,
    launchSha256: launch.sha256,
    runtimeIdentitySha256: null,
    parent: launch.parent,
    child: launch.child,
  });
  parentWatch = setInterval(() => {
    if (!sameProcess(initialParentIdentity, processIdentity(initialParentIdentity.pid))) {
      interrupt("CONTROLLER_LOST");
    }
  }, 100);
  parentWatch.unref();

  if (!/^[0-9a-f]{64}$/.test(process.env.CODEX_CONTROLLER_BINARY_SHA256 ?? ''))
    throw new Error('controller OpenCode binary identity is unavailable');
  adapter = await startConfiguredOpenCodeWorktreeAcp({
    authFile: options.authFile,
    binary: options.binary,
    model: options.model,
    expectedBinarySha256: process.env.CODEX_CONTROLLER_BINARY_SHA256,
    worktree: options.worktree,
    allowedPaths,
    runtimeRoot,
    onRuntimeIdentity(runtimeIdentity) {
      assertControllerAlive(initialParentIdentity);
      const record = Object.freeze({
        ...runtimeIdentity,
        itemId: launch.itemId,
        parent: launch.parent,
        child: launch.child,
      });
      const runtimeIdentitySha256 = writeRuntimeIdentity(runtimeFile, record);
      controllerBinding = Object.freeze({ ...controllerBinding, runtimeIdentitySha256 });
      assertControllerAlive(initialParentIdentity);
    },
  });
  assertControllerAlive(initialParentIdentity);
  const containment = await adapter.attestContainment();
  assertControllerAlive(initialParentIdentity);

  const updates = [];
  let updateBytes = 0;
  let activityWritten = false;
  let inspectActivity = null;
  const transport = createObservedTransport(adapter.transport, () => inspectActivity?.());
  core = new AcpControlCore({
    transport,
    clock,
    connectionId: `controller:${process.pid}`,
    coreInstanceId: `controller:core-${process.pid}`,
    hostCapabilities: REQUIRED_CAPABILITIES,
    requestTimeoutMs: ACP_DEFAULT_REQUEST_TIMEOUT_MS,
    promptRequestTimeoutMs: ACP_PROMPT_REQUEST_TIMEOUT_MS,
    onSessionUpdate(update, attribution) {
      const bytes = Buffer.byteLength(JSON.stringify(update));
      updateBytes += bytes;
      if (updates.length >= MAX_UPDATE_COUNT || updateBytes > MAX_UPDATE_BYTES) {
        throw new Error("validated ACP update evidence exceeded its bound");
      }
      updates.push(Object.freeze({
        jobId: attribution.jobId,
        update: structuredClone(update),
      }));
      if (!activityWritten && activityFile && CANCEL_ACTIVITY_TYPES.has(updateKind(update))) {
        writeFileSync(activityFile, "provider-activity\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
        activityWritten = true;
      }
    },
  });

  const initialized = await core.initialize({
    clientInfo: { name: "codex-desktop-controller", version: "0.1.0" },
  });
  const missingCapabilities = REQUIRED_CAPABILITIES.filter(
    (capability) => !initialized.capabilities.includes(capability),
  );
  if (missingCapabilities.length > 0) {
    const error = new Error("OpenCode ACP agent omitted required capabilities");
    error.code = "CAPABILITY_MISMATCH";
    throw error;
  }
  const job = await core.createSession({ cwd: "/workspace", clientJobRef: "controller-work-item" });
  jobId = job.jobId;
  const observedModel = selectedModel(job);
  if (observedModel !== adapter.config.adapter.model) {
    const error = new Error("OpenCode ACP selected a different model");
    error.code = "MODEL_MISMATCH";
    throw error;
  }

  let cancellation = null;
  let terminal;
  if (options.mode === "cancel") {
    const before = core.observe(jobId);
    const firstSeq = before.events.at(-1)?.seq ?? 0;
    let cancellationReceipt = null;
    let resolveTrigger;
    const trigger = new Promise((resolve) => { resolveTrigger = resolve; });
    const timer = setTimeout(() => {
      if (cancellationReceipt === null && core.observe(jobId).phase === "TURN_ACTIVE") {
        cancellationReceipt = core.cancel(jobId);
      }
      resolveTrigger({ status: "ACTIVITY_TIMEOUT", activity: null });
    }, CANCEL_ACTIVITY_TIMEOUT_MS);
    inspectActivity = () => {
      if (cancellationReceipt !== null) return;
      const current = core.observe(jobId);
      const activity = current.events.find(({ seq, type, evidence }) => {
        if (seq <= firstSeq || type !== "SESSION_UPDATE" || evidence.truncated) return false;
        try {
          return CANCEL_ACTIVITY_TYPES.has(JSON.parse(evidence.preview)?.sessionUpdate);
        } catch {
          return false;
        }
      });
      if (activity && current.phase === "TURN_ACTIVE") {
        cancellationReceipt = core.cancel(jobId);
        clearTimeout(timer);
        resolveTrigger({ status: "PROVIDER_ACTIVITY_OBSERVED", eventSeq: activity.seq });
      }
    };
    const pending = core.prompt(jobId, prompt);
    pending.then(inspectActivity, inspectActivity);
    const triggerResult = await trigger;
    terminal = await pending;
    inspectActivity = null;
    cancellation = {
      trigger: triggerResult,
      cancelRequested: cancellationReceipt !== null,
      stopIntent: cancellationReceipt?.stopIntent ?? null,
    };
  } else {
    terminal = await core.prompt(jobId, prompt);
  }

  const cost = usageCost(updates, jobId);
  const promptObservation = core.observe(jobId);
  const release = await releaseAfterPrompt(core, jobId);
  released = release.released;
  core.shutdown();
  core = null;
  shuttingDown = true;
  const cleanup = await adapter.cleanup();
  const cancellationMode = options.mode === "cancel" || interruptionReason !== null;
  const cancellationEvidenceAccepted = options.mode === "cancel"
    ? cancellation?.trigger?.status === "PROVIDER_ACTIVITY_OBSERVED"
      && cancellation.cancelRequested === true
      && cancellation.stopIntent === "CANCEL_REQUESTED"
    : interruptionReason === null
      || activityWritten
        && externalCancellationReceipt?.stopIntent === "CANCEL_REQUESTED";
  const accepted = (cancellationMode ? cancelledTerminal(terminal) : successfulTerminal(terminal))
    && (cost === null || validUsdCost(cost))
    && cancellationEvidenceAccepted
    && released
    && release.releaseMode === "wire"
    && cleanupConfirmed(cleanup)
    && containment.networkNamespace?.isolated === true
    && containment.parentCheckoutMounted === false
    && containment.siblingWorktreesMounted === false;
  const result = {
    schemaVersion: 1,
    terminalState: accepted ? "SUCCEEDED" : "FAILED",
    code: accepted ? "OK" : terminal?.reason ?? "ADAPTER_FAILED",
    controllerBinding,
    bounds: {
      defaultRequestTimeoutMs: ACP_DEFAULT_REQUEST_TIMEOUT_MS,
      promptRequestTimeoutMs: ACP_PROMPT_REQUEST_TIMEOUT_MS,
      releaseRequestTimeoutMs: ACP_RELEASE_REQUEST_TIMEOUT_MS,
      processCleanupMaximumMs: 6_000,
      proxyCleanupMaximumMs: 2_000,
      controllerGraceRequiredMs: CONTROLLER_GRACE_REQUIRED_MS,
    },
    mode: interruptionReason === null ? options.mode : "external-cancel",
    adapter: {
      name: adapter.config.adapter.name,
      version: adapter.config.adapter.version,
      binarySha256: adapter.binarySha256,
      provider: adapter.config.adapter.provider,
      requestedModel: adapter.config.adapter.model,
      observedModel,
      role: adapter.config.adapter.role,
    },
    attribution: {
      jobIdSha256: sha256(jobId),
      sessionIdSha256: sha256(job.sessionId),
      worktreePathSha256: sha256(adapter.worktree.path),
    },
    terminal,
    updateCount: updates.length,
    updateBytes,
    updateTypes: [...new Set(updates.map(({ update }) => updateKind(update)))].sort(),
    usageCost: cost,
    cancellation: interruptionReason === null ? cancellation : {
      trigger: activityWritten ? { status: "PROVIDER_ACTIVITY_OBSERVED" } : { status: "NO_ACTIVITY_MARKER" },
      cancelRequested: externalCancellationReceipt !== null,
      stopIntent: externalCancellationReceipt?.stopIntent ?? null,
      interruptionReason,
    },
    containment,
    release: { released, releaseMode: release.releaseMode },
    cleanup,
    ...(!accepted ? { primaryFailure: primaryFailure(promptObservation) } : {}),
  };
  if (parentWatch) clearInterval(parentWatch);
  writeSupervision(result);
  if (accepted) process.stdout.write(`${JSON.stringify(result)}\n`);
  else {
    process.stderr.write(`${JSON.stringify(result)}\n`);
    process.exitCode = 1;
  }
} catch (error) {
  shuttingDown = true;
  if (parentWatch) clearInterval(parentWatch);
  try {
    if (core && jobId && !released) {
      const observed = core.observe(jobId);
      if (observed.phase === "TURN_ACTIVE") core.cancel(jobId);
    }
  } catch {}
  try { adapter?.transport.close("controller adapter failure"); } catch {}
  let cleanup = null;
  try { cleanup = adapter ? await adapter.cleanup() : null; } catch {}
  const failure = { ...safeFailure(error), controllerBinding, cleanup, interruptionReason };
  try { writeSupervision(failure); } catch {}
  process.stderr.write(`${JSON.stringify(failure)}\n`);
  process.exitCode = 1;
}
