import { createHash } from "node:crypto";

const SECRET_KEY = /(?:authorization|cookie|credential|password|secret|token|api[_-]?key)/i;
const SECRET_VALUE_PATTERNS = [
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, replacement: "<redacted>" },
  { pattern: /\b(?:sk|rk|pk)-(?:proj-)?[A-Za-z0-9_-]{12,}\b/g, replacement: "<redacted>" },
  { pattern: /\bgh[opusr]_[A-Za-z0-9]{20,}\b/g, replacement: "<redacted>" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "<redacted>" },
  {
    pattern: /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*)[^\s,;]+/gi,
    replacement: "$1<redacted>",
  },
];
const DEFAULT_MAX_BYTES = 16 * 1024;

export class AcpEvidenceError extends Error {
  constructor(message) {
    super(message);
    this.name = "AcpEvidenceError";
    this.code = "INVALID_EVIDENCE";
  }
}

function summarizeString(value) {
  return Object.freeze({ type: "string", bytes: Buffer.byteLength(value), omitted: true });
}

function sanitize(value, ancestors, allowedKeys, allowedStrings) {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    const sanitized = SECRET_VALUE_PATTERNS.reduce(
      (sanitized, { pattern, replacement }) => sanitized.replace(pattern, replacement),
      value,
    );
    if (sanitized !== value) return "<redacted>";
    if (allowedStrings.has(value)) return value;
    return summarizeString(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new AcpEvidenceError("evidence numbers must be finite");
    return value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new AcpEvidenceError("cyclic evidence is not supported");
    ancestors.add(value);
    const result = value.map((entry) => sanitize(entry, ancestors, allowedKeys, allowedStrings));
    ancestors.delete(value);
    return result;
  }
  if (typeof value === "object") {
    if (ancestors.has(value)) throw new AcpEvidenceError("cyclic evidence is not supported");
    ancestors.add(value);
    const result = Object.create(null);
    let omittedProperties = 0;
    for (const key of Object.keys(value).sort()) {
      if (!allowedKeys.has(key)) {
        omittedProperties += 1;
        continue;
      }
      result[key] = SECRET_KEY.test(key)
        ? "<redacted>"
        : sanitize(value[key], ancestors, allowedKeys, allowedStrings);
    }
    if (omittedProperties > 0) result._omittedProperties = omittedProperties;
    ancestors.delete(value);
    return result;
  }
  throw new AcpEvidenceError(`unsupported evidence value: ${typeof value}`);
}

function utf8Prefix(value, maxBytes) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
    } catch {
      end -= 1;
    }
  }
  return "";
}

export function normalizeEvidence(value, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 256) {
    throw new AcpEvidenceError("maxBytes must be an integer of at least 256");
  }
  const allowedKeys = new Set(options.allowedKeys ?? []);
  const allowedStrings = new Set(options.allowedStrings ?? []);
  if (
    allowedKeys.size > 128
    || [...allowedKeys].some((entry) => typeof entry !== "string" || entry.length > 128)
  ) {
    throw new AcpEvidenceError("allowedKeys must contain at most 128 bounded strings");
  }
  if (
    allowedStrings.size > 128
    || [...allowedStrings].some((entry) => typeof entry !== "string" || entry.length > 128)
  ) {
    throw new AcpEvidenceError("allowedStrings must contain at most 128 bounded strings");
  }
  const canonical = JSON.stringify(sanitize(value, new WeakSet(), allowedKeys, allowedStrings));
  const retained = utf8Prefix(canonical, maxBytes);
  return Object.freeze({
    originalBytes: Buffer.byteLength(canonical),
    retainedBytes: Buffer.byteLength(retained),
    truncated: retained !== canonical,
    truncationReason: retained !== canonical ? "MAX_BYTES" : null,
    redactedSha256: createHash("sha256").update(canonical).digest("hex"),
    retainedSha256: createHash("sha256").update(retained).digest("hex"),
    preview: retained,
  });
}
