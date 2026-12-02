// The host-owned producer for the five release dimensions.
//
// `host-writer-release.mjs` judges evidence; it does not gather it. Until this
// module existed nothing in the tree produced that evidence from host state, so
// every call site either refused (correctly) or accepted a caller-supplied
// record (incorrectly). `host-checkout-reuse.mjs` names that gap directly:
// "There is no host-owned five-dimension producer and no durable lock
// transition in this tree yet".
//
// Process observations come from /proc and the recorded cgroup. The remaining
// observers are supplied by the caller and must be provided by a host-owned
// production integration; this exported producer alone does not establish their
// provenance. A missing source is never a default `true`.
//
// The one observation nothing else can supply is the writer process scan. A
// provider saying it stopped is prose; a PID that disappeared is ambiguous,
// because PID reuse and an escaped group both look like a clean exit. So the
// scan records start ticks, session and process group, and treats a scope
// member that is not a descendant as an escape rather than as absence.

import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

import { inspectWriterRelease } from "./host-writer-release.mjs";
import { trustedHostBindingDigest } from "./host-trusted-host-scopes.mjs";

export const PRODUCER_SCHEMA = 1;
export const DEFAULT_PROC_ROOT = "/proc";

const HASH = /^[a-f0-9]{64}$/u;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/u;
const MAX_PROCESSES = 65_536;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && ID.test(value);
const isSafePositive = (value) => Number.isSafeInteger(value) && value > 1;
const isSafeCount = (value) => Number.isSafeInteger(value) && value >= 0;
const WRITER_BINDING_KEYS = Object.freeze([
  "schema", "childId", "creatorChildId", "targetId", "ownerEpoch", "bootId",
  "controllerGeneration", "provider", "hostScope", "boundAt",
]);
const PROVIDER_BINDING_KEYS = Object.freeze(["sessionId", "jobId", "connectionId"]);
const HOST_SCOPE_KEYS = Object.freeze([
  "scopeId", "leaderPid", "leaderStartTicks", "sessionId", "processGroupId",
  "cgroupPath", "bootId",
]);
const NAMESPACE_SCOPE_KEYS = Object.freeze([
  "scopeId", "leaderPid", "leaderStartTicks", "sessionId", "processGroupId", "bootId",
  "namespaceDevice", "namespaceInode", "namespaceInitPid", "namespaceInitStartTicks",
  "confinement",
]);

function sha256(value) {
  return createHash("sha256").update(Buffer.isBuffer(value) ? value : Buffer.from(String(value))).digest("hex");
}

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
}

function exactKeys(value, expected) {
  return isObject(value) && Object.keys(value).sort().join(",") === [...expected].sort().join(",");
}

function boundedText(value, max = 512) {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\0\r\n]/u.test(value);
}

export function writerBindingProblem(binding) {
  if (!exactKeys(binding, WRITER_BINDING_KEYS) || binding.schema !== 1) return "malformed";
  if (!isText(binding.childId)) return "child";
  if (!isText(binding.creatorChildId)) return "creator";
  if (!isText(binding.targetId)) return "target";
  if (!Number.isSafeInteger(binding.ownerEpoch) || binding.ownerEpoch < 1) return "owner-epoch";
  if (binding.bootId !== null &&
      !(typeof binding.bootId === "string" && /^[a-f0-9-]{8,64}$/u.test(binding.bootId))) return "boot";
  if (!isText(binding.controllerGeneration)) return "controller-generation";
  if (!exactKeys(binding.provider, PROVIDER_BINDING_KEYS) ||
      !PROVIDER_BINDING_KEYS.every((key) => boundedText(binding.provider[key]))) return "provider";
  if (typeof binding.boundAt !== "string" || !Number.isFinite(Date.parse(binding.boundAt))) return "bound-at";
  if (binding.hostScope === null) return null;
  return hostScopeProblem(binding.hostScope, binding.bootId);
}

function hostScopeKind(scope) {
  if (exactKeys(scope, HOST_SCOPE_KEYS)) return "cgroup";
  if (exactKeys(scope, NAMESPACE_SCOPE_KEYS) && scope.confinement === "pid-namespace")
    return "pid-namespace";
  return null;
}

export function hostScopeProblem(scope, bindingBootId = null) {
  const kind = hostScopeKind(scope);
  if (kind === null) return "host-scope";
  if (!isText(scope.scopeId) || !isSafePositive(scope.leaderPid) ||
      !isSafeCount(scope.leaderStartTicks) ||
      !isSafePositive(scope.sessionId) ||
      !isSafePositive(scope.processGroupId)) return "host-scope-identity";
  if (bindingBootId === null || scope.bootId !== bindingBootId) return "host-scope-boot";
  if (kind === "cgroup") {
    const cgroupPath = scope.cgroupPath;
    if (typeof cgroupPath !== "string" || !cgroupPath.startsWith("/") || cgroupPath.includes("\0") ||
        path.posix.normalize(cgroupPath) !== cgroupPath) return "host-scope-cgroup";
    return null;
  }
  if (![scope.namespaceDevice, scope.namespaceInode]
    .every(value => typeof value === "string" && /^[0-9]+$/u.test(value)) ||
      !isSafePositive(scope.namespaceInitPid) || !isSafeCount(scope.namespaceInitStartTicks))
    return "host-scope-namespace";
  return null;
}

export function writerReleaseBindingProblem(binding) {
  const problem = writerBindingProblem(binding);
  if (problem) return problem;
  if (binding.bootId === null) return "boot-missing";
  if (binding.hostScope === null) return "scope-missing";
  return null;
}

