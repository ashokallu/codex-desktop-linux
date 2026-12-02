// Active OpenCode SQLite OAuth credential reader for candidate admission.
// Only the selected provider's fresh access is returned; refresh stays home.

import { execFile } from "node:child_process";
import { lstat, realpath, readlink } from "node:fs/promises";
import { promisify } from "node:util";

import { requireFreshOpenCodeOauthEntry } from "./host-opencode-oauth-candidate.mjs";
import { resolveSystemExecutable } from "./host-system-runtime.mjs";

const execFileAsync = promisify(execFile);
const MAX_ROW_BYTES = 262_144;
const PROVIDERS = Object.freeze(["xai", "openai", "opencode"]);

export async function resolveTrustedOpenCodeSqlite() {
  return resolveSystemExecutable('sqlite3', { trustedSystem: true });
}

async function requireStoreIdentity(dbPath) {
  if (typeof dbPath !== "string" || !dbPath.startsWith("/") ||
      await realpath(dbPath) !== dbPath) {
    throw new Error("OpenCode OAuth credential store identity is unavailable");
  }
  const database = await lstat(dbPath);
  if (!database.isFile() || database.isSymbolicLink() ||
      database.uid !== process.getuid() || database.size < 1) {
    throw new Error("OpenCode OAuth credential store identity mismatch");
  }
  return database;
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.size === right.size;
}

export async function readActiveOpenCodeOauthAccess(providerId, dbPath,
  nowMs = Date.now()) {
  if (!PROVIDERS.includes(providerId)) {
    throw new TypeError("OpenCode active OAuth provider is not allowed");
  }
  const before = await requireStoreIdentity(dbPath);
  const [bwrap, sqlite] = await Promise.all([
    resolveSystemExecutable('bwrap'), resolveTrustedOpenCodeSqlite(),
  ]);
  const sidecars = [];
  for (const suffix of ['-wal', '-shm']) {
    const file = dbPath + suffix;
    let st;
    try { st = await lstat(file); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid() || await realpath(file) !== file)
      throw Error('OpenCode OAuth credential sidecar identity mismatch');
    sidecars.push({ file, suffix, st });
  }
  const hostNet = await readlink('/proc/self/ns/net');
  let stdout;
  try {
    ({ stdout } = await execFileAsync(bwrap,
      ['--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-net',
        '--unshare-ipc', '--unshare-uts', '--clearenv', '--proc', '/proc', '--dev', '/dev',
        '--tmpfs', '/tmp', '--tmpfs', '/sandbox-home', '--dir', '/store', '--dir', '/opt',
        '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
        '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
        '--ro-bind', sqlite, '/opt/sqlite3',
        '--ro-bind', dbPath, '/store/opencode.db',
        ...sidecars.flatMap(row => ['--ro-bind', row.file, '/store/opencode.db' + row.suffix]),
        '--setenv', 'HOME', '/sandbox-home', '--setenv', 'LANG', 'C.UTF-8',
        '--chdir', '/sandbox-home', '--', '/bin/sh', '-c',
        'printf "SUBSCRIPTION_SQLITE_NETNS="; /usr/bin/readlink /proc/self/ns/net; exec "$@"',
        'credential-reader', '/opt/sqlite3', '-init', '/dev/null', '-readonly', '-batch', '-noheader', '/store/opencode.db',
        `select hex(value) from credential where integration_id='${providerId}' and active=1 limit 2;`],
      { timeout: 5_000, maxBuffer: MAX_ROW_BYTES * 4 + 16,
        env: { LANG: "C.UTF-8", PATH: "/usr/bin:/bin" } }));
  } catch {
    throw new Error("OpenCode active OAuth credential could not be read");
  }
  // The trusted shell prints this before exec. No host relay or provider socket
  // is mounted, and PID namespace exit reaps every descendant of this reader.
  const newline = stdout.indexOf('\n'), namespace = stdout.slice(0, newline);
  if (newline < 0 || !/^SUBSCRIPTION_SQLITE_NETNS=net:\[[0-9]+\]$/.test(namespace) ||
      namespace.slice('SUBSCRIPTION_SQLITE_NETNS='.length) === hostNet)
    throw Error('OpenCode OAuth credential reader network isolation is unproven');
  stdout = stdout.slice(newline + 1);
  const after = await lstat(dbPath);
  if (!sameIdentity(before, after) || after.isSymbolicLink() || !after.isFile()) {
    throw new Error("OpenCode active OAuth credential store changed while reading");
  }
  for (const row of sidecars) {
    const current = await lstat(row.file);
    if (!sameIdentity(row.st, current) || current.isSymbolicLink() || !current.isFile())
      throw Error('OpenCode active OAuth credential sidecar changed while reading');
  }
  const rows = stdout.trim().split(/\r?\n/);
  if (rows.length !== 1 || !/^[0-9A-F]{2,524288}$/.test(rows[0]) ||
      rows[0].length % 2 !== 0) {
    throw new Error("OpenCode has no single bounded active OAuth credential");
  }
  let value;
  try { value = JSON.parse(Buffer.from(rows[0], "hex").toString("utf8")); }
  catch { throw new Error("OpenCode active OAuth credential is malformed"); }
  const entry = providerId === "openai"
    ? { ...value, accountId: value?.metadata?.accountID } : value;
  return requireFreshOpenCodeOauthEntry(providerId, entry, nowMs);
}
