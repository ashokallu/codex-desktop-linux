// The Antigravity closure receipt, provenance.json, in its one canonical byte
// form. The AGY admission revision hashes this file's bytes, so a receipt
// holding the right facts in another serialization moves the revision and the
// shipped signed record stops matching. The form is the one the original
// admission wrote: keys sorted, one space after each colon and comma, one
// trailing newline (Python's json.dumps with sort_keys=True, plus "\n").
export const RECEIPT_KEYS = Object.freeze(["archiveSha256", "archiveSize", "helperSha256", "platform",
  "registryId", "schemaVersion", "serverSha256", "sourceUrl", "version"]);

export function canonicalReceipt(fields) {
  const sorted = Object.fromEntries(Object.keys(fields).sort().map((key) => [key, fields[key]]));
  const body = Object.entries(sorted).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(", ");
  return `{${body}}\n`;
}

// True when the file's bytes are exactly the canonical form of its own facts.
export function receiptIsCanonical(text) {
  try { return text === canonicalReceipt(JSON.parse(text)); } catch { return false; }
}