// A trusted-host release has its own recorded systemd scope, rather than the
// PID-namespace binding used by a confined writer. The receipt is checked and
// recorded by the host at release time; after restart its durable copy can be
// checked against the exact writer connection and checkout generation.
export function transferableWriterBindingProblem(binding, trustedHostRelease = null) {
  const problem = writerReleaseBindingProblem(binding);
  if (trustedHostRelease !== null && trustedHostRelease !== undefined && problem !== "scope-missing")
    return problem ?? "trusted-scope-unexpected";
  if (problem !== "scope-missing") return problem;
  const proof = trustedHostRelease;
  if (!proof || proof.scope !== "systemd-user-scope" || proof.scopeEmpty !== true ||
      proof.hostWideNonOverlapProven !== false || proof.childId !== binding.childId ||
      proof.bootId !== binding.bootId || !/^codex-acp-[a-f0-9]{32}\.scope$/u.test(proof.unit ?? "") ||
      !/^[a-f0-9]{32}$/u.test(proof.invocationId ?? "") ||
      typeof proof.controlGroup !== "string" || !proof.controlGroup.startsWith("/") ||
      path.posix.normalize(proof.controlGroup) !== proof.controlGroup ||
      path.posix.basename(proof.controlGroup) !== proof.unit ||
      proof.bindingDigest !== trustedHostBindingDigest(binding.provider)) return problem;
  return null;
}

// A same-child resume is not a cross-child writer release. Trusted full-host
// sessions do not record a sandbox scope in this binding; their stopped proof
// is supplied separately by the host's trusted process-scope verifier.
export function sameChildResumeBindingProblem(binding) {
  const problem = writerBindingProblem(binding);
  if (problem) return problem;
  return binding.bootId === null ? "boot-missing" : null;
}

export function writerBindingFingerprint(binding) {
  const problem = writerBindingProblem(binding);
  if (problem) throw new TypeError(`invalid writer binding (${problem})`);
  return sha256(stable(binding));
}

export function inspectWriterReleaseInputs({ writerBinding = null, sources = null } = {}) {
  const missing = [];
  const problem = writerBindingProblem(writerBinding);
  if (problem) missing.push(`writer-binding:${problem}`);
  else {
    if (writerBinding.bootId === null) missing.push("writer-boot-id");
    if (writerBinding.hostScope === null) missing.push("writer-scope");
  }
  for (const name of REQUIRED_SOURCES) {
    if (!isObject(sources?.[name]) || typeof sources[name].observe !== "function")
      missing.push(`source:${name}`);
  }
  return {
    ok: missing.length === 0,
    missing,
    reason: missing[0] ?? null,
    writerBindingDigest: problem ? null : sha256(stable(writerBinding)),
  };
}

// `/proc/<pid>/stat` puts the command in parentheses, and a command may itself
// contain spaces and parentheses. Splitting on the last ")" is the only parse
// that survives a writer that renamed itself to something adversarial.
export function parseProcStat(text) {
  if (typeof text !== "string") return null;
  const close = text.lastIndexOf(")");
  const open = text.indexOf("(");
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const fields = text.slice(close + 1).trim().split(/\s+/u);
  if (!Number.isSafeInteger(pid) || pid <= 0 || fields.length < 20) return null;
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const session = Number(fields[3]);
  // starttime is field 22 of the stat line: index 19 after the state field.
  const startTicks = Number(fields[19]);
  if (![ppid, pgrp, session, startTicks].every((value) => Number.isSafeInteger(value) && value >= 0)) return null;
  return { pid, state, ppid, pgrp, session, startTicks };
}

