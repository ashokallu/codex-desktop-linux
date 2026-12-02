import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { openCodeControllerRuntimeConfig } from "../acp/opencode-adapter.mjs";

const ALLOWED_CAPABILITIES = new Set(["read", "write", "test"]);
const TERMINAL_STATES = new Set(["SUCCEEDED", "FAILED", "CANCELLED", "BLOCKED"]);
const CONTROLLER_ADAPTERS = new Set(["fixture.mjs", "opencode-acp.mjs"]);
const BUNDLED_ADAPTER_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "adapters"));
const CONTROLLER_OWNED_ADAPTER_ARGS = new Set([
  "--launch-file",
  "--prompt-file",
  "--runtime-file",
  "--runtime-root",
  "--supervision-file",
  "--worktree",
]);
const MIN_BATCH_ITEMS = 2;
const MAX_BATCH_ITEMS = 4;
const DEFAULT_MAX_ADAPTER_OUTPUT_BYTES = 1024 * 1024;
const MAX_ADAPTER_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_LOCK_RECORD_BYTES = 16 * 1024;
const MAX_LAUNCH_RECORD_BYTES = 4096;
const MAX_RUNTIME_RECORD_BYTES = 16 * 1024;
const MAX_RESULT_BYTES = 1024 * 1024;
const MAX_SUPERVISION_BYTES = 1024 * 1024;
const FIXTURE_GRACEFUL_TERMINATION_MS = 1000;
const FALLBACK_TERM_GRACE_MS = 250;
const FALLBACK_KILL_GRACE_MS = 2_000;
const OPENCODE_ACP_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const OPENCODE_ACP_PROMPT_REQUEST_TIMEOUT_MS = 90_000;
const OPENCODE_RELEASE_REQUEST_TIMEOUT_MS = 30_000;
const OPENCODE_PROCESS_CLEANUP_MAXIMUM_MS = 6_000;
const OPENCODE_PROXY_CLEANUP_MAXIMUM_MS = 2_000;
const OPENCODE_GRACEFUL_TERMINATION_MS = 135_000;
const MAX_SUPERVISION_UPDATE_COUNT = 4096;
const MAX_SUPERVISION_UPDATE_BYTES = 2 * 1024 * 1024;

export class ControllerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ControllerError";
    this.code = code;
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sha256File(path) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", rejectHash);
    stream.once("end", () => resolveHash(hash.digest("hex")));
  });
}

function git(repository, args, options = {}) {
  const result = spawnSync("git", ["-C", repository, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  if (result.status !== 0) {
    throw new ControllerError(
      "GIT_FAILED",
      `git ${args[0]} failed: ${(result.stderr || result.stdout || "unknown error").trim()}`,
    );
  }
  return result.stdout;
}

function gitPatch(repository, args) {
  const result = spawnSync("git", ["-C", repository, ...args], {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0 && result.status !== 1) {
    throw new ControllerError(
      "GIT_FAILED",
      `git ${args[0]} failed: ${Buffer.from(result.stderr || result.stdout || "unknown error").toString().trim()}`,
    );
  }
  return result.stdout;
}

function assertPlainRelativePath(value, field) {
  if (typeof value !== "string" || value.length === 0 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new ControllerError("INVALID_WORK_ITEM", `${field} must be a non-empty path`);
  }
  if (isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    throw new ControllerError("INVALID_WORK_ITEM", `${field} must stay repository-relative`);
  }
  const normalized = posix.normalize(value);
  if (normalized === "." || isAbsolute(normalized)) {
    throw new ControllerError("INVALID_WORK_ITEM", `${field} must identify a repository-relative path`);
  }
  return normalized;
}

export function validateWorkItem(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ControllerError("INVALID_WORK_ITEM", "work item must be a JSON object");
  }
  if (typeof input.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(input.id)) {
    throw new ControllerError("INVALID_WORK_ITEM", "id must be a stable lowercase task identifier");
  }
  if (typeof input.repository !== "string" || !isAbsolute(input.repository)) {
    throw new ControllerError("INVALID_WORK_ITEM", "repository must be an absolute path");
  }
  if (typeof input.baseRef !== "string" || input.baseRef.length === 0) {
    throw new ControllerError("INVALID_WORK_ITEM", "baseRef is required");
  }
  if (typeof input.prompt !== "string" || input.prompt.length === 0 || input.prompt.length > 20000) {
    throw new ControllerError("INVALID_WORK_ITEM", "prompt must contain 1 to 20000 characters");
  }
  if (!Array.isArray(input.allowedPaths) || input.allowedPaths.length === 0) {
    throw new ControllerError("INVALID_WORK_ITEM", "allowedPaths must be a non-empty array");
  }
  const allowedPaths = input.allowedPaths.map((path, index) =>
    assertPlainRelativePath(path, `allowedPaths[${index}]`),
  );
  if (!Array.isArray(input.requestedCapabilities) || input.requestedCapabilities.length === 0) {
    throw new ControllerError("INVALID_WORK_ITEM", "requestedCapabilities must be a non-empty array");
  }
  for (const capability of input.requestedCapabilities) {
    if (!ALLOWED_CAPABILITIES.has(capability)) {
      throw new ControllerError("AUTHORITY_DENIED", `capability is not admitted: ${capability}`);
    }
  }
  const timeoutMs = input.timeoutMs ?? 300000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 3600000) {
    throw new ControllerError("INVALID_WORK_ITEM", "timeoutMs must be an integer from 100 to 3600000");
  }
  return {
    ...input,
    timeoutMs,
    allowedPaths: [...new Set(allowedPaths)].sort(),
    requestedCapabilities: [...new Set(input.requestedCapabilities)].sort(),
  };
}

function pathsOverlap(left, right) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function validateWorkItems(input) {
  if (!Array.isArray(input) || input.length < MIN_BATCH_ITEMS || input.length > MAX_BATCH_ITEMS) {
    throw new ControllerError(
      "INVALID_BATCH",
      `work item batch must contain ${MIN_BATCH_ITEMS} to ${MAX_BATCH_ITEMS} items`,
    );
  }
  const items = input.map(validateWorkItem);
  const ids = new Set();
  for (const item of items) {
    if (ids.has(item.id)) {
      throw new ControllerError("DUPLICATE_WORK_ITEM", `work item id is duplicated: ${item.id}`);
    }
    ids.add(item.id);
  }
  for (let leftIndex = 0; leftIndex < items.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < items.length; rightIndex += 1) {
      const left = items[leftIndex];
      const right = items[rightIndex];
      for (const leftPath of left.allowedPaths) {
        const rightPath = right.allowedPaths.find((candidate) => pathsOverlap(leftPath, candidate));
        if (rightPath) {
          throw new ControllerError(
            "PATH_OWNERSHIP_CONFLICT",
            `work items ${left.id} and ${right.id} have overlapping allowed paths: ${leftPath}, ${rightPath}`,
          );
        }
      }
    }
  }
  return items;
}

function within(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== "..");
}

function filesystemIdentity(status) {
  return Object.freeze({ device: status.dev, inode: status.ino });
}

function sameFilesystemIdentity(status, identity) {
  return status.dev === identity.device && status.ino === identity.inode;
}

function inspectStorageRoot(input, field) {
  if (typeof input !== "string" || input.length === 0) {
    throw new ControllerError("INVALID_STORAGE_ROOT", `${field} must be a non-empty path`);
  }
  const path = resolve(input);
  let status;
  try {
    status = lstatSync(path);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw new ControllerError("STORAGE_ROOT_UNPROVEN", `${field} identity could not be proved`);
    }
    const owner = dirname(path);
    if (owner === path) {
      throw new ControllerError("STORAGE_ROOT_UNPROVEN", `${field} has no provable owner directory`);
    }
    let ownerStatus;
    try {
      ownerStatus = lstatSync(owner);
    } catch {
      throw new ControllerError(
        "STORAGE_ROOT_UNPROVEN",
        `${field} must exist or have an existing canonical owner directory`,
      );
    }
    if (
      !ownerStatus.isDirectory() ||
      ownerStatus.isSymbolicLink() ||
      realpathSync(owner) !== owner
    ) {
      throw new ControllerError(
        "STORAGE_ROOT_UNPROVEN",
        `${field} owner directory must be canonical and symlink-free`,
      );
    }
    return Object.freeze({
      field,
      path,
      existed: false,
      owner,
      ownerIdentity: filesystemIdentity(ownerStatus),
      rootIdentity: null,
    });
  }
  if (status.isSymbolicLink() || !status.isDirectory() || realpathSync(path) !== path) {
    throw new ControllerError(
      "STORAGE_ROOT_UNPROVEN",
      `${field} must be a canonical symlink-free directory`,
    );
  }
  return Object.freeze({
    field,
    path,
    existed: true,
    owner: dirname(path),
    ownerIdentity: null,
    rootIdentity: filesystemIdentity(status),
  });
}

function assertStorageBindingCurrent(binding) {
  try {
    if (binding.existed) {
      const status = lstatSync(binding.path);
      if (
        status.isSymbolicLink() ||
        !status.isDirectory() ||
        realpathSync(binding.path) !== binding.path ||
        !sameFilesystemIdentity(status, binding.rootIdentity)
      ) throw new Error("root changed");
      return;
    }
    const ownerStatus = lstatSync(binding.owner);
    if (
      ownerStatus.isSymbolicLink() ||
      !ownerStatus.isDirectory() ||
      realpathSync(binding.owner) !== binding.owner ||
      !sameFilesystemIdentity(ownerStatus, binding.ownerIdentity) ||
      existsSync(binding.path)
    ) throw new Error("owner changed");
  } catch {
    throw new ControllerError(
      "STORAGE_ROOT_UNPROVEN",
      `${binding.field} identity changed before materialization`,
    );
  }
}

