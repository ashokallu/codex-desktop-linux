"use strict";

// Production host registration for the Desktop task list.
//
// Uses only the Desktop's existing host capabilities: the live
// AppServerConnection (`hostId`, `isLocalAppServerConnection`,
// `captureRequestLifetime`, `registerInternalNotificationHandler`,
// `readThread`) and the XDG state home. No mandatory configuration gate is
// introduced: the state root falls back to
// `$XDG_STATE_HOME/codex-desktop/live-task-list` or
// `~/.local/state/codex-desktop/live-task-list`. No mock policy is used.
//
// - `createDesktopProfileBinder({ profile })` returns a real `bindProfile`.
//   `profile` must be supplied by Main from its own Desktop profile/home
//   resolution (it partitions state; the store hashes it for filenames).
//   The lease is live only while the exact connection is live and no
//   `account/updated` / `account/login/completed` has been observed since
//   the call. A foreign, disposed, or account-changed connection throws.
//   This is origin proof only; it is not a managed-policy witness.
// - Managed policy: no task-list-specific restriction is enforced by any
//   existing Desktop surface today. Like the integrated-terminal route,
//   authority is feature enablement (installed only when enabled) plus
//   the authenticated origin. The owner route-pause policy governs ACP
//   routes, the plan-approval gate governs ACP council plans, and the
//   upstream `update_plan` config gate belongs to Codex core and is left
//   untouched (this list never intercepts or overrides it). The default
//   `authorizePolicy` stays null (no additional restriction); Main may
//   supply a real check of a future surface. The owner-initiated view
//   snapshot (`readSnapshot`) is usable on its identity boundary
//   (current local connection, root shape, account stability); it never
//   writes.
// - `installTaskListHost({ root?, ... })` creates the private state
//   directories, constructs the host with the above, installs
//   `globalThis.__codexLinuxLiveTaskListIngressV1`, and returns an
//   `uninstall()` plus `readSnapshot` for the view host route.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createTaskListHost, ensurePrivateDir } = require("./host.js");
const { createRootTaskScopeResolver } = require("./ingress.js");
const { createNativeMcpPeerAuthority } = require("./peer-auth.js");
const { adaptConnection } = require("./connection-shape.js");

// Policy status for the model tool route. Like the integrated-terminal
// route, authority is feature enablement (the ingress/dispatch is installed
// only when the feature is enabled) plus the authenticated origin (exact
// local connection, root task, profile, active turn, account stability).
// No task-list-specific managed restriction is enforced by an existing
// Desktop surface: the owner route-pause policy governs ACP routes, the
// plan-approval gate governs ACP council plans, and the upstream
// update_plan gate belongs to Codex core and is untouched. Connection and
// account lifetime are origin proof, not a managed-policy witness, and no
// witness is required. If a managed surface is added later, Main supplies
// a real `authorizePolicy` check, enforced additionally in the ingress.
const TASK_LIST_POLICY_STATUS = Object.freeze({
  held: false,
  reason: "origin_and_feature_authority",
  finding: "No task-list-specific managed restriction is enforced by an existing Desktop surface. Authority is feature enablement plus the authenticated origin (local connection, root task, profile, active turn). The upstream update_plan gate belongs to Codex core and is untouched.",
});

function check(callback) {
  const value = callback();
  if (value !== undefined && value !== true) {
    if (value && typeof value.then === "function") Promise.resolve(value).catch(() => {});
    throw Error("desktop host lease unavailable");
  }
}

function isLocalConnection(connection) {
  return !!connection && connection.hostId === "local" &&
    typeof connection.isLocalAppServerConnection === "function" &&
    connection.isLocalAppServerConnection() === true &&
    !connection.disposed && !!connection.connection;
}

function validOrigin(origin) {
  return origin && origin.hostId === "local" &&
    ["threadId", "turnId", "callId"].every(key => typeof origin[key] === "string" &&
      origin[key].length > 0 && origin[key].length <= 256 && !/[\x00-\x1f]/.test(origin[key]));
}

function firstNonEmpty(...values) {
  for (const value of values) if (typeof value === "string" && value.length > 0) return value;
  return null;
}

// Desktop state root for this feature, mirroring the ACP child-task root
// resolution (XDG_STATE_HOME/codex-desktop/acp-child-tasks). Never inside
// the app directory (which candidate promotion replaces wholesale).
function resolveTaskListStateRoot(env = process.env, homedir = os.homedir) {
  const stateHome = firstNonEmpty(env.XDG_STATE_HOME);
  if (stateHome !== null) return path.join(stateHome, "codex-desktop", "live-task-list");
  const home = firstNonEmpty(env.HOME, typeof homedir === "function" ? homedir() : null);
  if (home === null) return null;
  return path.join(home, ".local", "state", "codex-desktop", "live-task-list");
}