// The host's own view of the process table. Every value here is observed, not
// supplied, so a caller cannot pre-load the answer.
export function createProcReader({ root = DEFAULT_PROC_ROOT, readFileImpl = readFile, readdirImpl = readdir } = {}) {
  let bootIdCache = null;
  async function bootId() {
    if (bootIdCache !== null) return bootIdCache;
    const raw = await readFileImpl(`${root}/sys/kernel/random/boot_id`, "utf8");
    const value = String(raw).trim();
    if (!/^[a-f0-9-]{8,64}$/u.test(value)) throw new Error("host boot identity is unreadable");
    bootIdCache = value;
    return value;
  }
  async function list() {
    const entries = await readdirImpl(root, { withFileTypes: true });
    const pids = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!/^[0-9]+$/u.test(entry.name)) continue;
      pids.push(Number(entry.name));
      if (pids.length > MAX_PROCESSES) throw new Error("host process table exceeds the supported scan bound");
    }
    const rows = [];
    for (const pid of pids) {
      let text;
      try {
        text = await readFileImpl(`${root}/${pid}/stat`, "utf8");
      } catch (error) {
        // A process may exit between enumeration and read. Permission errors
        // and other failures are observation gaps, not proof of its absence.
        if (error?.code === 'ENOENT' || error?.code === 'ESRCH') continue;
        throw error;
      }
      const parsed = parseProcStat(text);
      if (!parsed) throw new Error(`unreadable process identity for pid ${pid}`);
      rows.push(parsed);
    }
    return rows;
  }
  async function cgroup(pid) {
    if (!Number.isSafeInteger(pid) || pid < 1) return null;
    let text;
    try {
      text = await readFileImpl(`${root}/${pid}/cgroup`, "utf8");
    } catch {
      return null;
    }
    // The subtree reader below uses cgroup v2. On hybrid systems v1 entries
    // may precede the unified entry; a v1 path must never stand in for it.
    const unified = String(text).split("\n").filter((line) => line.startsWith("0::"));
    if (unified.length !== 1) return null;
    const value = unified[0].slice(3);
    if (!value.startsWith("/") || value.includes('\0') || path.posix.normalize(value) !== value) return null;
    return value;
  }
  // The authoritative member list for a cgroup. Reading one file is cheaper and
  // more complete than reading /proc/<pid>/cgroup for every process, and it is
  // the only view that still contains a setsid descendant.
  async function cgroupProcs(cgroupPath, { cgroupRoot = null } = {}) {
    if (typeof cgroupPath !== "string" || !cgroupPath.startsWith("/") || cgroupPath.includes('\0') ||
        path.posix.normalize(cgroupPath) !== cgroupPath) return null;
    try {
      let directory;
      if (cgroupRoot !== null) {
        if (typeof cgroupRoot !== 'string' || !path.isAbsolute(cgroupRoot)) return null;
        directory = path.join(cgroupRoot, cgroupPath);
      } else {
        // A hybrid host can mount cgroup v2 below /sys/fs/cgroup rather than
        // at that directory. Derive both mount root and mount point from the
        // current kernel view; do not guess a host-specific layout.
        const mountinfo = await readFileImpl(`${root}/self/mountinfo`, 'utf8');
        const unescape = value => value.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
        const candidates = String(mountinfo).split('\n').flatMap(line => {
          const parts = line.split(' - ');
          if (parts.length !== 2 || parts[1].split(' ')[0] !== 'cgroup2') return [];
          const fields = parts[0].split(' ');
          if (fields.length < 5) return [];
          const mountRoot = unescape(fields[3]), mountPoint = unescape(fields[4]);
          if (!path.isAbsolute(mountRoot) || !path.isAbsolute(mountPoint) ||
              path.posix.normalize(mountRoot) !== mountRoot || path.posix.normalize(mountPoint) !== mountPoint ||
              !(mountRoot === '/' || cgroupPath === mountRoot || cgroupPath.startsWith(mountRoot + '/'))) return [];
          return [{ mountRoot, mountPoint }];
        }).sort((a, b) => b.mountRoot.length - a.mountRoot.length);
        if (!candidates.length) return null;
        const { mountRoot, mountPoint } = candidates[0];
        directory = path.join(mountPoint, path.posix.relative(mountRoot, cgroupPath));
      }
      const text = await readFileImpl(`${directory}/cgroup.procs`, "utf8");
      const lines = String(text).split("\n").map((line) => line.trim()).filter(Boolean);
      if (lines.length > MAX_PROCESSES || lines.some((line) => !/^[0-9]+$/u.test(line) ||
          !Number.isSafeInteger(Number(line)) || Number(line) < 1)) return null;
      const pids = lines.map((line) => Number(line));
      // cgroup.procs lists only the immediate group. `populated` covers the
      // complete subtree, including descendants that moved into nested groups.
      const events = String(await readFileImpl(`${directory}/cgroup.events`, 'utf8'));
      if (events.length > 8192 || !/^populated 0$/mu.test(events)) return null;
      return new Set(pids);
    } catch {
      return null;
    }
  }
  return Object.freeze({ bootId, list, cgroup, cgroupProcs });
}

// A writer scope is the session and process group the host created for one
// child. Membership is observed; "confined" is the host's own record of how it
// launched the writer, not something inferred from a command line.
export function scanWriterScope({ processes, scope, bootId, cgroupMembers = null }) {
  const byPid = new Map(processes.map((row) => [row.pid, row]));
  const root = byPid.get(scope.leaderPid) ?? null;
  // A leader that is gone leaves its session identity behind as the only way to
  // find a group that outlived it. Without one, nothing can be attributed.
  const session = root ? root.session : scope.sessionId ?? null;
  const pgrp = root ? root.pgrp : scope.processGroupId ?? null;
  const cgroupPath = typeof scope.cgroupPath === "string" && scope.cgroupPath.startsWith("/")
    ? scope.cgroupPath : null;
  if (!Number.isSafeInteger(session) || !Number.isSafeInteger(pgrp)) {
    return { ok: false, reason: "scope-identity-unavailable", members: [], escaped: [],
      leaderExited: root === null, confinement: cgroupPath ? "cgroup" : "none", unreadable: 0 };
  }
  const children = new Map();
  for (const row of processes) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row.pid);
  }
  const descendantPids = new Set();
  const queue = [scope.leaderPid];
  for (let index = 0; index < queue.length; index += 1) {
    const pid = queue[index];
    for (const child of children.get(pid) ?? []) {
      if (descendantPids.has(child)) continue;
      descendantPids.add(child);
      queue.push(child);
    }
  }
  // A cgroup survives setsid, but this scan alone does not establish that the
  // recorded group was continuously owned or contained every writer. A future
  // qualified host route must prove those facts independently.
  const inCgroup = (pid) => cgroupPath !== null && cgroupMembers instanceof Set && cgroupMembers.has(pid);
  const members = [];
  const escaped = [];
  let unreadable = 0;
  for (const row of processes) {
    if (row.pid === scope.leaderPid) continue;
    const byCgroup = inCgroup(row.pid);
    const bySession = row.session === session || row.pgrp === pgrp;
    if (!byCgroup && !bySession && !descendantPids.has(row.pid)) continue;
    const identity = {
      pid: row.pid, pgid: row.pgrp, sid: row.session, startTicks: row.startTicks, bootId,
      confined: cgroupPath !== null ? byCgroup : scope.confinedPids?.includes(row.pid) === true,
      // A member is only "identity matched" when the host recorded the start
      // ticks it expects. An unrecorded identity is not a match.
      identityMatches: Number.isSafeInteger(scope.expectedStartTicks?.[row.pid])
        ? scope.expectedStartTicks[row.pid] === row.startTicks
        : false,
    };
    if (byCgroup || descendantPids.has(row.pid)) {
      members.push(identity);
      continue;
    }
    // In the scope but neither in the cgroup nor descended from the leader: a
    // setsid/detached child that re-entered the group, or a process that reused
    // the identity. Either way it is unaccounted until the host can name it.
    escaped.push({
      id: `escape-${row.pid}`,
      kind: row.session === session ? "setsid" : "detached",
      accounted: false,
      evidence: "scope-member",
      identity,
    });
  }
  // A process whose record could not be read is an observation gap, not an
  // absence. The caller holds when this is non-zero.
  const unreadablePids = new Set(Array.isArray(scope.unreadablePids) ? scope.unreadablePids : []);
  // A cgroup member can appear after /proc was enumerated, or its stat record
  // can be unreadable. Neither case proves that the writer is gone.
  if (cgroupPath !== null && cgroupMembers instanceof Set) {
    for (const pid of cgroupMembers) {
      if (!byPid.has(pid)) unreadablePids.add(pid);
    }
  }
  unreadable += unreadablePids.size;
  // A cgroup whose member list could not be read is an observation gap.
  if (cgroupPath !== null && !(cgroupMembers instanceof Set)) unreadable += 1;
  const leaderStartTicks = Number.isSafeInteger(scope.leaderStartTicks) ? scope.leaderStartTicks : null;
  const observedLeaderStartTicks = root ? root.startTicks : null;
  return {
    ok: true,
    reason: null,
    session,
    pgrp,
    leaderExited: root === null,
    leaderPid: scope.leaderPid,
    leaderStartTicks,
    observedLeaderStartTicks,
    // `descendants-only` is not enough: a setsid descendant is invisible to it.
    confinement: cgroupPath !== null ? "cgroup" : "descendants-only",
    members,
    escaped,
    unreadable,
  };
}