function materializeStorageRoot(binding) {
  assertStorageBindingCurrent(binding);
  if (!binding.existed) {
    mkdirSync(binding.path, { recursive: false, mode: 0o700 });
    fsyncDirectory(binding.owner);
  }
  let status;
  try {
    status = lstatSync(binding.path);
    if (status.isSymbolicLink() || !status.isDirectory() || realpathSync(binding.path) !== binding.path) {
      throw new Error("root is not canonical");
    }
  } catch {
    throw new ControllerError("STORAGE_ROOT_UNPROVEN", `${binding.field} could not be materialized safely`);
  }
  if (binding.existed && !sameFilesystemIdentity(status, binding.rootIdentity)) {
    throw new ControllerError("STORAGE_ROOT_UNPROVEN", `${binding.field} identity changed`);
  }
  return filesystemIdentity(status);
}

function assertMaterializedStorageRoot(path, identity, field) {
  try {
    const status = lstatSync(path);
    if (
      status.isSymbolicLink() ||
      !status.isDirectory() ||
      realpathSync(path) !== path ||
      !sameFilesystemIdentity(status, identity)
    ) throw new Error("root changed");
  } catch {
    throw new ControllerError("STORAGE_ROOT_UNPROVEN", `${field} identity changed after materialization`);
  }
}

function materializePreparedRoots(prepared) {
  assertStorageBindingCurrent(prepared.runRootBinding);
  assertStorageBindingCurrent(prepared.worktreeRootBinding);
  return Object.freeze({
    runRootIdentity: materializeStorageRoot(prepared.runRootBinding),
    worktreeRootIdentity: materializeStorageRoot(prepared.worktreeRootBinding),
  });
}

function allowedChangedPath(path, allowlist) {
  return allowlist.some((allowed) => path === allowed || path.startsWith(`${allowed}/`));
}

function writeJson(path, value) {
  writeAtomicDurableJson(path, value, {
    code: "CONTROLLER_RESULT_UNPROVEN",
    maxBytes: MAX_RESULT_BYTES,
  });
}

function validateAdapterArgs(input = []) {
  if (!Array.isArray(input) || input.length > 32) {
    throw new ControllerError("INVALID_ADAPTER_ARGS", "adapterArgs must contain at most 32 arguments");
  }
  for (const value of input) {
    if (typeof value !== "string" || value.length === 0 || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) {
      throw new ControllerError(
        "INVALID_ADAPTER_ARGS",
        "each adapter argument must contain 1 to 4096 printable characters",
      );
    }
    if (
      CONTROLLER_OWNED_ADAPTER_ARGS.has(value) ||
      [...CONTROLLER_OWNED_ADAPTER_ARGS].some((name) => value.startsWith(`${name}=`))
    ) {
      throw new ControllerError("AUTHORITY_DENIED", `adapter argument is controller-owned: ${value}`);
    }
  }
  return [...input];
}

function adapterArgValue(args, name) {
  let value = null;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name) value = args[index + 1] ?? null;
  }
  return value;
}

function exactKeys(value, keys) {
  return JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
}

function processIdentity(pid) {
  if (!Number.isInteger(pid) || pid < 1) {
    throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process id is invalid");
  }
  let stat;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ESRCH") return null;
    throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process identity could not be proved");
  }
  const commandEnd = stat.lastIndexOf(") ");
  if (commandEnd < 0) {
    throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process identity could not be proved");
  }
  const fields = stat.slice(commandEnd + 2).trim().split(/\s+/);
  const startTicks = fields[19];
  if (!/^\d+$/.test(startTicks ?? "")) {
    throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process identity could not be proved");
  }
  let executable;
  try {
    executable = realpathSync(`/proc/${pid}/exe`);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ESRCH") {
      throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process identity could not be proved");
    }
    try {
      readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch (confirmError) {
      if (confirmError?.code === "ENOENT" || confirmError?.code === "ESRCH") return null;
    }
    if (fields[0] === "Z") return null;
    throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process identity could not be proved");
  }
  return Object.freeze({ pid, startTicks, executable });
}

function processGroupIdentity(pid) {
  const identity = processIdentity(pid);
  if (identity === null) return null;
  let stat;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ESRCH") return null;
    throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process-group identity could not be proved");
  }
  const commandEnd = stat.lastIndexOf(") ");
  const fields = commandEnd < 0 ? [] : stat.slice(commandEnd + 2).trim().split(/\s+/);
  const pgid = Number(fields[2]);
  if (!Number.isInteger(pgid) || pgid < 1 || fields[19] !== identity.startTicks) {
    throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process-group identity could not be proved");
  }
  return Object.freeze({ ...identity, pgid });
}

function processGroupMemberCount(pgid) {
  let count = 0;
  for (const entry of readdirSync("/proc", { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    try {
      const stat = readFileSync(`/proc/${entry.name}/stat`, "utf8");
      const commandEnd = stat.lastIndexOf(") ");
      if (commandEnd < 0) {
        throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process-group membership could not be proved");
      }
      const fields = stat.slice(commandEnd + 2).trim().split(/\s+/);
      if (Number(fields[2]) === pgid) count += 1;
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ESRCH") throw error;
    }
  }
  return count;
}

function processGroupSnapshot(pgid) {
  const members = [];
  for (const entry of readdirSync("/proc", { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    let stat;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") continue;
      throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process-group membership could not be proved");
    }
    const commandEnd = stat.lastIndexOf(") ");
    const fields = commandEnd < 0 ? [] : stat.slice(commandEnd + 2).trim().split(/\s+/);
    if (Number(fields[2]) !== pgid) continue;
    const identity = processGroupIdentity(pid);
    if (identity === null || identity.pgid !== pgid) {
      throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "process-group member identity changed");
    }
    members.push(identity);
  }
  return members.sort((left, right) => left.pid - right.pid);
}

async function waitForEmptyProcessGroup(pgid, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (processGroupMemberCount(pgid) === 0) return true;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
  return processGroupMemberCount(pgid) === 0;
}

function sameProcessIdentity(left, right) {
  return left?.pid === right?.pid
    && left?.startTicks === right?.startTicks
    && left?.executable === right?.executable;
}

function exactProcessIdentityMatches(value, expected) {
  try {
    return sameProcessIdentity(validateProcessIdentity(value, "process"), expected);
  } catch {
    return false;
  }
}

function validateProcessIdentity(value, label) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !exactKeys(value, ["executable", "pid", "startTicks"]) ||
    !Number.isInteger(value.pid) ||
    value.pid < 1 ||
    typeof value.startTicks !== "string" ||
    !/^\d+$/.test(value.startTicks) ||
    typeof value.executable !== "string" ||
    !isAbsolute(value.executable)
  ) {
    throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", `${label} process identity is malformed`);
  }
  return Object.freeze({
    pid: value.pid,
    startTicks: value.startTicks,
    executable: value.executable,
  });
}

function durableWrite(fd, value) {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  if (bytes.length > MAX_LOCK_RECORD_BYTES) {
    throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock record exceeded its bound");
  }
  ftruncateSync(fd, 0);
  let written = 0;
  while (written < bytes.length) {
    written += writeSync(fd, bytes, written, bytes.length - written, written);
  }
  fsyncSync(fd);
}

function fsyncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAtomicDurableJson(
  path,
  value,
  { code = "ADAPTER_LAUNCH_UNPROVEN", maxBytes = MAX_LAUNCH_RECORD_BYTES } = {},
) {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  if (bytes.length < 1 || bytes.length > maxBytes) {
    throw new ControllerError(code, "durable JSON record exceeded its bound");
  }
  const temporaryPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  let fd;
  try {
    fd = openSync(temporaryPath, "wx+", 0o600);
    ftruncateSync(fd, 0);
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written, written);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    linkSync(temporaryPath, path);
    unlinkSync(temporaryPath);
    fsyncDirectory(dirname(path));
    return Object.freeze({
      sha256: sha256(bytes),
      sizeBytes: bytes.length,
    });
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    if (error instanceof ControllerError) throw error;
    throw new ControllerError(code, "durable JSON record could not be published");
  }
}

function validateLockRecord(value, itemId) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !exactKeys(value, ["child", "itemId", "parent", "schemaVersion"]) ||
    value.schemaVersion !== 1 ||
    value.itemId !== itemId
  ) {
    throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock record is malformed");
  }
  return Object.freeze({
    schemaVersion: 1,
    itemId,
    parent: validateProcessIdentity(value.parent, "parent"),
    child: value.child === null ? null : validateProcessIdentity(value.child, "child"),
  });
}

