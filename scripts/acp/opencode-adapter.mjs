import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { META_CONNECT_AUTHORITY, OPENROUTER_CONNECT_AUTHORITY, XAI_CONNECT_AUTHORITY,
  OPENCODE_GO_CONNECT_AUTHORITY } from "./meta-connect-proxy.mjs";
import { OPENCODE_PROXY_PLACEHOLDER, startOpenCodeCredentialProxy } from "./opencode-credential-proxy.mjs";
import { StdioJsonRpcTransport } from "./stdio-transport.mjs";
import { bwrapBoundaryIndex, bwrapGrammarOrNull } from "./bubblewrap-argv.mjs";

const PROVIDER_PROXY_PORT = 38119;

// Standalone controller configuration. This describes the selected runtime
// and the actual workspace mounts; it is not a signed model qualification.
export function openCodeControllerRuntimeConfig({ model, binarySha256 = null } = {}) {
  if (typeof model !== "string" || !/^meta\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(model)) {
    throw new TypeError("the standalone OpenCode controller requires a Meta model id");
  }
  if (binarySha256 !== null && (typeof binarySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(binarySha256)))
    throw new TypeError('the OpenCode binary identity is invalid');
  return Object.freeze({
    adapter: Object.freeze({ name: "opencode", version: null,
      binarySha256, provider: "meta", model, role: "worktree-contributor" }),
    sandbox: Object.freeze({ workspace: "exact-worktree-readonly", mountPath: "/workspace",
      allowedPathMounts: "exact-readwrite", gitMetadata: "hidden-run-owned-readonly-placeholder",
      parentCheckoutMounted: false, siblingWorktreesMounted: false,
      bootstrapNetwork: "disabled", permissions: "ordered-deny-all-then-allow" }),
    providerEgress: Object.freeze({ connectAuthority: META_CONNECT_AUTHORITY }),
  });
}

export async function stopOpenCodeRuntime({ proxy, transport, shellBroker }) {
  let providerEgress, processCleanup, developmentShell;
  // Retire metered ingress before the process identity it checks disappears.
  // Join shell jobs before reaping the transport that owns their registry.
  // Both cleanup steps must still run if closing the proxy throws.
  try { providerEgress = await proxy.close(); }
  finally {
    try { developmentShell = shellBroker ? await shellBroker.close()
      : { closed: true, remainingMembers: 0, remainingPeers: 0, socketRemoved: true }; }
    finally { processCleanup = await transport.reap(); }
  }
  return { providerEgress, processCleanup, developmentShell };
}
const MAX_AUTH_FILE_BYTES = 1024 * 1024;

// Durable homes are writable by the guest. Resolve every directory through a
// pinned descriptor so a guest-created symlink cannot redirect host writes or
// credential cleanup outside that home.
function openOpenCodeSessionDirectory(sessionHome, parts, { create = false } = {}) {
  if (typeof sessionHome !== 'string' || !isAbsolute(sessionHome) || resolve(sessionHome) !== sessionHome ||
      !Array.isArray(parts) || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part)))
    throw Error('OPENCODE_SESSION_HOME_INVALID');
  const fds = [];
  try {
    if (realpathSync(sessionHome) !== sessionHome) throw Error('OPENCODE_SESSION_HOME_INVALID');
    let fd = openSync(sessionHome, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    fds.push(fd);
    let parent = `/proc/self/fd/${fd}`;
    for (const part of parts) {
      const directory = `${parent}/${part}`;
      if (create) {
        try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      fds.push(fd); parent = `/proc/self/fd/${fd}`;
    }
    return { parent, fd, close: () => { for (const item of fds.reverse()) closeSync(item); } };
  } catch (error) {
    for (const item of fds.reverse()) closeSync(item);
    throw error;
  }
}

export function withOpenCodeSessionDirectory(sessionHome, parts, operation, options = {}) {
  const directory = openOpenCodeSessionDirectory(sessionHome, parts, options);
  try { return operation(directory.parent, directory.fd); } finally { directory.close(); }
}

export async function withOpenCodeSessionDirectoryAsync(sessionHome, parts, operation, options = {}) {
  const directory = openOpenCodeSessionDirectory(sessionHome, parts, options);
  try { return await operation(directory.parent, directory.fd); } finally { directory.close(); }
}

export function removeOpenCodeSessionCredential(sessionHome) {
  try {
    withOpenCodeSessionDirectory(sessionHome, ['data', 'opencode'], directory =>
      rmSync(`${directory}/provider-api-key`, { force: true }));
    return true;
  } catch { return false; }
}

// OpenCode already maintains this public model metadata locally. Copy it into
// the private run directory so its ACP session can advertise current models
// without receiving the owner's configuration, credentials, or network access.
export function projectOpenCodeModelCatalog(catalogFile, runRoot) {
  if (typeof catalogFile !== "string" || !isAbsolute(catalogFile)) return false;
  try {
    const info = lstatSync(catalogFile);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024 * 1024) return false;
    const bytes = readFileSync(catalogFile);
    if (bytes.length > 16 * 1024 * 1024) return false;
    const parsed = JSON.parse(bytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const destination = join(runRoot, "cache/opencode");
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    writeFileSync(join(destination, "models.json"), bytes, { mode: 0o600, flag: "wx" });
    return true;
  } catch { return false; }
}

// OpenCode V2 can answer session/new with its built-in catalog before its
// configured agent and provider finish loading. Observe only this bound job;
// no new session, configuration request, or prompt is sent while waiting.
export async function waitForOpenCodeSessionConfig(core, job, { mode, model, trustedHost = false,
  timeoutMs = 10_000 } = {}) {
  if (typeof core?.observe !== 'function' || !job?.jobId || !job?.sessionId ||
      !(['readonly-contributor', 'isolated-worktree-contributor'].includes(mode) ||
        trustedHost === true && mode === 'build') ||
      typeof model !== 'string' || model.length === 0 || model.length > 256 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10_000)
    throw Error('OPENCODE_CONFIG_WAIT_INVALID');
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const current = core.observe(job.jobId);
    if (current.jobId !== job.jobId || current.sessionId !== job.sessionId || current.phase !== 'BOUND')
      throw Error('OPENCODE_CONFIG_WAIT_SESSION_CHANGED');
    const advertised = (id, value) => current.configSelections.filter(entry =>
      entry.id === id && entry.type === 'select' &&
      entry.options?.some(option => option.value === value)).length === 1;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw Error('OPENCODE_CONFIG_WAIT_EXPIRED');
    if (advertised('mode', mode) && advertised('model', model)) return current;
    await new Promise(resolve => setTimeout(resolve, Math.min(25, remaining)));
  }
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.uid === right.uid
    && left.size === right.size;
}

export function readOpenCodePrivateAuthFile(path) {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile()
      || (opened.mode & 0o077) !== 0
      || (typeof process.getuid === "function" && opened.uid !== process.getuid())
      || opened.size < 1
      || opened.size > MAX_AUTH_FILE_BYTES
    ) {
      throw new Error("OpenCode auth file must be a bounded private caller-owned regular file");
    }
    const named = lstatSync(path);
    if (named.isSymbolicLink() || !sameFileIdentity(opened, named)) {
      throw new Error("OpenCode auth file identity changed while opening");
    }
    const bytes = readFileSync(descriptor);
    const read = fstatSync(descriptor);
    if (!sameFileIdentity(opened, read) || bytes.length !== opened.size) {
      throw new Error("OpenCode auth file identity changed while reading");
    }
    return Object.freeze({
      auth: JSON.parse(bytes.toString("utf8")),
      identity: Object.freeze({
        device: opened.dev,
        inode: opened.ino,
        mode: opened.mode,
        owner: opened.uid,
        size: opened.size,
      }),
    });
  } catch (error) {
    if (error?.code === "ELOOP") {
      throw new Error("OpenCode auth file must be a regular non-symlink file");
    }
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function requireExecutable(path) {
  const resolved = realpathSync(path);
  const status = lstatSync(resolved);
  if (!status.isFile() || (status.mode & 0o111) === 0) {
    throw new Error("OpenCode binary must resolve to an executable regular file");
  }
  return resolved;
}

async function sha256File(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error('OpenCode digest input is not a regular file');
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(null, { fd, autoClose: false })) hash.update(chunk);
    const after = fstatSync(fd);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw new Error('OpenCode digest input changed during hashing');
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

function writePrivateJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}