// Same-child restart needs a real process observation, including descendants
// that outlived the leader. Missing observations never establish absence.
export async function observeStoppedWriterScope(scope, proc) {
  if (!scope || !Number.isSafeInteger(scope.sessionId) || !Number.isSafeInteger(scope.processGroupId))
    return { ok: false, reason: 'recorded writer process scope is unavailable' };
  try {
    const [processes, bootId] = await Promise.all([proc.list(), proc.bootId()]);
    if (!Array.isArray(processes) || bootId !== scope.bootId)
      return { ok: false, reason: 'writer process scope cannot be verified' };
    if (processes.some(p => p.session === scope.sessionId || p.pgrp === scope.processGroupId))
      return { ok: false, reason: 'writer process still live (durable proc scan)' };
    if (scope.confinement === 'pid-namespace') {
      if (hostScopeProblem(scope, bootId) !== null)
        return { ok: false, reason: 'writer namespace identity is unavailable' };
      const init = processes.find(p => p.pid === scope.namespaceInitPid);
      if (init && !Number.isSafeInteger(init.startTicks))
        return { ok: false, reason: 'writer namespace init identity cannot be read' };
      if (init && init.startTicks === scope.namespaceInitStartTicks)
        return { ok: false, reason: 'writer namespace init is still live' };
      // Linux tears down all processes in a PID namespace when its init exits.
      // A reused PID with a different start time cannot be that original init.
      return { ok: true };
    }
    if (typeof scope.cgroupPath !== 'string' || typeof proc.cgroupProcs !== 'function')
      return { ok: false, reason: 'writer containment cannot be verified' };
    const members = await proc.cgroupProcs(scope.cgroupPath);
    if (!(members instanceof Set)) return { ok: false, reason: 'writer containment cannot be read' };
    if (members.size !== 0) return { ok: false, reason: 'writer containment still has processes' };
    return { ok: true };
  } catch { return { ok: false, reason: 'writer process scope cannot be verified' }; }
}

// The brand rejects a shape-only object. It proves only that this module minted
// the value: the current producer accepts injected observers and therefore the
// brand alone does not establish host-owned observations or release authority.
const HOST_PRODUCED = new WeakSet();
const HOST_REFRESH = new WeakMap();
const HOST_LIFETIMES = new WeakMap();
const RELEASE_ROUTES = new WeakSet();
const RELEASE_ROUTE_KEYS = Object.freeze([
  "schema", "kind", "routeId", "sources", "releaseCommit", "targetTransfer",
  "targetTransferWitness", "assertCurrent", "isCurrent",
]);

export function createWriterReleaseRouteCapability({ routeId, sources,
  targetTransferWitness = null, assertCurrent } = {}) {
  if (!isText(routeId) || sourceProblem(sources) !== null ||
      typeof assertCurrent !== "function" ||
      (targetTransferWitness !== null && typeof targetTransferWitness !== "function"))
    throw new TypeError("ACP_WRITER_RELEASE_ROUTE_INVALID");
  const route = Object.freeze({
    schema: 1,
    kind: "writer-release-route",
    routeId,
    sources: Object.freeze({ ...sources }),
    releaseCommit: true,
    targetTransfer: targetTransferWitness !== null,
    targetTransferWitness,
    assertCurrent,
    isCurrent() {
      try { assertCurrent(); return true; } catch { return false; }
    },
  });
  RELEASE_ROUTES.add(route);
  route.assertCurrent();
  return route;
}

export function writerReleaseRouteProblem(route) {
  if (!RELEASE_ROUTES.has(route)) return "unissued";
  if (!exactKeys(route, RELEASE_ROUTE_KEYS) || route.schema !== 1 ||
      route.kind !== "writer-release-route" || !isText(route.routeId) ||
      sourceProblem(route.sources) !== null || route.releaseCommit !== true ||
      typeof route.targetTransfer !== "boolean" ||
      (route.targetTransfer === true && typeof route.targetTransferWitness !== "function") ||
      (route.targetTransfer === false && route.targetTransferWitness !== null) ||
      typeof route.assertCurrent !== "function" || typeof route.isCurrent !== "function")
    return "malformed";
  try { route.assertCurrent(); }
  catch { return "stale"; }
  return null;
}