// Content-free performance summary. It records what the task list costs the
// host and what it costs the renderer: counts and durations only, never a
// task title, a thread id, a path or any other private content. The summary
// is one bounded file, so an active chat cannot grow it without limit.
const PERF_COUNTER_KEYS = Object.freeze([
  "refreshes", "fetches", "rowsFetched", "renders", "rowsRendered",
  "renderMs", "lastRenderMs", "skipped", "views", "controllers",
]);
const PERF_SUMMARY_FILE = "perf.json";
const PERF_WRITE_INTERVAL_MS = 2000;
let perfTempSequence = 0;

// Accepts only the known counters with finite non-negative numbers. An
// unexpected key or an unusable value rejects the whole payload, so the
// channel cannot smuggle content into the summary.
function sanitizePerf(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  for (const key of Object.keys(value)) {
    if (!PERF_COUNTER_KEYS.includes(key)) return null;
  }
  const out = {};
  for (const key of PERF_COUNTER_KEYS) {
    const count = value[key];
    if (count === undefined) { out[key] = 0; continue; }
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return null;
    out[key] = count;
  }
  return out;
}

function emptyPerf() {
  const out = {};
  for (const key of PERF_COUNTER_KEYS) out[key] = 0;
  return out;
}

// Publishes the summary through a private temporary file and one rename, so a
// reader never sees a half-written file and a symlink is replaced rather than
// followed. A failed write never fails a read.
function writePerfSummary(stateRoot, summary) {
  if (typeof stateRoot !== "string" || !path.isAbsolute(stateRoot)) return false;
  const target = path.join(stateRoot, PERF_SUMMARY_FILE);
  const temporary = `${target}.tmp-${process.pid}-${perfTempSequence++}`;
  let fd = null;
  try {
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, JSON.stringify(summary));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temporary, target);
    return true;
  } catch {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* the write already failed */ } }
    try { fs.unlinkSync(temporary); } catch { /* the temporary file may not exist */ }
    return false;
  }
}

// Tracks account epochs for one connection. Returns { assertCurrent,
// release } where assertCurrent is synchronous and throws once the
// connection dies, is replaced, or observes an account change. This is
// origin proof only; it does not establish managed policy.
function trackConnection(connection) {
  if (!isLocalConnection(connection)) throw Error("task-list profile unavailable");
  if (typeof connection.captureRequestLifetime !== "function" ||
      typeof connection.registerInternalNotificationHandler !== "function")
    throw Error("task-list profile unavailable");
  const transport = connection.connection;
  const lifetime = connection.captureRequestLifetime();
  if (typeof lifetime !== "function") throw Error("task-list profile unavailable");
  let accountChanged = false, released = false;
  const remove = connection.registerInternalNotificationHandler(event => {
    if (event?.method === "account/updated" || event?.method === "account/login/completed") accountChanged = true;
  });
  if (typeof remove !== "function") throw Error("task-list profile unavailable");
  let removed = false;
  const dispose = () => {
    if (removed) return;
    removed = true;
    try { remove(); } catch {}
  };
  const assertCurrent = () => {
    if (released) throw Error("task-list profile retired");
    check(() => lifetime());
    if (!isLocalConnection(connection) || connection.connection !== transport)
      throw Error("task-list profile retired");
    if (accountChanged) throw Error("task-list profile retired");
  };
  return {
    assertCurrent,
    release() { if (!released) { released = true; dispose(); } },
  };
}

function createDesktopProfileBinder({ profile } = {}) {
  if (typeof profile !== "string" || profile.length === 0 || profile.length > 512 ||
      /[\x00-\x1f]/.test(profile))
    throw Error("invalid task-list desktop profile");
  return async (origin, connection) => {
    if (!validOrigin(origin)) throw Error("task-list profile unavailable");
    const adapted = adaptConnection(connection);
    if (!adapted || !isLocalConnection(adapted))
      throw Error("task-list profile unavailable");
    if (typeof adapted.readThread !== "function") throw Error("task-list profile unavailable");
    const tracked = trackConnection(adapted);
    return Object.freeze({ profile, assertCurrent: tracked.assertCurrent, release: tracked.release });
  };
}