function readLockRecord(path, itemId) {
  let fd;
  try {
    const pathStatus = lstatSync(path);
    if (!pathStatus.isFile() || pathStatus.isSymbolicLink() || pathStatus.size < 1 || pathStatus.size > MAX_LOCK_RECORD_BYTES) {
      throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock must be a bounded regular file");
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const descriptorStatus = fstatSync(fd);
    if (descriptorStatus.dev !== pathStatus.dev || descriptorStatus.ino !== pathStatus.ino) {
      throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock identity changed while reading");
    }
    return Object.freeze({
      record: validateLockRecord(JSON.parse(readFileSync(fd, "utf8")), itemId),
      device: descriptorStatus.dev,
      inode: descriptorStatus.ino,
    });
  } catch (error) {
    if (error instanceof ControllerError) throw error;
    throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock could not be verified");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function identityStatus(recorded) {
  let actual;
  try {
    actual = processIdentity(recorded.pid);
  } catch {
    return "unproven";
  }
  if (actual === null) return "gone";
  return actual.startTicks === recorded.startTicks && actual.executable === recorded.executable
    ? "live"
    : "mismatched";
}

function lockOwnershipStatus(record) {
  const parent = identityStatus(record.parent);
  const child = record.child === null ? "gone" : identityStatus(record.child);
  if (parent === "unproven" || child === "unproven") return "unproven";
  if (parent === "live" || child === "live") return "live";
  return "stale";
}

function sameFile(path, fd) {
  const descriptorStatus = fstatSync(fd);
  const pathStatus = lstatSync(path);
  return descriptorStatus.dev === pathStatus.dev && descriptorStatus.ino === pathStatus.ino;
}

function openNewWorkItemLock(prepared, parent, reclaimOwned = false) {
  if (!reclaimOwned && existsSync(prepared.reclaimPath)) {
    throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock reclamation is already in progress");
  }
  const fd = openSync(prepared.lockPath, "wx+", 0o600);
  const record = Object.freeze({ schemaVersion: 1, itemId: prepared.item.id, parent, child: null });
  try {
    durableWrite(fd, record);
    fsyncDirectory(dirname(prepared.lockPath));
    if (!reclaimOwned && existsSync(prepared.reclaimPath)) {
      if (sameFile(prepared.lockPath, fd)) {
        unlinkSync(prepared.lockPath);
        fsyncDirectory(dirname(prepared.lockPath));
      }
      throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock reclamation raced acquisition");
    }
    return { fd, record };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function prepareWorkItem(item, options) {
  const repository = realpathSync(item.repository);
  const admittedRepository = realpathSync(options.repositoryRoot);
  if (repository !== admittedRepository) {
    throw new ControllerError("AUTHORITY_DENIED", "work item repository is not this controller's checkout");
  }
  const runRootBinding = inspectStorageRoot(options.runRoot, "runRoot");
  const worktreeRootBinding = inspectStorageRoot(options.worktreeRoot, "worktreeRoot");
  const runRoot = runRootBinding.path;
  const worktreeRoot = worktreeRootBinding.path;
  if (
    within(repository, runRoot) ||
    within(runRoot, repository) ||
    within(repository, worktreeRoot) ||
    within(worktreeRoot, repository) ||
    within(runRoot, worktreeRoot) ||
    within(worktreeRoot, runRoot)
  ) {
    throw new ControllerError(
      "STORAGE_ROOT_OVERLAP",
      "repository, runRoot, and worktreeRoot must be pairwise disjoint",
    );
  }
  const adapterRoot = realpathSync(options.adapterRoot);
  if (adapterRoot !== BUNDLED_ADAPTER_ROOT) {
    throw new ControllerError("AUTHORITY_DENIED", "adapter root is not the bundled controller adapter directory");
  }
  const adapterPath = realpathSync(options.adapterPath);
  if (!within(adapterRoot, adapterPath)) {
    throw new ControllerError("AUTHORITY_DENIED", "adapter must be inside the bundled adapter root");
  }
  const adapterName = relative(adapterRoot, adapterPath);
  if (!CONTROLLER_ADAPTERS.has(adapterName)) {
    throw new ControllerError("AUTHORITY_DENIED", "adapter is not supported by this controller build");
  }
  if (adapterPath !== realpathSync(resolve(BUNDLED_ADAPTER_ROOT, adapterName))) {
    throw new ControllerError("AUTHORITY_DENIED", "adapter is not the exact bundled controller adapter path");
  }
  const adapterArgs = validateAdapterArgs(options.adapterArgs);
  let openCodeRuntime = null;
  if (adapterName === "opencode-acp.mjs") {
    try {
      openCodeRuntime = openCodeControllerRuntimeConfig({ model: adapterArgValue(adapterArgs, "--model") ?? undefined });
    } catch {
      throw new ControllerError("INVALID_ADAPTER_ARGS", "Select an OpenCode model with --model");
    }
  }
  const maxAdapterOutputBytes = options.maxAdapterOutputBytes ?? DEFAULT_MAX_ADAPTER_OUTPUT_BYTES;
  if (
    !Number.isInteger(maxAdapterOutputBytes) ||
    maxAdapterOutputBytes < 1 ||
    maxAdapterOutputBytes > MAX_ADAPTER_OUTPUT_BYTES
  ) {
    throw new ControllerError(
      "INVALID_OUTPUT_LIMIT",
      `maxAdapterOutputBytes must be an integer from 1 to ${MAX_ADAPTER_OUTPUT_BYTES}`,
    );
  }
  const commonGitDir = realpathSync(resolve(repository, git(repository, ["rev-parse", "--git-common-dir"]).trim()));
  const lockPath = resolve(commonGitDir, `codex-controller.work-item.${item.id}.lock`);
  const reclaimPath = `${lockPath}.reclaim`;
  const artifactDir = resolve(runRoot, item.id);
  const worktreePath = resolve(worktreeRoot, item.id);
  if (!within(runRoot, artifactDir) || !within(worktreeRoot, worktreePath)) {
    throw new ControllerError("INVALID_WORK_ITEM", "resolved task path escaped its owner root");
  }
  if (existsSync(artifactDir)) {
    throw new ControllerError("RUN_EXISTS", "run id already has an immutable result bundle");
  }
  if (existsSync(worktreePath)) {
    throw new ControllerError("WORKTREE_EXISTS", "work item id already has a worktree path");
  }
  const baseCommit = git(repository, ["rev-parse", "--verify", `${item.baseRef}^{commit}`]).trim();
  return {
    item,
    repository,
    runRoot,
    worktreeRoot,
    runRootBinding,
    worktreeRootBinding,
    adapterRoot,
    adapterPath,
    adapterName,
    adapterArgs,
    openCodeRuntime,
    maxAdapterOutputBytes,
    lockPath,
    reclaimPath,
    artifactDir,
    worktreePath,
    baseCommit,
  };
}

function acquireWorkItemLock(prepared) {
  const parent = processIdentity(process.pid);
  if (parent === null) {
    throw new ControllerError("PROCESS_IDENTITY_UNPROVEN", "controller process identity is unavailable");
  }
  try {
    return openNewWorkItemLock(prepared, parent);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }

  const observed = readLockRecord(prepared.lockPath, prepared.item.id);
  const observedStatus = lockOwnershipStatus(observed.record);
  if (observedStatus === "live") {
    throw new ControllerError("WORK_ITEM_BUSY", `another controller worker owns id: ${prepared.item.id}`);
  }
  if (observedStatus !== "stale") {
    throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock ownership could not be proved stale");
  }

  let reclaimFd;
  try {
    reclaimFd = openSync(prepared.reclaimPath, "wx+", 0o600);
    durableWrite(reclaimFd, { schemaVersion: 1, itemId: prepared.item.id, parent, child: null });
    fsyncDirectory(dirname(prepared.reclaimPath));
  } catch (error) {
    if (reclaimFd !== undefined) closeSync(reclaimFd);
    if (error.code === "EEXIST") {
      throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock reclamation is already in progress");
    }
    throw error;
  }

  try {
    let current;
    try {
      current = readLockRecord(prepared.lockPath, prepared.item.id);
    } catch (error) {
      if (error.code !== "WORK_ITEM_LOCK_UNPROVEN" || existsSync(prepared.lockPath)) throw error;
      current = null;
    }
    if (current !== null) {
      const currentStatus = lockOwnershipStatus(current.record);
      if (currentStatus === "live") {
        throw new ControllerError("WORK_ITEM_BUSY", `another controller worker owns id: ${prepared.item.id}`);
      }
      if (currentStatus !== "stale") {
        throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock ownership changed during reclamation");
      }
      const pathStatus = lstatSync(prepared.lockPath);
      if (pathStatus.dev !== current.device || pathStatus.ino !== current.inode) {
        throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "work item lock identity changed during reclamation");
      }
      unlinkSync(prepared.lockPath);
      fsyncDirectory(dirname(prepared.lockPath));
    }
    return openNewWorkItemLock(prepared, parent, true);
  } finally {
    if (sameFile(prepared.reclaimPath, reclaimFd)) {
      unlinkSync(prepared.reclaimPath);
      fsyncDirectory(dirname(prepared.reclaimPath));
    }
    closeSync(reclaimFd);
  }
}

function updateWorkItemChild(lock, child) {
  lock.record = Object.freeze({ ...lock.record, child });
  durableWrite(lock.fd, lock.record);
}

function releaseWorkItemLock(prepared, lock) {
  try {
    if (!sameFile(prepared.lockPath, lock.fd)) {
      throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "owned work item lock identity changed before release");
    }
    const current = readLockRecord(prepared.lockPath, prepared.item.id);
    if (JSON.stringify(current.record) !== JSON.stringify(lock.record)) {
      throw new ControllerError("WORK_ITEM_LOCK_UNPROVEN", "owned work item lock record changed before release");
    }
    unlinkSync(prepared.lockPath);
    fsyncDirectory(dirname(prepared.lockPath));
  } finally {
    closeSync(lock.fd);
  }
}

function validateRuntimeRecord(value, expected) {
  try {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !exactKeys(value, [
        "binary",
        "child",
        "containment",
        "group",
        "itemId",
        "model",
        "parent",
        "provider",
        "role",
        "runtime",
        "schemaVersion",
        "worktree",
      ]) ||
      value.schemaVersion !== 1 ||
      value.itemId !== expected.item.id ||
      !sameProcessIdentity(validateProcessIdentity(value.parent, "runtime parent"), expected.parent) ||
      !sameProcessIdentity(validateProcessIdentity(value.child, "runtime child"), expected.child)
    ) {
      throw new Error("controller binding mismatch");
    }
    if (
      !value.group ||
      !exactKeys(value.group, ["executable", "pgid", "pid", "startTicks"]) ||
      !Number.isInteger(value.group.pid) ||
      value.group.pid < 1 ||
      value.group.pgid !== value.group.pid ||
      typeof value.group.startTicks !== "string" ||
      !/^\d+$/.test(value.group.startTicks) ||
      typeof value.group.executable !== "string" ||
      !isAbsolute(value.group.executable)
    ) {
      throw new Error("process-group binding mismatch");
    }
    if (
      !value.runtime ||
      !exactKeys(value.runtime, ["root", "socket"]) ||
      value.runtime.root !== expected.runtimeRoot ||
      value.runtime.socket !== expected.runtimeSocket
    ) {
      throw new Error("runtime path binding mismatch");
    }
    const runtimeConfig = expected.runtimeConfig;
    const selectedAdapter = runtimeConfig.adapter;
    if (
      value.provider !== selectedAdapter.provider ||
      value.model !== selectedAdapter.model ||
      value.role !== selectedAdapter.role ||
      !value.binary ||
      !exactKeys(value.binary, ["path", "sha256", "version"]) ||
      value.binary.path !== expected.binaryPath ||
      value.binary.sha256 !== selectedAdapter.binarySha256 ||
      value.binary.version !== (selectedAdapter.version ?? 'unknown')
    ) {
      throw new Error("runtime identity mismatch");
    }
    if (
      !value.worktree ||
      !exactKeys(value.worktree, ["allowedPaths", "device", "inode", "path", "pathSha256"]) ||
      value.worktree.path !== expected.worktreePath ||
      value.worktree.pathSha256 !== sha256(expected.worktreePath) ||
      value.worktree.device !== expected.worktreeIdentity.device ||
      value.worktree.inode !== expected.worktreeIdentity.inode ||
      JSON.stringify(value.worktree.allowedPaths) !== JSON.stringify(expected.item.allowedPaths)
    ) {
      throw new Error("worktree identity mismatch");
    }
    const sandbox = runtimeConfig.sandbox;
    if (
      !value.containment ||
      !exactKeys(value.containment, [
        "allowedPathMounts",
        "directNetwork",
        "gitMetadata",
        "mountPath",
        "parentCheckoutMounted",
        "providerEgressAuthority",
        "siblingWorktreesMounted",
        "workspace",
      ]) ||
      value.containment.workspace !== sandbox.workspace ||
      value.containment.mountPath !== sandbox.mountPath ||
      value.containment.allowedPathMounts !== sandbox.allowedPathMounts ||
      value.containment.gitMetadata !== sandbox.gitMetadata ||
      value.containment.parentCheckoutMounted !== false ||
      value.containment.siblingWorktreesMounted !== false ||
      value.containment.directNetwork !== "unavailable" ||
      value.containment.providerEgressAuthority !== runtimeConfig.providerEgress.connectAuthority
    ) {
      throw new Error("containment binding mismatch");
    }
    return Object.freeze({
      ...value,
      parent: Object.freeze({ ...value.parent }),
      child: Object.freeze({ ...value.child }),
      group: Object.freeze({ ...value.group }),
      runtime: Object.freeze({ ...value.runtime }),
    });
  } catch {
    throw new ControllerError("ADAPTER_RUNTIME_UNPROVEN", "OpenCode runtime identity is unproven");
  }
}

function readRuntimeRecord(path, expected) {
  let fd;
  try {
    const pathStatus = lstatSync(path);
    if (
      !pathStatus.isFile() ||
      pathStatus.isSymbolicLink() ||
      pathStatus.size < 1 ||
      pathStatus.size > MAX_RUNTIME_RECORD_BYTES
    ) {
      throw new ControllerError("ADAPTER_RUNTIME_UNPROVEN", "OpenCode runtime record is not bounded");
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const descriptorStatus = fstatSync(fd);
    if (descriptorStatus.dev !== pathStatus.dev || descriptorStatus.ino !== pathStatus.ino) {
      throw new ControllerError("ADAPTER_RUNTIME_UNPROVEN", "OpenCode runtime record identity changed");
    }
    fsyncSync(fd);
    const bytes = readFileSync(fd);
    if (!sameFile(path, fd)) {
      throw new ControllerError("ADAPTER_RUNTIME_UNPROVEN", "OpenCode runtime record identity changed");
    }
    fsyncDirectory(dirname(path));
    return Object.freeze({
      record: validateRuntimeRecord(JSON.parse(bytes.toString("utf8")), expected),
      sha256: sha256(bytes),
      sizeBytes: bytes.length,
    });
  } catch (error) {
    if (error instanceof ControllerError) throw error;
    throw new ControllerError("ADAPTER_RUNTIME_UNPROVEN", "OpenCode runtime record could not be verified");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function signalValidatedProcessGroup(group, signal) {
  const first = processGroupSnapshot(group.pgid);
  if (first.length === 0) return false;
  const firstLeader = processGroupIdentity(group.pid);
  if (
    (firstLeader !== null &&
      (firstLeader.pgid !== group.pgid || !sameProcessIdentity(firstLeader, group))) ||
    (firstLeader === null && first.some(({ pid }) => pid === group.pid))
  ) {
    throw new ControllerError(
      "ADAPTER_FALLBACK_CLEANUP_INCOMPLETE",
      "OpenCode process-group leader identity was reused",
    );
  }
  const second = processGroupSnapshot(group.pgid);
  const secondLeader = processGroupIdentity(group.pid);
  const stableMember = first.some((before) =>
    second.some((after) => after.pgid === before.pgid && sameProcessIdentity(after, before)));
  if (
    !stableMember ||
    (secondLeader !== null &&
      (secondLeader.pgid !== group.pgid || !sameProcessIdentity(secondLeader, group))) ||
    (secondLeader === null && second.some(({ pid }) => pid === group.pid))
  ) {
    throw new ControllerError(
      "ADAPTER_FALLBACK_CLEANUP_INCOMPLETE",
      "OpenCode process-group identity changed before signalling",
    );
  }
  try {
    process.kill(-group.pgid, signal);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw new ControllerError("ADAPTER_FALLBACK_CLEANUP_INCOMPLETE", "OpenCode process group could not be signalled");
  }
}

function removeBoundRuntime(expected) {
  let socketRemoved = !existsSync(expected.runtimeSocket);
  if (!socketRemoved) {
    const socketStatus = lstatSync(expected.runtimeSocket);
    if (!socketStatus.isSocket() || socketStatus.isSymbolicLink()) {
      throw new ControllerError("ADAPTER_FALLBACK_CLEANUP_INCOMPLETE", "OpenCode runtime socket identity is unproven");
    }
    unlinkSync(expected.runtimeSocket);
    socketRemoved = !existsSync(expected.runtimeSocket);
  }
  if (existsSync(expected.runtimeRoot)) {
    const rootStatus = lstatSync(expected.runtimeRoot);
    if (
      !rootStatus.isDirectory() ||
      rootStatus.isSymbolicLink() ||
      realpathSync(expected.runtimeRoot) !== expected.runtimeRoot ||
      rootStatus.dev !== expected.runtimeRootIdentity.device ||
      rootStatus.ino !== expected.runtimeRootIdentity.inode
    ) {
      throw new ControllerError("ADAPTER_FALLBACK_CLEANUP_INCOMPLETE", "OpenCode runtime root identity is unproven");
    }
    rmSync(expected.runtimeRoot, { recursive: true, force: false, maxRetries: 2 });
    fsyncDirectory(dirname(expected.runtimeRoot));
  }
  return Object.freeze({
    socketRemoved,
    runRootRemoved: !existsSync(expected.runtimeRoot),
  });
}

async function fallbackReapOpenCode(path, expected) {
  const result = {
    status: "INCOMPLETE",
    code: "ADAPTER_FALLBACK_CLEANUP_INCOMPLETE",
    runtimeRecord: { status: "INCOMPLETE" },
    processGroupId: null,
    termSent: false,
    killSent: false,
    remainingMembers: null,
    socketRemoved: false,
    runRootRemoved: false,
  };
  try {
    const verified = readRuntimeRecord(path, expected);
    result.runtimeRecord = {
      status: "CONFIRMED",
      sha256: verified.sha256,
      sizeBytes: verified.sizeBytes,
    };
    const { group } = verified.record;
    result.processGroupId = group.pgid;
    let remainingMembers = processGroupMemberCount(group.pgid);
    if (remainingMembers > 0) {
      result.termSent = signalValidatedProcessGroup(group, "SIGTERM");
      if (!await waitForEmptyProcessGroup(group.pgid, FALLBACK_TERM_GRACE_MS)) {
        result.killSent = signalValidatedProcessGroup(group, "SIGKILL");
        await waitForEmptyProcessGroup(group.pgid, FALLBACK_KILL_GRACE_MS);
      }
      remainingMembers = processGroupMemberCount(group.pgid);
    }
    result.remainingMembers = remainingMembers;
    if (remainingMembers !== 0) {
      throw new ControllerError(
        "ADAPTER_FALLBACK_CLEANUP_INCOMPLETE",
        "OpenCode process group did not become empty",
      );
    }
    const removed = removeBoundRuntime(expected);
    result.socketRemoved = removed.socketRemoved;
    result.runRootRemoved = removed.runRootRemoved;
    if (!removed.socketRemoved || !removed.runRootRemoved) {
      throw new ControllerError(
        "ADAPTER_FALLBACK_CLEANUP_INCOMPLETE",
        "OpenCode runtime artifacts remain after fallback cleanup",
      );
    }
    result.status = "CONFIRMED_EMPTY";
    result.code = "ADAPTER_FALLBACK_CLEANUP_COMPLETE";
  } catch (error) {
    result.code = error instanceof ControllerError
      ? error.code
      : "ADAPTER_FALLBACK_CLEANUP_INCOMPLETE";
  }
  return Object.freeze(result);
}

export async function testOnlyFallbackReapOpenCode(path, expected) {
  if (process.env.CODEX_CONTROLLER_FIXTURE !== "1") {
    throw new ControllerError("AUTHORITY_DENIED", "fallback reaper test boundary is disabled");
  }
  return fallbackReapOpenCode(path, expected);
}

function cleanupProved(value) {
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

function containmentProved(value, expected) {
  if (
    !value ||
    !exactKeys(value, [
      "allowedPathMounts",
      "allowedPaths",
      "bootstrapNetwork",
      "directNetwork",
      "developmentShell",
      "gitMetadata",
      "mountPath",
      "networkNamespace",
      "parentCheckoutMounted",
      "permissions",
      "providerEgress",
      "repositoryMounted",
      "siblingWorktreesMounted",
      "workspace",
      "workspaceIdentity",
      "workspaceMount",
    ])
  ) return false;
  const runtimeConfig = expected.runtimeConfig;
  const sandbox = runtimeConfig.sandbox;
  const network = value.networkNamespace;
  const workspaceIdentity = value.workspaceIdentity;
  const workspaceMount = value.workspaceMount;
  if (
    value.developmentShell !== "denied" ||
    JSON.stringify(value.allowedPaths) !== JSON.stringify(expected.item.allowedPaths) ||
    value.allowedPathMounts !== sandbox.allowedPathMounts ||
    value.bootstrapNetwork !== sandbox.bootstrapNetwork ||
    value.directNetwork !== "unavailable" ||
    value.gitMetadata !== sandbox.gitMetadata ||
    value.mountPath !== sandbox.mountPath ||
    value.parentCheckoutMounted !== false ||
    value.permissions !== sandbox.permissions ||
    value.repositoryMounted !== true ||
    value.siblingWorktreesMounted !== false ||
    value.workspace !== sandbox.workspace ||
    !network ||
    !exactKeys(network, [
      "isolated",
      "isolatedMemberCount",
      "outerSupervisorCount",
      "parentNamespace",
      "payloadExecutable",
      "payloadNamespace",
    ]) ||
    network.isolated !== true ||
    typeof network.parentNamespace !== "string" ||
    typeof network.payloadNamespace !== "string" ||
    network.parentNamespace === network.payloadNamespace ||
    !Number.isInteger(network.isolatedMemberCount) ||
    network.isolatedMemberCount < 1 ||
    !Number.isInteger(network.outerSupervisorCount) ||
    network.outerSupervisorCount < 1 ||
    !network.payloadExecutable ||
    !exactKeys(network.payloadExecutable, [
      "executable",
      "pid",
      "processGroupId",
      "sha256",
      "startTicks",
    ]) ||
    !Number.isInteger(network.payloadExecutable.pid) ||
    network.payloadExecutable.pid < 1 ||
    !Number.isInteger(network.payloadExecutable.processGroupId) ||
    network.payloadExecutable.processGroupId < 1 ||
    network.payloadExecutable.processGroupId !== expected.runtimeGroup?.pgid ||
    typeof network.payloadExecutable.startTicks !== "string" ||
    !/^\d+$/.test(network.payloadExecutable.startTicks) ||
    typeof network.payloadExecutable.executable !== "string" ||
    !isAbsolute(network.payloadExecutable.executable) ||
    network.payloadExecutable.sha256 !== runtimeConfig.adapter.binarySha256 ||
    value.providerEgress?.connectAuthority !== runtimeConfig.providerEgress.connectAuthority ||
    !workspaceIdentity ||
    !exactKeys(workspaceIdentity, ["device", "inode", "pathSha256"]) ||
    workspaceIdentity.device !== expected.worktreeIdentity.device ||
    workspaceIdentity.inode !== expected.worktreeIdentity.inode ||
    workspaceIdentity.pathSha256 !== sha256(expected.worktreePath) ||
    !workspaceMount ||
    !exactKeys(workspaceMount, [
      "gitMetadataHidden",
      "mountPath",
      "parentAndSiblingsVisible",
      "scopedWritableMounts",
      "writable",
    ]) ||
    workspaceMount.gitMetadataHidden !== true ||
    workspaceMount.mountPath !== sandbox.mountPath ||
    workspaceMount.parentAndSiblingsVisible !== false ||
    workspaceMount.writable !== false ||
    !Array.isArray(workspaceMount.scopedWritableMounts) ||
    workspaceMount.scopedWritableMounts.length !== expected.item.allowedPaths.length
  ) return false;
  return workspaceMount.scopedWritableMounts.every((mount, index) =>
    mount &&
    exactKeys(mount, ["kind", "mountPath", "relativePath", "writable"]) &&
    new Set(["directory", "file"]).has(mount.kind) &&
    mount.relativePath === expected.item.allowedPaths[index] &&
    mount.mountPath === `/workspace/${expected.item.allowedPaths[index]}` &&
    mount.writable === true);
}

function supervisionBoundsProved(value) {
  return value &&
    exactKeys(value, [
      "controllerGraceRequiredMs",
      "defaultRequestTimeoutMs",
      "processCleanupMaximumMs",
      "promptRequestTimeoutMs",
      "proxyCleanupMaximumMs",
      "releaseRequestTimeoutMs",
    ]) &&
    value.defaultRequestTimeoutMs === OPENCODE_ACP_DEFAULT_REQUEST_TIMEOUT_MS &&
    value.promptRequestTimeoutMs === OPENCODE_ACP_PROMPT_REQUEST_TIMEOUT_MS &&
    value.releaseRequestTimeoutMs === OPENCODE_RELEASE_REQUEST_TIMEOUT_MS &&
    value.processCleanupMaximumMs === OPENCODE_PROCESS_CLEANUP_MAXIMUM_MS &&
    value.proxyCleanupMaximumMs === OPENCODE_PROXY_CLEANUP_MAXIMUM_MS &&
    value.controllerGraceRequiredMs === OPENCODE_GRACEFUL_TERMINATION_MS &&
    Math.max(value.defaultRequestTimeoutMs, value.promptRequestTimeoutMs) +
      value.releaseRequestTimeoutMs +
      value.processCleanupMaximumMs +
      value.proxyCleanupMaximumMs <= value.controllerGraceRequiredMs;
}

function supervisionUpdatesProved(value) {
  return Number.isInteger(value.updateCount) &&
    value.updateCount >= 0 &&
    value.updateCount <= MAX_SUPERVISION_UPDATE_COUNT &&
    Number.isInteger(value.updateBytes) &&
    value.updateBytes >= 0 &&
    value.updateBytes <= MAX_SUPERVISION_UPDATE_BYTES &&
    Array.isArray(value.updateTypes) &&
    value.updateTypes.length <= value.updateCount &&
    value.updateTypes.every((type) => typeof type === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(type)) &&
    value.updateTypes.length === new Set(value.updateTypes).size;
}

function exactTerminal(value) {
  return value && exactKeys(value, ["admissible", "cleanup", "completeness", "outcome", "reason", "stopReason"]);
}

export function validateOpenCodeSupervision(value, expected) {
  const runtimeConfig = expected?.runtimeConfig;
  const selectedAdapter = runtimeConfig?.adapter;
  const binding = value?.controllerBinding;
  const commonKeys = [
    "adapter",
    "attribution",
    "bounds",
    "cancellation",
    "cleanup",
    "code",
    "containment",
    "controllerBinding",
    "mode",
    "release",
    "schemaVersion",
    "terminal",
    "terminalState",
    "updateBytes",
    "updateCount",
    "updateTypes",
    "usageCost",
  ];
  const failure = value?.terminalState === "FAILED";
  if (
    !expected ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !exactKeys(value, failure ? [...commonKeys, "primaryFailure"] : commonKeys) ||
    value.schemaVersion !== 1 ||
    !supervisionBoundsProved(value.bounds) ||
    !supervisionUpdatesProved(value) ||
    !cleanupProved(value.cleanup) ||
    !binding ||
    !exactKeys(binding, ["child", "itemId", "launchSha256", "parent", "runtimeIdentitySha256"]) ||
    binding.itemId !== expected.item.id ||
    binding.launchSha256 !== expected.launchSha256 ||
    binding.runtimeIdentitySha256 !== expected.runtimeIdentitySha256 ||
    !exactProcessIdentityMatches(binding.parent, expected.parent) ||
    !exactProcessIdentityMatches(binding.child, expected.child) ||
    !value.adapter ||
    !exactKeys(value.adapter, [
      "binarySha256",
      "name",
      "observedModel",
      "provider",
      "requestedModel",
      "role",
      "version",
    ]) ||
    value.adapter.name !== selectedAdapter?.name ||
    value.adapter.version !== selectedAdapter?.version ||
    value.adapter.binarySha256 !== selectedAdapter?.binarySha256 ||
    value.adapter.provider !== selectedAdapter?.provider ||
    value.adapter.requestedModel !== selectedAdapter?.model ||
    value.adapter.observedModel !== selectedAdapter?.model ||
    value.adapter.role !== selectedAdapter?.role ||
    !value.attribution ||
    !exactKeys(value.attribution, ["jobIdSha256", "sessionIdSha256", "worktreePathSha256"]) ||
    !/^[0-9a-f]{64}$/.test(value.attribution.jobIdSha256 ?? "") ||
    !/^[0-9a-f]{64}$/.test(value.attribution.sessionIdSha256 ?? "") ||
    value.attribution.worktreePathSha256 !== sha256(expected.worktreePath) ||
    !containmentProved(value.containment, expected) ||
    !value.release ||
    !exactKeys(value.release, ["releaseMode", "released"]) ||
    !exactTerminal(value.terminal)
  ) {
    throw new ControllerError("ADAPTER_SUPERVISION_INCOMPLETE", "OpenCode supervision is incomplete");
  }
  if (
    value.terminalState === "SUCCEEDED" &&
    value.code === "OK" &&
    value.release.released === true &&
    value.release.releaseMode === "wire" &&
    value.terminal.outcome === "SUCCEEDED" &&
    value.terminal.completeness === "COMPLETE" &&
    value.terminal.cleanup === "NOT_REQUIRED" &&
    value.terminal.stopReason === "NORMAL_COMPLETION" &&
    value.terminal.reason === "END_TURN" &&
    value.terminal.admissible === true &&
    (value.usageCost === null || validUsdCost(value.usageCost)) &&
    value.cancellation === null &&
    value.mode === "run"
  ) {
    return "SUCCEEDED";
  }
  if (
    value.terminalState === "SUCCEEDED" &&
    value.code === "OK" &&
    value.release.released === true &&
    value.release.releaseMode === "wire" &&
    value.terminal.outcome === "CANCELLED" &&
    value.terminal.completeness === "COMPLETE" &&
    value.terminal.cleanup === "NOT_REQUIRED" &&
    value.terminal.stopReason === "CANCEL_REQUESTED" &&
    value.terminal.reason === "CANCELLED_BY_PARENT" &&
    value.terminal.admissible === false &&
    value.mode === "external-cancel" &&
    value.cancellation?.trigger?.status === "PROVIDER_ACTIVITY_OBSERVED" &&
    value.cancellation?.cancelRequested === true &&
    value.cancellation?.stopIntent === "CANCEL_REQUESTED" &&
    (value.usageCost === null || validUsdCost(value.usageCost))
  ) {
    return "CANCELLED";
  }
  if (
    value.terminalState === "FAILED" &&
    value.code === "REQUEST_TIMEOUT" &&
    value.mode === "run" &&
    value.cancellation === null &&
    value.release.released === true &&
    value.release.releaseMode === "connection-fault" &&
    value.terminal.outcome === "FAILED" &&
    value.terminal.completeness === "INCOMPLETE" &&
    value.terminal.cleanup === "NOT_REQUIRED" &&
    value.terminal.stopReason === "DEADLINE_EXPIRED" &&
    value.terminal.reason === "REQUEST_TIMEOUT" &&
    value.terminal.admissible === false &&
    value.primaryFailure &&
    exactKeys(value.primaryFailure, ["code", "method", "phase"]) &&
    value.primaryFailure.code === "REQUEST_TIMEOUT" &&
    value.primaryFailure.method === "session/prompt" &&
    value.primaryFailure.phase === "TERMINAL" &&
    (value.usageCost === null || validUsdCost(value.usageCost))
  ) {
    return "FAILED";
  }
  throw new ControllerError("ADAPTER_SUPERVISION_INCOMPLETE", "OpenCode terminal supervision is incomplete");
}

function readOpenCodeSupervision(path, expected) {
  let fd;
  try {
    const pathStatus = lstatSync(path);
    if (
      !pathStatus.isFile() ||
      pathStatus.isSymbolicLink() ||
      pathStatus.size < 1 ||
      pathStatus.size > MAX_SUPERVISION_BYTES
    ) {
      throw new ControllerError(
        "ADAPTER_SUPERVISION_INCOMPLETE",
        "OpenCode supervision must be a bounded regular file",
      );
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const descriptorStatus = fstatSync(fd);
    if (descriptorStatus.dev !== pathStatus.dev || descriptorStatus.ino !== pathStatus.ino) {
      throw new ControllerError("ADAPTER_SUPERVISION_INCOMPLETE", "OpenCode supervision identity changed");
    }
    fsyncSync(fd);
    const bytes = readFileSync(fd);
    if (!sameFile(path, fd)) {
      throw new ControllerError("ADAPTER_SUPERVISION_INCOMPLETE", "OpenCode supervision identity changed");
    }
    fsyncDirectory(dirname(path));
    const value = JSON.parse(bytes.toString("utf8"));
    const outcome = validateOpenCodeSupervision(value, expected);
    return Object.freeze({
      status: "CONFIRMED",
      outcome,
      ...(outcome === "FAILED" ? { failureCode: value.code } : {}),
      sha256: sha256(bytes),
      sizeBytes: bytes.length,
    });
  } catch {
    return Object.freeze({
      status: "INCOMPLETE",
      code: "ADAPTER_SUPERVISION_INCOMPLETE",
    });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function executeWorkItem(prepared, options, lock) {
  const {
    item,
    repository,
    runRoot,
    worktreeRoot,
    runRootIdentity,
    worktreeRootIdentity,
    adapterRoot,
    adapterPath,
    adapterName,
    adapterArgs,
    openCodeRuntime: unboundOpenCodeRuntime,
    maxAdapterOutputBytes,
    artifactDir,
    worktreePath,
    baseCommit,
  } = prepared;
  let openCodeRuntime = unboundOpenCodeRuntime;
  const journalPath = resolve(artifactDir, "states.jsonl");
  const promptPath = resolve(artifactDir, "prompt.txt");
  const patchPath = resolve(artifactDir, "changes.patch");
  const launchPath = resolve(artifactDir, "adapter-launch.json");
  const runtimeFilePath = resolve(artifactDir, "adapter-runtime.json");
  const runtimeRoot = resolve(artifactDir, "adapter-runtime");
  const runtimeSocket = resolve(runtimeRoot, "bridge/meta.sock");
  const supervisionPath = resolve(artifactDir, "adapter-supervision.json");
  let sequence = 0;
  let currentState = null;
  const transition = (state, detail = {}) => {
    if (currentState && TERMINAL_STATES.has(currentState)) {
      throw new ControllerError("STATE_CLOSED", `cannot transition after ${currentState}`);
    }
    currentState = state;
    sequence += 1;
    writeFileSync(
      journalPath,
      `${JSON.stringify({ sequence, state, at: new Date().toISOString(), ...detail })}\n`,
      { flag: "a", mode: 0o600 },
    );
  };

  let artifactCreated = false;
  let worktreeCreated = false;
  let runtimeRootIdentity = null;
  let worktreeIdentity = null;
  let runtimeExpected = null;
  let binaryPath = null;
  let childIdentity = null;
  let adapterLaunchRecord = null;
  let adapterRuntime = null;
  let verifiedRuntimeGroup = null;
  let adapterFallbackCleanup = null;
  try {
    assertMaterializedStorageRoot(runRoot, runRootIdentity, "runRoot");
    assertMaterializedStorageRoot(worktreeRoot, worktreeRootIdentity, "worktreeRoot");
    if (existsSync(artifactDir)) {
      throw new ControllerError("RUN_EXISTS", "run id already has an immutable result bundle");
    }
    if (existsSync(worktreePath)) {
      throw new ControllerError("WORKTREE_EXISTS", "work item id already has a worktree path");
    }
    mkdirSync(artifactDir, { recursive: false, mode: 0o700 });
    artifactCreated = true;
    transition("PREPARING");
    if (adapterName === "opencode-acp.mjs" && options.signal?.aborted) {
      throw new ControllerError(
        "ADAPTER_START_AUTHORITY_EXPIRED",
        "OpenCode parent authority expired before adapter setup",
      );
    }
    if (git(repository, ["status", "--porcelain=v1"]).trim()) {
      throw new ControllerError("SOURCE_DIRTY", "repository must be clean before worktree creation");
    }
    writeFileSync(promptPath, item.prompt, { mode: 0o600 });
    assertMaterializedStorageRoot(worktreeRoot, worktreeRootIdentity, "worktreeRoot");
    git(repository, ["worktree", "add", "--detach", worktreePath, baseCommit]);
    worktreeCreated = true;
    const worktreeStatus = lstatSync(worktreePath);
    worktreeIdentity = Object.freeze({ device: worktreeStatus.dev, inode: worktreeStatus.ino });
    if (adapterName === "opencode-acp.mjs") {
      const binaryArgument = adapterArgValue(adapterArgs, "--opencode-bin");
      if (typeof binaryArgument !== "string" || !isAbsolute(binaryArgument)) {
        throw new ControllerError("ADAPTER_RUNTIME_UNAVAILABLE", "OpenCode binary path is unproven");
      }
      let binaryDigest;
      try {
        binaryPath = realpathSync(binaryArgument);
        const binaryStatus = lstatSync(binaryPath);
        if (!binaryStatus.isFile() || (binaryStatus.mode & 0o111) === 0) throw new Error("not executable");
        binaryDigest = await sha256File(binaryPath);
      } catch {
        throw new ControllerError("ADAPTER_RUNTIME_UNAVAILABLE", "OpenCode binary identity is unproven");
      }
      // Bind the current system executable to the controller run. The child
      // rehashes it before launch, without pinning a particular release.
      openCodeRuntime = openCodeControllerRuntimeConfig({ model: openCodeRuntime.adapter.model, binarySha256: binaryDigest });
      mkdirSync(runtimeRoot, { recursive: false, mode: 0o700 });
      const runtimeRootStatus = lstatSync(runtimeRoot);
      if (
        !runtimeRootStatus.isDirectory() ||
        runtimeRootStatus.isSymbolicLink() ||
        realpathSync(runtimeRoot) !== runtimeRoot ||
        (runtimeRootStatus.mode & 0o077) !== 0
      ) {
        throw new ControllerError("ADAPTER_RUNTIME_UNPROVEN", "controller runtime root identity is unproven");
      }
      runtimeRootIdentity = Object.freeze({
        device: runtimeRootStatus.dev,
        inode: runtimeRootStatus.ino,
      });
      fsyncDirectory(artifactDir);
      if (options.signal?.aborted) {
        const removed = removeBoundRuntime({ runtimeRoot, runtimeRootIdentity, runtimeSocket });
        adapterFallbackCleanup = Object.freeze({
          status: "CONFIRMED_EMPTY",
          code: "ADAPTER_NOT_STARTED",
          runtimeRecord: { status: "NOT_CREATED" },
          processGroupId: null,
          termSent: false,
          killSent: false,
          remainingMembers: 0,
          socketRemoved: removed.socketRemoved,
          runRootRemoved: removed.runRootRemoved,
        });
        throw new ControllerError(
          "ADAPTER_START_AUTHORITY_EXPIRED",
          "OpenCode parent authority expired before adapter startup",
        );
      }
    }
    transition("RUNNING", { worktreePath, adapter: relative(adapterRoot, adapterPath) });

    const adapterEnvironment = {
      CODEX_CONTROLLER_ALLOWED_PATHS: JSON.stringify(item.allowedPaths),
      CODEX_CONTROLLER_REQUESTED_CAPABILITIES: JSON.stringify(item.requestedCapabilities),
      ...(adapterName === "opencode-acp.mjs"
        ? { CODEX_CONTROLLER_PARENT_IDENTITY: JSON.stringify(lock.record.parent),
            CODEX_CONTROLLER_BINARY_SHA256: openCodeRuntime.adapter.binarySha256 }
        : {}),
      ...(adapterName === "fixture.mjs"
        ? { CODEX_CONTROLLER_FIXTURE: process.env.CODEX_CONTROLLER_FIXTURE || "" }
        : {}),
    };
    const ownedAdapterArgs = [
      adapterPath,
      "--worktree", worktreePath,
      "--prompt-file", promptPath,
      ...(adapterName === "opencode-acp.mjs"
        ? [
          "--launch-file", launchPath,
          "--runtime-file", runtimeFilePath,
          "--runtime-root", runtimeRoot,
          "--supervision-file", supervisionPath,
        ]
        : []),
      ...adapterArgs,
    ];
    const child = spawn(
      process.execPath,
      ownedAdapterArgs,
      {
        cwd: worktreePath,
        env: adapterEnvironment,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout = [];
    const stderr = [];
    const outputBytes = { stdout: 0, stderr: 0 };
    const overflowedStreams = new Set();
    let cancelled = false;
    let timedOut = false;
    let childIdentityUnproven = false;
    let adapterLaunch = null;
    let launchUnproven = false;
    let forceKillTimer;
    const gracefulTerminationMs = adapterName === "opencode-acp.mjs"
      ? OPENCODE_GRACEFUL_TERMINATION_MS
      : FIXTURE_GRACEFUL_TERMINATION_MS;
    const terminateChild = () => {
      child.kill("SIGTERM");
      forceKillTimer ??= setTimeout(() => child.kill("SIGKILL"), gracefulTerminationMs);
    };
    const captureOutput = (stream, name, chunks) => {
      stream.on("data", (chunk) => {
        const remaining = Math.max(0, maxAdapterOutputBytes - outputBytes[name]);
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        outputBytes[name] += chunk.length;
        if (outputBytes[name] > maxAdapterOutputBytes) {
          overflowedStreams.add(name);
          terminateChild();
        }
      });
    };
    captureOutput(child.stdout, "stdout", stdout);
    captureOutput(child.stderr, "stderr", stderr);
    if (Number.isInteger(child.pid)) {
      try {
        childIdentity = processIdentity(child.pid);
        if (childIdentity === null) childIdentityUnproven = true;
        else updateWorkItemChild(lock, childIdentity);
      } catch {
        childIdentityUnproven = true;
      }
      if (!childIdentityUnproven && adapterName === "opencode-acp.mjs") {
        try {
          adapterLaunchRecord = Object.freeze({
            schemaVersion: 1,
            itemId: item.id,
            parent: lock.record.parent,
            child: childIdentity,
          });
          adapterLaunch = writeAtomicDurableJson(launchPath, adapterLaunchRecord);
        } catch {
          launchUnproven = true;
        }
      }
      if (childIdentityUnproven) terminateChild();
    }
    if (adapterName === "opencode-acp.mjs" && adapterLaunch === null) {
      launchUnproven = true;
      terminateChild();
    }
    const cancel = () => {
      cancelled = true;
      terminateChild();
    };
    if (options.signal?.aborted) cancel();
    else options.signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, item.timeoutMs);
    const exit = await new Promise((resolveExit) => {
      child.once("error", (error) => resolveExit({ code: null, signal: null, spawnError: error.code || "SPAWN_ERROR" }));
      child.once("close", (code, signal) => resolveExit({ code, signal, spawnError: null }));
    });
    clearTimeout(timer);
    clearTimeout(forceKillTimer);
    options.signal?.removeEventListener("abort", cancel);

    const stdoutBytes = Buffer.concat(stdout);
    const stderrBytes = Buffer.concat(stderr);
    writeFileSync(resolve(artifactDir, "adapter.stdout"), stdoutBytes, { mode: 0o600 });
    writeFileSync(resolve(artifactDir, "adapter.stderr"), stderrBytes, { mode: 0o600 });
    const adapterOutput = {
      limitBytes: maxAdapterOutputBytes,
      stdoutBytes: outputBytes.stdout,
      stderrBytes: outputBytes.stderr,
      overflowedStreams: [...overflowedStreams].sort(),
    };
    let adapterSupervision = null;
    if (
      adapterName === "opencode-acp.mjs" &&
      childIdentity !== null &&
      adapterLaunch !== null &&
      runtimeRootIdentity !== null
    ) {
      runtimeExpected = Object.freeze({
        item,
        parent: lock.record.parent,
        child: childIdentity,
        runtimeConfig: openCodeRuntime,
        binaryPath,
        worktreePath,
        worktreeIdentity,
        runtimeRoot,
        runtimeRootIdentity,
        runtimeSocket,
      });
      try {
        const verifiedRuntime = readRuntimeRecord(runtimeFilePath, runtimeExpected);
        adapterRuntime = Object.freeze({
          status: "CONFIRMED",
          sha256: verifiedRuntime.sha256,
          sizeBytes: verifiedRuntime.sizeBytes,
        });
        verifiedRuntimeGroup = verifiedRuntime.record.group;
      } catch {
        adapterRuntime = Object.freeze({ status: "INCOMPLETE", code: "ADAPTER_RUNTIME_UNPROVEN" });
      }
      adapterSupervision = adapterRuntime.status === "CONFIRMED"
        ? readOpenCodeSupervision(supervisionPath, Object.freeze({
          ...runtimeExpected,
          launchSha256: adapterLaunch.sha256,
          runtimeIdentitySha256: adapterRuntime.sha256,
          runtimeGroup: verifiedRuntimeGroup,
        }))
        : Object.freeze({ status: "INCOMPLETE", code: "ADAPTER_SUPERVISION_INCOMPLETE" });
      const forcedAdapterDeath = exit.signal !== null ||
        exit.spawnError !== null ||
        timedOut ||
        overflowedStreams.size > 0 ||
        childIdentityUnproven ||
        launchUnproven;
      if (adapterSupervision.status !== "CONFIRMED" || forcedAdapterDeath) {
        adapterFallbackCleanup = await fallbackReapOpenCode(runtimeFilePath, runtimeExpected);
      }
    } else if (adapterName === "opencode-acp.mjs") {
      adapterRuntime = Object.freeze({ status: "INCOMPLETE", code: "ADAPTER_RUNTIME_UNPROVEN" });
      adapterSupervision = Object.freeze({ status: "INCOMPLETE", code: "ADAPTER_SUPERVISION_INCOMPLETE" });
      adapterFallbackCleanup = Object.freeze({
        status: "INCOMPLETE",
        code: "ADAPTER_RUNTIME_UNPROVEN",
        runtimeRecord: { status: "INCOMPLETE" },
        processGroupId: null,
        termSent: false,
        killSent: false,
        remainingMembers: null,
        socketRemoved: false,
        runRootRemoved: false,
      });
    }
    transition("COLLECTING", {
      adapterExit: exit,
      adapterOutput,
      adapterRuntime,
      adapterSupervision,
      adapterFallbackCleanup,
    });

    const headCommit = git(worktreePath, ["rev-parse", "HEAD"]).trim();
    const tracked = git(worktreePath, ["diff", "--name-only", "-z", "--no-ext-diff", baseCommit]).split("\0").filter(Boolean);
    const untracked = git(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
    const changedPaths = [...new Set([...tracked, ...untracked])].sort();
    const forbiddenPaths = changedPaths.filter((path) => !allowedChangedPath(path, item.allowedPaths));
    const trackedPatch = gitPatch(worktreePath, ["diff", "--binary", "--no-ext-diff", baseCommit]);
    const untrackedPatches = untracked.map((path) =>
      gitPatch(worktreePath, ["diff", "--no-index", "--binary", "--", "/dev/null", path]),
    );
    const patch = Buffer.concat([trackedPatch, ...untrackedPatches]);
    writeFileSync(patchPath, patch, { mode: 0o600 });

    let terminalState = "SUCCEEDED";
    let code = "OK";
    if (headCommit !== baseCommit) {
      terminalState = "FAILED";
      code = "COMMIT_AUTHORITY_DENIED";
    } else if (forbiddenPaths.length > 0) {
      terminalState = "FAILED";
      code = "PATH_AUTHORITY_DENIED";
    } else if (overflowedStreams.size > 0) {
      terminalState = "FAILED";
      code = "ADAPTER_OUTPUT_LIMIT";
    } else if (childIdentityUnproven) {
      terminalState = "FAILED";
      code = "CHILD_IDENTITY_UNPROVEN";
    } else if (launchUnproven) {
      terminalState = "FAILED";
      code = "ADAPTER_LAUNCH_UNPROVEN";
    } else if (timedOut) {
      terminalState = "FAILED";
      code = "ADAPTER_TIMEOUT";
    } else if (exit.spawnError) {
      terminalState = "FAILED";
      code = `ADAPTER_SPAWN_${exit.spawnError}`;
    } else if (adapterName === "fixture.mjs" && cancelled) {
      terminalState = "CANCELLED";
      code = "CANCELLED_BY_PARENT";
    } else if (
      adapterName === "opencode-acp.mjs" &&
      adapterSupervision.status === "CONFIRMED" &&
      adapterSupervision.outcome === "FAILED"
    ) {
      terminalState = "FAILED";
      code = adapterSupervision.failureCode;
    } else if (exit.code !== 0) {
      terminalState = "FAILED";
      code = exit.signal ? `ADAPTER_SIGNAL_${exit.signal}` : `ADAPTER_EXIT_${exit.code}`;
    } else if (adapterName === "opencode-acp.mjs" && adapterSupervision.status !== "CONFIRMED") {
      terminalState = "FAILED";
      code = "ADAPTER_SUPERVISION_INCOMPLETE";
    } else if (adapterName === "opencode-acp.mjs" && cancelled) {
      if (adapterSupervision.outcome === "CANCELLED") {
        terminalState = "CANCELLED";
        code = "CANCELLED_BY_PARENT";
      } else {
        terminalState = "FAILED";
        code = "ADAPTER_SUPERVISION_INCOMPLETE";
      }
    } else if (adapterName === "opencode-acp.mjs" && adapterSupervision.outcome !== "SUCCEEDED") {
      terminalState = "FAILED";
      code = "ADAPTER_SUPERVISION_INCOMPLETE";
    }
    // The private stderr artifact already contains the captured bytes. Point
    // at its bounded tail instead of copying potentially sensitive provider
    // output into the result or journal.
    const signalDiagnostics = exit.signal ? {
      signal: exit.signal,
      pid: Number.isSafeInteger(child.pid) ? child.pid : null,
      stderrTail: {
        artifact: 'adapter.stderr',
        offsetBytes: Math.max(0, stderrBytes.length - 4096),
        lengthBytes: Math.min(stderrBytes.length, 4096),
        captureTruncated: outputBytes.stderr > stderrBytes.length,
        sha256: sha256(stderrBytes.subarray(Math.max(0, stderrBytes.length - 4096))),
      },
      hint: ['SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGILL'].includes(exit.signal)
        ? 'If a core dump is available, inspect it with coredumpctl; kernel diagnostics may also be available with dmesg.'
        : 'Inspect the private adapter.stderr artifact for the captured stderr tail.',
    } : null;
    transition(terminalState, { code, ...(signalDiagnostics ? { signalDiagnostics } : {}) });
    const result = {
      schemaVersion: 1,
      id: item.id,
      terminalState,
      code,
      repository,
      baseCommit,
      worktreePath,
      worktreeRetained: worktreeCreated,
      changedPaths,
      forbiddenPaths,
      adapter: adapterName,
      adapterArgsSha256: sha256(JSON.stringify(adapterArgs)),
      adapterOutput,
      ...(signalDiagnostics ? { signalDiagnostics } : {}),
      adapterLaunch,
      adapterRuntime,
      adapterSupervision,
      adapterFallbackCleanup,
      adapterStdoutSha256: sha256(stdoutBytes),
      adapterStderrSha256: sha256(stderrBytes),
      promptSha256: sha256(readFileSync(promptPath)),
      patchSha256: sha256(readFileSync(patchPath)),
      statesSha256: sha256(readFileSync(journalPath)),
    };
    writeJson(resolve(artifactDir, "result.json"), result);
    return result;
  } catch (error) {
    if (!artifactCreated) throw error;
    const failureCode = error instanceof ControllerError ? error.code : "CONTROLLER_ERROR";
    if (adapterName === "opencode-acp.mjs" && adapterFallbackCleanup === null) {
      adapterFallbackCleanup = childIdentity === null
        ? Object.freeze({
          status: "CONFIRMED_EMPTY",
          code: "ADAPTER_NOT_STARTED",
          runtimeRecord: { status: "NOT_CREATED" },
          processGroupId: null,
          termSent: false,
          killSent: false,
          remainingMembers: 0,
          socketRemoved: !existsSync(runtimeSocket),
          runRootRemoved: !existsSync(runtimeRoot),
        })
        : runtimeExpected === null
        ? Object.freeze({
          status: "INCOMPLETE",
          code: "ADAPTER_RUNTIME_UNPROVEN",
          runtimeRecord: { status: "INCOMPLETE" },
          processGroupId: null,
          termSent: false,
          killSent: false,
          remainingMembers: null,
          socketRemoved: false,
          runRootRemoved: false,
        })
        : await fallbackReapOpenCode(runtimeFilePath, runtimeExpected);
    }
    if (!TERMINAL_STATES.has(currentState)) {
      try {
        transition("FAILED", { code: failureCode });
      } catch {}
    }
    const failureResult = {
      schemaVersion: 1,
      id: item.id,
      terminalState: "FAILED",
      code: failureCode,
      message: String(error?.message || "controller work item failed").slice(0, 1024),
      repository,
      baseCommit,
      worktreePath,
      worktreeRetained: worktreeCreated,
      adapter: adapterName,
      adapterRuntime,
      adapterSupervision: null,
      adapterFallbackCleanup,
    };
    const resultPath = resolve(artifactDir, "result.json");
    if (!existsSync(resultPath)) writeJson(resultPath, failureResult);
    return failureResult;
  }
}

export async function runWorkItem(rawWorkItem, options) {
  const admitted = prepareWorkItem(validateWorkItem(rawWorkItem), options);
  const lock = acquireWorkItemLock(admitted);
  try {
    const prepared = { ...admitted, ...materializePreparedRoots(admitted) };
    return await executeWorkItem(prepared, options, lock);
  } finally {
    releaseWorkItemLock(admitted, lock);
  }
}

function blockedResult(prepared, error) {
  return {
    schemaVersion: 1,
    id: prepared.item.id,
    terminalState: "BLOCKED",
    code: error instanceof ControllerError ? error.code : "CONTROLLER_ERROR",
    message: error.message,
  };
}

function signalForWorkItem(options, id) {
  const itemSignal = options.itemSignals?.get(id);
  if (!itemSignal) return options.signal;
  if (!options.signal || options.signal === itemSignal) return itemSignal;
  return AbortSignal.any([options.signal, itemSignal]);
}

export async function runWorkItems(rawWorkItems, options) {
  const items = validateWorkItems(rawWorkItems);
  const preparedItems = items.map((item) => prepareWorkItem(item, options));
  const repositories = new Set(preparedItems.map(({ repository }) => repository));
  if (repositories.size !== 1) {
    throw new ControllerError("AUTHORITY_DENIED", "all work items must use the admitted repository");
  }
  if (git(preparedItems[0].repository, ["status", "--porcelain=v1"]).trim()) {
    throw new ControllerError("SOURCE_DIRTY", "repository must be clean before batch worktree creation");
  }

  const ownedLocks = [];
  try {
    for (const prepared of [...preparedItems].sort((left, right) => left.item.id.localeCompare(right.item.id))) {
      ownedLocks.push({ prepared, lock: acquireWorkItemLock(prepared) });
    }
    const rootIdentities = materializePreparedRoots(preparedItems[0]);
    const runnableItems = preparedItems.map((prepared) => ({ ...prepared, ...rootIdentities }));
    const locksById = new Map(ownedLocks.map(({ prepared, lock }) => [prepared.item.id, lock]));
    const settled = await Promise.allSettled(
      runnableItems.map((prepared) =>
        executeWorkItem(prepared, {
          ...options,
          signal: signalForWorkItem(options, prepared.item.id),
        }, locksById.get(prepared.item.id)),
      ),
    );
    const results = settled.map((outcome, index) =>
      outcome.status === "fulfilled" ? outcome.value : blockedResult(runnableItems[index], outcome.reason),
    );
    const allSucceeded = results.every(({ terminalState }) => terminalState === "SUCCEEDED");
    const allCancelled = results.every(({ terminalState }) => terminalState === "CANCELLED");
    return {
      schemaVersion: 1,
      terminalState: allSucceeded ? "SUCCEEDED" : allCancelled ? "CANCELLED" : "FAILED",
      code: allSucceeded ? "OK" : allCancelled ? "CANCELLED_BY_PARENT" : "BATCH_INCOMPLETE",
      results,
    };
  } finally {
    for (const { prepared, lock } of ownedLocks.reverse()) {
      releaseWorkItemLock(prepared, lock);
    }
  }
}