// A retained checkout's target identity. The release engine keeps target ids
// ID-shaped, so the path is bound by the digest rather than carried in the id.
export function checkoutTargetId(worktreePath) {
  if (typeof worktreePath !== "string" || !worktreePath.startsWith("/")) {
    throw new TypeError("checkout target identity needs an absolute worktree path");
  }
  return `checkout-${sha256(worktreePath).slice(0, 32)}`;
}

export function isHostProducedRelease(value) {
  return value !== null && typeof value === "object" && HOST_PRODUCED.has(value);
}

// The authority is what a durable transition consumes. It carries the exact
// binding the transition must re-check, so a release produced for one writer
// cannot release another.
// A release decision is a point-in-time observation. It expires so a stale
// authority cannot be replayed after the writer's state has moved on.
export const RELEASE_AUTHORITY_TTL_MS = 60_000;

function mintAuthority({ evidence, inspection, writerBindingDigest, producedAt, producerId, ttlMs }) {
  const issuedAt = typeof producedAt === "string" ? Date.parse(producedAt) : NaN;
  const issuedTick = process.hrtime.bigint();
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0 ||
      !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(issuedAt + ttlMs) ||
      typeof issuedTick !== "bigint" || issuedTick < 0n) {
    throw new Error("release authority clock unavailable");
  }
  const authority = Object.freeze({
    schema: PRODUCER_SCHEMA,
    kind: "host-release-authority",
    producerId,
    producedAt,
    expiresAt: issuedAt + ttlMs,
    childId: evidence.childId,
    creatorChildId: evidence.creatorChildId,
    targetId: evidence.target.targetId,
    ownerEpoch: evidence.target.ownerEpoch,
    bootId: evidence.bootId,
    controllerGeneration: evidence.controllerGeneration,
    retainedStateDigest: evidence.retainedStateDigest,
    sourceHistoryHead: evidence.sourceHistoryHead,
    evidenceDigest: inspection.evidenceDigest,
    writerBindingDigest: HASH.test(writerBindingDigest ?? "") ? writerBindingDigest : null,
  });
  HOST_PRODUCED.add(authority);
  HOST_LIFETIMES.set(authority, { issuedTick, ttlNs: BigInt(ttlMs) * 1_000_000n });
  return authority;
}

export function verifyReleaseAuthority(authority, expected = {}) {
  if (!isHostProducedRelease(authority)) return { ok: false, reason: "not-host-produced" };
  if (authority.schema !== PRODUCER_SCHEMA) return { ok: false, reason: "unknown-schema" };
  if (!isText(authority.childId) || !isText(authority.targetId)) return { ok: false, reason: "malformed-authority" };
  if (!HASH.test(authority.evidenceDigest ?? "")) return { ok: false, reason: "malformed-authority" };
  if (authority.writerBindingDigest !== null && !HASH.test(authority.writerBindingDigest ?? ""))
    return { ok: false, reason: "malformed-authority" };
  if (expected.childId !== undefined && expected.childId !== authority.childId) return { ok: false, reason: "child-changed" };
  if (expected.creatorChildId !== undefined && expected.creatorChildId !== authority.creatorChildId)
    return { ok: false, reason: "creator-changed" };
  if (expected.targetId !== undefined && expected.targetId !== authority.targetId) return { ok: false, reason: "target-changed" };
  if (expected.ownerEpoch !== undefined && expected.ownerEpoch !== authority.ownerEpoch) {
    return { ok: false, reason: "epoch-changed" };
  }
  if (expected.retainedStateDigest !== undefined && expected.retainedStateDigest !== null &&
      expected.retainedStateDigest !== authority.retainedStateDigest) {
    return { ok: false, reason: "retained-state-changed" };
  }
  if (expected.writerBindingDigest !== undefined && expected.writerBindingDigest !== null &&
      expected.writerBindingDigest !== authority.writerBindingDigest) {
    return { ok: false, reason: "writer-binding-changed" };
  }
  if (expected.bootId !== undefined && expected.bootId !== authority.bootId) return { ok: false, reason: "boot-changed" };
  // Both clocks must be usable. The process-local monotonic bound limits wall
  // clock rollback but is not a durable or suspend-aware host-time proof.
  let at;
  let tick;
  try {
    if (expected.now !== undefined && typeof expected.now !== "function") throw new TypeError("invalid clock");
    at = expected.now === undefined ? Date.now() : expected.now();
    tick = process.hrtime.bigint();
  } catch {
    return { ok: false, reason: "authority-clock-invalid" };
  }
  const issuedAt = Date.parse(authority.producedAt);
  const lifetime = HOST_LIFETIMES.get(authority);
  if (!Number.isSafeInteger(at) || !Number.isSafeInteger(issuedAt) || at < issuedAt ||
      !Number.isSafeInteger(authority.expiresAt) || !lifetime ||
      typeof tick !== "bigint" || tick < lifetime.issuedTick) {
    return { ok: false, reason: "authority-clock-invalid" };
  }
  if (at >= authority.expiresAt || tick - lifetime.issuedTick >= lifetime.ttlNs) {
    return { ok: false, reason: "authority-expired" };
  }
  return { ok: true, reason: null, authority };
}

// Sources are the host's own observers. Each is required: the producer does not
// substitute a default for a dimension it cannot see.
const REQUIRED_SOURCES = Object.freeze(["provider", "scope", "journal", "effects", "ownership", "checkout"]);

function sourceProblem(sources) {
  if (!isObject(sources)) return "sources";
  for (const name of REQUIRED_SOURCES) {
    if (!isObject(sources[name]) || typeof sources[name].observe !== "function") return name;
  }
  return null;
}

