// Project one literal Pi API key into a private, isolated ACP run root.
// Environment variable references in $NAME and ${NAME} form are resolved
// through the owner process environment. Command-backed keys are never evaluated.

import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { isValidPiProviderId, parseHttpsAuthority, resolveApiKeyMaterial, sanitizeModelConfig } from "./host-pi-api-key-providers.mjs";
const MAX_AUTH_FILE_BYTES = 256 * 1024;
const MAX_KEY_BYTES = 64 * 1024;

export async function projectPiApiKeyCredential({ authFile, runRoot, providerId, env = process.env,
  expectedProvider = null } = {}) {
  if (typeof authFile !== "string" || !path.isAbsolute(authFile) ||
      typeof runRoot !== "string" || !path.isAbsolute(runRoot) ||
      !isValidPiProviderId(providerId)) {
    throw new TypeError("Pi API-key projection requires exact paths and provider");
  }
  const [runInfo, runPath] = await Promise.all([
    stat(runRoot), realpath(runRoot),
  ]);
  if (runPath !== runRoot || !runInfo.isDirectory() || runInfo.uid !== process.getuid() ||
      (runInfo.mode & 0o077) !== 0) {
    throw new Error("Pi API-key source or isolated run root is not private and exact");
  }

  let credential = null;
  try {
    const authLstat = await lstat(authFile);
    const authPath = await realpath(authFile);
    if (authPath !== authFile || !authLstat.isFile() || authLstat.isSymbolicLink() ||
        authLstat.uid !== process.getuid() || (authLstat.mode & 0o077) !== 0 ||
        authLstat.size > MAX_AUTH_FILE_BYTES) {
      throw new Error("Pi API-key source or isolated run root is not private and exact");
    }
    const handle = await open(authFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const openedInfo = await handle.stat();
      if (!openedInfo.isFile() || openedInfo.dev !== authLstat.dev ||
          openedInfo.ino !== authLstat.ino || openedInfo.uid !== process.getuid() ||
          (openedInfo.mode & 0o077) !== 0 || openedInfo.size > MAX_AUTH_FILE_BYTES) {
        throw new Error("Pi API-key source changed before projection");
      }
      try {
        const buf = Buffer.alloc(MAX_AUTH_FILE_BYTES + 1);
        const { bytesRead } = await handle.read(buf, 0, MAX_AUTH_FILE_BYTES + 1, 0);
        if (bytesRead > MAX_AUTH_FILE_BYTES) {
          throw new Error("Pi API-key source changed before projection");
        }
        const stored = JSON.parse(buf.toString("utf8", 0, bytesRead));
        const rawCred = stored?.[providerId];
        if (rawCred && typeof rawCred === "object" && !Array.isArray(rawCred)) {
          if (rawCred.type === "api_key" && typeof rawCred.key === "string") {
            const resolved = resolveApiKeyMaterial(rawCred.key, env);
            if (resolved) {
              credential = { type: "api_key", key: resolved };
            }
          }
        }
      } catch (err) {
        if (err.message.includes("changed before projection")) throw err;
        throw new Error("Pi API-key source is not valid JSON");
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  if (!credential || expectedProvider !== null) {
    const modelsFile = path.join(path.dirname(authFile), "models.json");
    let mProvider = null;
    try {
      const modelsLstat = await lstat(modelsFile);
      const modelsPath = await realpath(modelsFile);
      if (modelsPath !== modelsFile || !modelsLstat.isFile() || modelsLstat.isSymbolicLink() ||
          modelsLstat.uid !== process.getuid() || (modelsLstat.mode & 0o022) !== 0 ||
          modelsLstat.size > MAX_AUTH_FILE_BYTES) throw new Error("Pi model configuration is unsafe");
      const mHandle = await open(modelsFile, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const openedInfo = await mHandle.stat();
        if (!openedInfo.isFile() || openedInfo.dev !== modelsLstat.dev ||
            openedInfo.ino !== modelsLstat.ino || openedInfo.uid !== process.getuid() ||
            (openedInfo.mode & 0o022) !== 0 || openedInfo.size > MAX_AUTH_FILE_BYTES)
          throw new Error("Pi model configuration changed before projection");
        const mBuf = Buffer.alloc(MAX_AUTH_FILE_BYTES + 1);
        const { bytesRead } = await mHandle.read(mBuf, 0, MAX_AUTH_FILE_BYTES + 1, 0);
        if (bytesRead > MAX_AUTH_FILE_BYTES) throw new Error("Pi model configuration is too large");
        const mData = JSON.parse(mBuf.toString("utf8", 0, bytesRead));
        mProvider = mData?.providers?.[providerId] ?? null;
      } finally { await mHandle.close(); }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (expectedProvider !== null) {
      if (expectedProvider?.id !== providerId || typeof expectedProvider.authority !== "string" ||
          (mProvider?.baseUrl !== undefined && parseHttpsAuthority(mProvider.baseUrl) !== expectedProvider.authority) ||
          JSON.stringify(mProvider ? sanitizeModelConfig(mProvider, expectedProvider.authority) : null) !==
            JSON.stringify(expectedProvider.modelConfig ?? null))
        throw new Error("Pi provider configuration changed before credential projection");
    }
    if (!credential && mProvider && typeof mProvider.apiKey === "string") {
      const resolved = resolveApiKeyMaterial(mProvider.apiKey, env);
      if (resolved) credential = { type: "api_key", key: resolved };
    }
  }
  if (!credential || typeof credential !== "object" || Array.isArray(credential) ||
      Object.keys(credential).sort().join(",") !== "key,type" ||
      credential.type !== "api_key" || typeof credential.key !== "string" ||
      credential.key.length === 0 || Buffer.byteLength(credential.key, "utf8") > MAX_KEY_BYTES ||
      credential.key.startsWith("!") ||
      /[\x00-\x1f\x7f]/.test(credential.key)) {
    throw new Error("Pi literal API key is not available for this provider");
  }
  const agentDir = path.join(runRoot, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const agentInfo = await stat(agentDir);
  if (await realpath(agentDir) !== agentDir || !agentInfo.isDirectory() ||
      agentInfo.uid !== process.getuid() || (agentInfo.mode & 0o077) !== 0) {
    throw new Error("Pi projected credential directory is not private and exact");
  }
  const destination = path.join(agentDir, "auth.json");
  await writeFile(destination, JSON.stringify({ [providerId]: { type: "api_key", key: credential.key } }),
    { mode: 0o600, flag: "wx" });
  return Object.freeze({ destination, providerId, authType: "api_key" });
}
