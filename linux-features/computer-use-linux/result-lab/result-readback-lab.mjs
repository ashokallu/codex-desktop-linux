// LAB ONLY. This is an isolated FR-7 Phase A model, not a production API,
// admission proof, or a reader for real task history. It imports no product
// task-plane code and performs no provider, UI, or filesystem access.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const RESULT_LAB_BOUNDS = Object.freeze({
  defaultPageBytes: 4096,
  maxPageBytes: 16 * 1024,
  maxResultBytes: 256 * 1024,
  maxTokenBytes: 8192,
  minIntegrityKeyBytes: 16,
  maxIntegrityKeyBytes: 64,
  maxIdentityFieldBytes: 256,
  maxCallerIdBytes: 256,
});

const REF_PREFIX = "labref1";
const CURSOR_PREFIX = "labcur1";
const TOKEN_VERSION = 1;
const BINDING_FIELDS = Object.freeze([
  "hostId",
  "taskId",
  "turnId",
  "itemId",
  "contentRevision",
]);
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
// A BOM is content here, including when it begins a later page.
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function result(status, reason = null, extra = {}) {
  return { status, ...(reason ? { reason } : {}), ...extra };
}

function safeReason(value, fallback) {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    ? value
    : fallback;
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

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function hmacBase64url(input, key) {
  return createHmac("sha256", key).update(input).digest("base64url");
}

function normalizeIntegrityKey(value) {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError("integrityKey must be a Uint8Array or Buffer");
  }
  const key = Buffer.from(value);
  if (key.length < RESULT_LAB_BOUNDS.minIntegrityKeyBytes
      || key.length > RESULT_LAB_BOUNDS.maxIntegrityKeyBytes) {
    throw new RangeError("integrityKey length is outside the lab bound");
  }
  return key;
}

function encodeToken(prefix, payload, key) {
  const payloadSegment = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signed = `${prefix}.${payloadSegment}`;
  const token = `${signed}.${hmacBase64url(signed, key)}`;
  if (Buffer.byteLength(token, "utf8") > RESULT_LAB_BOUNDS.maxTokenBytes) {
    throw new RangeError("lab token exceeds its byte bound");
  }
  return token;
}

function decodeToken(token, prefix, key) {
  if (!isNonEmptyString(token, RESULT_LAB_BOUNDS.maxTokenBytes)) {
    return { ok: false, reason: "token_shape" };
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== prefix || !parts[1] || !parts[2]) {
    return { ok: false, reason: "token_shape" };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(parts[1]) || !/^[A-Za-z0-9_-]+$/.test(parts[2])) {
    return { ok: false, reason: "token_shape" };
  }
  const payloadBytes = Buffer.from(parts[1], "base64url");
  const expected = Buffer.from(hmacBase64url(`${parts[0]}.${parts[1]}`, key), "base64url");
  const actual = Buffer.from(parts[2], "base64url");
  if (payloadBytes.toString("base64url") !== parts[1] || actual.toString("base64url") !== parts[2] ||
      actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, reason: "token_integrity" };
  }
  let payload;
  try {
    payload = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    return { ok: false, reason: "token_shape" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)
      || payload.v !== TOKEN_VERSION) {
    return { ok: false, reason: "token_shape" };
  }
  return { ok: true, payload };
}

function validateRefPayload(payload) {
  if (payload.kind !== "result-ref") return null;
  const callerId = payload.callerId;
  const binding = normalizeBinding(payload.binding);
  const contentSha256 = payload.contentSha256;
  if (!isNonEmptyString(callerId, RESULT_LAB_BOUNDS.maxCallerIdBytes)
      || !binding
      || typeof contentSha256 !== "string"
      || !SHA256_PATTERN.test(contentSha256)) {
    return null;
  }
  return { callerId, binding, contentSha256 };
}

