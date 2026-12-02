// Apply the user-local Mistral route only on the next Community launch.
import https from "node:https";
import { constants, lstatSync, openSync, closeSync, fstatSync, readFileSync, writeFileSync,
  fsyncSync, fchmodSync, renameSync, unlinkSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";

const COMPAT_KEY = "MISTRAL_COMPAT_BRIDGE_API_KEY";

function privateDirectory(directory) {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      (info.mode & 0o777) !== 0o700) throw Error("invalid private directory");
}

function readOwnedFile(file, maximum) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || ![0o400, 0o600].includes(info.mode & 0o777) ||
        info.size < 1 || info.size > maximum) throw Error("invalid private file");
    return { bytes: readFileSync(fd), info };
  } finally { closeSync(fd); }
}

const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export function prepareMistralConfiguration(text, port, pending) {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw Error("invalid bridge port");
  const config = JSON.parse(text);
  if (!config || config.version !== 1 || !Array.isArray(config.providers)) throw Error("invalid provider configuration");
  const inspectNumbers = value => {
    if (typeof value === "number" && !Number.isSafeInteger(value)) throw Error("unsafe configuration number");
    if (value && typeof value === "object") for (const child of Object.values(value)) inspectNumbers(child);
  };
  inspectNumbers(config);
  const matches = config.providers.filter(provider => provider?.id === "mistral");
  if (matches.length !== 1 || !matches[0].api || typeof matches[0].api !== "object" || Array.isArray(matches[0].api)) throw Error("invalid Mistral provider");
  const api = matches[0].api;
  const target = `https://127.0.0.1:${port}/v1`;
  if (api.base_url === target && api.env_key === COMPAT_KEY) return { state: "active", text };
  if (!pending) return { state: "disabled", text };
  if (typeof api.base_url !== "string" || api.base_url.replace(/\/$/, "") !== "https://api.mistral.ai/v1" ||
      api.env_key !== "MISTRAL_API_KEY") throw Error("Mistral provider changed");
  api.base_url = target;
  api.env_key = COMPAT_KEY;
  const updated = JSON.stringify(config, null, 2) + "\n";
  if (Buffer.byteLength(updated) > 65536) throw Error("provider configuration too large");
  return { state: "changed", text: updated };
}

function checkHealth(port, cert, token) {
  return new Promise((resolve, reject) => {
    const request = https.get({ hostname: "127.0.0.1", port, path: "/health", ca: cert,
      headers: { authorization: `Bearer ${token}` }, agent: false, timeout: 2500 }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; if (body.length > 1024) response.destroy(Error("bridge health unavailable")); });
      response.on("error", reject);
      response.on("aborted", () => reject(Error("bridge health unavailable")));
      response.on("end", () => {
        try { if (response.statusCode !== 200 || JSON.parse(body).ready !== true) throw Error(); resolve(); }
        catch { reject(Error("bridge health unavailable")); }
      });
    });
    request.on("timeout", () => request.destroy());
    request.on("error", reject);
  });
}

export async function activateMistralCompatibility({ state, configFile, keys }) {
  if (!path.isAbsolute(state) || !path.isAbsolute(configFile) || !path.isAbsolute(keys)) throw Error("invalid activation paths");
  privateDirectory(state);
  const configDirectory = lstatSync(path.dirname(configFile));
  if (!configDirectory.isDirectory() || configDirectory.isSymbolicLink() ||
      configDirectory.uid !== process.getuid() || (configDirectory.mode & 0o022) !== 0) {
    throw Error("invalid provider configuration directory");
  }
  const settings = JSON.parse(readOwnedFile(path.join(state, "settings.json"), 4096).bytes.toString("utf8"));
  if (!settings || settings.version !== 1 || Object.keys(settings).sort().join(",") !== "port,version") {
    throw Error("invalid bridge settings");
  }
  let pending = false;
  const pendingFile = path.join(state, "pending");
  try {
    if (readOwnedFile(pendingFile, 64).bytes.toString("utf8") !== "enable-v1\n") throw Error("invalid pending activation");
    pending = true;
  }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const original = readOwnedFile(configFile, 65536);
  const prepared = prepareMistralConfiguration(original.bytes.toString("utf8"), settings.port, pending);
  if (prepared.state === "disabled") return "disabled";
  privateDirectory(keys);
  const token = readOwnedFile(path.join(keys, COMPAT_KEY), 4096).bytes.toString("utf8").trim();
  if (!token || /\s/.test(token)) throw Error("bridge credential unavailable");
  const cert = readOwnedFile(path.join(state, "cert.pem"), 16384).bytes;
  await checkHealth(settings.port, cert, token);
  if (prepared.state === "active") {
    if (pending) unlinkSync(pendingFile);
    return "active";
  }
  const backup = path.join(state, `provider-before-${digest(original.bytes)}.json`);
  try { writeFileSync(backup, original.bytes, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if (error.code !== "EEXIST" || digest(readOwnedFile(backup, 65536).bytes) !== digest(original.bytes)) throw error;
  }
  const tmp = path.join(path.dirname(configFile), `.mistral-compat-${randomBytes(12).toString("hex")}.tmp`);
  let created = false;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    try { writeFileSync(fd, prepared.text); fchmodSync(fd, original.info.mode & 0o777); fsyncSync(fd); }
    finally { closeSync(fd); }
    const current = readOwnedFile(configFile, 65536);
    if (current.info.dev !== original.info.dev || current.info.ino !== original.info.ino ||
        digest(current.bytes) !== digest(original.bytes)) throw Error("provider configuration changed");
    renameSync(tmp, configFile); created = false;
    if (digest(readOwnedFile(configFile, 65536).bytes) !== digest(Buffer.from(prepared.text))) {
      throw Error("provider configuration readback failed");
    }
    unlinkSync(pendingFile);
    return "active";
  } finally { if (created) unlinkSync(tmp); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const state = process.env.CODEX_MISTRAL_COMPAT_STATE;
    const keys = process.env.CODEX_MISTRAL_PROVIDER_KEYS;
    const home = process.env.CODEX_HOME || path.join(process.env.HOME, ".codex");
    if (!state || !keys || !home || !path.isAbsolute(home)) throw Error("missing activation paths");
    if (await activateMistralCompatibility({ state, keys, configFile: path.join(home, "desktop-model-providers.json") }) === "disabled") {
      process.exitCode = 2;
    }
  } catch {
    console.error("Mistral compatibility activation failed; check the local bridge.");
    process.exitCode = 1;
  }
}
