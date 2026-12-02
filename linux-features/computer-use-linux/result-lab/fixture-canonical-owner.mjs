// LAB ONLY. This synthetic owner is an injected fixture for the isolated
// result-readback lab. It is not a production task store, does not read real
// task history, and must never be treated as an admission or integration proof.
import { createHash } from "node:crypto";
import { RESULT_LAB_BOUNDS } from "./result-readback-lab.mjs";

const BINDING_FIELDS = Object.freeze([
  "hostId",
  "taskId",
  "turnId",
  "itemId",
  "contentRevision",
]);
const PHASES = new Set(["pending", "missing", "expired", "unsupported", "available"]);

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isNonEmptyString(value, maxBytes) {
  return typeof value === "string"
    && value.length > 0
    && Buffer.byteLength(value, "utf8") <= maxBytes;
}

function normalizeBinding(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const binding = {};
  for (const field of BINDING_FIELDS) {
    if (!isNonEmptyString(value[field], RESULT_LAB_BOUNDS.maxIdentityFieldBytes)) return null;
    binding[field] = value[field];
  }
  return binding;
}

function bindingsEqual(left, right) {
  return BINDING_FIELDS.every((field) => left?.[field] === right?.[field]);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("fixture state must be an object");
  }
  if (!PHASES.has(value.phase)) throw new TypeError("fixture state phase is invalid");
  const identity = value.identity == null ? null : normalizeBinding(value.identity);
  if (value.identity != null && identity == null) {
    throw new TypeError("fixture state identity is invalid");
  }
  const bytesBase64 = value.bytesBase64 == null ? null : String(value.bytesBase64);
  const contentSha256 = value.contentSha256 == null ? null : String(value.contentSha256);
  const reason = value.reason == null ? null : String(value.reason);
  const access = Array.isArray(value.access)
    ? value.access.map((entry) => {
      if (!entry || typeof entry !== "object"
          || !isNonEmptyString(entry.callerId, RESULT_LAB_BOUNDS.maxCallerIdBytes)) {
        throw new TypeError("fixture state access entry is invalid");
      }
      const binding = normalizeBinding(entry.binding);
      if (!binding) throw new TypeError("fixture state access binding is invalid");
      return { callerId: entry.callerId, binding };
    })
    : [];
  return { phase: value.phase, identity, bytesBase64, contentSha256, reason, access };
}

function initialAccess(entries) {
  if (entries == null) return [];
  if (!Array.isArray(entries)) throw new TypeError("initialAccess must be an array");
  return entries.map((entry) => {
    if (!entry || typeof entry !== "object"
        || !isNonEmptyString(entry.callerId, RESULT_LAB_BOUNDS.maxCallerIdBytes)) {
      throw new TypeError("initialAccess entry is invalid");
    }
    const binding = normalizeBinding(entry.identity ?? entry.binding);
    if (!binding) throw new TypeError("initialAccess binding is invalid");
    return { callerId: entry.callerId, binding };
  });
}

export function createFixtureCanonicalOwner({ state: restoredState, initialAccess: access } = {}) {
  const state = restoredState == null
    ? {
      phase: "pending",
      identity: null,
      bytesBase64: null,
      contentSha256: null,
      reason: "materializing",
      access: initialAccess(access),
    }
    : normalizeState(restoredState);

  function authorized(callerId, binding) {
    return state.access.some((entry) => (
      entry.callerId === callerId && bindingsEqual(entry.binding, binding)
    ));
  }

  function materialize({ text, identity } = {}) {
    if (typeof text !== "string") throw new TypeError("text must be a string");
    const binding = normalizeBinding(identity);
    if (!binding) throw new TypeError("identity is outside the lab bound");
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > RESULT_LAB_BOUNDS.maxResultBytes) {
      throw new RangeError("fixture result exceeds the lab byte bound");
    }
    state.phase = "available";
    state.identity = binding;
    state.bytesBase64 = bytes.toString("base64");
    state.contentSha256 = sha256Hex(bytes);
    state.reason = null;
    return {
      identity: { ...binding },
      contentSha256: state.contentSha256,
      totalBytes: bytes.length,
    };
  }

  function grant(callerId, identity) {
    if (!isNonEmptyString(callerId, RESULT_LAB_BOUNDS.maxCallerIdBytes)) {
      throw new TypeError("callerId is outside the lab bound");
    }
    const binding = normalizeBinding(identity);
    if (!binding) throw new TypeError("identity is outside the lab bound");
    if (!authorized(callerId, binding)) {
      state.access.push({ callerId, binding });
    }
    return { callerId, identity: { ...binding } };
  }

  function revoke(callerId) {
    state.access = state.access.filter((entry) => entry.callerId !== callerId);
  }

  function setPending(reason = "materializing") {
    state.phase = "pending";
    state.reason = reason;
  }

  function setMissing(reason = "missing") {
    state.phase = "missing";
    state.reason = reason;
  }

  function setExpired(reason = "expired") {
    state.phase = "expired";
    state.reason = reason;
  }

  function setUnsupported(reason = "unsupported_shape") {
    state.phase = "unsupported";
    state.reason = reason;
  }

  function corruptBytesWithoutRevision(text = "tampered") {
    state.bytesBase64 = Buffer.from(text, "utf8").toString("base64");
  }

  function read({ callerId, binding } = {}) {
    if (!isNonEmptyString(callerId, RESULT_LAB_BOUNDS.maxCallerIdBytes)) {
      return { status: "unauthorized", reason: "caller_shape" };
    }
    const requestedBinding = normalizeBinding(binding);
    if (!requestedBinding) {
      return { status: "unauthorized", reason: "identity_shape" };
    }
    if (!authorized(callerId, requestedBinding)) {
      return { status: "unauthorized", reason: "caller_not_granted" };
    }
    if (state.phase === "pending") {
      return { status: "pending", reason: state.reason ?? "materializing" };
    }
    if (state.phase === "missing") {
      return { status: "unavailable", reason: state.reason ?? "missing" };
    }
    if (state.phase === "expired") {
      return { status: "expired", reason: state.reason ?? "expired" };
    }
    if (state.phase === "unsupported") {
      return { status: "unsupported_shape", reason: state.reason ?? "unsupported_shape" };
    }
    if (state.phase !== "available") {
      return { status: "unsupported_shape", reason: "fixture_phase" };
    }
    if (!state.identity || state.bytesBase64 == null || state.contentSha256 == null) {
      return { status: "pending", reason: "rehydration_incomplete" };
    }
    if (!bindingsEqual(state.identity, requestedBinding)) {
      return { status: "cursor_mismatch", reason: "identity_mismatch" };
    }
    const bytes = Buffer.from(state.bytesBase64, "base64");
    if (bytes.length > RESULT_LAB_BOUNDS.maxResultBytes) {
      return { status: "unsupported_shape", reason: "result_size" };
    }
    if (sha256Hex(bytes) !== state.contentSha256) {
      return { status: "integrity_failure", reason: "owner_hash_mismatch" };
    }
    return {
      status: "available",
      identity: { ...state.identity },
      bytes,
      contentSha256: state.contentSha256,
      totalBytes: bytes.length,
    };
  }

  function exportState() {
    return clone(state);
  }

  function restart() {
    return createFixtureCanonicalOwner({ state: exportState() });
  }

  return Object.freeze({
    materialize,
    grant,
    revoke,
    setPending,
    setMissing,
    setExpired,
    setUnsupported,
    corruptBytesWithoutRevision,
    read,
    exportState,
    restart,
  });
}