// Installs the host for the current Desktop main process. `getConnection`
// supplies the current local connection for the view route; the core hook
// supplies `this` (the connection) per tool call, so tool calls do not need
// it. `authorizePolicy` stays null (no additional restriction beyond
// feature enablement + origin) unless Main supplies a genuine
// managed-policy check of a future surface. `stateIdentity` may pass
// `{ identityFile, expectedParent }` for durable restart verification.
function installTaskListHost({ root, profile, getConnection, authorizePolicy = null, workerFactory, stateIdentity,
  memoryReader = null } = {}) {
  const bindProfile = createDesktopProfileBinder({ profile });
  const stateRoot = root ?? resolveTaskListStateRoot();
  if (stateRoot === null) throw Error("invalid task-list state directory");
  ensurePrivateDir(stateRoot);
  if (stateIdentity === undefined) {
    const expectedParent = path.join(path.dirname(stateRoot), `.${path.basename(stateRoot)}-identity`);
    stateIdentity = { expectedParent, identityFile: path.join(expectedParent, "identity.json") };
  }
  if (stateIdentity !== undefined) {
    if (!stateIdentity || typeof stateIdentity !== "object" || Array.isArray(stateIdentity) ||
        typeof stateIdentity.identityFile !== "string" ||
        typeof stateIdentity.expectedParent !== "string")
      throw Error("invalid task-list host dependencies");
    ensurePrivateDir(stateIdentity.expectedParent);
  }
  if (authorizePolicy !== null && typeof authorizePolicy !== "function")
    throw Error("invalid task-list host dependencies");
  const resolvedProfile = profile;
  const peerAuthority = createNativeMcpPeerAuthority();
  const host = createTaskListHost({
    root: stateRoot,
    bindProfile,
    authorizePolicy,
    authenticateMcp: peerAuthority.authenticate,
    memoryReader,
    ...(workerFactory ? { workerFactory } : {}),
    ...(stateIdentity ? { stateIdentity } : {}),
  });
  const previous = globalThis.__codexLinuxLiveTaskListIngressV1;
  const previousBind = globalThis.__codexLinuxLiveTaskListBindPipeV1;
  globalThis.__codexLinuxLiveTaskListIngressV1 = host.ingress;
  globalThis.__codexLinuxLiveTaskListBindPipeV1 = peerAuthority.bind;
  let active = true;
  let perfReads = 0;
  let perfTotalReadMs = 0;
  let perfMaxReadMs = 0;
  let perfLastWriteAt = 0;
  // The summary is throttled so a chat that refreshes the list many times a
  // second still writes one small file rather than one file per refresh.
  function recordReadPerf(elapsedMs, rendererPerf) {
    perfReads += 1;
    perfTotalReadMs += elapsedMs;
    if (elapsedMs > perfMaxReadMs) perfMaxReadMs = elapsedMs;
    const now = Date.now();
    if (now - perfLastWriteAt < PERF_WRITE_INTERVAL_MS) return;
    perfLastWriteAt = now;
    writePerfSummary(stateRoot, {
      at: new Date(now).toISOString(),
      host: {
        reads: perfReads,
        lastReadMs: elapsedMs,
        maxReadMs: perfMaxReadMs,
        totalReadMs: perfTotalReadMs,
      },
      // A renderer that reported nothing and a renderer that reported zeroes
      // are different facts, so the summary says which one it saw.
      rendererReported: rendererPerf !== null,
      renderer: rendererPerf ?? emptyPerf(),
    });
  }
  async function readSnapshot({ threadId, offset = 0, limit = 50, connection: explicitConnection, perf = null } = {}) {
    if (!active) throw Object.assign(Error("unverified task-list root"), { code: "unsupported_origin" });
    if (typeof threadId !== "string" || threadId.length === 0 || threadId.length > 256 ||
        /[\x00-\x1f]/.test(threadId))
      throw Object.assign(Error("unverified task-list root"), { code: "unsupported_origin" });
    const connection = adaptConnection(explicitConnection ?? (typeof getConnection === "function" ? getConnection() : null));
    if (!isLocalConnection(connection)) throw Object.assign(Error("unverified task-list root"), { code: "unsupported_origin" });
    const tracked = trackConnection(connection);
    const startedAt = Date.now();
    try {
      const assertCurrent = () => { tracked.assertCurrent(); host.assertStateCurrent(); };
      const resolve = createRootTaskScopeResolver({
        profile: resolvedProfile,
        readThread: (id, options) => connection.readThread(id, options),
      });
      const origin = Object.freeze({ hostId: "local", threadId, turnId: "view", callId: "view" });
      const scope = await resolve(origin, assertCurrent);
      assertCurrent();
      const result = await host.coordinator.start({ kind: "read", scope,
        input: { offset, limit }, assertCurrent }).result;
      if (!result.ok) throw Object.assign(Error(result.code ?? "request_unavailable"), { code: result.code ?? "request_unavailable" });
      assertCurrent();
      recordReadPerf(Date.now() - startedAt, sanitizePerf(perf));
      return result.value;
    } finally { tracked.release(); }
  }
  // Shared scope resolution for the two owner routes below. Both require the
  // same narrow root shape and the same live connection; both resolve scope
  // from the per-request connection, never from a stored thread ID.
  // Authority here is the existing owner ingress, the same boundary `readSnapshot`
  // uses: a live local connection obtained from the requesting window's
  // registry at request time (via the main bridge's `owner` fetch route),
  // plus proof that `threadId` is the view's explicitly selected root chat on
  // that connection (`readThread` shape: parentThreadId null, sessionId ===
  // id, source vscode). The authenticated owner may target any authorized
  // root on that connection (cross-task CRUD); matching the requested root to
  // the active WebContents route is not required. The actor is never taken
  // from the renderer: reads stamp no actor and mutations hardcode `owner`.
  async function resolveViewScope(threadId, explicitConnection) {
    if (!active) throw Object.assign(Error("unverified task-list root"), { code: "unsupported_origin" });
    if (typeof threadId !== "string" || threadId.length === 0 || threadId.length > 256 ||
        /[\x00-\x1f]/.test(threadId))
      throw Object.assign(Error("unverified task-list root"), { code: "unsupported_origin" });
    const connection = adaptConnection(explicitConnection ?? (typeof getConnection === "function" ? getConnection() : null));
    if (!isLocalConnection(connection)) throw Object.assign(Error("unverified task-list root"), { code: "unsupported_origin" });
    const tracked = trackConnection(connection);
    const assertCurrent = () => { tracked.assertCurrent(); host.assertStateCurrent(); };
    try {
      const resolve = createRootTaskScopeResolver({
        profile: resolvedProfile,
        readThread: (id, options) => connection.readThread(id, options),
      });
      const origin = Object.freeze({ hostId: "local", threadId, turnId: "view", callId: "view" });
      const scope = await resolve(origin, assertCurrent);
      assertCurrent();
      return { scope, assertCurrent, release: tracked.release };
    } catch (error) { tracked.release(); throw error; }
  }
  // Owner-route read of the explicitly selected root chat. Read-only like
  // readSnapshot: it resolves the caller's exact root chat and never writes.
  // Attribution on every row is the host-stamped `source` (owner or main).
  async function readRemindersSnapshot({ threadId, offset = 0, limit = 64, connection: explicitConnection } = {}) {
    const { scope, assertCurrent, release } = await resolveViewScope(threadId, explicitConnection);
    try {
      const result = await host.remindersCoordinator.start({ kind: "read", scope,
        input: { offset, limit, includeArchived: true }, assertCurrent, actor: null }).result;
      if (!result.ok) throw Object.assign(Error(result.code ?? "request_unavailable"), { code: result.code ?? "request_unavailable" });
      assertCurrent();
      return result.value;
    } finally { release(); }
  }
  // Owner-route mutation. The caller is the authenticated owner operating on
  // the view's explicitly selected root: every row this mutation creates or
  // edits is stamped source "owner" by the host, regardless of any source
  // claimed in the input (which carries none). Revision-bound per chat.
  async function mutateReminders({ threadId, input, connection: explicitConnection } = {}) {
    const { scope, assertCurrent, release } = await resolveViewScope(threadId, explicitConnection);
    try {
      const result = await host.remindersCoordinator.start({ kind: "update", scope,
        input, assertCurrent, actor: "owner" }).result;
      if (!result.ok) {
        const code = result.code ?? "request_unavailable";
        throw Object.assign(Error(code), { code, delivery: result.delivery ?? "not_applied" });
      }
      assertCurrent();
      return result.value;
    } finally { release(); }
  }
  return Object.freeze({
    ingress: host.ingress,
    coordinator: host.coordinator,
    remindersCoordinator: host.remindersCoordinator,
    stateRoot,
    profile: resolvedProfile,
    policyStatus: TASK_LIST_POLICY_STATUS,
    readSnapshot,
    readRemindersSnapshot,
    mutateReminders,
    uninstall() {
      active = false;
      peerAuthority.dispose();
      if (globalThis.__codexLinuxLiveTaskListIngressV1 === host.ingress)
        globalThis.__codexLinuxLiveTaskListIngressV1 = previous;
      if (globalThis.__codexLinuxLiveTaskListBindPipeV1 === peerAuthority.bind)
        globalThis.__codexLinuxLiveTaskListBindPipeV1 = previousBind;
    },
  });
}

module.exports = {
  TASK_LIST_POLICY_STATUS,
  resolveTaskListStateRoot,
  createDesktopProfileBinder,
  installTaskListHost,
};
