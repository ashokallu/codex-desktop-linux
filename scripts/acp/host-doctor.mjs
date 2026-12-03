#!/usr/bin/env node
// `codex-desktop-acp doctor`: provider-free, secret-free host diagnosis for
// the ACP agents. It answers "why is this agent not available / not logging in
// / not discoverable on this machine" without sending a prompt, starting a
// login, or printing a token. Every credential check reports existence, mode,
// age, and the earliest expiry it can find; never a value.
//
// Sections: host, system binaries, Node, installed agent CLIs and adapters,
// credentials, and (unless --no-router) the installed host
// inventory. Each check is PASS, WARN, or FAIL with a one-line reason; the
// exit code is 1 when any FAIL exists, else 0.
//
// Usage: host-doctor.mjs [--json] [--no-router] [--feature-dir <dir>] [--core-dir <dir>]

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { resolveToolLayout } from "./tool-layout.mjs";

const execFileAsync = promisify(execFile);
const HOME = os.homedir();
const layout = resolveToolLayout(import.meta.url, process.argv.slice(2), { preferInstalled: true });

function parseArgs(argv) {
  const options = { json: false, router: true };
  for (const arg of argv) {
    if (arg === "--json") options.json = true;
    else if (arg === "--no-router") options.router = false;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

const checks = [];
function record(section, name, status, detail, extra = {}) {
  checks.push({ section, name, status, detail, ...extra });
}
const pass = (s, n, d, e) => record(s, n, "PASS", d, e);
const warn = (s, n, d, e) => record(s, n, "WARN", d, e);
const fail = (s, n, d, e) => record(s, n, "FAIL", d, e);

async function readText(file) { try { return await readFile(file, "utf8"); } catch { return null; } }

async function run(bin, args, { timeoutMs = 15_000, env = process.env } = {}) {
  try {
    const { stdout } = await execFileAsync(bin, args, { timeout: timeoutMs, env, maxBuffer: 1 << 20 });
    return { ok: true, out: stdout.trim() };
  } catch {
    return { ok: false };
  }
}

// Walks a parsed credential JSON and returns only the earliest expiry it can
// find under any key that looks like one, as milliseconds since epoch. Never
// returns or logs any other field.
export function earliestExpiry(value, now = Date.now()) {
  let earliest = null;
  const visit = (node, key) => {
    if (node === null || typeof node !== "object") {
      if (/expir/i.test(key ?? "")) {
        let ms = null;
        if (typeof node === "number" && Number.isFinite(node) && node > 0) ms = node < 1e11 ? node * 1000 : node;
        else if (typeof node === "string" && node.trim() && Number.isFinite(Date.parse(node))) ms = Date.parse(node);
        // 0, null, and empty mean "no expiry recorded", not the epoch.
        if (ms !== null && ms > 0 && (earliest === null || ms < earliest)) earliest = ms;
      }
      return;
    }
    for (const [k, v] of Object.entries(node)) visit(v, k);
  };
  visit(value, null);
  return earliest === null ? null : { at: new Date(earliest).toISOString(), minutesLeft: Math.round((earliest - now) / 60_000) };
}

// Provider map summaries only: entries that declare a credential `type` or
// `auth_mode`. Other shapes (Codex's single-account file, Cursor's token pair)
// contribute nothing here beyond existence, mode, age, and expiry.
export function summarizeCredentialTypes(value) {
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([provider, entry]) => {
    const type = typeof entry?.type === "string" ? entry.type : typeof entry?.auth_mode === "string" ? entry.auth_mode : null;
    return type === null ? [] : [`${provider.replace(/::.*$/, "")}:${type}`];
  });
}

// `scope` narrows the expiry search to the subtree the ACP route actually
// reads (Claude's file also stores unrelated MCP tokens that may be long
// expired); the whole file is still summarised for entry types.
async function credentialFileInfo(section, label, file) {
  try {
    const entry = await lstat(file);
    const info = entry.isSymbolicLink() ? await stat(file).catch(() => null) : entry;
    if (info?.isFile()) return info;
    fail(section, label, "configured credential path does not resolve to a regular file");
  } catch (error) {
    if (error?.code === "ENOENT") {
      warn(section, label, "optional credential file absent; sign in with the harness if needed");
    } else {
      fail(section, label, "could not inspect the configured credential file");
    }
  }
  return null;
}

async function credentialFile(section, label, file, { expiryGateMinutes = null, scope = (parsed) => parsed } = {}) {
  const info = await credentialFileInfo(section, label, file);
  if (!info) return;
  let parsed;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    fail(section, label, "could not read the configured credential file as JSON");
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(section, label, "configured credential JSON must be an object");
    return;
  }
  const mode = info.mode & 0o777;
  const ageHours = Math.round((Date.now() - info.mtimeMs) / 3_600_000);
  const details = [`mode ${mode.toString(8)}`, `modified ${ageHours} h ago`];
  let status = "PASS";
  if (mode & 0o077) { status = "WARN"; details.push("readable by group or others; expected 0600"); }
  const types = summarizeCredentialTypes(parsed);
  if (types.length && types.length <= 12) details.push(`entries ${types.join(", ")}`);
  const expiry = earliestExpiry(scope(parsed));
  if (expiry !== null) {
    details.push(`earliest expiry ${expiry.at} (${expiry.minutesLeft} min)`);
    if (expiry.minutesLeft <= 0) { status = "FAIL"; details.push("expired: the route fails identity-closed until the harness refreshes it"); }
    else if (expiryGateMinutes !== null && expiry.minutesLeft <= expiryGateMinutes) {
      status = "WARN"; details.push(`inside the route's ${expiryGateMinutes}-minute gate; refresh or wait for the harness to renew`);
    }
  }
  record(section, label, status, details.join("; "));
}