export async function produceWriterRelease({
  childId, creatorChildId, target, retainedStateDigest, sourceHistoryHead,
  writerBinding, sources, proc, now = () => new Date().toISOString(),
  producerId = "host-writer-release",
} = {}) {
  if (writerBinding == null) {
    return { ok: false, reason: "missing-writer-binding", authority: null, inspection: null };
  }
  const bindingProblem = writerBindingProblem(writerBinding);
  if (bindingProblem) {
    return { ok: false, reason: `malformed-writer-binding:${bindingProblem}`,
      authority: null, inspection: null };
  }
  if (writerBinding.bootId === null)
    return { ok: false, reason: "missing-writer-boot-id", authority: null, inspection: null };
  if (writerBinding.hostScope === null)
    return { ok: false, reason: "missing-writer-scope", authority: null, inspection: null };
  if (writerBinding.childId !== childId || writerBinding.creatorChildId !== creatorChildId ||
      writerBinding.targetId !== target?.targetId || writerBinding.ownerEpoch !== target?.ownerEpoch) {
    return { ok: false, reason: "writer-binding-target-changed", authority: null, inspection: null };
  }
  const missing = sourceProblem(sources);
  if (missing) return { ok: false, reason: `missing-source:${missing}`, authority: null, inspection: null };
  if (!isText(childId) || !isText(creatorChildId)) {
    return { ok: false, reason: "malformed-child", authority: null, inspection: null };
  }
  if (!isObject(target) || !isText(target.targetId) ||
      !Number.isSafeInteger(target.ownerEpoch) || target.ownerEpoch < 1) {
    return { ok: false, reason: "malformed-target", authority: null, inspection: null };
  }
  if (!HASH.test(retainedStateDigest ?? "") || !HASH.test(sourceHistoryHead ?? "")) {
    return { ok: false, reason: "malformed-binding", authority: null, inspection: null };
  }
  const reader = proc ?? createProcReader();
  let bootId;
  let processes;
  try {
    bootId = await reader.bootId();
    processes = await reader.list();
  } catch (error) {
    return { ok: false, reason: `proc-unavailable:${error?.code ?? "unknown"}`, authority: null, inspection: null };
  }
  if (writerBinding.bootId !== bootId) {
    return { ok: false, reason: "writer-binding-boot-changed", authority: null, inspection: null };
  }

  const provider = await sources.provider.observe(childId);
  const scopeRecord = await sources.scope.observe(childId);
  const journal = await sources.journal.observe(childId);
  const effects = await sources.effects.observe(childId);
  const ownership = await sources.ownership.observe({ childId, target });
  const checkout = await sources.checkout.observe({ childId, creatorChildId });
  if (checkout?.targetId !== target.targetId || checkout?.retainedStateDigest !== retainedStateDigest ||
      checkout?.sourceHistoryHead !== sourceHistoryHead) {
    return { ok: false, reason: "checkout-binding-changed", authority: null, inspection: null };
  }
  if (provider?.sessionId !== writerBinding.provider.sessionId ||
      provider?.jobId !== writerBinding.provider.jobId ||
      provider?.connectionId !== writerBinding.provider.connectionId) {
    return { ok: false, reason: "writer-provider-binding-changed", authority: null, inspection: null };
  }
  const boundScope = writerBinding.hostScope;
  const boundScopeKind = hostScopeKind(boundScope);
  if (scopeRecord?.scopeId !== boundScope.scopeId ||
      scopeRecord?.leaderPid !== boundScope.leaderPid ||
      scopeRecord?.leaderStartTicks !== boundScope.leaderStartTicks ||
      scopeRecord?.sessionId !== boundScope.sessionId ||
      scopeRecord?.processGroupId !== boundScope.processGroupId ||
      (boundScopeKind === "cgroup" && scopeRecord?.cgroupPath !== boundScope.cgroupPath) ||
      (boundScopeKind === "pid-namespace" &&
        (scopeRecord?.confinement !== "pid-namespace" ||
          scopeRecord?.namespaceDevice !== boundScope.namespaceDevice ||
          scopeRecord?.namespaceInode !== boundScope.namespaceInode ||
          scopeRecord?.namespaceInitPid !== boundScope.namespaceInitPid ||
          scopeRecord?.namespaceInitStartTicks !== boundScope.namespaceInitStartTicks))) {
    return { ok: false, reason: "writer-scope-binding-changed", authority: null, inspection: null };
  }

  let scan;
  if (boundScopeKind === "pid-namespace") {
    const init = processes.find(row => row.pid === boundScope.namespaceInitPid) ?? null;
    const namespaceMembers = Array.isArray(scopeRecord?.members)
      ? scopeRecord.members.map(member => ({
          pid: member.pid,
          pgid: member.processGroupId,
          sid: member.sessionId,
          startTicks: member.startTicks,
          bootId,
          confined: true,
          identityMatches: true,
        }))
      : null;
    scan = {
      ok: namespaceMembers !== null && scopeRecord.membershipComplete !== false,
      reason: scopeRecord.membershipComplete === false ? "namespace-observation-incomplete" : null,
      leaderExited: scopeRecord.namespaceInitPresent === false,
      leaderPid: boundScope.namespaceInitPid,
      leaderStartTicks: boundScope.namespaceInitStartTicks,
      observedLeaderStartTicks: init?.startTicks ?? null,
      confinement: "pid-namespace",
      members: namespaceMembers ?? [],
      escaped: [],
      unreadable: scopeRecord.membershipComplete === false ? 1 : 0,
    };
  } else {
    // The adapter cgroup scan does not observe separately spawned host jobs.
    // A terminal job still needs its own positive scope proof, except a job
    // positively proven never to have spawned, which has no process to prove.
    const jobsProven = !Array.isArray(scopeRecord?.jobs) || scopeRecord.jobs.every((job) => {
      if (!isObject(job) || !isText(job.id)) return false;
      // A job positively proven never to have spawned has no process to prove.
      if (job.state === "failed" && job.notSpawned === true) return true;
      if (!["settled", "failed", "cancelled"].includes(job.state)) return false;
      return job.confinement === "pid-namespace" && job.namespaceInitObserved === true &&
        job.namespaceClosed === true && Number.isSafeInteger(job.namespaceInitPid) &&
        job.namespaceInitPid >= 2 &&
        Number.isSafeInteger(job.namespaceInitStartTicks) && job.namespaceInitStartTicks >= 0;
    });
    if (!jobsProven) {
      return { ok: false, reason: "host-job-scope-unproven", authority: null, inspection: null };
    }
    // These jobs run outside the adapter cgroup. The separate effect source
    // must account for each exact job before its checkout can change owners.
    if (Array.isArray(scopeRecord?.jobs) && scopeRecord.jobs.length > 0) {
      const actions = Array.isArray(effects?.actions) ? effects.actions : [];
      const accounted = new Set(actions.filter(isObject).map(action => action.id));
      if (scopeRecord.jobs.some(job => !accounted.has(job.id)))
        return { ok: false, reason: "host-job-effect-unproven", authority: null, inspection: null };
    }
    let cgroupMembers = null;
    if (scopeRecord?.leaderPid && typeof scopeRecord.cgroupPath === "string" &&
        scopeRecord.cgroupPath.startsWith("/") && typeof reader.cgroupProcs === "function") {
      cgroupMembers = await reader.cgroupProcs(scopeRecord.cgroupPath);
    }
    scan = scopeRecord?.leaderPid
      ? scanWriterScope({ processes, scope: scopeRecord, bootId, cgroupMembers })
      : { ok: false, reason: "scope-identity-unavailable", members: [], escaped: [],
          leaderExited: true, confinement: "none", unreadable: 0 };
  }

  // Evidence is assembled field by field so a missing observation stays
  // missing. `inspectWriterRelease` then decides, and it already refuses an
  // absent dimension rather than treating it as positive.
  const evidence = {
    childId,
    creatorChildId,
    bootId,
    controllerGeneration: writerBinding.controllerGeneration,
    target: { targetId: target.targetId, ownerEpoch: target.ownerEpoch },
    retainedStateDigest,
    sourceHistoryHead,
    provider: provider
      ? {
          sessionId: provider.sessionId, jobId: provider.jobId, connectionId: provider.connectionId,
          terminated: provider.terminated,
          durablyUnableToDispatch: provider.durablyUnableToDispatch,
          reconnectable: provider.reconnectable,
          evidence: provider.evidence,
          observedBootId: provider.observedBootId,
          observedControllerGeneration: provider.observedControllerGeneration,
        }
      : null,
    writers: scan.ok
      ? {
          scopeId: scopeRecord.scopeId,
          scopeClosed: scopeRecord.closed === true,
          // The record's claim and the scan's observation are separate fields.
          drained: scopeRecord.drained === true,
          drainedByScan: scan.members.length === 0 && scan.escaped.length === 0 && scan.leaderExited,
          leaderExited: scan.leaderExited,
          leaderPid: scan.leaderPid,
          leaderStartTicks: scan.leaderStartTicks,
          observedLeaderStartTicks: scan.observedLeaderStartTicks,
          leaderExit: isObject(scopeRecord.leaderExit) ? {
            observed: scopeRecord.leaderExit.observed, pid: scopeRecord.leaderExit.pid,
            startTicks: scopeRecord.leaderExit.startTicks, bootId: scopeRecord.leaderExit.bootId,
          } : null,
          confinement: scan.confinement,
          ...(scan.confinement === "pid-namespace" ? {
            namespaceInitPresent: scopeRecord.namespaceInitPresent,
            namespaceDevice: scopeRecord.namespaceDevice,
            namespaceInode: scopeRecord.namespaceInode,
          } : {}),
          restartObserved: scopeRecord.restartObserved,
          scopeContinuityProven: scopeRecord.continuityProven === true,
          // A missing job list is passed through as null so the engine holds;
          // an empty list is a real observation.
          registeredJobs: Array.isArray(scopeRecord.jobs) ? scopeRecord.jobs : null,
          members: scan.members,
          escaped: scan.escaped,
          unreadable: scan.unreadable,
        }
      : null,
    output: journal
      ? {
          pendingWrites: journal.pendingWrites,
          acceptedThrough: journal.acceptedThrough,
          flushedThrough: journal.flushedThrough,
          classified: journal.classified === true,
          partial: journal.partial,
          partialPreserved: journal.partialPreserved === true,
        }
      : null,
    effects: effects
      ? {
          inventoryDigest: effects.inventoryDigest,
          inventoryStable: effects.inventoryStable === true,
          actions: Array.isArray(effects.actions) ? effects.actions : null,
        }
      : null,
    ownership: ownership
      ? {
          currentOwnerEpoch: ownership.currentOwnerEpoch,
          newerContact: ownership.newerContact,
          continuation: ownership.continuation,
          transfer: ownership.transfer,
          contradictions: Array.isArray(ownership.contradictions) ? ownership.contradictions : null,
        }
      : null,
  };

  const inspection = inspectWriterRelease(evidence);
  if (!inspection.ok) {
    return { ok: false, reason: "not-released", inspection, authority: null, evidence, scan };
  }
  let authority;
  try {
    authority = mintAuthority({ evidence, inspection, writerBindingDigest: writerBindingFingerprint(writerBinding),
      producedAt: now(), producerId,
      ttlMs: RELEASE_AUTHORITY_TTL_MS });
  } catch {
    return { ok: false, reason: "clock-unavailable", inspection, authority: null, evidence, scan };
  }
  // Refresh uses the same observation functions rather than a supplied result.
  // Those functions are still injectable; this is not a qualified host route.
  HOST_REFRESH.set(authority, () => produceWriterRelease({ childId, creatorChildId, target,
    retainedStateDigest, sourceHistoryHead, writerBinding, sources, proc: reader, now, producerId }));
  return { ok: true, reason: null, inspection, authority, evidence, scan };
}

