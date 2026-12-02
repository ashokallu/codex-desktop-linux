// Native session history scope for the ACP host service.
//
// A confined ACP profile is shared across projects, so a native session's
// "/workspace" cwd cannot prove which project it belongs to. Native history
// is therefore only ever surfaced for sessions Desktop already recorded for
// the same provider, project, and checkout: the recorded child supplies the
// identity, the adapter supplies the native title/activity, and anything the
// adapter returns outside that recorded set is counted, never returned raw.

import { createHash } from "node:crypto";

const TARGET_MODES = new Set(["read-only", "isolated-worktree", "current-branch"]);
const BRANCH_HELD_REASON =
  "Desktop cannot yet attach a new Activity card to a native conversation fork.";

function boundedText(value, max = 512) {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

export function recordedCheckout(child) {
  if (!child || typeof child !== "object") return null;
  if (child.targetMode === "isolated-worktree") {
    const worktreePath = child.worktree?.path;
    return typeof worktreePath === "string" && worktreePath.startsWith("/") ? worktreePath : null;
  }
  if (child.targetMode === "current-branch") {
    // Durable records carry the verified checkout as an object; a record with
    // no checkout proof still names its project so the scope is counted held.
    const checkout = child.currentCheckout === undefined
      ? child.projectRoot : child.currentCheckout?.checkoutPath;
    return typeof checkout === "string" && checkout.startsWith("/") ? checkout : null;
  }
  if (child.targetMode === "read-only") {
    return typeof child.projectRoot === "string" && child.projectRoot.startsWith("/")
      ? child.projectRoot : null;
  }
  return null;
}

// Group recorded children by their exact provider/project/checkout scope.
// Children without a recorded native session, project, or checkout cannot
// prove a native-history scope and are excluded.
export function nativeSessionScopes(children, { agentKind } = {}) {
  const groups = new Map();
  if (!Array.isArray(children)) return groups;
  for (const child of children) {
    if (!child || child.agentKind !== agentKind || !TARGET_MODES.has(child.targetMode)) continue;
    const sessionId = boundedText(child.binding?.sessionId);
    const projectRoot = typeof child.projectRoot === "string" && child.projectRoot.startsWith("/")
      ? child.projectRoot : null;
    const checkout = recordedCheckout(child);
    const runtimeRevision = child.runtimeRevision;
    if (sessionId === null || projectRoot === null || checkout === null ||
        typeof runtimeRevision !== "string" || !/^[a-f0-9]{64}$/u.test(runtimeRevision)) continue;
    const trustedHost = child.accessMode === "trusted-full-host";
    const key = JSON.stringify([projectRoot, checkout, child.targetMode, trustedHost, runtimeRevision]);
    let group = groups.get(key);
    if (!group) {
      group = { projectRoot, checkout, targetMode: child.targetMode,
        trustedHost, runtimeRevision, recorded: new Map() };
      groups.set(key, group);
    }
    if (!group.recorded.has(sessionId)) group.recorded.set(sessionId, child);
  }
  return groups;
}

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

function branchState(adapter, group, child = null, home = null, verifiedSessionHomes = null) {
  const adapterProven = typeof adapter?.forkSession === "function" && group.targetMode === "read-only";
  // Branch is exposed only for the complete verified read-only route: a
  // proven fork plus a close path, a confined (non-trusted) scope, a
  // terminal source (the shared profile has one writer at a time), and,
  // when the caller supplied verified homes, this child's exact home.
  const homeVerified = verifiedSessionHomes instanceof Map
    ? typeof verifiedSessionHomes.get(child?.childId)?.sessionHome === "string"
    : home !== null && typeof home.sessionHome === "string";
  const available = adapterProven && typeof adapter?.cancel === "function" &&
    !group.trustedHost && child !== null && TERMINAL_STATUSES.has(child.status) && homeVerified;
  return Object.freeze({ available,
    adapterProven, reason: available ? null : BRANCH_HELD_REASON });
}

// Find native sessions through one adapter, scoped group by group and, inside
// each scope, home by home. Groups whose binding cannot be proven (trusted
// host, current-branch writer proof, inactive worktree, or an unverified
// recorded home) and homes or scopes whose query fails are reported as
// unavailable instead of failing or hiding the available results.
//
// Continuation is bounded and preserved across profiles: every returned
// cursor is an opaque composite naming each continuing home's own cursor,
// applied back to exactly that home on the next call, however many held or
// unavailable siblings the inventory has. Homes the composite does not name
// are not launched again. When continuation or inventory cannot be carried
// (too many scopes, a truncated result, or an unavailable home), the result
// is explicitly marked partial instead of silently complete.
const CONTINUATION_PREFIX = "acp-native:v1:";
const MAX_CONTINUATION_BYTES = 2048;

export function recordedSessionHome(child) {
  const homeChildId = child?.sessionHomeChildId ?? child?.resumedFromChildId ?? child?.childId;
  return {
    sessionHomeChildId: typeof homeChildId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(homeChildId) ? homeChildId : null,
    sessionHomeIdentity: typeof child?.binding?.sessionHomeIdentity === "string" &&
      /^[0-9]+:[0-9]+$/u.test(child.binding.sessionHomeIdentity)
      ? child.binding.sessionHomeIdentity : null,
  };
}

// The journal reserves a home with the starting row, including before a
// provider binding exists. A reconciliation row continues to reserve it.
export function nativeSessionHomeInUse(children, homeChildId, exceptChildId) {
  return children.some(child => child.childId !== exceptChildId &&
    ['starting', 'running', 'cancelling', 'reconciliation-required'].includes(child.status) &&
    recordedSessionHome(child).sessionHomeChildId === homeChildId);
}

function homeContinuationKey(group, home) {
  // Hashed so long checkout paths cannot exhaust the cursor bound.
  return createHash("sha256").update(JSON.stringify([group.projectRoot, group.checkout,
    group.targetMode, group.runtimeRevision, home.sessionHomeChildId, home.sessionHomeIdentity])).digest("base64url");
}

function decodeContinuation(cursor) {
  const cursors = new Map();
  if (typeof cursor !== "string" || !cursor.startsWith(CONTINUATION_PREFIX)) return cursors;
  try {
    const parsed = JSON.parse(Buffer.from(cursor.slice(CONTINUATION_PREFIX.length), "base64url").toString("utf8"));
    if (Array.isArray(parsed)) {
      for (const [key, value] of parsed.slice(0, 32)) {
        if (typeof key === "string" && typeof value === "string" && value) cursors.set(key, value);
      }
    }
  } catch { /* an undecodable continuation simply restarts each home */ }
  return cursors;
}

function encodeContinuation(cursors) {
  const encoded = CONTINUATION_PREFIX + Buffer.from(JSON.stringify([...cursors]), "utf8").toString("base64url");
  return encoded.length <= MAX_CONTINUATION_BYTES ? encoded : null;
}

export async function findNativeSessionsForAdapter({ adapter, children, agentKind, cursor = null,
  verifiedSessionHomes = null, resumeAdmission = null } = {}) {
  if (typeof adapter?.listNativeSessions !== "function") {
    return Object.freeze({ held: true, code: "native_list_unavailable", sessions: Object.freeze([]),
      nextCursor: null, partial: false, heldScopeCount: 0, unavailableHomeCount: 0, outOfScopeCount: 0 });
  }
  const groups = [...nativeSessionScopes(children, { agentKind }).values()];
  const sessions = [];
  let heldScopeCount = 0;
  let unavailableHomeCount = 0;
  let outOfScopeCount = 0;
  let queriedGroups = 0;
  const continuation = decodeContinuation(cursor);
  const continuing = typeof cursor === "string" && cursor.startsWith(CONTINUATION_PREFIX);
  const nextByHome = new Map();
  for (const group of groups.slice(0, 8)) {
    const worktreeActive = group.targetMode !== "isolated-worktree" ||
      groupsWorktreeActive(children, group);
    if (group.trustedHost || group.targetMode === "current-branch" || !worktreeActive) {
      heldScopeCount += 1;
      continue;
    }
    // Subdivide the scope by exact recorded home: resumed children share
    // their origin home, unrelated children never share a history launch.
    const homes = new Map();
    for (const child of group.recorded.values()) {
      const derived = recordedSessionHome(child);
      const verified = verifiedSessionHomes instanceof Map
        ? verifiedSessionHomes.get(child.childId) ?? null : null;
      const home = verifiedSessionHomes instanceof Map
        ? (verified ? {
            sessionHome: typeof verified.sessionHome === "string" ? verified.sessionHome : null,
            sessionHomeChildId: verified.sessionHomeChildId ?? derived.sessionHomeChildId,
            sessionHomeIdentity: verified.sessionHomeIdentity ?? derived.sessionHomeIdentity,
          } : { sessionHome: null, ...derived })
        : { sessionHome: null, ...derived };
      const key = JSON.stringify([home.sessionHome, home.sessionHomeChildId, home.sessionHomeIdentity]);
      if (!homes.has(key)) homes.set(key, { home, children: [] });
      homes.get(key).children.push(child);
    }
    let groupQueried = false;
    for (const { home, children: homeChildren } of homes.values()) {
      if (verifiedSessionHomes instanceof Map && home.sessionHome === null) {
        unavailableHomeCount += 1;
        continue;
      }
      const homeKey = homeContinuationKey(group, home);
      const homeCursor = continuation.get(homeKey) ?? null;
      // A continuation page covers only the homes that still have more.
      if (continuing && homeCursor === null) continue;
      let page;
      try {
        page = await adapter.listNativeSessions({
          projectRoot: group.projectRoot,
          targetMode: group.targetMode,
          target: group.targetMode === "read-only" ? "/workspace" : group.checkout,
          expectedRuntimeRevision: group.runtimeRevision,
          ...(group.targetMode === "isolated-worktree"
            ? { worktree: { path: group.checkout, lifecycleState: "active" } } : {}),
          recordedSessionIds: homeChildren.map((child) => child.binding.sessionId),
          recordedSessions: homeChildren.map((child) => ({
            sessionId: child.binding.sessionId,
            sessionHome: home.sessionHome,
            sessionHomeChildId: home.sessionHomeChildId,
            sessionHomeIdentity: home.sessionHomeIdentity,
          })),
          ...(home.sessionHome !== null ? { sessionHome: home.sessionHome,
            sessionHomeChildId: home.sessionHomeChildId,
            sessionHomeIdentity: home.sessionHomeIdentity } : {}),
          ...(homeCursor !== null ? { cursor: homeCursor } : {}),
        });
      } catch {
        // One unavailable scope or home (for example an active isolated
        // writer scope with no history writer authority) must not fail or
        // hide the sessions already found in other scopes.
        unavailableHomeCount += 1;
        // A failed later page keeps its cursor so it stays reachable.
        if (homeCursor !== null) nextByHome.set(homeKey, homeCursor);
        continue;
      }
      if (page?.runtimeRevision !== group.runtimeRevision) {
        unavailableHomeCount += 1;
        continue;
      }
      groupQueried = true;
      unavailableHomeCount += page?.unavailableHomeCount ?? 0;
      outOfScopeCount += page?.outOfScopeCount ?? 0;
      if (typeof page?.nextCursor === "string" && page.nextCursor) {
        nextByHome.set(homeKey, page.nextCursor);
      }
      const homeRecorded = new Map(homeChildren.map((child) => [child.binding.sessionId, child]));
      for (const entry of page?.sessions ?? []) {
        const child = homeRecorded.get(entry.sessionId);
        // Double-check the recorded identity; raw out-of-scope entries never
        // reach the caller even if an adapter returns one.
        if (!child || entry.checkout !== group.checkout) { outOfScopeCount += 1; continue; }
        sessions.push(Object.freeze({
          sessionId: entry.sessionId,
          childId: child.childId,
          agentKind,
          provider: agentKind,
          title: boundedText(entry.title, 512) ?? boundedText(child.label, 512),
          updatedAt: boundedText(entry.updatedAt, 64),
          projectRoot: group.projectRoot,
          checkout: group.checkout,
          targetMode: group.targetMode,
          modelId: boundedText(child.modelId, 256),
          effortId: boundedText(child.effortId, 256),
          status: boundedText(child.status, 128),
          // Resume is admitted only by the host's real fences (terminal
          // child, verified home/checkout, and a resume-capable adapter);
          // the caller supplies that admission per recorded child.
          canResume: resumeAdmission instanceof Map
            ? resumeAdmission.get(child.childId) === true : false,
          branch: branchState(adapter, group, child, home, verifiedSessionHomes),
        }));
      }
    }
    if (groupQueried) queriedGroups += 1;
  }
  let nextCursor = null;
  let continuationLost = false;
  if (nextByHome.size > 0) {
    nextCursor = encodeContinuation(nextByHome);
    if (nextCursor === null) continuationLost = true;
  }
  const partial = groups.length > 8 || sessions.length > 128 ||
    heldScopeCount > 0 || unavailableHomeCount > 0 || continuationLost ||
    nextByHome.size > 0;
  if (groups.length > 8) heldScopeCount += groups.length - 8;
  const unavailable = heldScopeCount + unavailableHomeCount;
  return Object.freeze({ held: queriedGroups === 0 && groups.length > 0,
    code: queriedGroups === 0 && groups.length > 0 ? "native_scope_held" : null,
    sessions: Object.freeze(sessions.slice(0, 128)), nextCursor, partial,
    heldScopeCount, unavailableHomeCount, unavailableScopeCount: unavailable, outOfScopeCount });
}

function groupsWorktreeActive(children, group) {
  if (!Array.isArray(children)) return false;
  for (const child of children) {
    if (child && recordedCheckout(child) === group.checkout &&
        child.worktree?.lifecycleState === "active") return true;
  }
  return false;
}