async function hostSection() {
  const release = await readText("/etc/os-release") ?? "";
  const pretty = release.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? "unknown";
  (/Ubuntu 24\.04/.test(pretty) ? pass : warn)("host", "os", `${pretty}, kernel ${os.release()}, ${os.arch()}`);
  for (const [name, expected] of [["kernel/unprivileged_userns_clone", "1"], ["kernel/apparmor_restrict_unprivileged_userns", null], ["kernel/yama/ptrace_scope", null]]) {
    const value = (await readText(`/proc/sys/${name}`))?.trim() ?? "unreadable";
    if (expected !== null && value !== expected) fail("host", name, `${value}; bwrap needs ${expected}`);
    else pass("host", name, value);
  }
  const runtimeDir = process.env.XDG_RUNTIME_DIR ?? "";
  if (!runtimeDir || !existsSync(runtimeDir)) fail("host", "XDG_RUNTIME_DIR", "unset or missing; AGY bridge sockets live under it");
  else {
    const longest = path.join(runtimeDir, "codex-desktop-agy-bridges", "lease-0123456789abcdef", "agy-connect.sock").length;
    (longest <= 107 ? pass : fail)("host", "XDG_RUNTIME_DIR", `${runtimeDir}; longest AGY socket path ${longest} of 107 bytes`);
  }
}

async function systemBinariesSection(featureDir) {
  const { resolveSystemExecutable } = await import(pathToFileURL(path.join(featureDir, 'host-system-runtime.mjs')).href);
  for (const name of ['bwrap', 'socat', 'sqlite3', 'zstd']) {
    try {
      let file;
      try { file = await resolveSystemExecutable(name, { trustedSystem: name === 'sqlite3' || name === 'zstd' }); }
      catch (error) {
        if (name !== 'socat') throw error;
        file = await resolveSystemExecutable('socat1');
      }
      pass('system-binaries', name, `${file}; system version is not pinned`);
    } catch {
      warn('system-binaries', name, 'not found or not trusted; some confined routes may be unavailable');
    }
  }
}

async function nodeSection() {
  pass("node", "doctor runtime", `${process.version} at ${process.execPath}`);
}

async function harnessSection(featureDir) {
  const { resolveSystemExecutable, observedSystemPackageVersion, systemExecutableEntriesAbsent } =
    await import(pathToFileURL(path.join(featureDir, 'host-system-runtime.mjs')).href);
  const absent = new Set();
  const commands = ['codex', 'codex-acp', 'claude', 'claude-agent-acp', 'grok',
    'agy_acp_server.par', 'opencode', 'pi', 'pi-acp',
    'mcode', 'mimo', 'qwen', 'muse', 'vibe-acp', 'dsh'];
  const packages = { codex: '@openai/codex', 'codex-acp': '@agentclientprotocol/codex-acp',
    'claude-agent-acp': '@agentclientprotocol/claude-agent-acp', opencode: '@opencode/cli',
    'pi-acp': 'pi-acp', mimo: '@mimo-ai/cli', dsh: '@deepseek-ai/dsh' };
  for (const name of commands) {
    let executable;
    try { executable = await resolveSystemExecutable(name); }
    catch {
      const missing = typeof systemExecutableEntriesAbsent === 'function' &&
        await systemExecutableEntriesAbsent(name);
      if (missing) absent.add(name);
      warn('harness-cli', name, missing ? 'not installed on the desktop PATH' :
        'no usable executable on the desktop PATH');
      continue;
    }
    // The AGY server is a long-running ACP transport, not a version command.
    if (name === 'agy_acp_server.par') {
      const helper = path.join(path.dirname(executable), 'localharness_external');
      const info = await stat(helper).catch(() => null);
      (info?.isFile() && (info.mode & 0o111) ? pass : warn)('harness-cli', name,
        (info?.isFile() && (info.mode & 0o111) ? 'server and companion found' : 'server found; executable companion missing') +
        ` (${executable}); PATH entries take priority`);
      continue;
    }
    const version = packages[name] && typeof observedSystemPackageVersion === 'function'
      ? await observedSystemPackageVersion(executable, packages[name]) : null;
    pass('harness-cli', name, `${version ?? 'version not observed'} (${executable}); PATH entries take priority`);
  }
  return absent;
}