function validateCursorPayload(payload) {
  if (payload.kind !== "result-cursor") return null;
  const callerId = payload.callerId;
  const binding = normalizeBinding(payload.binding);
  const contentSha256 = payload.contentSha256;
  const refDigest = payload.refDigest;
  const start = payload.start;
  const pageBytes = payload.pageBytes;
  if (!isNonEmptyString(callerId, RESULT_LAB_BOUNDS.maxCallerIdBytes)
      || !binding
      || typeof contentSha256 !== "string"
      || !SHA256_PATTERN.test(contentSha256)
      || typeof refDigest !== "string"
      || !SHA256_PATTERN.test(refDigest)
      || !Number.isSafeInteger(start)
      || start < 0
      || start > RESULT_LAB_BOUNDS.maxResultBytes
      || !Number.isSafeInteger(pageBytes)
      || pageBytes < 1
      || pageBytes > RESULT_LAB_BOUNDS.maxPageBytes) {
    return null;
  }
  return { callerId, binding, contentSha256, refDigest, start, pageBytes };
}

function normalizeMaxBytes(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: RESULT_LAB_BOUNDS.defaultPageBytes };
  }
  if (!Number.isSafeInteger(value)
      || value < 1
      || value > RESULT_LAB_BOUNDS.maxPageBytes) {
    return { ok: false, reason: "max_bytes_bounds" };
  }
  return { ok: true, value };
}

function isContinuationByte(byte) {
  return (byte & 0xc0) === 0x80;
}

function isUtf8Boundary(bytes, index) {
  return index === 0 || index === bytes.length || !isContinuationByte(bytes[index]);
}

function pageEnd(bytes, start, pageBytes) {
  const totalBytes = bytes.length;
  let end = Math.min(start + pageBytes, totalBytes);
  while (end > start && end < totalBytes && isContinuationByte(bytes[end])) {
    end -= 1;
  }
  return end === start ? null : end;
}

