import { createHash } from "node:crypto";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export function exactOneLineContent(bytes, expectedLine) {
  if (!Buffer.isBuffer(bytes) || typeof expectedLine !== "string" || expectedLine.includes("\n")) {
    return null;
  }
  const withoutNewline = Buffer.from(expectedLine, "utf8");
  const withNewline = Buffer.from(`${expectedLine}\n`, "utf8");
  if (!bytes.equals(withoutNewline) && !bytes.equals(withNewline)) return null;
  return Object.freeze({ sha256: sha256(bytes), sizeBytes: bytes.length, trailingNewline: bytes.equals(withNewline) });
}