async function credentialsSection(featureDir) {
  await credentialFile("credentials", "codex ~/.codex/auth.json", path.join(HOME, ".codex/auth.json"));
  await credentialFile("credentials", "claude ~/.claude/.credentials.json", path.join(HOME, ".claude/.credentials.json"),
    { scope: (parsed) => parsed?.claudeAiOauth });
  await credentialFile("credentials", "grok ~/.grok/auth.json", path.join(HOME, ".grok/auth.json"), { expiryGateMinutes: 5 });
  await credentialFile("credentials", "pi ~/.pi/agent/auth.json", path.join(HOME, ".pi/agent/auth.json"), { expiryGateMinutes: 10 });
  const db = path.join(HOME, ".local/share/opencode/opencode.db");
  if (!await credentialFileInfo("credentials", "opencode ~/.local/share/opencode/opencode.db", db)) return;
  // Only provider id, active flag, credential type, and expiry leave the database.
  const { resolveSystemExecutable } = await import(pathToFileURL(path.join(featureDir, 'host-system-runtime.mjs')).href);
  let sqlite;
  try { sqlite = await resolveSystemExecutable('sqlite3', { trustedSystem: true }); }
  catch { warn('credentials', 'opencode credential table', 'trusted system sqlite3 is unavailable'); return; }
  const rows = await run(sqlite, ["-init", "/dev/null", "-readonly", "-json", db,
    "select integration_id as provider, active, json_extract(value,'$.type') as type, json_extract(value,'$.expires') as expires from credential order by integration_id;"]);
  if (!rows.ok) { fail("credentials", "opencode credential table", "could not read the configured OpenCode database"); return; }
  let parsed;
  try { parsed = rows.out ? JSON.parse(rows.out) : []; } catch { /* Invalid output is checked below. */ }
  if (!Array.isArray(parsed) || parsed.some(row => typeof row?.provider !== "string")) {
    fail("credentials", "opencode credential table", "invalid result from the configured OpenCode database");
    return;
  }
  const summary = parsed.map((row) => {
    const expiry = typeof row.expires === "number" && row.expires > 0 ? Math.round((row.expires - Date.now()) / 60_000) : null;
    return `${row.provider}:${row.type ?? "?"}${row.active ? "" : ":inactive"}${expiry === null ? "" : expiry <= 0 ? ":expired" : `:${expiry}min`}`;
  });
  const expired = parsed.filter((row) => row.active && typeof row.expires === "number" && row.expires > 0 && row.expires <= Date.now());
  const closing = parsed.filter((row) => row.active && typeof row.expires === "number" && row.expires > Date.now() && row.expires <= Date.now() + 5 * 60_000);
  const notes = [];
  if (expired.length) notes.push(`${expired.map((r) => r.provider).join(", ")} expired: that OAuth route drops from the OpenCode catalog until \`opencode auth login\` refreshes it`);
  if (closing.length) notes.push(`${closing.map((r) => r.provider).join(", ")} inside the 5-minute OAuth gate`);
  (expired.length ? fail : notes.length ? warn : pass)("credentials", "opencode credential table", `${summary.join(", ") || "empty"}${notes.length ? `; ${notes.join("; ")}` : ""}`);
}

const optionalAgentStates = new Set([
  "cli-missing", "adapter-missing", "server-missing", "auth-required",
  "model-discovery-required", "paused", "project-check-required",
]);
const optionalRuntimeCommands = new Map([
  ["claude-code", ["claude", "claude-agent-acp"]],
  ["deepseek", ["dsh"]],
]);

function agentPending(agent) {
  return agent.status === "startup-pending" || (agent.kind === "opencode" && agent.eligible !== true &&
    /OpenCode (?:selected )?route readiness check is (?:still )?pending/.test(agent.reason ?? ""));
}

