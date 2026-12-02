// Source-only Pi Meta subscription credential boundary. This does not admit a
// model or start a provider call; the Pi runtime owns session and process life.

import { mkdir, open, realpath, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

const MIN_REMAINING_MS = 10 * 60_000;
const MAX_AUTH_FILE_BYTES = 256 * 1024;
const MAX_TOKEN_BYTES = 64 * 1024;

function exactToken(value) {
  return typeof value === "string" && value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_TOKEN_BYTES;
}

export async function projectPiMetaCredential({ authFile, runRoot, now = Date.now() } = {}) {
  if (typeof authFile !== "string" || !path.isAbsolute(authFile) ||
      typeof runRoot !== "string" || !path.isAbsolute(runRoot) ||
      !Number.isFinite(now)) {
    throw new TypeError("Pi Meta credential projection requires exact paths and clock");
  }
  const [sourceInfo, sourcePath, runInfo, runPath] = await Promise.all([
    stat(authFile), realpath(authFile), stat(runRoot), realpath(runRoot),
  ]);
  if (sourcePath !== authFile || !sourceInfo.isFile() || sourceInfo.uid !== process.getuid() ||
      (sourceInfo.mode & 0o077) !== 0 || sourceInfo.size > MAX_AUTH_FILE_BYTES ||
      runPath !== runRoot || !runInfo.isDirectory() || runInfo.uid !== process.getuid() ||
      (runInfo.mode & 0o077) !== 0) {
    throw new Error("Pi Meta auth source or isolated run root is not private and exact");
  }
  const handle = await open(authFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  let stored;
  try {
    const openedInfo = await handle.stat();
    if (!openedInfo.isFile() || openedInfo.dev !== sourceInfo.dev ||
        openedInfo.ino !== sourceInfo.ino || openedInfo.uid !== process.getuid() ||
        (openedInfo.mode & 0o077) !== 0 || openedInfo.size > MAX_AUTH_FILE_BYTES) {
      throw new Error("Pi Meta auth source is not private and exact");
    }
    try { stored = JSON.parse(await handle.readFile({ encoding: "utf8" })); }
    catch { throw new Error("Pi Meta auth source is not valid JSON"); }
  } finally { await handle.close(); }
  const credential = stored?.meta;
  if (!credential || typeof credential !== "object" || Array.isArray(credential) ||
      Object.keys(credential).sort().join(",") !== "access,expires,refresh,type" ||
      credential.type !== "oauth" || !exactToken(credential.access) ||
      !exactToken(credential.refresh) || !Number.isFinite(credential.expires) ||
      credential.expires < now + MIN_REMAINING_MS) {
    throw new Error("Pi Meta subscription OAuth credential is not ready for a bounded turn");
  }
  const agentDir = path.join(runRoot, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const agentInfo = await stat(agentDir);
  if (await realpath(agentDir) !== agentDir || !agentInfo.isDirectory() ||
      agentInfo.uid !== process.getuid() || (agentInfo.mode & 0o077) !== 0) {
    throw new Error("Pi Meta projected credential directory is not private and exact");
  }
  const destination = path.join(agentDir, "auth.json");
  // Pi's OAuth auth schema requires a refresh string even for an unexpired
  // access token. Project an empty sentinel, never the host refresh secret.
  // The bridge allows only api.meta.ai:443, so this isolated role cannot
  // reach any token-rotation endpoint to rotate tokens.
  await writeFile(destination, JSON.stringify({ meta: { ...credential, refresh: "" } }),
    { mode: 0o600, flag: "wx" });
  return Object.freeze({ destination, providerId: "meta", authType: "oauth",
    remainingMsAtProjection: credential.expires - now });
}