function decodeUtf8(bytes) {
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

function readResult(owner, key, request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return result("unsupported_shape", "request_shape");
  }
  const callerId = request.callerId;
  if (!isNonEmptyString(callerId, RESULT_LAB_BOUNDS.maxCallerIdBytes)) {
    return result("unauthorized", "caller_shape");
  }

  const refDecoded = decodeToken(request.resultRef, REF_PREFIX, key);
  if (!refDecoded.ok) return result("integrity_failure", refDecoded.reason);
  const ref = validateRefPayload(refDecoded.payload);
  if (!ref) return result("unsupported_shape", "result_ref_shape");
  if (ref.callerId !== callerId) return result("unauthorized", "caller_binding");

  let start = 0;
  let pageLimit = normalizeMaxBytes(request.maxBytes);
  if (request.cursor !== undefined && request.cursor !== null) {
    const cursorDecoded = decodeToken(request.cursor, CURSOR_PREFIX, key);
    if (!cursorDecoded.ok) return result("integrity_failure", cursorDecoded.reason);
    const cursor = validateCursorPayload(cursorDecoded.payload);
    if (!cursor) return result("unsupported_shape", "cursor_shape");
    if (cursor.callerId !== callerId) return result("unauthorized", "cursor_caller_binding");
    const refDigest = sha256Hex(Buffer.from(request.resultRef, "utf8"));
    if (cursor.refDigest !== refDigest) {
      return result("cursor_mismatch", "cursor_reference_binding");
    }
    if (!bindingsEqual(cursor.binding, ref.binding)) {
      return result("cursor_mismatch", "cursor_identity_binding");
    }
    if (cursor.contentSha256 !== ref.contentSha256) {
      return result("cursor_mismatch", "cursor_content_binding");
    }
    if (request.maxBytes !== undefined
        && request.maxBytes !== null
        && request.maxBytes !== cursor.pageBytes) {
      return result("cursor_mismatch", "max_bytes_conflicts_with_cursor");
    }
    start = cursor.start;
    pageLimit = { ok: true, value: cursor.pageBytes };
  }
  if (!pageLimit.ok) return result("unsupported_shape", pageLimit.reason);

  let ownerRead;
  try {
    ownerRead = owner.read({ callerId, binding: ref.binding });
  } catch {
    return result("unavailable", "owner_error");
  }
  if (!ownerRead || typeof ownerRead !== "object" || Array.isArray(ownerRead)) {
    return result("unavailable", "owner_shape");
  }
  if (ownerRead.status !== "available") {
    const reason = safeReason(ownerRead.reason, "owner_status");
    switch (ownerRead.status) {
      case "pending":
        return result("pending", reason);
      case "unavailable":
        return result("unavailable", reason);
      case "expired":
        return result("expired", reason);
      case "unsupported_shape":
        return result("unsupported_shape", reason);
      case "unauthorized":
        return result("unauthorized", reason);
      case "cursor_mismatch":
        return result("cursor_mismatch", reason);
      case "integrity_failure":
        return result("integrity_failure", reason);
      default:
        return result("unsupported_shape", "owner_status");
    }
  }

  const ownerBinding = normalizeBinding(ownerRead.identity);
  if (!ownerBinding) return result("unsupported_shape", "owner_identity_shape");
  if (!bindingsEqual(ownerBinding, ref.binding)) {
    return result("cursor_mismatch", "content_revision_or_identity_changed");
  }
  if (typeof ownerRead.contentSha256 !== "string"
      || !SHA256_PATTERN.test(ownerRead.contentSha256)) {
    return result("unsupported_shape", "owner_hash_shape");
  }
  if (ownerRead.contentSha256 !== ref.contentSha256) {
    return result("integrity_failure", "content_hash_binding");
  }

  let bytes;
  if (Buffer.isBuffer(ownerRead.bytes)) bytes = ownerRead.bytes;
  else if (ownerRead.bytes instanceof Uint8Array) bytes = Buffer.from(ownerRead.bytes);
  else return result("unsupported_shape", "owner_bytes_shape");
  if (bytes.length > RESULT_LAB_BOUNDS.maxResultBytes) {
    return result("unsupported_shape", "result_size");
  }
  if (sha256Hex(bytes) !== ref.contentSha256) {
    return result("integrity_failure", "owner_content_hash");
  }
  if (bytes.length === 0) return result("unavailable", "empty_result");
  if (start > bytes.length) return result("cursor_mismatch", "cursor_out_of_range");
  if (start === bytes.length) {
    // The preceding data page issued this authenticated terminal cursor. It
    // marks the end of the chain without calling a partial data page complete.
    return result("complete", null, {
      byteRange: { start, endExclusive: start, totalBytes: bytes.length },
      nextCursor: null,
      sha256: ref.contentSha256,
      identity: { ...ref.binding },
    });
  }
  if (!isUtf8Boundary(bytes, start)) {
    return result("cursor_mismatch", "cursor_not_utf8_boundary");
  }

  const end = pageEnd(bytes, start, pageLimit.value);
  if (end === null) {
    return result("unsupported_shape", "max_bytes_too_small_for_code_point");
  }
  const pageBytes = bytes.subarray(start, end);
  const pageText = decodeUtf8(pageBytes);
  if (pageText === null) return result("integrity_failure", "page_utf8");

  const totalBytes = bytes.length;
  const complete = start === 0 && end === totalBytes;
  const nextCursor = !complete
    ? encodeToken(CURSOR_PREFIX, {
      v: TOKEN_VERSION,
      kind: "result-cursor",
      callerId,
      binding: { ...ref.binding },
      contentSha256: ref.contentSha256,
      refDigest: sha256Hex(Buffer.from(request.resultRef, "utf8")),
      start: end,
      pageBytes: pageLimit.value,
    }, key)
    : null;
  return result(complete ? "complete" : "available", null, {
    bytes: pageText,
    byteRange: { start, endExclusive: end, totalBytes },
    nextCursor,
    sha256: ref.contentSha256,
    identity: { ...ref.binding },
  });
}

export function createResultReadbackLab({ owner, integrityKey } = {}) {
  if (!owner || typeof owner.read !== "function") {
    throw new TypeError("owner.read is required");
  }
  const key = normalizeIntegrityKey(integrityKey);
  return Object.freeze({
    read(request) {
      return readResult(owner, key, request);
    },
  });
}

