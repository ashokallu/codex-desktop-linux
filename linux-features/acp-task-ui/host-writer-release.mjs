// Positive writer release: the five dimensions a writer must prove before its
// target stops being owned.
//
// This module inspects evidence a qualified route's host-owned controller
// produces, and refuses to manufacture a release from a missing observation.
// Its version-one output alone is not a durable host release transition; the
// versioned reader keeps it held until that transition has its own proof.
//
// The dimensions follow the canonical plan (§4.1). A writer is released only if
// every one is positively established:
//
//   provider   - the exact session/job/connection and host controller generation
//                are terminated or durably unable to dispatch, as authenticated
//                host evidence rather than provider prose.
//   writers    - a closed, drained execution scope contains every provider
//                descendant and brokered tool writer, including detached or
//                escaped-group attempts, and no owned writer remains.
//   output     - every accepted chunk and terminal event is durably flushed and
//                partial output is preserved and classified.
//   effects    - a stable inventory with a disposition for every in-flight
//                action; an unresolved consequential effect holds.
//   ownership  - the source epoch still owns the target, with no newer contact,
//                continuation, transfer or contradictory observation.
//
// Two failures are never sufficient on their own: a PID that disappeared and a
// model that says it is finished. Both are treated as absent evidence, not as
// proof of closure.

import { createHash } from "node:crypto";

export const RELEASE_SCHEMA = 1;
export const RELEASE_DIMENSIONS = Object.freeze(["provider", "writers", "output", "effects", "ownership"]);
const BINDING_VERSION = 2;
// Bound both the number of observations and the work needed to encode them.
// Larger or excessively nested evidence is unproven, not a release.
const MAX_BINDING_ITEMS = 4096;
const MAX_BINDING_STRING = 8192;
const MAX_BINDING_NODES = 262144;
const MAX_BINDING_DEPTH = 32;

// Every hold names one of these, so a caller can classify without parsing prose.
export const RELEASE_HOLDS = Object.freeze([
  "malformed-evidence",
  "provider-live",
  "provider-prose-only",
  "controller-generation-stale",
  "boot-stale",
  "scope-open",
  "scope-not-drained",
  "writer-job-running",
  "writer-unconfined",
  "writer-identity-reused",
  "writer-boot-stale",
  "leader-exited-with-descendants",
  "escaped-writer-unaccounted",
  "confinement-unproven",
  "writer-identity-unproven",
  "leader-exit-unproven",
  "scope-continuity-unproven",
  "leader-live",
  "writers-remain",
  "writer-observation-incomplete",
  "maps-rebuilt-after-restart",
  "output-pending",
  "output-unclassified",
  "partial-not-preserved",
  "effect-unresolved",
  "inventory-unstable",
  "ownership-moved",
  "contradiction",
  "unknown-record",
]);

// Bounded next actions. None of them replays a prompt or an external action.
export const RELEASE_ACTIONS = Object.freeze([
  "none", "retain-and-inspect", "await-output-drain", "owner-reconcile-effect",
  "reconcile-ownership", "requalify-route",
]);