// The durable transition. It re-verifies the authority against the live lock
// immediately before writing, so a release produced for an epoch that has since
// moved cannot flip the lock.
export async function commitHostRelease({ authority, ledger, parentTaskId, creatorChildId, worktreePath,
  childId, targetId, ownerEpoch, retainedStateDigest, now = () => Date.now(),
  reason = "host-owned five-dimension release" } = {}) {
  if (!isText(parentTaskId) || !isText(creatorChildId) || !isText(childId) || !isText(targetId) ||
      !Number.isSafeInteger(ownerEpoch) || ownerEpoch < 1 || !HASH.test(retainedStateDigest ?? "")) {
    return { ok: false, reason: "commit-binding-invalid", lock: null };
  }
  const verified = verifyReleaseAuthority(authority, {
    childId, creatorChildId, targetId, ownerEpoch, retainedStateDigest, now,
  });
  if (!verified.ok) return { ok: false, reason: verified.reason, lock: null };
  try {
    if (typeof worktreePath !== "string" || path.resolve(worktreePath) !== worktreePath ||
        checkoutTargetId(worktreePath) !== targetId) return { ok: false, reason: "target-path-mismatch", lock: null };
  } catch {
    return { ok: false, reason: "target-path-mismatch", lock: null };
  }
  if (!ledger || typeof ledger.reconcileCheckoutLock !== "function") {
    return { ok: false, reason: "ledger-unavailable", lock: null };
  }
  // The commit must be backed by evidence re-derived at the commit boundary,
  // not by the inspection that minted the authority. A checkout that changed,
  // or a writer that appeared, produces a different digest and is refused.
  const refresh = HOST_REFRESH.get(authority);
  if (!refresh) return { ok: false, reason: "evidence-not-refreshed", lock: null };
  let fresh;
  try { fresh = await refresh(); }
  catch { return { ok: false, reason: "evidence-refresh-failed", lock: null }; }
  if (!fresh.ok) return { ok: false, reason: "evidence-not-positive", inspection: fresh.inspection, lock: null };
  if (fresh.authority.evidenceDigest !== authority.evidenceDigest) {
    return { ok: false, reason: "evidence-changed", inspection: fresh.inspection, lock: null };
  }
  if (fresh.authority.writerBindingDigest !== authority.writerBindingDigest) {
    return { ok: false, reason: "writer-binding-changed", inspection: fresh.inspection, lock: null };
  }
  const stillValid = verifyReleaseAuthority(authority, { childId, creatorChildId, targetId, ownerEpoch, retainedStateDigest, now });
  if (!stillValid.ok) return { ok: false, reason: stillValid.reason, lock: null };
  // Re-read the lock at the transition, not at production. An epoch that moved
  // between the two is a different writer.
  const lockState = await ledger.readCheckoutOwnership({ parentTaskId, creatorChildId, worktreePath });
  if (!lockState) return { ok: false, reason: "lock-missing", lock: null };
  if (lockState.activeChildId !== authority.childId) {
    return { ok: false, reason: "lock-owned-by-another-child", lock: lockState };
  }
  if (lockState.ownerEpoch !== authority.ownerEpoch) {
    return { ok: false, reason: "lock-epoch-changed", lock: lockState };
  }
  const bindingProblem = writerReleaseBindingProblem(lockState.writerBinding);
  if (bindingProblem || !HASH.test(authority.writerBindingDigest ?? "")) {
    return { ok: false, reason: "writer-binding-required", lock: lockState };
  }
  if (writerBindingFingerprint(lockState.writerBinding) !== authority.writerBindingDigest) {
    return { ok: false, reason: "writer-binding-changed", lock: lockState };
  }
  if (lockState.state === "reconciliation-required") {
    return { ok: false, reason: "lock-requires-reconciliation", lock: lockState };
  }
  // A successor holding the reservation is the conflicting-successor case. The
  // prior writer's release must not clear a reservation that already moved the
  // epoch, or two writers would both believe they own the checkout.
  if (lockState.state === "reserved") {
    return { ok: false, reason: "lock-reserved-for-successor", lock: lockState };
  }
  let lock;
  try {
    // The ledger re-checks epoch, active child and state inside its own lock,
    // so a reservation that lands between the read above and this write is a
    // conflict rather than a silently cleared reservation.
    lock = await ledger.reconcileCheckoutLock({
      parentTaskId, creatorChildId, worktreePath, childId: authority.childId,
      retainedStateDigest: authority.retainedStateDigest,
      expectedEpoch: authority.ownerEpoch,
      expectedActiveChildId: authority.childId,
      expectedState: lockState.state,
      releaseEvidenceDigest: authority.evidenceDigest,
      writerBindingDigest: authority.writerBindingDigest,
      reason: `${reason} (evidence ${authority.evidenceDigest.slice(0, 16)})`,
    });
  } catch (error) {
    return { ok: false, reason: error?.code === "STALE" ? "lock-epoch-changed"
      : error?.code === "CONFLICT" ? "lock-conflict" : "lock-transition-failed",
      detail: error?.message ?? String(error), lock: lockState };
  }
  return { ok: true, reason: null, lock, authority };
}

export { sha256 as producerDigest, stable as producerStable };