export function issueLabResultRef({
  callerId,
  identity,
  contentSha256,
  integrityKey,
} = {}) {
  const key = normalizeIntegrityKey(integrityKey);
  if (!isNonEmptyString(callerId, RESULT_LAB_BOUNDS.maxCallerIdBytes)) {
    throw new TypeError("callerId is outside the lab bound");
  }
  const binding = normalizeBinding(identity);
  if (!binding) throw new TypeError("identity is outside the lab bound");
  if (typeof contentSha256 !== "string" || !SHA256_PATTERN.test(contentSha256)) {
    throw new TypeError("contentSha256 must be lowercase SHA-256 hex");
  }
  return encodeToken(REF_PREFIX, {
    v: TOKEN_VERSION,
    kind: "result-ref",
    callerId,
    binding,
    contentSha256,
  }, key);
}

// Lab-only reconstruction check. A paginated final page is deliberately
// `available`, not `complete`; this helper is the only place that upgrades a
// gap-free page set to whole-result completeness.
export function reconstructLabPages(pages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    return result("unavailable", "no_pages");
  }
  const first = pages[0];
  if (!first || typeof first !== "object"
      || !first.byteRange
      || !Number.isSafeInteger(first.byteRange.totalBytes)
      || first.byteRange.totalBytes < 1
      || typeof first.sha256 !== "string"
      || !SHA256_PATTERN.test(first.sha256)) {
    return result("unsupported_shape", "page_shape");
  }
  const totalBytes = first.byteRange.totalBytes;
  const expectedSha256 = first.sha256;
  const expectedIdentity = first.identity;
  if (!expectedIdentity || typeof expectedIdentity !== "object"
      || Array.isArray(expectedIdentity)) {
    return result("unsupported_shape", "page_identity");
  }
  let offset = 0;
  const chunks = [];
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    if (!page || typeof page !== "object"
        || (page.status !== "available" && page.status !== "complete")) {
      return result("unsupported_shape", "page_status");
    }
    if (!page.byteRange
        || page.byteRange.start !== offset
        || !Number.isSafeInteger(page.byteRange.endExclusive)
        || page.byteRange.endExclusive <= offset
        || page.byteRange.endExclusive > totalBytes
        || page.byteRange.totalBytes !== totalBytes) {
      return result("cursor_mismatch", "page_range");
    }
    if (page.sha256 !== expectedSha256) {
      return result("integrity_failure", "page_hash_binding");
    }
    if (!bindingsEqual(page.identity, expectedIdentity)) {
      return result("cursor_mismatch", "page_identity_binding");
    }
    if (typeof page.bytes !== "string") {
      return result("unsupported_shape", "page_bytes");
    }
    const chunk = Buffer.from(page.bytes, "utf8");
    if (chunk.length !== page.byteRange.endExclusive - page.byteRange.start) {
      return result("integrity_failure", "page_length");
    }
    const isLast = index === pages.length - 1;
    const reachesTotal = page.byteRange.endExclusive === totalBytes;
    if (!isLast && !isNonEmptyString(page.nextCursor, RESULT_LAB_BOUNDS.maxTokenBytes)) {
      return result("cursor_mismatch", "missing_next_cursor");
    }
    if (isLast && reachesTotal && page.status === "complete" && page.nextCursor !== null) {
      return result("cursor_mismatch", "unexpected_next_cursor");
    }
    if ((page.status === "available" || !reachesTotal)
        && !isNonEmptyString(page.nextCursor, RESULT_LAB_BOUNDS.maxTokenBytes)) {
      return result("cursor_mismatch", "missing_next_cursor");
    }
    if (page.status === "complete"
        && (pages.length !== 1 || page.byteRange.start !== 0 || page.byteRange.endExclusive !== totalBytes)) {
      return result("cursor_mismatch", "complete_page_is_partial");
    }
    chunks.push(chunk);
    offset = page.byteRange.endExclusive;
  }
  if (offset !== totalBytes) {
    return result("available", "incomplete_reconstruction", {
      byteRange: { start: 0, endExclusive: offset, totalBytes },
    });
  }
  const bytes = Buffer.concat(chunks);
  if (sha256Hex(bytes) !== expectedSha256) {
    return result("integrity_failure", "reconstruction_hash");
  }
  return result("complete", null, {
    bytes: bytes.toString("utf8"),
    sha256: expectedSha256,
    byteRange: { start: 0, endExclusive: totalBytes, totalBytes },
  });
}
