// Host-side Muse credential and loopback-relay helpers. The credential never
// enters a Muse process: the runtime writes a synthetic key into the private
// Muse home and points `settings.endpoint_transport.base_url` at a loopback
// port that relays to the broker's Unix socket, where the real key is added.
import { lstat, readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const MUSE_SYNTHETIC_KEY_PREFIX = "muse-acp-synthetic-";
const MAX_AUTH_BYTES = 64 * 1024;

export function defaultMuseAuthFile(env = process.env) {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME : path.join(os.homedir(), ".config");
  return path.join(base, "muse", "auth.json");
}

// Reads `providers.meta` from a private, owner-only regular file.
// Returns the provider object only; callers must not log or persist secrets.
async function readMuseMetaAuth(authFile = defaultMuseAuthFile()) {
  const info = await lstat(authFile);
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      (info.mode & 0o077) !== 0 || info.size <= 0 || info.size > MAX_AUTH_BYTES) {
    throw new Error("Muse auth file must be a private owner-only regular file");
  }
  return JSON.parse(await readFile(authFile, "utf8"))?.providers?.meta ?? {};
}

const wellFormedSecret = value => typeof value === "string" && value.length >= 16 &&
  value.length <= 512 && !/[\s\0]/.test(value);

// Reads `providers.meta.api_key` from a private, owner-only regular file.
// Returns the key string only; callers must not log or persist it.
export async function loadMuseMetaApiKey(authFile = defaultMuseAuthFile()) {
  const key = (await readMuseMetaAuth(authFile))?.api_key;
  if (!wellFormedSecret(key)) {
    throw new Error("Muse Meta API key is missing; run `muse login` or `muse auth set --api-key-stdin`");
  }
  return key;
}

// Selects the route credential from a Meta Account login session or a plain
// API key. Retained with tests for future use; NOT wired into any caller:
// live-proven 2026-10-08 that the OAuth access token is rejected with 401
// invalid_api_key on the /v1/responses API surface the broker uses (the
// 1.4.3 CLI itself never speaks /v1/*; it is an MSP session client, so the
// login session carries no API-surface entitlement). A `mechanism: "oauth"`
// file names an active `muse login` session and must carry a usable
// `access_token`; anything else keeps the historical API-key behavior.
// Returns the opaque credential plus the selected mechanism; callers must
// not log or persist the secret.
export async function loadMuseCredential(authFile = defaultMuseAuthFile()) {
  const meta = await readMuseMetaAuth(authFile);
  if (meta?.mechanism === "oauth") {
    if (!wellFormedSecret(meta?.access_token)) {
      throw new Error("Muse OAuth login session has no usable access token; run `muse login` again");
    }
    return { credential: meta.access_token, mechanism: "oauth" };
  }
  const key = meta?.api_key;
  if (!wellFormedSecret(key)) {
    throw new Error("Muse Meta API key is missing; run `muse login` or `muse auth set --api-key-stdin`");
  }
  return { credential: key, mechanism: "api-key" };
}

// Loopback TCP listener that pipes each connection to a Unix socket. Used
// where no namespace relay (socat) exists yet, e.g. the source live smoke.
export async function startLoopbackRelay({ socketPath, host = "127.0.0.1" }) {
  if (!path.isAbsolute(socketPath ?? "")) throw new Error("Relay requires an absolute socket path");
  const sockets = new Set();
  let accepted = 0;
  const server = net.createServer((client) => {
    accepted += 1;
    sockets.add(client);
    const upstream = net.connect(socketPath);
    const drop = () => { client.destroy(); upstream.destroy(); sockets.delete(client); };
    client.once("error", drop); upstream.once("error", drop);
    client.once("close", drop); upstream.once("close", drop);
    client.pipe(upstream); upstream.pipe(client);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, host, resolve); });
  const { port } = server.address();
  return Object.freeze({
    port,
    baseUrl: `http://${host}:${port}/v1`,
    snapshot: () => ({ port, accepted, open: sockets.size }),
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve({ closed: true, accepted }));
    }),
  });
}