function writePrivateText(path, value) {
  writeFileSync(path, `${value}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}

function writeReadonlyEmptyFile(path) {
  writeFileSync(path, "", { encoding: "utf8", mode: 0o400, flag: "wx" });
  chmodSync(path, 0o400);
}

export function createSyntheticReadonlyGitWorkspace(workspace) {
  const git = join(workspace, ".git");
  mkdirSync(join(git, "objects"), { recursive: true, mode: 0o700 });
  mkdirSync(join(git, "refs", "heads"), { recursive: true, mode: 0o700 });
  mkdirSync(join(git, "refs", "tags"), { recursive: true, mode: 0o700 });
  writePrivateText(join(git, "HEAD"), "ref: refs/heads/main");
  writePrivateText(join(git, "config"), [
    "[core]",
    "\trepositoryformatversion = 0",
    "\tfilemode = true",
    "\tbare = false",
    "\tlogallrefupdates = true",
  ].join("\n"));
}

export function assertSyntheticReadonlyGitWorkspace(workspace) {
  const expectedDirectories = new Set([".git", ".git/objects", ".git/refs",
    ".git/refs/heads", ".git/refs/tags"]);
  const expectedFiles = new Map([
    [".git/HEAD", "ref: refs/heads/main\n"],
    [".git/config", "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n"],
  ]);
  const pending = [workspace];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      const relativePath = relative(workspace, absolute);
      const status = lstatSync(absolute);
      if (status.isSymbolicLink()) throw new Error("OpenCode synthetic workspace contains a symlink");
      if (status.isDirectory()) {
        if (!expectedDirectories.delete(relativePath)) {
          throw new Error("OpenCode synthetic workspace contains an unexpected directory");
        }
        pending.push(absolute);
      } else if (status.isFile()) {
        const expected = expectedFiles.get(relativePath);
        if (expected === undefined || readFileSync(absolute, "utf8") !== expected) {
          throw new Error("OpenCode synthetic workspace contains an unexpected file");
        }
        expectedFiles.delete(relativePath);
      } else {
        throw new Error("OpenCode synthetic workspace contains an unsupported entry");
      }
    }
  }
  if (expectedDirectories.size !== 0 || expectedFiles.size !== 0) {
    throw new Error("OpenCode synthetic workspace is incomplete");
  }
}

export function requireHostOwnedXaiAccess(entry, nowMs = Date.now()) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 ||
      entry?.type !== "oauth-access" || !Number.isSafeInteger(entry.expires) ||
      entry.expires <= nowMs + 5 * 60_000 ||
      typeof entry.access !== "string" || entry.access.length === 0 ||
      entry.access.includes("\0") || Buffer.byteLength(entry.access) > 65_536 ||
      JSON.stringify(Object.keys(entry).sort()) !==
        JSON.stringify(["access", "expires", "type"])) {
    throw new Error("OpenCode has no fresh host-owned xAI OAuth access for this confined route");
  }
  return entry.access;
}

export function requireListedOpenRouterModel(model, listedModelIds) {
  if (typeof model !== "string" || model.length > 256 ||
      !/^openrouter\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(model) ||
      !Array.isArray(listedModelIds) || listedModelIds.length === 0 ||
      listedModelIds.length > 512 || new Set(listedModelIds).size !== listedModelIds.length ||
      listedModelIds.some((id) => typeof id !== "string" || id.length > 256 ||
        !/^[A-Za-z0-9._~:-]+\/[A-Za-z0-9._~:-]+(?:\/[A-Za-z0-9._~:-]+)*$/.test(id) ||
        id.split("/").some((segment) => segment === "." || segment === "..")) ||
      !listedModelIds.includes(model)) {
    throw new Error("OpenRouter experimental model is absent from the bounded CLI listing");
  }
  return model;
}

export function buildOpenRouterExperimentalConfig(model, listedModelIds) {
  requireListedOpenRouterModel(model, listedModelIds);
  return buildOpenCodeConfig(model);
}

export function withOpenCodeProjectReads(config, projectRoot, { allowAmbient = false } = {}) {
  if (projectRoot == null) return config;
  if (typeof projectRoot !== "string" || !projectRoot.startsWith("/") ||
      !allowAmbient && ["/", "/home", "/tmp", "/etc", "/usr"].includes(projectRoot) ||
      realpathSync(projectRoot) !== projectRoot || !lstatSync(projectRoot).isDirectory())
    throw new Error("OpenCode project must be an exact canonical directory");
  // V2 tool resources are relative to the session Location. Absolute external
  // paths still require external_directory, denied by the leading wildcard.
  return { ...config, formatter: false, snapshots: false, permissions: [
    { action: "*", resource: "*", effect: "deny" },
    ...["read", "list", "glob", "grep"].map((action) =>
      ({ action, resource: "*", effect: "allow" })),
  ] };
}

export function buildOpenCodeConfig(model) {
  if (typeof model !== "string" || !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(model)) {
    throw new TypeError("OpenCode config requires an exact provider/model identity");
  }
  const provider = model.slice(0, model.indexOf("/"));
  const selectedModel = model.slice(provider.length + 1);
  return Object.freeze({
    $schema: "https://opencode.ai/config.json",
    default_agent: "readonly-contributor",
    agents: Object.freeze({
      "readonly-contributor": Object.freeze({ mode: "primary", model }),
    }),
    model,
    // OpenCode may make an auxiliary title request through its small model.
    // Keep that request on the owner's selected model too.
    small_model: model,
    permissions: Object.freeze([
      Object.freeze({ action: "*", resource: "*", effect: "deny" }),
    ]),
    plugins: Object.freeze([]),
    providers: Object.freeze({
      [provider]: Object.freeze({
        settings: Object.freeze({ apiKey: "{file:/data/opencode/provider-api-key}" }),
        // This declaration is derived from the selected model, not a model
        // allowlist. Variant behavior remains owned by OpenCode's catalog.
        models: Object.freeze({ [selectedModel]: Object.freeze({ modelID: selectedModel, name: selectedModel }) }),
      }),
    }),
    share: "disabled",
    skills: Object.freeze([]),
    update: "disable",
  });
}

function validateAllowedPaths(allowedPaths) {
  if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) {
    throw new TypeError("OpenCode worktree requires at least one allowed path");
  }
  for (const [index, value] of allowedPaths.entries()) {
    if (
      typeof value !== "string"
      || value.length === 0
      || /[\x00-\x1f\x7f]/.test(value)
      || isAbsolute(value)
      || value.includes("\\")
      || /[*?]/.test(value)
      || value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
      || value.split("/")[0] === ".git"
    ) {
      throw new TypeError(`allowedPaths[${index}] must be a canonical repository-relative path`);
    }
  }
  const paths = [...allowedPaths].sort();
  for (let leftIndex = 0; leftIndex < paths.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < paths.length; rightIndex += 1) {
      const left = paths[leftIndex];
      const right = paths[rightIndex];
      if (left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)) {
        throw new TypeError("allowedPaths must not contain duplicate or overlapping paths");
      }
    }
  }
  return Object.freeze(paths);
}

function within(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== "..");
}

export function validateOpenCodeRuntimeRoot(runtimeRoot, { worktree = null } = {}) {
  if (typeof runtimeRoot !== "string" || !isAbsolute(runtimeRoot) || resolve(runtimeRoot) !== runtimeRoot) {
    throw new TypeError("OpenCode runtimeRoot must be an exact canonical absolute path");
  }
  const status = lstatSync(runtimeRoot);
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw new TypeError("OpenCode runtimeRoot must be a real non-symlink directory");
  }
  if (realpathSync(runtimeRoot) !== runtimeRoot) {
    throw new TypeError("OpenCode runtimeRoot path must not traverse a symlink");
  }
  if ((status.mode & 0o077) !== 0 || (typeof process.getuid === "function" && status.uid !== process.getuid())) {
    throw new TypeError("OpenCode runtimeRoot must be a private caller-owned directory");
  }
  if (readdirSync(runtimeRoot).length !== 0) {
    throw new TypeError("OpenCode runtimeRoot must be empty before startup");
  }
  if (worktree !== null) {
    if (typeof worktree !== "string" || !isAbsolute(worktree) || resolve(worktree) !== worktree) {
      throw new TypeError("OpenCode worktree must be an exact canonical absolute path");
    }
    if (within(runtimeRoot, worktree) || within(worktree, runtimeRoot)) {
      throw new TypeError("OpenCode runtimeRoot and worktree must not overlap");
    }
  }
  return Object.freeze({
    device: status.dev,
    inode: status.ino,
    path: runtimeRoot,
  });
}

function assertOpenCodeRuntimeRootIdentity(expected, { empty = false } = {}) {
  const status = lstatSync(expected.path);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || realpathSync(expected.path) !== expected.path
    || status.dev !== expected.device
    || status.ino !== expected.inode
    || (status.mode & 0o077) !== 0
    || (typeof process.getuid === "function" && status.uid !== process.getuid())
  ) {
    throw new Error("OpenCode runtimeRoot identity changed");
  }
  if (empty && readdirSync(expected.path).length !== 0) {
    throw new Error("OpenCode runtimeRoot changed before startup");
  }
  return expected;
}

function removeOpenCodeRuntimeRoot(expected) {
  assertOpenCodeRuntimeRootIdentity(expected);
  rmSync(expected.path, { recursive: true, force: false, maxRetries: 2 });
  return !existsSync(expected.path);
}

// A launch can fail before an instance reaches the route runtime. Retain its
// exact transport, proxy, and private root until shutdown proves all empty.
export function createOpenCodeStartupCleanupRegistry({
  removeRoot = removeOpenCodeRuntimeRoot, rootExists = existsSync,
} = {}) {
  const pending = new Set();
  async function cleanup(entry, { allowEscalated = false } = {}) {
    pending.add(entry);
    try { entry.transport?.close(); } catch {}
    let processCleanup = entry.spawnPossible && !entry.transport
      ? { status: "UNCONFIRMED", remainingMembers: null }
      : { status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: false };
    let providerEgress = { closed: true, socketRemoved: true, remainingPeers: 0 };
    let developmentShell = { closed: true, socketRemoved: true, remainingMembers: 0, remainingPeers: 0 };
    try { if (entry.proxy) providerEgress = await entry.proxy.close(); }
    catch { providerEgress = { closed: false, socketRemoved: false, remainingPeers: null }; }
    try { if (entry.shellBroker) developmentShell = await entry.shellBroker.close(); }
    catch { developmentShell = { closed: false, socketRemoved: false, remainingMembers: null, remainingPeers: null }; }
    try { if (entry.transport) processCleanup = await entry.transport.reap(); }
    catch { processCleanup = { status: "UNCONFIRMED", remainingMembers: null }; }
    let namespaceRemaining = 0;
    if (entry.requiresPidNamespace) {
      try { namespaceRemaining = entry.pidNamespace ? processNamespaceMembers(entry.pidNamespace).length : null; }
      catch { namespaceRemaining = null; }
    }
    const exactEmpty = namespaceRemaining === 0 && processCleanup.status === "CONFIRMED_EMPTY" &&
      processCleanup.remainingMembers === 0 &&
      (allowEscalated || processCleanup.escalated === false) &&
      providerEgress.closed === true && providerEgress.socketRemoved === true &&
      providerEgress.remainingPeers === 0 && developmentShell.closed === true && developmentShell.socketRemoved === true &&
      developmentShell.remainingMembers === 0 && developmentShell.remainingPeers === 0;
    let obligationConfirmed = entry.obligation == null;
    if (exactEmpty && entry.obligation != null) {
      try { await entry.obligation.advance('confirmed-empty'); obligationConfirmed = true; } catch {}
    }
    const credentialRemoved = entry.sessionHome == null ||
      (exactEmpty && obligationConfirmed && removeOpenCodeSessionCredential(entry.sessionHome));
    let runRootRemoved = !rootExists(entry.runRootIdentity.path);
    if (exactEmpty && obligationConfirmed && !runRootRemoved) {
      try { runRootRemoved = removeRoot(entry.runRootIdentity) === true; } catch {}
    }
    let cleanupObligationRemoved = entry.obligation == null;
    if (exactEmpty && runRootRemoved && credentialRemoved && entry.obligation != null) {
      try { await entry.obligation.settle(); entry.obligation = null; cleanupObligationRemoved = true; } catch {}
    }
    if (exactEmpty && runRootRemoved && credentialRemoved && cleanupObligationRemoved) pending.delete(entry);
    return Object.freeze({ ...processCleanup, providerEgress, developmentShell, runRootRemoved,
      ...(entry.sessionHome == null ? {} : { credentialRemoved, cleanupObligationRemoved }) });
  }
  async function drain({ allowEscalated = true } = {}) {
    for (const entry of [...pending]) await cleanup(entry, { allowEscalated });
    return Object.freeze({ confirmedEmpty: pending.size === 0,
      pendingStartups: pending.size });
  }
  return Object.freeze({ retain: (entry) => pending.add(entry), cleanup, drain });
}

const failedStartupCleanup = createOpenCodeStartupCleanupRegistry();
export async function drainFailedOpenCodeStartups() {
  return failedStartupCleanup.drain({ allowEscalated: true });
}

export async function publishOpenCodeRuntimeIdentity(onRuntimeIdentity, identity) {
  if (onRuntimeIdentity === undefined || onRuntimeIdentity === null) return false;
  if (typeof onRuntimeIdentity !== "function") {
    throw new TypeError("onRuntimeIdentity must be a function");
  }
  await onRuntimeIdentity(identity);
  return true;
}

function validateAllowedPathIdentity(worktree, allowedPath, { allowMissing = false, materializeMissing = false } = {}) {
  const target = resolve(worktree, allowedPath);
  if (!within(worktree, target)) {
    throw new TypeError(`allowed path escapes the admitted worktree: ${allowedPath}`);
  }
  let current = worktree;
  const segments = allowedPath.split("/");
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    let status;
    try {
      status = lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT" && materializeMissing) {
        if (index < segments.length - 1) {
          mkdirSync(current, { mode: 0o700 });
        } else {
          writeFileSync(current, "", { encoding: "utf8", mode: 0o600, flag: "wx" });
        }
        status = lstatSync(current);
      } else if (error.code === "ENOENT" && allowMissing) {
        return null;
      } else if (error.code === "ENOENT") {
        throw new TypeError(`allowed path must exist before mount attestation: ${allowedPath}`);
      }
      if (error.code === "ENOTDIR") {
        throw new TypeError(`allowed path has a non-directory ancestor: ${allowedPath}`);
      }
      if (!status) throw error;
    }
    if (status.isSymbolicLink()) {
      throw new TypeError(`allowed path must not traverse a symlink: ${allowedPath}`);
    }
    if (index < segments.length - 1 && !status.isDirectory()) {
      throw new TypeError(`allowed path has a non-directory ancestor: ${allowedPath}`);
    }
    if (index === segments.length - 1 && !status.isDirectory() && !status.isFile()) {
      throw new TypeError(`allowed path must resolve to a regular file or directory: ${allowedPath}`);
    }
  }
  const status = lstatSync(target);
  return Object.freeze({
    device: status.dev,
    inode: status.ino,
    kind: status.isDirectory() ? "directory" : "file",
    path: target,
    relativePath: allowedPath,
  });
}

function assertSymlinkFreeReadableWorkspace(worktree) {
  const pending = [worktree];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const status = lstatSync(path);
      if (status.isSymbolicLink()) {
        throw new TypeError(
          `OpenCode readable worktree must be symlink-free: ${relative(worktree, path)}`,
        );
      }
      if (status.isDirectory()) pending.push(path);
    }
  }
}

const CURRENT_CHECKOUT_WRITER = Symbol('host current-checkout writer');
export function validateOpenCodeWorktree({ worktree, allowedPaths, materializeMissing = false, independentClone = false,
  wholeWorkingTree = false, currentCheckout = null }) {
  const sharedCheckout = currentCheckout === CURRENT_CHECKOUT_WRITER;
  if (typeof worktree !== "string" || !isAbsolute(worktree)) {
    throw new TypeError("OpenCode worktree must be an absolute path");
  }
  const lexicalWorktree = resolve(worktree);
  const status = lstatSync(lexicalWorktree);
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw new TypeError("OpenCode worktree must be a directory and not a symlink");
  }
  const resolvedWorktree = realpathSync(lexicalWorktree);
  if (resolvedWorktree !== lexicalWorktree) {
    throw new TypeError("OpenCode worktree path must not traverse a symlink");
  }
  const gitMetadataPath = join(resolvedWorktree, ".git");
  const gitMetadata = lstatSync(gitMetadataPath);
  if (!(independentClone ? gitMetadata.isDirectory() : sharedCheckout
    ? gitMetadata.isDirectory() || gitMetadata.isFile() : gitMetadata.isFile()) || gitMetadata.isSymbolicLink()) {
    throw new TypeError("OpenCode worktree .git metadata must be a regular non-symlink file");
  }
  // Independent copies must not borrow objects or metadata from a source repo.
  if (independentClone && ["commondir", "objects/info/alternates"].some((name) => existsSync(join(gitMetadataPath, name)))) {
    throw new TypeError("OpenCode isolated clone must own its Git objects and metadata");
  }
  const gitMetadataDirectory = gitMetadata.isDirectory();
  const gitMetadataBytes = gitMetadataDirectory ? Buffer.from(`${gitMetadata.dev}:${gitMetadata.ino}`) : readFileSync(gitMetadataPath);
  if (!gitMetadataDirectory) {
  if (gitMetadataBytes.length === 0 || gitMetadataBytes.length > 4_096) {
    throw new TypeError("OpenCode worktree .git metadata must be a bounded linked-worktree pointer");
  }
  const gitPointer = gitMetadataBytes.toString("utf8").match(/^gitdir: (\/[^\x00-\x1f\x7f]+)\n?$/);
  if (!gitPointer) {
    throw new TypeError("OpenCode worktree .git metadata must be an absolute linked-worktree pointer");
  }
  const gitDirectoryPath = resolve(gitPointer[1]);
  const gitDirectory = lstatSync(gitDirectoryPath);
  if (
    !gitDirectory.isDirectory()
    || gitDirectory.isSymbolicLink()
    || realpathSync(gitDirectoryPath) !== gitDirectoryPath
    || within(resolvedWorktree, gitDirectoryPath)
  ) {
    throw new TypeError("OpenCode linked-worktree Git directory must be an external real directory");
  }
  }
  assertSymlinkFreeReadableWorkspace(resolvedWorktree);
  if (wholeWorkingTree && !independentClone && !sharedCheckout) throw new TypeError("Whole working tree requires an independent clone");
  const paths = wholeWorkingTree ? [] : validateAllowedPaths(allowedPaths);
  if (materializeMissing) {
    for (const path of paths) {
      validateAllowedPathIdentity(resolvedWorktree, path, { allowMissing: true });
    }
  }
  const allowedMounts = paths.map((path) => validateAllowedPathIdentity(
    resolvedWorktree,
    path,
    { materializeMissing },
  ));
  return Object.freeze({
    allowedMounts: Object.freeze(allowedMounts),
    allowedPaths: paths,
    device: status.dev,
    gitMetadataDevice: gitMetadata.dev,
    gitMetadataSha256: createHash("sha256").update(gitMetadataBytes).digest("hex"),
    gitMetadataInode: gitMetadata.ino,
    inode: status.ino,
    path: resolvedWorktree,
    ...(independentClone ? { independentClone: true } : {}),
    ...(wholeWorkingTree ? { wholeWorkingTree: true } : {}),
    ...(sharedCheckout ? { currentCheckout: true, gitMetadataDirectory } : {}),
  });
}

// This is target inspection, not an admission or a capability to start a writer.
export async function inspectOpenCodeCurrentCheckout({ target, projectRoot, checkoutWriterProof, verifyCurrentCheckout }) {
  if (!isAbsolute(target ?? '') || target !== projectRoot || target !== checkoutWriterProof?.checkoutPath ||
      typeof verifyCurrentCheckout !== 'function' ||
      JSON.stringify(await verifyCurrentCheckout()) !== JSON.stringify(checkoutWriterProof))
    throw Error('OPENCODE_CURRENT_CHECKOUT_AUTHORIZATION_UNAVAILABLE');
  const worktree = validateOpenCodeWorktree({ worktree: target, wholeWorkingTree: true,
    currentCheckout: CURRENT_CHECKOUT_WRITER });
  if (`${worktree.device}:${worktree.inode}` !== checkoutWriterProof.rootIdentity ||
      `${worktree.gitMetadataDevice}:${worktree.gitMetadataInode}` !== checkoutWriterProof.gitEntryIdentity)
    throw Error('OPENCODE_CURRENT_CHECKOUT_IDENTITY_CHANGED');
  return worktree;
}

async function assertOpenCodeCurrentCheckoutIdentity(featureDir, proof) {
  const { inspectCurrentCheckout } = await import(pathToFileURL(join(featureDir, 'host-current-checkout-target.mjs')).href);
  if (JSON.stringify(await inspectCurrentCheckout(proof)) !== JSON.stringify(proof))
    throw Error('OPENCODE_CURRENT_CHECKOUT_IDENTITY_CHANGED');
}

function assertOpenCodeWorktreeIdentity(expected) {
  const current = validateOpenCodeWorktree({
    worktree: expected.path,
    allowedPaths: expected.allowedPaths,
    independentClone: expected.independentClone === true,
    wholeWorkingTree: expected.wholeWorkingTree === true,
    ...(expected.currentCheckout === true ? { currentCheckout: CURRENT_CHECKOUT_WRITER } : {}),
  });
  if (
    current.path !== expected.path
    || current.device !== expected.device
    || current.inode !== expected.inode
    || current.gitMetadataDevice !== expected.gitMetadataDevice
    || current.gitMetadataInode !== expected.gitMetadataInode
    || current.gitMetadataSha256 !== expected.gitMetadataSha256
    || current.currentCheckout !== expected.currentCheckout
    || current.gitMetadataDirectory !== expected.gitMetadataDirectory
  ) {
    throw new Error("OpenCode worktree identity changed before startup");
  }
  for (const [index, mount] of expected.allowedMounts.entries()) {
    const currentMount = current.allowedMounts[index];
    if (
      currentMount.relativePath !== mount.relativePath
      || currentMount.kind !== mount.kind
      || currentMount.device !== mount.device
      || currentMount.inode !== mount.inode
    ) {
      throw new Error("OpenCode allowed path identity changed before startup");
    }
  }
  return current;
}

export function buildOpenCodeWorktreeConfig(model, allowedPaths, base = buildOpenCodeConfig(model)) {
  const paths = validateAllowedPaths(allowedPaths);
  const permissions = [
    Object.freeze({ action: "*", resource: "*", effect: "deny" }),
    // V2 read resources are relative to its internal Location; external paths separately require
    // external_directory permission, which remains denied by the leading wildcard rule.
    Object.freeze({ action: "read", resource: "*", effect: "allow" }),
  ];
  for (const path of paths) {
    permissions.push(Object.freeze({ action: "edit", resource: path, effect: "allow" }));
    permissions.push(Object.freeze({ action: "edit", resource: `${path}/*`, effect: "allow" }));
  }
  return Object.freeze({
    ...base,
    formatter: false,
    permissions: Object.freeze(permissions),
    snapshots: false,
  });
}

function buildSandboxArgs({ binary, runRoot, workspace, gitMetadataPlaceholder,
  configContent = null, sessionHome = null, socat = '/usr/bin/socat', providerProxyCertificate = false }) {
  const bindIfPresent = (args, source, destination = source) => {
    if (existsSync(source)) args.push("--ro-bind", source, destination);
  };
  const args = [
    "--die-with-parent",
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-net",
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    "--dir", "/run",
    "--dir", "/etc",
    "--dir", "/opt",
    "--dir", "/sandbox-home",
    "--ro-bind", binary, "/opt/opencode",
    "--ro-bind", socat, "/opt/opencode-socat",
    workspace.writable ? "--bind" : "--ro-bind", workspace.path, "/workspace",
    "--bind", join(runRoot, "config"), "/config",
    "--bind", sessionHome ? join(sessionHome, "data") : join(runRoot, "data"), "/data",
    "--bind", join(runRoot, "cache"), "/cache",
    "--bind", sessionHome ? join(sessionHome, "state") : join(runRoot, "state"), "/state",
    // Helper readiness and operation evidence belong to this launch, not the
    // resumable session state. The host reads them from runRoot/state.
    ...(workspace.writable ? ["--bind", join(runRoot, "state"), "/fileops-state"] : []),
    "--ro-bind", join(runRoot, "bridge"), "/bridge",
  ];
  if (gitMetadataPlaceholder) {
    args.push("--ro-bind", gitMetadataPlaceholder, "/workspace/.git");
  }
  bindIfPresent(args, "/usr");
  bindIfPresent(args, "/bin");
  bindIfPresent(args, "/lib");
  bindIfPresent(args, "/lib64");
  bindIfPresent(args, "/etc/ssl");
  bindIfPresent(args, "/etc/resolv.conf");
  bindIfPresent(args, "/etc/hosts");
  bindIfPresent(args, "/etc/nsswitch.conf");
  bindIfPresent(args, "/etc/gai.conf");
  args.push(
    "--setenv", "HOME", "/sandbox-home",
    "--setenv", "XDG_CONFIG_HOME", "/config",
    "--setenv", "XDG_DATA_HOME", "/data",
    "--setenv", "XDG_CACHE_HOME", "/cache",
    "--setenv", "XDG_STATE_HOME", "/state",
    "--setenv", "OPENCODE_CONFIG_DIR", "/config/opencode",
    "--setenv", "PATH", "/usr/bin:/bin",
    ...(workspace.writable ? ["--setenv", "SHELL", "/bridge/dev-shell/bash"] : []),
    "--setenv", "LANG", "C.UTF-8",
    "--setenv", "NO_COLOR", "1",
    "--setenv", "HTTPS_PROXY", `http://127.0.0.1:${PROVIDER_PROXY_PORT}`,
    "--setenv", "https_proxy", `http://127.0.0.1:${PROVIDER_PROXY_PORT}`,
    ...(providerProxyCertificate ? ["--setenv", "SSL_CERT_FILE", "/config/opencode/provider-proxy-ca.pem",
      "--setenv", "NODE_EXTRA_CA_CERTS", "/config/opencode/provider-proxy-ca.pem"] : []),
    "--setenv", "OPENCODE_DISABLE_AUTOUPDATE", "1",
    "--setenv", "OPENCODE_DISABLE_FILEWATCHER", "1",
    "--setenv", "OPENCODE_DISABLE_MODELS_FETCH", "1",
    "--setenv", "OPENCODE_DISABLE_PROJECT_CONFIG", "1",
    ...(typeof configContent === "string" && configContent.length > 0 &&
      configContent.length <= 1024 * 1024 && !configContent.includes("\0")
      ? ["--setenv", "OPENCODE_CONFIG_CONTENT", configContent] : []),
    "--chdir", "/workspace",
    "--",
    "/bin/sh",
    "-c",
    "set -eu; while [ ! -r /bridge/runtime-identity-published ]; do sleep 0.01; done; /opt/opencode-socat TCP-LISTEN:38119,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/bridge/meta.sock >/dev/null 2>&1 & exec /opt/opencode acp",
  );
  return args;
}

export function buildOpenCodeSandboxArgs({ binary, runRoot, configContent = null, projectRoot = null, sessionHome = null, socat = '/usr/bin/socat', providerProxyCertificate = false, projectMountArgs = null }) {
  if (projectRoot != null) withOpenCodeProjectReads({}, projectRoot, { allowAmbient: projectMountArgs !== null });
  const args = buildSandboxArgs({
    binary,
    runRoot,
    configContent,
    sessionHome,
    socat,
    providerProxyCertificate,
    workspace: Object.freeze({ path: projectRoot ?? join(runRoot, "workspace"), writable: false }),
  });
  if (projectMountArgs !== null) {
    if (!Array.isArray(projectMountArgs) || projectMountArgs.length < 3 ||
        projectMountArgs[0] !== "--ro-bind" || projectMountArgs[1] !== projectRoot ||
        projectMountArgs[2] !== "/workspace") throw new Error("OpenCode assigned workspace mount is invalid");
    for (let i = 3; i < projectMountArgs.length;) {
      if (projectMountArgs[i] === "--dir" && typeof projectMountArgs[i + 1] === "string" &&
          isAbsolute(projectMountArgs[i + 1])) i += 2;
      else if (projectMountArgs[i] === "--ro-bind" && typeof projectMountArgs[i + 1] === "string" &&
          isAbsolute(projectMountArgs[i + 1]) && projectMountArgs[i + 2] === projectMountArgs[i + 1]) i += 3;
      else throw new Error("OpenCode assigned workspace mount is invalid");
    }
    const index = bwrapGrammarOrNull(args)?.options.find(option => option.flag === "--ro-bind" &&
      option.values[0] === projectRoot && option.values[1] === "/workspace")?.index ?? -1;
    if (index < 0) throw new Error("OpenCode workspace mount is missing");
    args.splice(index, 3, ...projectMountArgs);
  }
  return args;
}

const directoryGitPlaceholder = worktree => worktree.independentClone === true ||
  worktree.currentCheckout === true && worktree.gitMetadataDirectory === true;

export function buildOpenCodeWorktreeSandboxArgs({ binary, runRoot, worktree,
  configContent = null, sessionHome = null, socat = '/usr/bin/socat', providerProxyCertificate = false }) {
  const args = buildSandboxArgs({
    binary,
    runRoot,
    workspace: Object.freeze({ path: worktree.path, writable: worktree.wholeWorkingTree === true }),
    gitMetadataPlaceholder: join(runRoot, "workspace-git-placeholder", ...(directoryGitPlaceholder(worktree) ? [".git"] : [])),
    configContent,
    sessionHome,
    socat,
    providerProxyCertificate,
  });
  const commandIndex = bwrapBoundaryIndex(args);
  const scopedMounts = worktree.allowedMounts.flatMap((mount) => [
    "--bind",
    mount.path,
    `/workspace/${mount.relativePath}`,
  ]);
  args.splice(commandIndex, 0, ...scopedMounts);
  return args;
}

async function startTransport({ binary, runRoot, worktree, configContent, projectRoot, diagnostics = null, ownerMcp = null, toolNetworkDisabled = false, sessionHome = null, bwrap = null, socat = null, providerProxyCertificate = false, projectMountProvider = null }) {
  const { createProjectToolsTransport } = await import('./project-tools-transport.mjs');
  const { resolveProjectBubblewrap, resolveProjectSocat } = await import('./opencode-shell-broker.mjs');
  [bwrap, socat] = await Promise.all([resolveProjectBubblewrap(bwrap), resolveProjectSocat(socat)]);
  return createProjectToolsTransport(StdioJsonRpcTransport, {
    command: bwrap,
    args: worktree
      ? buildOpenCodeWorktreeSandboxArgs({ binary, runRoot, worktree, configContent, sessionHome, socat, providerProxyCertificate })
      : buildOpenCodeSandboxArgs({ binary, runRoot, configContent, projectRoot, sessionHome, socat, providerProxyCertificate,
        projectMountArgs: projectMountProvider === null ? null : projectMountProvider() }),
    cwd: runRoot,
    env: { LANG: "C.UTF-8", PATH: "/usr/bin:/bin" },
    expectedExecutables: [bwrap, realpathSync("/bin/sh"), "/opt/opencode", binary],
  }, { enabled: projectRoot != null || worktree != null, diagnostics, ownerMcp,
    toolNetworkDisabled: toolNetworkDisabled && (projectRoot != null || worktree != null) });
}

export function buildOpenCodeWorktreeRuntimeIdentity({
  runtimeConfig,
  binary,
  binarySha256,
  group,
  runRoot,
  version,
  worktree,
}) {
  if (
    !group
    || !Number.isInteger(group.pid)
    || group.pid < 1
    || !Number.isInteger(group.processGroupId)
    || group.processGroupId !== group.pid
    || typeof group.startTicks !== "string"
    || !/^\d+$/.test(group.startTicks)
    || typeof group.executable !== "string"
    || !isAbsolute(group.executable)
  ) {
    throw new TypeError("OpenCode runtime identity requires an exact process-group identity");
  }
  if (
    !runtimeConfig?.adapter || !runtimeConfig?.sandbox || !runtimeConfig?.providerEgress
  ) {
    throw new TypeError("OpenCode runtime identity requires its selected runtime configuration");
  }
  return Object.freeze({
    schemaVersion: 1,
    group: Object.freeze({
      pid: group.pid,
      pgid: group.processGroupId,
      startTicks: group.startTicks,
      executable: group.executable,
    }),
    runtime: Object.freeze({
      root: runRoot,
      socket: join(runRoot, "bridge/meta.sock"),
    }),
    binary: Object.freeze({ path: binary, sha256: binarySha256, version }),
    provider: runtimeConfig.adapter.provider,
    model: runtimeConfig.adapter.model,
    role: runtimeConfig.adapter.role,
    worktree: Object.freeze({
      path: worktree.path,
      pathSha256: createHash("sha256").update(worktree.path).digest("hex"),
      device: worktree.device,
      inode: worktree.inode,
      allowedPaths: worktree.allowedPaths,
    }),
    containment: Object.freeze({
      workspace: runtimeConfig.sandbox.workspace,
      mountPath: runtimeConfig.sandbox.mountPath,
      allowedPathMounts: runtimeConfig.sandbox.allowedPathMounts,
      gitMetadata: runtimeConfig.sandbox.gitMetadata,
      parentCheckoutMounted: false,
      siblingWorktreesMounted: false,
      directNetwork: "unavailable",
      providerEgressAuthority: runtimeConfig.providerEgress.connectAuthority,
    }),
  });
}

function authKind(value) {
  return typeof value?.type === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value.type)
    ? value.type
    : "provider-entry";
}

function netNamespace(pid) {
  return readlinkSync(`/proc/${pid}/ns/net`);
}

function processGroupMemberIdentity(pid, processGroupFilter = null) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(") ");
    if (close < 0) return null;
    const fields = raw.slice(close + 2).trim().split(/\s+/);
    const processGroupId = Number(fields[2]);
    if (processGroupFilter !== null && processGroupId !== processGroupFilter) return null;
    return Object.freeze({
      pid,
      processGroupId,
      startTicks: fields[19],
      executable: readlinkSync(`/proc/${pid}/exe`),
      networkNamespace: netNamespace(pid),
    });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  }
}

function processGroupMembers(processGroupId) {
  const members = [];
  // Names avoid implicit Dirent stats outside the per-PID exit-race handler.
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const identity = processGroupMemberIdentity(pid, processGroupId);
    if (identity) members.push(identity);
  }
  return members.sort((left, right) => left.pid - right.pid);
}

function processNamespaceMembers(namespace) {
  const result = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      if (readlinkSync(`/proc/${pid}/ns/pid`) !== namespace) continue;
      const member = processGroupMemberIdentity(pid);
      if (member) result.push(member);
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes(error.code)) continue;
      if (error.code === "EACCES") {
        try {
          if (lstatSync(`/proc/${pid}`).uid !== process.getuid()) continue;
          // Same-UID services can be non-dumpable. A singleton NSpid proves
          // membership in this procfs's root PID namespace, not our isolated
          // child namespace. Unknown or nested membership still blocks cleanup.
          const rootPid = (status) => status.match(/^NSpid:[ \t]+([0-9]+)[ \t]*$/m)?.[1];
          if (namespace !== readlinkSync("/proc/self/ns/pid") &&
              rootPid(readFileSync("/proc/self/status", "utf8")) === String(process.pid) &&
              rootPid(readFileSync(`/proc/${pid}/status`, "utf8")) === String(pid)) continue;
        } catch (inspectionError) {
          if (["ENOENT", "ESRCH"].includes(inspectionError.code)) continue;
          throw inspectionError;
        }
      }
      throw error;
    }
  }
  return result;
}

export async function attestOpenCodePayloadExecutable(payload, expectedSha256) {
  if (
    !payload
    || !Number.isInteger(payload.pid)
    || payload.pid < 1
    || !Number.isInteger(payload.processGroupId)
    || payload.processGroupId < 1
    || typeof payload.startTicks !== "string"
    || !/^\d+$/.test(payload.startTicks)
    || typeof payload.executable !== "string"
    || !isAbsolute(payload.executable)
    || typeof expectedSha256 !== "string"
    || !/^[0-9a-f]{64}$/.test(expectedSha256)
  ) {
    throw new TypeError("OpenCode payload attestation requires exact process and digest identities");
  }
  const before = processGroupMemberIdentity(payload.pid, payload.processGroupId);
  if (
    !before
    || before.startTicks !== payload.startTicks
    || before.executable !== payload.executable
  ) {
    throw new Error("OpenCode payload process identity changed before executable attestation");
  }
  const sha256 = await sha256File(`/proc/${payload.pid}/exe`);
  const after = processGroupMemberIdentity(payload.pid, payload.processGroupId);
  if (
    !after
    || after.startTicks !== before.startTicks
    || after.executable !== before.executable
  ) {
    throw new Error("OpenCode payload process identity changed during executable attestation");
  }
  if (sha256 !== expectedSha256) {
    const error = new Error("OpenCode live payload digest does not match the admitted executable");
    error.code = "PAYLOAD_BINARY_IDENTITY_CHANGED";
    throw error;
  }
  return Object.freeze({
    executable: after.executable,
    pid: after.pid,
    processGroupId: after.processGroupId,
    sha256,
    startTicks: after.startTicks,
  });
}

function delay(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

// Discovery happens asynchronously inside OpenCode after session creation.
// Do not inspect the entire PID namespace until the helper has actually
// published its tools/list response; doing so on every poll delays startup.
export async function waitForOpenCodeFileOpsReady({ readyFile, inspectReady,
  isClosed, timeoutMs = 15_000, pollMs = 50 }) {
  if (typeof readyFile !== "string" || !isAbsolute(readyFile) ||
      typeof inspectReady !== "function" || typeof isClosed !== "function" ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000 ||
      !Number.isSafeInteger(pollMs) || pollMs < 1 || pollMs > 1_000) {
    throw new TypeError("Invalid OpenCode file-operations readiness wait");
  }
  const deadline = performance.now() + timeoutMs;
  let readyFound = false;
  for (;;) {
    if (isClosed()) throw new Error("OpenCode ACP transport closed before file-operations discovery");
    let ready;
    try { ready = JSON.parse(readFileSync(readyFile, "utf8")); } catch {}
    if (ready !== undefined) {
      readyFound = true;
      const evidence = await inspectReady(ready);
      if (isClosed()) throw new Error("OpenCode ACP transport closed before file-operations discovery");
      if (evidence !== null) {
        if (!evidence || typeof evidence !== "object" || Array.isArray(evidence))
          throw new TypeError("Invalid OpenCode file-operations evidence");
        return { readyFound, evidence };
      }
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { readyFound, evidence: null };
    await delay(Math.min(pollMs, remaining));
  }
}

async function attestNetworkIsolation(transport, binary, binarySha256, timeoutMs = 2_000) {
  const parentNamespace = netNamespace(process.pid);
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (transport.closed) throw new Error("OpenCode ACP transport closed before containment attestation");
    const members = processGroupMembers(transport.identity.processGroupId);
    const isolatedMembers = members.filter(({ networkNamespace }) => networkNamespace !== parentNamespace);
    const isolatedOpenCode = isolatedMembers.find(
      ({ executable }) => executable === binary || executable === "/opt/opencode",
    );
    if (isolatedOpenCode) {
      const payloadExecutable = await attestOpenCodePayloadExecutable(isolatedOpenCode, binarySha256);
      return Object.freeze({
        evidence: Object.freeze({
          isolated: true,
          parentNamespace,
          payloadNamespace: isolatedOpenCode.networkNamespace,
          isolatedMemberCount: isolatedMembers.length,
          outerSupervisorCount: members.length - isolatedMembers.length,
          payloadExecutable,
        }),
        payloadPid: isolatedOpenCode.pid,
      });
    }
    await delay(20);
  }
  throw new Error("OpenCode ACP process did not enter an isolated network namespace");
}

function mountInfoEntries(pid) {
  return readFileSync(`/proc/${pid}/mountinfo`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const fields = line.split(" ");
      return Object.freeze({
        mountPoint: fields[4].replace(/\\([0-7]{3})/g, (_, octal) =>
          String.fromCharCode(Number.parseInt(octal, 8))),
        options: Object.freeze(fields[5].split(",")),
      });
    });
}

function attestWorktreeMount(pid, worktree, runRoot) {
  const workspaceStatus = lstatSync(`/proc/${pid}/root/workspace`);
  if (
    !workspaceStatus.isDirectory()
    || workspaceStatus.dev !== worktree.device
    || workspaceStatus.ino !== worktree.inode
  ) {
    throw new Error("OpenCode payload workspace mount does not match the admitted worktree identity");
  }
  const placeholderRoot = join(runRoot, "workspace-git-placeholder");
  const directoryPlaceholder = directoryGitPlaceholder(worktree);
  if (directoryPlaceholder) assertSyntheticReadonlyGitWorkspace(placeholderRoot);
  const placeholderStatus = lstatSync(join(placeholderRoot, ...(directoryPlaceholder ? [".git"] : [])));
  const sandboxGitStatus = lstatSync(`/proc/${pid}/root/workspace/.git`);
  if (
    !(directoryPlaceholder ? sandboxGitStatus.isDirectory() : sandboxGitStatus.isFile())
    || sandboxGitStatus.dev !== placeholderStatus.dev
    || sandboxGitStatus.ino !== placeholderStatus.ino
    || (!directoryPlaceholder && sandboxGitStatus.size !== 0)
  ) {
    throw new Error("OpenCode payload exposes linked-worktree Git metadata");
  }
  const mountInfo = mountInfoEntries(pid);
  const workspaceMount = mountInfo.find(({ mountPoint }) => mountPoint === "/workspace");
  const gitMetadataMount = mountInfo.find(({ mountPoint }) => mountPoint === "/workspace/.git");
  if (!workspaceMount?.options.includes(worktree.wholeWorkingTree ? "rw" : "ro") || !gitMetadataMount?.options.includes("ro")) {
    throw new Error("OpenCode payload worktree mount permissions do not match the selected target");
  }
  const scopedWritableMounts = [];
  for (const mount of worktree.allowedMounts) {
    const sandboxPath = `/proc/${pid}/root/workspace/${mount.relativePath}`;
    const sandboxStatus = lstatSync(sandboxPath);
    const pathMount = mountInfo.find(({ mountPoint }) => mountPoint === `/workspace/${mount.relativePath}`);
    if (
      sandboxStatus.dev !== mount.device
      || sandboxStatus.ino !== mount.inode
      || (mount.kind === "directory" ? !sandboxStatus.isDirectory() : !sandboxStatus.isFile())
      || !pathMount?.options.includes("rw")
    ) {
      throw new Error(`OpenCode allowed path mount does not match its admitted identity: ${mount.relativePath}`);
    }
    scopedWritableMounts.push(Object.freeze({
      kind: mount.kind,
      mountPath: `/workspace/${mount.relativePath}`,
      relativePath: mount.relativePath,
      writable: true,
    }));
  }
  const expectedWritableMounts = new Set(
    worktree.allowedMounts.map(({ relativePath }) => `/workspace/${relativePath}`),
  );
  const actualWritableMounts = mountInfo
    .filter(({ mountPoint, options }) =>
      mountPoint.startsWith("/workspace/") && options.includes("rw"))
    .map(({ mountPoint }) => mountPoint);
  if (
    actualWritableMounts.length !== expectedWritableMounts.size
    || actualWritableMounts.some((mountPoint) => !expectedWritableMounts.has(mountPoint))
  ) {
    throw new Error("OpenCode payload exposes an unadmitted writable workspace mount");
  }
  const hostParent = dirname(worktree.path);
  if (hostParent !== "/" && existsSync(`/proc/${pid}/root${hostParent}`)) {
    throw new Error("OpenCode payload exposes the host worktree parent or sibling namespace");
  }
  return Object.freeze({
    gitMetadataHidden: true,
    mountPath: "/workspace",
    parentAndSiblingsVisible: false,
    scopedWritableMounts: Object.freeze(scopedWritableMounts),
    writable: worktree.wholeWorkingTree === true,
  });
}

export function exactFileOpsCommand(command) {
  return typeof command === "string" && command === "/usr/bin/python3\0-I\0-S\0/bridge/fileops.py\0";
}

const DIRECT_WRITE_HOST = Symbol("host-owned direct-key writer");
const SUBSCRIPTION_WRITE_HOST = Symbol('host-owned xAI subscription writer');
export function buildWholeWorkingTreeConfig(base) {
  return { ...base, formatter: false, snapshots: false,
    mcp: { servers: { fileops: { type: "local", codemode: false,
      command: ["/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "LANG=C.UTF-8",
        "/usr/bin/python3", "-I", "-S", "/bridge/fileops.py"] } } },
    default_agent: "isolated-worktree-contributor",
    agents: { "isolated-worktree-contributor": { mode: "primary", model: base.model } },
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "ask" },
      { action: "shell", resource: "*", effect: "ask" },
      { action: "fileops_move_file", resource: "*", effect: "allow" },
      { action: "fileops_remove_file", resource: "*", effect: "allow" },
      { action: "read", resource: ".git", effect: "deny" },
      { action: "read", resource: ".git/*", effect: "deny" },
      { action: "edit", resource: ".git", effect: "deny" },
      { action: "edit", resource: ".git/*", effect: "deny" },
    ] };
}
async function startOpenCodeAcp(options) {
  if (
    !options
    || typeof options.authProvider !== "string"
    || !/^[a-z0-9][a-z0-9._-]*$/.test(options.authProvider)
    || typeof options.model !== "string"
    || !options.model.startsWith(`${options.authProvider}/`)
    || !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(options.model)
    || (options.expectedVersion != null && (typeof options.expectedVersion !== "string" ||
      !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(options.expectedVersion)))
    || (options.expectedBinarySha256 != null && (typeof options.expectedBinarySha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(options.expectedBinarySha256)))
  ) {
    throw new Error("OpenCode dogfood requires exact executable, provider, and model identities");
  }
  const directKey = options.directKey === true;
  const oauthAccess = options.oauthAccess === true;
  const subscriptionWriter = options.subscriptionWriter === SUBSCRIPTION_WRITE_HOST;
  const experimentalOpenRouter = options.experimentalOpenRouter === true;
  if (experimentalOpenRouter && (directKey || oauthAccess || options.worktree || options.authFile ||
      options.authProvider !== "openrouter")) {
    throw new Error("OpenRouter experimental probe requires one empty-workspace provider route");
  }
  if (experimentalOpenRouter) requireListedOpenRouterModel(options.model, options.listedModelIds);
  if (oauthAccess && (directKey || options.authFile || !['xai', 'opencode'].includes(options.authProvider) ||
      !options.model.startsWith(`${options.authProvider}/`) ||
      (subscriptionWriter ? !options.worktree?.wholeWorkingTree : options.worktree))) {
    throw new Error("OpenCode OAuth access requires its selected provider route and target");
  }
  const directKeys = directKey ? await import("./opencode-direct-key-candidates.mjs") : null;
  const directCandidate = directKey
    ? (options.directCandidate != null
      ? directKeys.requireInstalledDirectKeyCandidate(options.authProvider, options.model, options.directCandidate)
      : directKeys.requireDirectKeyCandidate(options.authProvider, options.model))
    : null;
  if (directKey && options.worktree && options.writeProbe !== DIRECT_WRITE_HOST) {
    throw new Error("OpenCode direct-key writes require a selected host worktree");
  }
  if (!directCandidate && !oauthAccess && !experimentalOpenRouter && !["meta", "openrouter"].includes(options.authProvider)) {
    throw new Error("the OpenCode egress boundary requires a supported provider");
  }
  const connectAuthority = oauthAccess ? (options.authProvider === 'opencode' ? OPENCODE_GO_CONNECT_AUTHORITY : XAI_CONNECT_AUTHORITY) : directCandidate?.authority ?? (options.authProvider === "meta"
    ? META_CONNECT_AUTHORITY : OPENROUTER_CONNECT_AUTHORITY);
  if (
    options.onRuntimeIdentity !== undefined
    && options.onRuntimeIdentity !== null
    && typeof options.onRuntimeIdentity !== "function"
  ) {
    throw new TypeError("onRuntimeIdentity must be a function");
  }
  const worktree = options.worktree ? assertOpenCodeWorktreeIdentity(options.worktree) : null;
  if (worktree?.currentCheckout && (typeof options.currentCheckoutVerifier !== 'function' ||
      typeof options.currentCheckoutIdentityCheck !== 'function'))
    throw Error('OPENCODE_CURRENT_CHECKOUT_AUTHORIZATION_UNAVAILABLE');
  const suppliedRunRoot = options.runtimeRootIdentity
    ? assertOpenCodeRuntimeRootIdentity(options.runtimeRootIdentity, { empty: true })
    : null;
  const binary = requireExecutable(options.binary);
  const binarySha256 = await sha256File(binary);
  if (options.expectedBinarySha256 && binarySha256 !== options.expectedBinarySha256) {
    throw new Error("OpenCode binary changed between selection and launch");
  }
  const version = options.expectedVersion ?? 'unknown';
  if (options.credential && ((!directKey && !oauthAccess && options.authProvider !== "openrouter") || options.authFile)) {
    throw new Error("OpenCode credential projection conflicts with the selected provider");
  }
  const authEntry = options.credential ?? readOpenCodePrivateAuthFile(options.authFile).auth?.[options.authProvider];
  if (oauthAccess && options.authProvider === 'opencode' &&
      (authEntry?.methodID !== 'device' || !['https://opencode.ai', 'https://opencode.ai/console'].includes(authEntry.metadata?.server) ||
       !['accountID', 'orgID'].every(key => /^[A-Za-z0-9_.:-]{1,256}$/.test(authEntry.metadata?.[key] ?? '')) ||
       Object.hasOwn(authEntry, 'refresh'))) throw Error('OpenCode Console OAuth access is invalid');
  const oauthBearer = oauthAccess ? requireHostOwnedXaiAccess(options.authProvider === 'opencode'
    ? { type: authEntry.type, access: authEntry.access, expires: authEntry.expires } : authEntry) : null;
  const invalidKey = (authEntry?.type !== "api" && authEntry?.type !== "key") ||
    typeof authEntry.key !== "string" || authEntry.key.length === 0 ||
    authEntry.key.includes("\0") || Buffer.byteLength(authEntry.key) > 65_536;
  if (!oauthAccess && invalidKey) {
    throw new Error(`OpenCode has no bounded ${options.authProvider} API-key entry`);
  }
  const runRootIdentity = suppliedRunRoot ?? (() => {
    const path = mkdtempSync(join(tmpdir(), "codex-desktop-acp-opencode-"));
    chmodSync(path, 0o700);
    const status = lstatSync(path);
    return Object.freeze({ device: status.dev, inode: status.ino, path });
  })();
  const runRoot = runRootIdentity.path;
  // Durable per-child home: OpenCode sessions live under XDG_DATA_HOME (/data)
  // and XDG_STATE_HOME (/state). When a durable sessionHome is supplied, those
  // two trees are bound from it instead of the ephemeral runRoot, so a relaunch
  // finds the prior session. Config/cache/bridge stay ephemeral per launch.
  const sessionHome = typeof options.sessionHome === "string" && isAbsolute(options.sessionHome)
    ? options.sessionHome : null;
  if (sessionHome !== null && sessionHome === runRoot) throw new Error("OPENCODE_SESSION_HOME_INVALID");
  let proxy = null;
  let transport = null;
  let shellBroker = null;
  let ownedPidNamespace = null;
  let obligation = null;
  let spawnPossible = false;
  try {
    if (suppliedRunRoot) assertOpenCodeRuntimeRootIdentity(runRootIdentity, { empty: true });
    if (sessionHome !== null) {
      withOpenCodeSessionDirectory(sessionHome, ['data', 'opencode'], () => {}, { create: true });
      withOpenCodeSessionDirectory(sessionHome, ['state'], () => {}, { create: true });
      if (typeof options.credentialCleanup?.begin !== 'function') throw Error('OPENCODE_CREDENTIAL_CLEANUP_UNAVAILABLE');
      obligation = await options.credentialCleanup.begin(sessionHome, runRoot);
    }
    const directories = ["config/opencode", "data/opencode", "cache", "state", "bridge"];
    if (!worktree) directories.unshift("workspace");
    for (const directory of directories) {
      mkdirSync(join(runRoot, directory), { recursive: true, mode: 0o700 });
    }
    projectOpenCodeModelCatalog(options.catalogFile, runRoot);
    if (!worktree) {
      createSyntheticReadonlyGitWorkspace(join(runRoot, "workspace"));
    }
    if (worktree && directoryGitPlaceholder(worktree)) createSyntheticReadonlyGitWorkspace(join(runRoot, "workspace-git-placeholder"));
    else if (worktree) writeReadonlyEmptyFile(join(runRoot, "workspace-git-placeholder"));
    if (worktree?.wholeWorkingTree) writeFileSync(join(runRoot, "bridge/fileops.py"),
      readFileSync(new URL("./opencode-fileops.py", import.meta.url)), { mode: 0o400, flag: "wx" });
    if (worktree?.wholeWorkingTree) {
      mkdirSync(join(runRoot, "bridge/dev-shell"), { mode: 0o700 });
      writeFileSync(join(runRoot, "bridge/dev-shell/bash"),
        readFileSync(new URL("./opencode-development-shell.sh", import.meta.url)), { mode: 0o500, flag: "wx" });
      writeFileSync(join(runRoot, "bridge/dev-shell/client.py"),
        readFileSync(new URL("./opencode-shell-client.py", import.meta.url)), { mode: 0o400, flag: "wx" });
      const { startOpenCodeShellBroker } = await import('./opencode-shell-broker.mjs');
      const shared = process[Symbol.for('codex-desktop.acp.shared-writer-scope.v1')]?.getStore();
      const tracking = typeof shared?.prepareJobTracking === 'function'
        ? await shared.prepareJobTracking(worktree.path) : {};
      shellBroker = await startOpenCodeShellBroker({ socketPath: join(runRoot, 'bridge/sh.sock'), workspace: worktree.path,
        gitPlaceholder: join(runRoot, 'workspace-git-placeholder', ...(directoryGitPlaceholder(worktree) ? ['.git'] : [])),
        assertTarget: () => assertOpenCodeWorktreeIdentity(worktree), ...tracking });
    }
    if (sessionHome !== null) {
      // The durable data tree outlives one run; refresh the per-launch key
      // rather than failing the exclusive create on the prior key file.
      withOpenCodeSessionDirectory(sessionHome, ['data', 'opencode'], directory => {
        rmSync(`${directory}/provider-api-key`, { force: true });
        writePrivateText(`${directory}/provider-api-key`, OPENCODE_PROXY_PLACEHOLDER);
      });
    } else {
      writePrivateText(join(runRoot, "data/opencode/provider-api-key"),
        OPENCODE_PROXY_PLACEHOLDER);
    }
    const configFile = join(runRoot, "config/opencode/opencode.json");
    const baseConfig = directCandidate
        ? (options.directCandidate != null
          ? directKeys.buildInstalledDirectKeyCandidateConfig(options.authProvider, options.model,
            options.directCandidate, options.listedModelIds ?? null)
          : directKeys.buildDirectKeyCandidateConfig(options.authProvider, options.model, options.listedModelIds ?? null))
        : experimentalOpenRouter
        ? buildOpenRouterExperimentalConfig(options.model, options.listedModelIds)
        : worktree && !worktree.wholeWorkingTree
        ? buildOpenCodeWorktreeConfig(options.model, worktree.allowedPaths)
        : buildOpenCodeConfig(options.model);
    const configured = worktree?.wholeWorkingTree ? buildWholeWorkingTreeConfig(baseConfig)
      : baseConfig;
    writePrivateJson(configFile, withOpenCodeProjectReads(configured, options.projectRoot,
      { allowAmbient: typeof options.projectMountProvider === "function" }));
    if (worktree) assertOpenCodeWorktreeIdentity(worktree);
    proxy = await startOpenCodeCredentialProxy({ socketPath: join(runRoot, "bridge/meta.sock"), connectAuthority,
      credential: oauthBearer ?? authEntry.key });
    writePrivateText(join(runRoot, "config/opencode/provider-proxy-ca.pem"), proxy.certificate);
    if (!options.onRuntimeIdentity) {
      writeReadonlyEmptyFile(join(runRoot, "bridge/runtime-identity-published"));
    }
    const configContent = readFileSync(configFile, "utf8");
    if (worktree?.currentCheckout) await options.currentCheckoutVerifier();
    if (obligation !== null) await obligation.advance('spawn-possible');
    spawnPossible = true;
    transport = await startTransport({ binary, runRoot, worktree, configContent, projectRoot: options.projectRoot, diagnostics: options.diagnostics ?? null, ownerMcp: options.ownerMcp ?? null, toolNetworkDisabled: options.toolNetworkDisabled, sessionHome, bwrap: options.bwrap ?? null, socat: options.socat ?? null, providerProxyCertificate: true, projectMountProvider: options.projectMountProvider ?? null });
    if (worktree?.wholeWorkingTree) {
      await transport.ready();
      const isolated = await attestNetworkIsolation(transport, binary, binarySha256);
      ownedPidNamespace = readlinkSync(`/proc/${isolated.payloadPid}/ns/pid`);
      if (ownedPidNamespace === readlinkSync("/proc/self/ns/pid")) throw new Error("Writer PID namespace is not isolated");
    }
    // Keep the exact transport handle in this launcher before awaiting /proc.
    // A delayed process-group bind must not reach identity publication or ACP.
    await transport.ready();
    if (worktree?.currentCheckout) await options.currentCheckoutVerifier();
    if (options.onRuntimeIdentity) {
      await publishOpenCodeRuntimeIdentity(
        options.onRuntimeIdentity,
        Object.freeze({
          binary,
          binarySha256,
          group: transport.identity,
          runRoot,
          version,
        }),
      );
      if (transport.closed) {
        throw new Error("OpenCode ACP transport closed before runtime identity publication completed");
      }
      assertOpenCodeRuntimeRootIdentity(runRootIdentity);
      writeReadonlyEmptyFile(join(runRoot, "bridge/runtime-identity-published"));
    }
    let cleaned = false;
    let cleanupResult = null;
    return Object.freeze({
      authentication: Object.freeze({
        provider: options.authProvider,
        kind: authKind(authEntry),
        selectedEntryOnly: true,
        sourcePrivate: true,
      }),
      binary,
      binarySha256,
      version,
      get transport() {
        return transport;
      },
      // The child's own usage home on the host. For ephemeral launches the
      // run root holds the data directory; for durable launches the retained
      // session home is the only place the host may look for the artifact.
      get usageHome() {
        return sessionHome ?? runRoot;
      },
      ...(sessionHome ? { sessionHome } : {}),
      get providerEgress() {
        return proxy.snapshot();
      },
      shellBroker,
      readFileOperationsEvidence() {
        return JSON.parse(readFileSync(join(runRoot, "state/fileops-events.json"), "utf8"));
      },
      async attestFileOperations() {
        if (!worktree?.wholeWorkingTree || cleaned) throw new Error("File operations are unavailable");
        const python = realpathSync("/usr/bin/python3");
        const expectedPython = await sha256File(python);
        let pythonMembers = 0, lastChecks = {};
        const result = await waitForOpenCodeFileOpsReady({
          readyFile: join(runRoot, "state/fileops-ready.json"),
          isClosed: () => cleaned || transport.closed,
          inspectReady: async (ready) => {
            const members = ownedPidNamespace ? processNamespaceMembers(ownedPidNamespace) : [];
            pythonMembers = members.filter(item => item.executable === python).length;
            const member = members.find(item => {
              if (item.executable !== python || !Number.isInteger(ready?.pid)) return false;
              try { return Number(readFileSync(`/proc/${item.pid}/status`, "utf8").match(/^NSpid:\s+(.+)$/m)?.[1].trim().split(/\s+/).at(-1)) === ready.pid; }
              catch { return false; }
            });
            lastChecks = { schema: ready?.schema === 1,
              tools: JSON.stringify(ready?.tools) === JSON.stringify(["move_file", "remove_file"]),
              member: !!member,
              network: !!member && member.networkNamespace !== netNamespace(process.pid),
              command: !!member && exactFileOpsCommand(readFileSync(`/proc/${member.pid}/cmdline`, "utf8")),
              executable: !!member && await sha256File(`/proc/${member.pid}/exe`) === expectedPython,
              script: !!member && readFileSync(`/proc/${member.pid}/root/bridge/fileops.py`).equals(readFileSync(new URL("./opencode-fileops.py", import.meta.url))),
              mount: !!member && mountInfoEntries(member.pid).some(item => item.mountPoint === "/bridge" && item.options.includes("ro")) };
            if (Object.values(lastChecks).every(value => value === true)) {
              return { discovered: true, pythonSha256: expectedPython,
                helperSha256: await sha256File(new URL("./opencode-fileops.py", import.meta.url)),
                tools: ready.tools, pidNamespaceBound: true, networkIsolated: true };
            }
            return null;
          },
        });
        if (result.evidence !== null) return result.evidence;
        if (!result.readyFound && ownedPidNamespace) {
          pythonMembers = processNamespaceMembers(ownedPidNamespace).filter(item => item.executable === python).length;
        }
        throw Object.assign(new Error("Pinned OpenCode did not discover the confined file-operation tools"),
          { code: result.readyFound ? "HELPER_IDENTITY_UNPROVEN" : pythonMembers ? "HELPER_DISCOVERY_UNPROVEN" : "HELPER_NOT_STARTED",
            diagnostic: { readyFound: result.readyFound, pythonMembers, checks: lastChecks } });
      },
      async attestContainment() {
        if (cleaned) throw new Error("OpenCode run root was already cleaned");
        if (worktree?.currentCheckout) await options.currentCheckoutIdentityCheck();
        const network = await attestNetworkIsolation(transport, binary, binarySha256);
        const networkNamespace = network.evidence;
        if (!worktree) {
          assertSyntheticReadonlyGitWorkspace(join(runRoot, "workspace"));
        }
        let workspaceMount = null;
        if (worktree) {
          assertOpenCodeWorktreeIdentity(worktree);
          workspaceMount = attestWorktreeMount(network.payloadPid, worktree, runRoot);
          if (worktree.wholeWorkingTree && (!readFileSync(`/proc/${network.payloadPid}/root/bridge/dev-shell/bash`).equals(
              readFileSync(new URL("./opencode-development-shell.sh", import.meta.url))) ||
              !readFileSync(`/proc/${network.payloadPid}/root/bridge/dev-shell/client.py`).equals(
                readFileSync(new URL('./opencode-shell-client.py', import.meta.url))) ||
              !readFileSync(`/proc/${network.payloadPid}/environ`, 'utf8').split('\0').includes('SHELL=/bridge/dev-shell/bash')))
            throw new Error('OpenCode development shell identity changed');
          shellBroker?.assertCurrent();
        }
        const providerEgress = proxy.snapshot();
        if (providerEgress.connectAuthority !== connectAuthority) {
          throw new Error("OpenCode provider egress authority drifted");
        }
        return worktree
          ? Object.freeze({
            allowedPaths: worktree.allowedPaths,
            allowedPathMounts: "exact-readwrite",
            bootstrapNetwork: "disabled",
            directNetwork: "unavailable",
            gitMetadata: "hidden-run-owned-readonly-placeholder",
            mountPath: "/workspace",
            networkNamespace,
            parentCheckoutMounted: worktree.currentCheckout === true,
            permissions: "ordered-deny-all-then-allow",
            developmentShell: worktree.wholeWorkingTree ? 'approved-broker-workspace-no-credentials-no-network' : 'denied',
            providerEgress,
            repositoryMounted: true,
            siblingWorktreesMounted: false,
            workspace: worktree.currentCheckout ? "exact-current-checkout-writable" : worktree.wholeWorkingTree ? "exact-working-tree-writable" : "exact-worktree-readonly",
            workspaceMount,
            workspaceIdentity: Object.freeze({
              device: worktree.device,
              inode: worktree.inode,
              pathSha256: createHash("sha256").update(worktree.path).digest("hex"),
            }),
          })
          : Object.freeze({
            networkNamespace,
            directNetwork: "unavailable",
            providerEgress,
            repositoryMounted: options.projectRoot != null,
            workspace: options.projectRoot ? "project-readonly" : "synthetic-empty-repository-readonly",
            tools: options.projectRoot ? "project-read" : "denied",
            permissions: options.projectRoot ? "project-read" : "denied",
            bootstrapNetwork: "disabled",
          });
      },
      async restart() {
        if (worktree?.wholeWorkingTree) throw new Error("Writer restart requires host reconciliation and a fresh session");
        if (cleaned) throw new Error("OpenCode run root was already cleaned");
        if (!transport.closed) {
          const error = new Error("OpenCode ACP transport must be closed before restart");
          error.code = "ACTIVE_TRANSPORT";
          throw error;
        }
        try {
          assertOpenCodeRuntimeRootIdentity(runRootIdentity);
        } catch {
          const error = new Error("OpenCode run root identity changed before restart");
          error.code = "RUN_ROOT_IDENTITY_CHANGED";
          throw error;
        }
        const priorProcessCleanup = await transport.reap();
        const priorDiagnostics = transport.diagnostics;
        if (
          priorProcessCleanup.status !== "CONFIRMED_EMPTY"
          || priorProcessCleanup.remainingMembers !== 0
          || priorProcessCleanup.escalated
        ) {
          const error = new Error("OpenCode ACP process did not exit cleanly before restart");
          error.code = "RESTART_CLEANUP_UNPROVEN";
          error.processCleanup = priorProcessCleanup;
          error.diagnostics = priorDiagnostics;
          throw error;
        }
        const currentBinarySha256 = await sha256File(binary);
        if (currentBinarySha256 !== binarySha256) {
          const error = new Error("OpenCode binary changed before ACP restart");
          error.code = "BINARY_IDENTITY_CHANGED";
          error.processCleanup = priorProcessCleanup;
          error.diagnostics = priorDiagnostics;
          throw error;
        }
        if (worktree) assertOpenCodeWorktreeIdentity(worktree);
        // Once launch begins, the old reaped transport is no longer evidence
        // about a new process if transport construction throws.
        transport = null;
        transport = await startTransport({ binary, runRoot, worktree, configContent, projectRoot: options.projectRoot, diagnostics: options.diagnostics ?? null, ownerMcp: options.ownerMcp ?? null, toolNetworkDisabled: options.toolNetworkDisabled, sessionHome, providerProxyCertificate: true, projectMountProvider: options.projectMountProvider ?? null });
        await transport.ready();
        return Object.freeze({
          status: "RESTARTED",
          binarySha256: currentBinarySha256,
          priorProcessCleanup,
          priorDiagnostics,
        });
      },
      async cleanup({ allowEscalated = false } = {}) {
        if (cleaned) return cleanupResult;
        const { processCleanup, developmentShell, providerEgress } =
          await stopOpenCodeRuntime({ proxy, transport, shellBroker });
        const namespaceRemaining = ownedPidNamespace ? processNamespaceMembers(ownedPidNamespace).length : 0;
        const exactEmpty = namespaceRemaining === 0 && processCleanup.status === "CONFIRMED_EMPTY" && processCleanup.remainingMembers === 0 &&
          (!processCleanup.escalated || allowEscalated) && providerEgress.closed === true &&
          providerEgress.socketRemoved === true && providerEgress.remainingPeers === 0 && developmentShell.closed &&
          developmentShell.remainingMembers === 0 && developmentShell.remainingPeers === 0 && developmentShell.socketRemoved;
        let obligationConfirmed = obligation === null;
        if (exactEmpty && obligation !== null) {
          try { await obligation.advance('confirmed-empty'); obligationConfirmed = true; } catch {}
        }
        const credentialRemoved = sessionHome === null ||
          (exactEmpty && obligationConfirmed && removeOpenCodeSessionCredential(sessionHome));
        if (!exactEmpty || !obligationConfirmed || namespaceRemaining !== 0 || processCleanup.status !== "CONFIRMED_EMPTY" || processCleanup.remainingMembers !== 0 ||
            (processCleanup.escalated && !allowEscalated) || providerEgress.closed !== true ||
            providerEgress.socketRemoved !== true || providerEgress.remainingPeers !== 0 ||
            !developmentShell.closed || developmentShell.remainingMembers !== 0 || developmentShell.remainingPeers !== 0 || !developmentShell.socketRemoved ||
            !credentialRemoved) {
          return Object.freeze({ ...processCleanup, namespaceRemaining, providerEgress, developmentShell, credentialRemoved, runRootRemoved: false });
        }
        let runRootRemoved = false;
        try { lstatSync(runRoot); } catch (error) { if (error?.code === 'ENOENT') runRootRemoved = true; else throw error; }
        if (!runRootRemoved && !removeOpenCodeRuntimeRoot(runRootIdentity)) {
          throw new Error("OpenCode run root was not removed during cleanup");
        }
        if (obligation !== null) {
          await obligation.settle(); obligation = null;
        }
        cleaned = true;
        // Prune only the host-written credential copy from the durable home;
        // retain opencode.db + session/transcript subtree for resume.
        // opencode.db is the server DB — deleting it breaks resume and was
        // never proven to hold only credentials (see N5).
        const sessionHomeRetained = sessionHome !== null && !existsSync(runRoot) && existsSync(sessionHome);
        cleanupResult = Object.freeze({
          ...processCleanup,
          ...(ownedPidNamespace ? { namespaceRemaining } : {}),
          providerEgress,
          developmentShell,
          credentialRemoved,
          runRootRemoved: !existsSync(runRoot),
          sessionHomeRetained,
          ...(sessionHome ? { sessionHome } : {}),
        });
        return cleanupResult;
      },
    });
  } catch (error) {
    const failedStart = { transport, proxy, shellBroker, runRootIdentity,
      sessionHome: obligation === null ? null : sessionHome, obligation, spawnPossible, pidNamespace: ownedPidNamespace,
      requiresPidNamespace: !!transport && worktree?.wholeWorkingTree === true };
    failedStartupCleanup.retain(failedStart);
    error.startupCleanup = await failedStartupCleanup.cleanup(failedStart);
    throw error;
  }
}

// The entry point owns clone verification and permits OAuth access only. It
// cannot select an API-key route or accept a serialized budget capability.
export async function startOpenCodeSubscriptionHostWriter({ binary, credential, rootDir, providerId = 'xai',
  childId, target, worktree: record, modelId, effortId, targetMode = 'isolated-worktree', projectRoot = null,
  checkoutWriterProof = null, verifyCurrentCheckout = null, diagnostics = null, ownerMcp = null, toolNetworkDisabled = false, catalogFile = null,
  sessionHome = null, credentialCleanup = null, expectedVersion = null, expectedBinarySha256 = null, bwrap = null, socat = null } = {}) {
  const currentCheckout = targetMode === 'current-branch';
  const { resolveToolLayout } = await import('./tool-layout.mjs');
  const { featureDir } = resolveToolLayout(import.meta.url);
  if (!['xai', 'opencode'].includes(providerId) || typeof modelId !== 'string' || !modelId.startsWith(`${providerId}/`) || typeof effortId !== 'string' ||
      !['isolated-worktree', 'current-branch'].includes(targetMode) || !childId ||
      (currentCheckout ? target !== projectRoot || target !== checkoutWriterProof?.checkoutPath ||
        typeof verifyCurrentCheckout !== 'function' : record?.lifecycleState !== 'active' || target !== record.path || !isAbsolute(rootDir ?? '')))
    throw Error('OPENCODE_SUBSCRIPTION_WRITE_TARGET_INVALID');
  if (currentCheckout) {
    const { assertHostCurrentCheckoutVerifier } = await import(pathToFileURL(join(featureDir, 'host-child-task-service.mjs')).href);
    assertHostCurrentCheckoutVerifier({ verifyCurrentCheckout, childId, agentKind: 'opencode', modelId, effortId, target });
  }
  let verify;
  if (currentCheckout) {
    verify = async () => {
      if (JSON.stringify(await verifyCurrentCheckout()) !== JSON.stringify(checkoutWriterProof))
        throw Error('OPENCODE_CURRENT_CHECKOUT_AUTHORIZATION_CHANGED');
    };
  } else {
    const { verifyRecordedIsolatedWorktree } = await import(pathToFileURL(join(featureDir, 'host-isolated-worktree.mjs')).href);
    const cloneRoot = record.proofKind === 'native-core-project' ? join(record.sourcePath, 'tmp') : rootDir;
    verify = () => verifyRecordedIsolatedWorktree({ rootDir: cloneRoot, childId, creatorChildId: record.creatorChildId, sourcePath: record.sourcePath,
      sourceBranch: record.sourceBranch, baseHead: record.baseHead, branch: record.branch, worktreePath: target,
      expectedRootIdentity: record.rootIdentity ?? null, expectedGitIdentity: record.gitIdentity ?? null,
      expectedObjectsIdentity: record.objectsIdentity ?? null });
  }
  await verify();
  const worktree = currentCheckout
    ? await inspectOpenCodeCurrentCheckout({ target, projectRoot, checkoutWriterProof, verifyCurrentCheckout })
    : validateOpenCodeWorktree({ worktree: target, wholeWorkingTree: true, independentClone: true });
  const instance = await startOpenCodeAcp({ binary, credential, authProvider: providerId, model: modelId, catalogFile,
    oauthAccess: true, subscriptionWriter: SUBSCRIPTION_WRITE_HOST, worktree, diagnostics, ownerMcp, toolNetworkDisabled, sessionHome, credentialCleanup,
    ...(currentCheckout ? { currentCheckoutVerifier: verify,
      currentCheckoutIdentityCheck: () => assertOpenCodeCurrentCheckoutIdentity(featureDir, checkoutWriterProof) } : {}),
    expectedVersion, expectedBinarySha256, bwrap, socat });
  return { ...instance, get transport() { return instance.transport; },
    async assertWriteTarget() {
      if (currentCheckout) await assertOpenCodeCurrentCheckoutIdentity(featureDir, checkoutWriterProof);
      else await verify();
      assertOpenCodeWorktreeIdentity(worktree);
    } };
}

// Host-only construction. The service owns clone creation and the fixed root;
// every launch and prompt revalidates the independent clone and mount identity.
export async function startOpenCodeExactHostWriter({ binary, authFile, dbPath, catalogFile,
  rootDir, childId, target, worktree: record, modelId, effortId, targetMode = 'isolated-worktree',
  projectRoot = null, checkoutWriterProof = null, verifyCurrentCheckout = null, diagnostics = null,
  ownerMcp = null, toolNetworkDisabled = false, sessionHome = null, credentialCleanup = null, expectedVersion = null, expectedBinarySha256 = null,
  bwrap = null, socat = null, installedCandidate = null } = {}) {
  const currentCheckout = targetMode === 'current-branch';
  const { resolveToolLayout } = await import("./tool-layout.mjs");
  const { featureDir } = resolveToolLayout(import.meta.url);
  if (!['isolated-worktree', 'current-branch'].includes(targetMode) || currentCheckout &&
      (!childId || !isAbsolute(target ?? '') || target !== projectRoot ||
       target !== checkoutWriterProof?.checkoutPath || typeof verifyCurrentCheckout !== 'function'))
    throw Error('OPENCODE_CURRENT_CHECKOUT_AUTHORIZATION_UNAVAILABLE');
  if (currentCheckout) {
    const { assertHostCurrentCheckoutVerifier } = await import(pathToFileURL(join(featureDir, 'host-child-task-service.mjs')).href);
    assertHostCurrentCheckoutVerifier({ verifyCurrentCheckout, childId, agentKind: 'opencode', modelId, effortId, target });
  }
  if (!currentCheckout && (record?.lifecycleState !== "active" || target !== record.path))
    throw new Error("OpenCode writer requires its active recorded clone");
  let verify;
  if (currentCheckout) {
    verify = async () => {
      if (JSON.stringify(await verifyCurrentCheckout()) !== JSON.stringify(checkoutWriterProof))
        throw Error('OPENCODE_CURRENT_CHECKOUT_AUTHORIZATION_CHANGED');
    };
  } else {
    const { verifyRecordedIsolatedWorktree } = await import(pathToFileURL(join(featureDir, "host-isolated-worktree.mjs")).href);
    const cloneRoot = record.proofKind === 'native-core-project' ? join(record.sourcePath, 'tmp') : rootDir;
    verify = () => verifyRecordedIsolatedWorktree({ rootDir: cloneRoot, childId, creatorChildId: record.creatorChildId,
      sourcePath: record.sourcePath, sourceBranch: record.sourceBranch,
      baseHead: record.baseHead, branch: record.branch, worktreePath: target,
      expectedRootIdentity: record.rootIdentity ?? null, expectedGitIdentity: record.gitIdentity ?? null,
      expectedObjectsIdentity: record.objectsIdentity ?? null });
  }
  await verify();
  const worktree = currentCheckout
    ? await inspectOpenCodeCurrentCheckout({ target, projectRoot, checkoutWriterProof, verifyCurrentCheckout })
    : validateOpenCodeWorktree({ worktree: target, wholeWorkingTree: true, independentClone: true });
  const { readDirectKeyCredential, readInstalledDirectKeyCredential } =
    await import("./opencode-direct-key-candidates.mjs");
  const provider = modelId.split("/")[0];
  const credential = installedCandidate === null
    ? await readDirectKeyCredential(provider, { authFile, dbPath })
    : await readInstalledDirectKeyCredential(installedCandidate, { authFile, dbPath, env: process.env });
  const instance = await startOpenCodeAcp({ binary, credential,
    authProvider: provider, model: modelId, directKey: true,
    ...(installedCandidate === null ? {} : { directCandidate: installedCandidate }),
    catalogFile,
    worktree, writeProbe: DIRECT_WRITE_HOST, diagnostics, ownerMcp, toolNetworkDisabled, sessionHome, credentialCleanup,
    ...(currentCheckout ? { currentCheckoutVerifier: verify,
      currentCheckoutIdentityCheck: () => assertOpenCodeCurrentCheckoutIdentity(featureDir, checkoutWriterProof) } : {}),
    expectedVersion, expectedBinarySha256, bwrap, socat });
  return { ...instance, get transport() { return instance.transport; },
    async assertWriteTarget() {
      if (currentCheckout) await assertOpenCodeCurrentCheckoutIdentity(featureDir, checkoutWriterProof);
      else await verify();
      assertOpenCodeWorktreeIdentity(worktree);
    },
  };
}

export async function startOpenCodeDynamicExactHostWriter(options = {}) {
  const { requireInstalledDirectKeyCandidate } = await import("./opencode-direct-key-candidates.mjs");
  const candidate = requireInstalledDirectKeyCandidate(options.provider, options.modelId, {
    provider: options.provider,
    authority: options.authority,
    baseURL: options.baseURL,
    env: options.env,
    npm: options.npm,
    credentialSource: options.credentialSource,
    source: options.source,
  });
  return startOpenCodeExactHostWriter({ ...options, modelId: candidate.model,
    installedCandidate: candidate });
}

export async function startOpenCode2012DirectKey(options) {
  const { requireDirectKeyCandidate, readDirectKeyCredential } = await import("./opencode-direct-key-candidates.mjs");
  const candidate = requireDirectKeyCandidate(options?.provider, options?.model);
  const credential = await readDirectKeyCredential(options.provider, {
    authFile: options.authFile,
    dbPath: options.dbPath,
  });
  return startOpenCodeAcp({
    projectRoot: options?.projectRoot,
    projectMountProvider: options?.projectMountProvider ?? null,
    diagnostics: options?.diagnostics,
    ownerMcp: options?.ownerMcp,
    toolNetworkDisabled: options?.toolNetworkDisabled,
    sessionHome: options?.sessionHome,
    credentialCleanup: options?.credentialCleanup,
    binary: options.binary,
    credential,
    authProvider: options.provider,
    model: candidate.model,
    listedModelIds: options?.listedModelIds ?? null,
    directKey: true,
    catalogFile: options.catalogFile,
    expectedVersion: options?.expectedVersion,
    expectedBinarySha256: options?.expectedBinarySha256,
    bwrap: options?.bwrap ?? null, socat: options?.socat ?? null,
  });
}

export async function readOpenCodeDynamicProviderCredential(options = {}) {
  const { requireInstalledDirectKeyCandidate, readInstalledDirectKeyCredential } =
    await import("./opencode-direct-key-candidates.mjs");
  const candidate = requireInstalledDirectKeyCandidate(options.provider, options.model, {
    provider: options.provider,
    authority: options.authority,
    baseURL: options.baseURL,
    env: options.envNames,
    npm: options.npm,
    credentialSource: options.credentialSource,
    source: options.source,
  });
  return readInstalledDirectKeyCredential(candidate, {
    authFile: options.authFile, dbPath: options.dbPath, env: options.environment ?? process.env,
  });
}

export async function startOpenCode2012DynamicDirectKey(options) {
  const { requireInstalledDirectKeyCandidate, readInstalledDirectKeyCredential } =
    await import("./opencode-direct-key-candidates.mjs");
  const candidate = requireInstalledDirectKeyCandidate(options?.provider, options?.model, {
    provider: options?.provider,
    authority: options?.authority,
    baseURL: options?.baseURL,
    env: options?.env,
    npm: options?.npm,
    credentialSource: options?.credentialSource,
    source: options?.source,
  });
  const credential = await readInstalledDirectKeyCredential(candidate, {
    authFile: options?.authFile, dbPath: options?.dbPath, env: process.env,
  });
  return startOpenCodeAcp({
    projectRoot: options?.projectRoot,
    projectMountProvider: options?.projectMountProvider ?? null,
    diagnostics: options?.diagnostics,
    ownerMcp: options?.ownerMcp,
    toolNetworkDisabled: options?.toolNetworkDisabled,
    sessionHome: options?.sessionHome,
    credentialCleanup: options?.credentialCleanup,
    binary: options.binary,
    credential,
    authProvider: candidate.provider,
    model: candidate.model,
    listedModelIds: options?.listedModelIds ?? null,
    directKey: true,
    directCandidate: candidate,
    catalogFile: options.catalogFile,
    expectedVersion: options?.expectedVersion,
    expectedBinarySha256: options?.expectedBinarySha256,
    bwrap: options?.bwrap ?? null, socat: options?.socat ?? null,
  });
}

// Source-only xAI candidate. The owner refreshes OAuth in the original store
// before dispatch; the isolated agent receives only a fresh bearer access.
export async function startOpenCode2012XaiOauth(options) {
  return startOpenCodeAcp({
    projectRoot: options?.projectRoot,
    projectMountProvider: options?.projectMountProvider ?? null,
    diagnostics: options?.diagnostics,
    ownerMcp: options?.ownerMcp,
    toolNetworkDisabled: options?.toolNetworkDisabled,
    sessionHome: options?.sessionHome,
    credentialCleanup: options?.credentialCleanup,
    binary: options?.binary,
    credential: options?.credential,
    authProvider: "xai",
    model: options?.model,
    oauthAccess: true,
    expectedVersion: options?.expectedVersion,
    expectedBinarySha256: options?.expectedBinarySha256,
    bwrap: options?.bwrap ?? null, socat: options?.socat ?? null,
  });
}

// Catalog/config observation only. This route must not be wired to a child
// prompt until the exact provider/model tuple receives separate live proof.
export async function startOpenCode2012OpenRouterModelCandidateForDiscovery(options) {
  return startOpenCodeAcp({
    projectRoot: options?.projectRoot,
    projectMountProvider: options?.projectMountProvider ?? null,
    diagnostics: options?.diagnostics,
    ownerMcp: options?.ownerMcp,
    toolNetworkDisabled: options?.toolNetworkDisabled,
    sessionHome: options?.sessionHome,
    credentialCleanup: options?.credentialCleanup,
    binary: options?.binary,
    credential: options?.credential,
    authProvider: "openrouter",
    model: options?.model,
    experimentalOpenRouter: true,
    listedModelIds: options?.listedModelIds,
    expectedVersion: options?.expectedVersion,
    expectedBinarySha256: options?.expectedBinarySha256,
    bwrap: options?.bwrap ?? null, socat: options?.socat ?? null,
  });
}

// The standalone terminal and controller use the selected installed runtime.
// Provider/model choice is configuration, not a qualification record.
export async function startConfiguredOpenCodeAcp(options = {}) {
  const config = openCodeControllerRuntimeConfig({ model: options.model });
  const instance = await startOpenCodeAcp({
    authFile: options.authFile, binary: options.binary,
    authProvider: config.adapter.provider, model: config.adapter.model,
    expectedVersion: config.adapter.version, expectedBinarySha256: config.adapter.binarySha256,
  });
  return Object.freeze({
    config,
    get binary() { return instance.binary; },
    get binarySha256() { return instance.binarySha256; },
    get version() { return instance.version; },
    get transport() { return instance.transport; },
    get providerEgress() { return instance.providerEgress; },
    attestContainment: () => instance.attestContainment(),
    restart: () => instance.restart(),
    cleanup: options => instance.cleanup(options),
  });
}

export async function startConfiguredOpenCodeWorktreeAcp(options = {}) {
  if (options.onRuntimeIdentity != null && typeof options.onRuntimeIdentity !== "function") {
    throw new TypeError("onRuntimeIdentity must be a function");
  }
  const config = openCodeControllerRuntimeConfig({ model: options.model, binarySha256: options.expectedBinarySha256 ?? null });
  const runtimeRootIdentity = options.runtimeRoot == null ? null
    : validateOpenCodeRuntimeRoot(options.runtimeRoot, { worktree: options.worktree });
  const worktree = validateOpenCodeWorktree({ worktree: options.worktree,
    allowedPaths: options.allowedPaths, materializeMissing: true });
  const instance = await startOpenCodeAcp({
    authFile: options.authFile, binary: options.binary,
    authProvider: config.adapter.provider, model: config.adapter.model,
    expectedVersion: config.adapter.version, expectedBinarySha256: config.adapter.binarySha256,
    worktree, runtimeRootIdentity,
    onRuntimeIdentity: options.onRuntimeIdentity ? runtime => publishOpenCodeRuntimeIdentity(
      options.onRuntimeIdentity, buildOpenCodeWorktreeRuntimeIdentity({
        runtimeConfig: config, binary: runtime.binary, binarySha256: runtime.binarySha256,
        group: runtime.group, runRoot: runtime.runRoot, version: runtime.version, worktree,
      })) : null,
  });
  return Object.freeze({
    config, worktree,
    get binary() { return instance.binary; },
    get binarySha256() { return instance.binarySha256; },
    get version() { return instance.version; },
    get transport() { return instance.transport; },
    get providerEgress() { return instance.providerEgress; },
    attestContainment: () => instance.attestContainment(),
    restart: () => instance.restart(),
    cleanup: options => instance.cleanup(options),
  });
}