async function routerSection(featureDir, coreDir, absentCommands) {
  let router;
  try {
    const { createAcpChildTaskRouter } = await import(pathToFileURL(path.join(featureDir, "host-runtime.mjs")).href);
    router = await createAcpChildTaskRouter({ featureDir, coreDir, readOnlyDiagnostics: true });
  } catch (error) { fail("router", "createAcpChildTaskRouter", error instanceof Error ? error.message : String(error)); return; }
  try {
    if (!router.available) { fail("router", "availability", router.reason ?? "unavailable"); return; }
    let inventory, pending;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await delay(500);
      const response = await router.route("eligibleAgents", {});
      inventory = response?.json;
      if (response?.ok !== true || !Array.isArray(inventory?.agents) ||
          inventory.agents.some(agent => typeof agent?.kind !== "string" || typeof agent.status !== "string")) {
        fail("router", "inventory", "could not read agent eligibility from the selected router");
        return;
      }
      pending = inventory.startupPending === true || inventory.agents.some(agentPending);
      if (!pending) break;
    }
    if (pending) warn("router", "inventory", "readiness is still pending after the diagnostic observation window");
    for (const agent of inventory.agents) {
      const { status } = agent;
      const waiting = agentPending(agent) || (pending && status === "ready" && agent.eligible === true);
      const commands = optionalRuntimeCommands.get(agent.kind);
      const absentRuntime = status === "prerequisite-mismatch" && commands?.every(name => absentCommands.has(name)) &&
        !agent.installedVersion && !Object.values(agent.components ?? {}).some(component => component?.installedVersion);
      const level = waiting || optionalAgentStates.has(status) || absentRuntime ? "WARN" :
        agent.eligible === true && status === "ready" ? "PASS" : "FAIL";
      const detail = waiting ? "startup-pending: current readiness is not settled" :
        `${status}${agent.reason ? `: ${agent.reason}` : ""}`.slice(0, 220);
      record("router", agent.kind, level, detail,
        { ownerConnect: pending ? null : agent.ownerConnect?.phase ?? null });
    }
  } catch {
    fail("router", "inventory", "could not read agent eligibility from the selected router");
  } finally {
    let confirmed = false;
    try { confirmed = (await router.shutdown())?.confirmedEmpty === true; } catch { /* Unconfirmed cleanup fails below. */ }
    if (confirmed) pass("router", "shutdown", "clean");
    else fail("router", "shutdown", "diagnostic router cleanup could not be confirmed");
  }
}

async function main() {
  const options = parseArgs(layout.argv);
  const report = { featureDir: layout.featureDir, coreDir: layout.coreDir, layout: layout.layout, startedAt: new Date().toISOString(), checks };
  await hostSection();
  await nodeSection();
  let systemResolverAvailable = false;
  try {
    const module = await import(pathToFileURL(path.join(layout.featureDir, 'host-system-runtime.mjs')).href);
    systemResolverAvailable = typeof module.resolveSystemExecutable === 'function';
  } catch { /* A newer checkout may be inspecting an older installed build. */ }
  if (!systemResolverAvailable) {
    fail('system-binaries', 'system resolver',
      'Missing or incompatible host-system-runtime.mjs in the selected feature directory; use the matching installed doctor or pass --feature-dir for this checkout');
  } else {
    await systemBinariesSection(layout.featureDir);
    const absentCommands = await harnessSection(layout.featureDir);
    await credentialsSection(layout.featureDir);
    if (options.router) await routerSection(layout.featureDir, layout.coreDir, absentCommands);
  }
  const failures = checks.filter((c) => c.status === "FAIL").length;
  const warnings = checks.filter((c) => c.status === "WARN").length;
  if (options.json) { process.stdout.write(`${JSON.stringify({ ...report, failures, warnings })}\n`); }
  else {
    process.stdout.write(`feature: ${report.featureDir} (${report.layout} layout)\n`);
    process.stdout.write(`core: ${report.coreDir}\n`);
    let section = null;
    for (const check of checks) {
      if (check.section !== section) { section = check.section; process.stdout.write(`\n[${section}]\n`); }
      process.stdout.write(`  ${check.status.padEnd(4)} ${check.name.padEnd(42)} ${check.detail}\n`);
    }
    process.stdout.write(`\n${failures} FAIL, ${warnings} WARN. Check warnings before enabling an optional agent.\n`);
  }
  process.exitCode = failures ? 1 : 0;
}

const invokedDirectly = process.argv[1] && (await realpath(process.argv[1]).catch(() => process.argv[1])) === (await realpath(new URL(import.meta.url).pathname).catch(() => new URL(import.meta.url).pathname));
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`host doctor failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
