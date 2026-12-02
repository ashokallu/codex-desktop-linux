import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { resolveProjectSqlite } from "./opencode-shell-broker.mjs";

const execFileAsync = promisify(execFile);

export async function readActiveOpenRouterCredential(dbPath) {
  if (typeof dbPath !== "string" || !dbPath.startsWith("/"))
    throw new TypeError("OpenCode credential store requires an absolute path");
  const [resolvedDb, dbInfo, sqlite] = await Promise.all([
    realpath(dbPath), lstat(dbPath), resolveProjectSqlite(),
  ]);
  if (resolvedDb !== dbPath || !dbInfo.isFile() || dbInfo.isSymbolicLink() ||
      dbInfo.uid !== process.getuid()) {
    throw new Error("OpenCode credential-store or reader identity mismatch");
  }
  let stdout;
  try {
    ({ stdout } = await execFileAsync(sqlite, ["-init", "/dev/null", "-readonly", "-batch", "-noheader", dbPath,
      "select hex(json_extract(value,'$.key')) from credential where integration_id='openrouter' and active=1 and json_extract(value,'$.type')='key';"],
    { timeout: 5_000, maxBuffer: 140_000, env: { LANG: "C.UTF-8", PATH: "/usr/bin:/bin" } }));
  } catch {
    throw new Error("OpenCode active OpenRouter credential could not be read");
  }
  const encoded = stdout.trim();
  if (!/^[0-9A-F]{2,131072}$/.test(encoded) || encoded.length % 2 !== 0)
    throw new Error("OpenCode has no single bounded active OpenRouter API credential");
  const key = Buffer.from(encoded, "hex").toString("utf8");
  if (!key || key.includes("\0") || Buffer.byteLength(key) > 65_536)
    throw new Error("OpenCode active OpenRouter credential is invalid");
  return Object.freeze({ type: "key", key });
}