const HASH = /^[a-f0-9]{64}$/u;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/u;
const JOB_STATES = new Set(["running", "settled", "failed", "cancelled"]);
const DISPOSITIONS = new Set(["completed-recoverable", "proved-not-performed", "unresolved"]);
const ESCAPE_KINDS = new Set(["setsid", "detached", "omitted-from-map"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isPlainObject = (value) => {
  if (!isObject(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
};
const isText = (value) => typeof value === "string" && ID.test(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isHash = (value) => typeof value === "string" && HASH.test(value);
const isScalar = (value) => value == null || typeof value === "string" ||
  typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));

function hasOnlyScalarValues(value) {
  try {
    return Object.keys(value).every((key) => isScalar(value[key]));
  } catch {
    return false;
  }
}

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
}

function canonicalNumber(value) {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  if (Object.is(value, -0)) return 0;
  return value;
}

// A type-tagged encoding keeps malformed values distinct from valid ones and
// avoids JSON's undefined/NaN/Infinity coercions. Decision evidence is bounded
// by the named fields below; unknown object fields are not part of the binding.
function canonicalValue(value, seen = new Set(), budget = { nodes: 0 }, depth = 0) {
  if (++budget.nodes > MAX_BINDING_NODES || depth > MAX_BINDING_DEPTH) throw Error("release binding limit");
  const encode = (entry) => canonicalValue(entry, seen, budget, depth + 1);
  if (value === null) return ["null"];
  switch (typeof value) {
    case "string":
      if (value.length > MAX_BINDING_STRING) throw Error("release binding string limit");
      return ["string", value];
    case "boolean": return ["boolean", value];
    case "number": return ["number", canonicalNumber(value)];
    case "undefined": return ["undefined"];
    case "bigint": return ["bigint", value.toString()];
    case "symbol": return ["symbol", String(value.description ?? "")];
    case "function": return ["function", value.name || ""];
    default: break;
  }
  if (seen.has(value)) return ["cycle"];
  seen.add(value);
  let encoded;
  if (Array.isArray(value)) {
    if (value.length > MAX_BINDING_ITEMS) throw Error("release binding list limit");
    encoded = ["array", Array.from(value, encode)];
  } else if (value instanceof Map) {
    if (value.size > MAX_BINDING_ITEMS) throw Error("release binding map limit");
    encoded = ["map", [...value.entries()].map(([key, entry]) => [encode(key), encode(entry)])];
  } else if (value instanceof Set) {
    if (value.size > MAX_BINDING_ITEMS) throw Error("release binding set limit");
    encoded = ["set", [...value].map(encode)];
  } else if (value instanceof Date) {
    encoded = ["date", Number.isNaN(value.getTime()) ? "invalid" : value.toISOString()];
  } else if (value instanceof RegExp) {
    encoded = ["regexp", value.source, value.flags];
  } else {
    const prototype = Object.getPrototypeOf(value);
    const keys = Object.keys(value);
    if (keys.length > MAX_BINDING_ITEMS || keys.some((key) => key.length > MAX_BINDING_STRING)) {
      throw Error("release binding object limit");
    }
    const fields = keys.sort().map((key) => [key, encode(value[key])]);
    encoded = prototype === Object.prototype || prototype === null
      ? ["object", fields]
      : ["object", Object.prototype.toString.call(value), fields];
  }
  seen.delete(value);
  return encoded;
}

function projectFields(value, fields) {
  if (!isObject(value)) return value;
  const projected = {};
  for (const field of fields) projected[field] = value[field];
  return projected;
}

function projectList(value, project) {
  if (!Array.isArray(value)) return value;
  if (value.length > MAX_BINDING_ITEMS) throw Error("release binding list limit");
  const budget = { nodes: 0 };
  const keyed = Array.from(value, (entry) => {
    const row = project(entry);
    return { row, key: stable(canonicalValue(row, new Set(), budget)) };
  });
  keyed.sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
  // Order does not define identity, but multiplicity is part of the observed
  // evidence and must not be collapsed into a different observation.
  return keyed.map((entry) => entry.row);
}

const IDENTITY_FIELDS = Object.freeze(["pid", "pgid", "sid", "startTicks", "bootId", "confined", "identityMatches"]);

function projectProvider(value) {
  return projectFields(value, ["sessionId", "jobId", "connectionId", "terminated",
    "durablyUnableToDispatch", "reconnectable", "evidence", "observedBootId",
    "observedControllerGeneration"]);
}

function projectWriters(value) {
  if (!isObject(value)) return value;
  return {
    ...projectFields(value, ["scopeId", "scopeClosed", "drained", "drainedByScan",
      "unreadable", "restartObserved", "scopeContinuityProven", "confinement",
      "leaderExited", "leaderPid", "leaderStartTicks", "observedLeaderStartTicks",
      "namespaceInitPresent", "namespaceDevice", "namespaceInode"]),
    leaderExit: projectFields(value.leaderExit, ["observed", "pid", "startTicks", "bootId"]),
    registeredJobs: projectList(value.registeredJobs, (job) => projectFields(job,
      ["id", "state", "confinement", "namespaceInitObserved", "namespaceClosed",
        "namespaceInitPid", "namespaceInitStartTicks", "notSpawned"])),
    members: projectList(value.members, (member) => projectFields(member, IDENTITY_FIELDS)),
    escaped: projectList(value.escaped, (attempt) => {
      if (!isObject(attempt)) return attempt;
      return {
        id: attempt.id,
        kind: attempt.kind,
        accounted: attempt.accounted,
        evidence: attempt.evidence,
        identity: projectFields(attempt.identity, IDENTITY_FIELDS),
      };
    }),
  };
}

function projectOutput(value) {
  return projectFields(value, ["pendingWrites", "acceptedThrough", "flushedThrough",
    "classified", "partial", "partialPreserved"]);
}

function projectEffects(value) {
  if (!isObject(value)) return value;
  return {
    ...projectFields(value, ["inventoryDigest", "inventoryStable"]),
    actions: projectList(value.actions, (action) => projectFields(action, ["id", "disposition", "consequential"])),
  };
}

function projectOwnership(value) {
  if (!isObject(value)) return value;
  return {
    ...projectFields(value, ["currentOwnerEpoch", "newerContact", "continuation", "transfer"]),
    contradictions: projectList(value.contradictions, (entry) => entry),
  };
}

function releaseBinding(evidence, base, dimensions, decision) {
  return {
    bindingVersion: BINDING_VERSION,
    releaseSchema: RELEASE_SCHEMA,
    identity: {
      childId: base.childId,
      creatorChildId: base.creatorChildId,
      bootId: base.bootId,
      controllerGeneration: base.controllerGeneration,
      targetId: base.targetId,
      ownerEpoch: base.ownerEpoch,
    },
    retainedStateDigest: evidence.retainedStateDigest,
    sourceHistoryHead: evidence.sourceHistoryHead,
    provider: projectProvider(evidence.provider),
    writers: projectWriters(evidence.writers),
    output: projectOutput(evidence.output),
    effects: projectEffects(evidence.effects),
    ownership: projectOwnership(evidence.ownership),
    decision: {
      ok: decision.ok,
      verdict: decision.verdict,
      holds: projectList(decision.holds, (entry) => entry),
      contradictions: projectList(decision.contradictions, (entry) => entry),
      missing: projectList(decision.missing, (entry) => entry),
      nextAction: decision.nextAction,
      dimensions: dimensions.map((entry) => ({
        name: entry.name,
        ok: entry.ok,
        state: entry.state,
        holds: projectList(entry.holds, (value) => value),
      })),
    },
  };
}

export function sha256(value) {
  return createHash("sha256").update(Buffer.isBuffer(value) ? value : Buffer.from(String(value))).digest("hex");
}

function dimension(name) {
  return { name, ok: false, state: "unproven", holds: [], detail: {} };
}

function hold(result, code, detail) {
  result.ok = false;
  result.holds.push(detail == null ? code : `${code}:${detail}`);
  return result;
}

// 1. Provider and controller. The generation and boot must be the current ones:
// a terminated session observed under an older controller generation says
// nothing about the controller that could dispatch now.
function inspectProvider(evidence, base) {
  const result = dimension("provider");
  const provider = evidence.provider;
  if (!isObject(provider)) return hold(result, "malformed-evidence", "provider");
  if (!isText(provider.sessionId) || !isText(provider.jobId) || !isText(provider.connectionId)) {
    return hold(result, "malformed-evidence", "provider-identity");
  }
  if (![provider.terminated, provider.durablyUnableToDispatch, provider.reconnectable]
    .every((value) => typeof value === "boolean")) {
    return hold(result, "malformed-evidence", "provider-state");
  }
  result.detail = { sessionId: provider.sessionId, jobId: provider.jobId,
    connectionId: provider.connectionId, terminated: provider.terminated === true,
    durablyUnableToDispatch: provider.durablyUnableToDispatch === true };
  if (provider.observedBootId !== base.bootId) hold(result, "boot-stale", "provider");
  if (provider.observedControllerGeneration !== base.controllerGeneration) {
    hold(result, "controller-generation-stale", "provider");
  }
  // Provider prose is not host evidence. A model saying it stopped proves nothing.
  if (provider.evidence !== "authenticated-host") hold(result, "provider-prose-only", String(provider.evidence));
  if (provider.reconnectable === true) hold(result, "provider-live", "reconnectable");
  if (provider.terminated !== true && provider.durablyUnableToDispatch !== true) {
    hold(result, "provider-live", "no-termination-proof");
  }
  result.ok = result.holds.length === 0;
  result.state = result.ok ? "released" : "held";
  return result;
}

// 2. Every tool writer. A closed and drained scope is required, and every member
// must be confined under this boot with an identity that still matches. A leader
// that exited while members remain is the classic "PID disappeared" trap.
function inspectWriters(evidence, base) {
  const result = dimension("writers");
  const writers = evidence.writers;
  if (!isObject(writers)) return hold(result, "malformed-evidence", "writers");
  if (!isText(writers.scopeId)) return hold(result, "malformed-evidence", "writers-scope");
  // A missing array is not an empty array. Absence of an observation is not
  // proof that nothing was there, so every list must be present and well formed
  // before its emptiness can count.
  for (const field of ["members", "registeredJobs", "escaped"]) {
    if (!Array.isArray(writers[field])) return hold(result, "malformed-evidence", `writers-${field}`);
  }
  if (!isCount(writers.unreadable)) {
    return hold(result, "malformed-evidence", "writers-unreadable");
  }
  if (typeof writers.restartObserved !== "boolean") {
    return hold(result, "malformed-evidence", "writers-restart");
  }
  const members = writers.members;
  const jobs = writers.registeredJobs;
  const escaped = writers.escaped;
  result.detail = { scopeId: writers.scopeId, members: members.length, registeredJobs: jobs.length,
    escaped: escaped.length, leaderExited: writers.leaderExited === true,
    confinement: writers.confinement ?? null };

  if (writers.scopeClosed !== true) hold(result, "scope-open", "registration");
  if (writers.drained !== true) hold(result, "scope-not-drained", "drain");
  // `drained` is the host's claim; the scan is the observation. A scope that
  // says drained while the scan still sees a writer is held on the scan.
  if (writers.drainedByScan !== true) hold(result, "scope-not-drained", "scan");
  // A process record that could not be read is an observation gap, not absence.
  if (writers.unreadable > 0) hold(result, "writer-observation-incomplete", String(writers.unreadable));
  for (const job of jobs) {
    if (!isObject(job) || !isText(job.id) || !JOB_STATES.has(job.state)) {
      hold(result, "malformed-evidence", "writer-job");
      continue;
    }
    if (job.state === "running") hold(result, "writer-job-running", job.id);
    const notSpawned = job.state === "failed" && job.notSpawned === true;
    if (writers.confinement === "pid-namespace" && !notSpawned &&
        (job.confinement !== "pid-namespace" || job.namespaceInitObserved !== true ||
          job.namespaceClosed !== true ||
          !Number.isSafeInteger(job.namespaceInitPid) || job.namespaceInitPid < 2 ||
          !isCount(job.namespaceInitStartTicks))) {
      hold(result, "writer-job-scope-unproven", job.id);
    }
  }
  // A live leader is a writer. The scan cannot see it as a member because the
  // member list is its descendants, so it is checked directly.
  if (writers.leaderExited !== true) hold(result, "leader-live", "leader");
  // Any surviving member is a live writer, whatever its confinement says. The
  // contract is "no owned writer remains", not "every survivor is confined".
  if (members.length > 0) hold(result, "writers-remain", String(members.length));
  for (const member of members) {
    if (!isObject(member) || !Number.isSafeInteger(member.pid) || member.pid < 1) {
      hold(result, "malformed-evidence", "writer-member");
      continue;
    }
    if (member.confined !== true) hold(result, "writer-unconfined", String(member.pid));
    // Fail closed: an absent identity comparison is not a match.
    if (member.identityMatches !== true) hold(result, "writer-identity-reused", String(member.pid));
    if (member.bootId !== base.bootId) hold(result, "writer-boot-stale", String(member.pid));
  }
  // A leader that exited is not a closed scope. Descendants outlive it.
  if (writers.leaderExited === true && members.length > 0) {
    hold(result, "leader-exited-with-descendants", String(members.length));
  }
  // Without a containment mechanism that survives setsid, a descendant that
  // left the session and group is invisible to a process-table scan. The host
  // must prove confinement that survives setsid before absence counts. A bare
  // subreaper is not such a proof; a future PID-namespace backend needs its own
  // versioned evidence and complete membership checks.
  if (!["cgroup", "pid-namespace"].includes(writers.confinement)) {
    hold(result, "confinement-unproven", String(writers.confinement ?? "none"));
  }
  if (writers.confinement === "pid-namespace") {
    if (writers.namespaceInitPresent !== false) hold(result, "namespace-init-live", "init");
    if (![writers.namespaceDevice, writers.namespaceInode]
      .every(value => typeof value === "string" && /^[0-9]+$/u.test(value))) {
      hold(result, "namespace-identity-unproven", "namespace");
    }
  }
  if (writers.scopeContinuityProven !== true) hold(result, "scope-continuity-unproven", "scope");
  const leaderKnown = Number.isSafeInteger(writers.leaderPid) && writers.leaderPid > 1 &&
    isCount(writers.leaderStartTicks);
  if (!leaderKnown) hold(result, "writer-identity-unproven", "leader");
  else if (writers.leaderExited === true) {
    const exit = writers.leaderExit;
    if (writers.observedLeaderStartTicks !== null || !isObject(exit) || exit.observed !== true ||
        exit.pid !== writers.leaderPid || exit.startTicks !== writers.leaderStartTicks || exit.bootId !== base.bootId) {
      hold(result, "leader-exit-unproven", "leader");
    }
  } else if (!isCount(writers.observedLeaderStartTicks)) {
    hold(result, "writer-identity-unproven", "leader-observation");
  } else if (writers.leaderStartTicks !== writers.observedLeaderStartTicks) {
    hold(result, "writer-identity-reused", "leader");
  }
  // An empty map after a restart cannot prove absence: the map was rebuilt, not
  // observed continuously.
  if (writers.restartObserved === true && writers.scopeContinuityProven !== true) {
    hold(result, "maps-rebuilt-after-restart", "continuity-unproven");
  }
  for (const attempt of escaped) {
    if (!isObject(attempt) || !isText(attempt.id) || !ESCAPE_KINDS.has(attempt.kind)) {
      hold(result, "malformed-evidence", "escaped-attempt");
      continue;
    }
    if (attempt.evidence != null && typeof attempt.evidence !== "string") {
      hold(result, "malformed-evidence", "escaped-evidence");
      continue;
    }
    if (attempt.identity != null &&
        (!isPlainObject(attempt.identity) || !hasOnlyScalarValues(attempt.identity))) {
      hold(result, "malformed-evidence", "escaped-identity");
      continue;
    }
    // A deliberate setsid/detached attempt that the scope cannot account for
    // makes the route unsupported for release, not merely this run.
    if (attempt.accounted !== true) hold(result, "escaped-writer-unaccounted", `${attempt.kind}:${attempt.id}`);
  }
  result.ok = result.holds.length === 0;
  result.state = result.ok ? "released" : "held";
  return result;
}

// 3. Output. Every accepted chunk and the terminal event must be durably flushed.
function inspectOutput(evidence) {
  const result = dimension("output");
  const output = evidence.output;
  if (!isObject(output)) return hold(result, "malformed-evidence", "output");
  if (!isCount(output.pendingWrites) || !isCount(output.acceptedThrough) || !isCount(output.flushedThrough)) {
    return hold(result, "malformed-evidence", "output-counters");
  }
  if (typeof output.partial !== "boolean") return hold(result, "malformed-evidence", "output-partial");
  if (typeof output.partialPreserved !== "boolean") {
    return hold(result, "malformed-evidence", "output-partial-preserved");
  }
  result.detail = { pendingWrites: output.pendingWrites, acceptedThrough: output.acceptedThrough,
    flushedThrough: output.flushedThrough, classified: output.classified === true,
    partial: output.partial === true, partialPreserved: output.partialPreserved === true };
  if (output.pendingWrites !== 0) hold(result, "output-pending", String(output.pendingWrites));
  if (output.flushedThrough !== output.acceptedThrough) {
    hold(result, "output-pending", `${output.flushedThrough}/${output.acceptedThrough}`);
  }
  if (output.classified !== true) hold(result, "output-unclassified", "terminal-event");
  if (output.partial === true && output.partialPreserved !== true) {
    hold(result, "partial-not-preserved", "partial-output");
  }
  result.ok = result.holds.length === 0;
  result.state = result.ok ? "released" : "held";
  return result;
}

// 4. Effects. A stable inventory plus a disposition for every in-flight action.
function inspectEffects(evidence) {
  const result = dimension("effects");
  const effects = evidence.effects;
  if (!isObject(effects)) return hold(result, "malformed-evidence", "effects");
  if (!isHash(effects.inventoryDigest)) return hold(result, "malformed-evidence", "inventory-digest");
  // A missing action list is an unknown effect inventory, not an empty one.
  if (!Array.isArray(effects.actions)) return hold(result, "malformed-evidence", "effect-actions");
  const actions = effects.actions;
  result.detail = { inventoryDigest: effects.inventoryDigest, actions: actions.length };
  if (effects.inventoryStable !== true) hold(result, "inventory-unstable", "inventory");
  for (const action of actions) {
    if (!isObject(action) || !isText(action.id) || !DISPOSITIONS.has(action.disposition)) {
      hold(result, "malformed-evidence", "effect-action");
      continue;
    }
    if (typeof action.consequential !== "boolean") {
      hold(result, "malformed-evidence", "effect-consequence");
      continue;
    }
    // An unresolved consequential effect holds. Filesystem inventory alone
    // cannot settle an external or unknown action.
    if (action.disposition === "unresolved" && action.consequential === true) {
      hold(result, "effect-unresolved", action.id);
    }
  }
  result.ok = result.holds.length === 0;
  result.state = result.ok ? "released" : "held";
  return result;
}

// 5. Ownership. The source epoch must still own the target.
function inspectOwnership(evidence, base) {
  const result = dimension("ownership");
  const ownership = evidence.ownership;
  if (!isObject(ownership)) return hold(result, "malformed-evidence", "ownership");
  result.detail = { currentOwnerEpoch: ownership.currentOwnerEpoch, targetOwnerEpoch: base.ownerEpoch };
  if (ownership.currentOwnerEpoch !== base.ownerEpoch) hold(result, "ownership-moved", "epoch");
  for (const moved of ["newerContact", "continuation", "transfer"]) {
    if (typeof ownership[moved] !== "boolean") hold(result, "malformed-evidence", `ownership-${moved}`);
    if (ownership[moved] === true) hold(result, "ownership-moved", moved);
  }
  if (!Array.isArray(ownership.contradictions)) return hold(result, "malformed-evidence", "ownership-contradictions");
  const contradictions = ownership.contradictions;
  for (const entry of contradictions) {
    // A contradiction is reported, never resolved by preferring one side.
    if (typeof entry !== "string" || !entry) {
      hold(result, "malformed-evidence", "ownership-contradiction");
      continue;
    }
    hold(result, "contradiction", entry);
  }
  result.ok = result.holds.length === 0;
  result.state = result.ok ? "released" : "held";
  return result;
}

function nextActionFor(dimensions) {
  const holds = dimensions.flatMap((entry) => entry.holds);
  if (holds.some((code) => code.startsWith("escaped-writer-unaccounted"))) return "requalify-route";
  if (holds.some((code) => code.startsWith("confinement-unproven"))) return "requalify-route";
  if (holds.some((code) => code.startsWith("writer-identity"))) return "requalify-route";
  if (holds.some((code) => code.startsWith("leader-exit-unproven") || code.startsWith("scope-continuity-unproven"))) return "requalify-route";
  if (holds.some((code) => code.startsWith("maps-rebuilt-after-restart"))) return "requalify-route";
  if (holds.some((code) => code.startsWith("output-"))) return "await-output-drain";
  if (holds.some((code) => code.startsWith("effect-"))) return "owner-reconcile-effect";
  if (holds.some((code) => code.startsWith("ownership-"))) return "reconcile-ownership";
  if (holds.length) return "retain-and-inspect";
  return "none";
}

// Read-only inspection. It never cancels, never writes and never replays.
export function inspectWriterRelease(evidence) {
  if (!isObject(evidence)) throw new TypeError("release evidence must be an object");
  const base = {
    childId: evidence.childId,
    creatorChildId: evidence.creatorChildId,
    bootId: evidence.bootId,
    controllerGeneration: evidence.controllerGeneration,
    ownerEpoch: evidence.target?.ownerEpoch,
    targetId: evidence.target?.targetId,
  };
  const identityProblems = [];
  if (!isText(base.childId)) identityProblems.push("childId");
  if (!isText(base.creatorChildId)) identityProblems.push("creatorChildId");
  if (!isText(base.bootId)) identityProblems.push("bootId");
  if (!isText(base.controllerGeneration)) identityProblems.push("controllerGeneration");
  if (!isText(base.targetId)) identityProblems.push("targetId");
  if (!Number.isSafeInteger(base.ownerEpoch) || base.ownerEpoch < 1) identityProblems.push("ownerEpoch");
  if (!isHash(evidence.retainedStateDigest)) identityProblems.push("retainedStateDigest");
  if (!isHash(evidence.sourceHistoryHead)) identityProblems.push("sourceHistoryHead");
  for (const [name, list] of [
    ["writer-members-limit", evidence.writers?.members],
    ["writer-jobs-limit", evidence.writers?.registeredJobs],
    ["writer-escapes-limit", evidence.writers?.escaped],
    ["effect-actions-limit", evidence.effects?.actions],
    ["ownership-contradictions-limit", evidence.ownership?.contradictions],
  ]) {
    if (Array.isArray(list) && list.length > MAX_BINDING_ITEMS) identityProblems.push(name);
  }
  if (identityProblems.length) {
    return {
      ok: false, verdict: "held", dimensions: RELEASE_DIMENSIONS.map((name) => ({
        ...dimension(name), holds: ["malformed-evidence:identity"] })),
      holds: identityProblems.map((field) => `malformed-evidence:${field}`),
      contradictions: [], missing: identityProblems, nextAction: "retain-and-inspect",
      evidenceDigest: null, identity: base,
    };
  }
  const dimensions = [inspectProvider(evidence, base), inspectWriters(evidence, base),
    inspectOutput(evidence), inspectEffects(evidence), inspectOwnership(evidence, base)];
  const holds = dimensions.flatMap((entry) => entry.holds);
  const contradictions = dimensions.flatMap((entry) => entry.holds
    .filter((code) => code.startsWith("contradiction:")).map((code) => code.slice("contradiction:".length)));
  const ok = holds.length === 0;
  const decision = {
    ok,
    verdict: ok ? "released" : "held",
    dimensions,
    holds,
    contradictions,
    missing: dimensions.filter((entry) => !entry.ok).map((entry) => entry.name),
    nextAction: nextActionFor(dimensions),
  };
  // The digest binds the decision to every named field that can change it, not
  // only to the compact dimension summaries. Lists are sorted without removing
  // duplicates, so order does not create a false change but multiplicity and
  // changed identities remain bound. A binding failure is a held decision.
  let evidenceDigest = null;
  try {
    evidenceDigest = sha256(stable(canonicalValue(releaseBinding(evidence, base, dimensions, decision))));
  } catch {
    evidenceDigest = null;
  }
  if (evidenceDigest === null) {
    decision.ok = false;
    decision.verdict = "held";
    decision.holds = [...decision.holds, "malformed-evidence:binding"];
    decision.missing = [...decision.missing, "binding"];
    decision.nextAction = "retain-and-inspect";
  }
  return { ...decision, evidenceDigest, identity: base };
}

// The commit form. It re-derives every dimension from freshly supplied evidence
// and refuses when the expected history, epoch or inventory moved. A crash
// between inspection and commit therefore cannot publish a stale decision.
export function commitWriterRelease({ inspection, expected, current } = {}) {
  if (!isObject(inspection) || !isObject(expected) || !isObject(current)) {
    throw new TypeError("commit requires inspection, expected and current evidence");
  }
  if (!isHash(expected.sourceHistoryHead) || !isHash(expected.inventoryDigest) ||
      !Number.isSafeInteger(expected.targetEpoch) || expected.targetEpoch < 1) {
    return { ok: false, reason: "malformed-expectation", record: null };
  }
  if (inspection.ok !== true || inspection.verdict !== "released" ||
      !isObject(inspection.identity) || !isHash(inspection.evidenceDigest)) {
    return { ok: false, reason: "inspection-not-positive", record: null };
  }
  const fresh = inspectWriterRelease(current);
  if (!fresh.ok) {
    return { ok: false, reason: "evidence-not-positive", inspection: fresh, record: null };
  }
  if (!isHash(fresh.evidenceDigest)) {
    return { ok: false, reason: "evidence-not-bindable", inspection: fresh, record: null };
  }
  // The freshly derived evidence must be the evidence that was committed to.
  if (fresh.identity.targetId !== inspection.identity?.targetId ||
      fresh.identity.childId !== inspection.identity?.childId) {
    return { ok: false, reason: "binding-changed", inspection: fresh, record: null };
  }
  if (fresh.identity.ownerEpoch !== expected.targetEpoch) {
    return { ok: false, reason: "target-epoch-changed", inspection: fresh, record: null };
  }
  if (current.sourceHistoryHead !== expected.sourceHistoryHead) {
    return { ok: false, reason: "source-history-changed", inspection: fresh, record: null };
  }
  if (current.effects?.inventoryDigest !== expected.inventoryDigest) {
    return { ok: false, reason: "inventory-changed", inspection: fresh, record: null };
  }
  // High-level identities can stay equal while a leader birth/exit, registered
  // job, effect action, or another decision field changes. The digest is the
  // binding for those fields, so a fresh positive inspection is not enough.
  if (fresh.evidenceDigest !== inspection.evidenceDigest) {
    return { ok: false, reason: "evidence-changed", inspection: fresh, record: null };
  }
  return {
    ok: true,
    reason: null,
    inspection: fresh,
    record: {
      schema: RELEASE_SCHEMA,
      kind: "release-record",
      // Inspection results only; these flags are not durable release authority.
      releaseCommit: true,
      processReleased: true,
      effectsReconciled: true,
      creatorChildId: current.creatorChildId,
      sourceChildId: current.childId,
      ownerEpoch: fresh.identity.ownerEpoch,
      retainedStateDigest: current.retainedStateDigest,
      targetId: fresh.identity.targetId,
      controllerGeneration: fresh.identity.controllerGeneration,
      bootId: fresh.identity.bootId,
      sourceHistoryHead: expected.sourceHistoryHead,
      inventoryDigest: expected.inventoryDigest,
      evidenceDigest: fresh.evidenceDigest,
      dimensions: fresh.dimensions.map((entry) => ({ name: entry.name, ok: entry.ok, state: entry.state })),
    },
  };
}

// A compact view for a UI or a log: the verdict, the first hold and the action.
export function summarizeReleaseDecision(inspection) {
  if (!isObject(inspection)) throw new TypeError("inspection required");
  return {
    verdict: inspection.verdict,
    holds: [...(inspection.holds ?? [])],
    firstHold: inspection.holds?.[0] ?? null,
    nextAction: inspection.nextAction ?? "retain-and-inspect",
    evidenceDigest: inspection.evidenceDigest ?? null,
  };
}
