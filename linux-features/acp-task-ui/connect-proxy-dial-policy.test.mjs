// Fail-closed guard for the confined-egress dial contract.
//
// Every ACP bridge that reaches a provider through a CONNECT proxy dials from
// the host. A dual-stack authority reached by hostname lets Node's happy-eyeballs
// (`autoSelectFamily`, on by default with a 250 ms attempt timeout) start the AAAA
// attempt and let its refusal abort the still-in-flight IPv4 handshake, so the
// bridge answers 502 and the child task dies with ERR_PROXY_TUNNEL / modelError.
//
// The pre-existing bridge tests inject a zero-argument `dial` stub and never
// inspect the options object, so none of them could observe this defect.
//
// Scope, stated exactly. This guard inspects every dial-shaped call in
// linux-features/acp-task-ui, scripts/acp and scripts/harness: an object argument
// naming both a host and a port or family, or a positional (host, port) dial. It
// parses arguments with a balanced-brace scan, so nested option literals are seen
// whole rather than truncated at the first inner brace. It does not inspect code
// paths that build a dial through a helper this scanner cannot resolve.
//
// Policy and measurements: docs/agents/acp-connect-proxy-dial-policy.md
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const SCAN_ROOTS = [
  "linux-features/acp-task-ui",
  "scripts/acp",
  "scripts/harness",
];

// Every provider bridge this contract owns. Each must contribute at least one
// guarded dial site below, so adding a bridge without a dial policy fails rather
// than passing by omission.
const REQUIRED_BRIDGES = [
  "linux-features/acp-task-ui/host-claude-connect-proxy.mjs",
  "linux-features/acp-task-ui/host-codex-connect-proxy.mjs",
  "linux-features/acp-task-ui/host-pi-meta-connect-proxy.mjs",
  "linux-features/acp-task-ui/host-pi-xai-connect-proxy.mjs",
  "linux-features/acp-task-ui/host-pi-api-key-connect-proxy.mjs",
  "linux-features/acp-task-ui/host-agy-connect-proxy.mjs",
  "scripts/acp/meta-connect-proxy.mjs",
  "scripts/acp/opencode-credential-proxy.mjs",
  "scripts/acp/grok-connect-proxy.mjs",
  "scripts/harness/muse-meta-connect-proxy.mjs",
];

// A dial that only forwards its arguments into another dial, named so the
// exception is reviewed rather than silent. The terminal dial it feeds is listed
// in its comment and is itself guarded.
const FORWARDING_SITES = new Set([
  // dialUpstream({ host, port: Number(portText) }, client) takes its port from the
  // CONNECT request and only forwards into the guarded terminal dial
  // attemptDial({ host, port, autoSelectFamily: false }, client).
  "linux-features/acp-task-ui/host-pi-api-key-connect-proxy.mjs:{ host, port: Number(portText) }",
]);

const DIAL_CALL = /\b(?:connect|createConnection|dial|connectUpstream|dialUpstream|attemptDial)\s*\(/g;

/**
 * Remove comments so prose cannot create a site or a false "matches a comment"
 * signal. Tracks string and template state; a `/` starts a comment only when
 * followed by `/` or `*`.
 */
function stripComments(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      out += c; i += 1;
      while (i < source.length && source[i] !== c) {
        if (source[i] === "\\") { out += source[i]; i += 1; }
        out += source[i]; i += 1;
      }
      out += source[i]; i += 1;
      continue;
    }
    out += c; i += 1;
  }
  return out;
}

/** Read one call argument starting at `from`, balancing brackets. */
function readArgument(source, from) {
  let i = from;
  while (i < source.length && /\s/.test(source[i])) i += 1;
  if (source[i] !== "{") {
    // Positional form: collect every top-level argument so `connect(host, 443)`
    // and `connect(443, host)` are both seen whole.
    let depth = 0, j = i, current = "", collected = [];
    for (; j < source.length; j += 1) {
      const c = source[j];
      if ("([{".includes(c)) depth += 1;
      else if (")]}".includes(c)) { if (depth === 0) break; depth -= 1; }
      else if (c === "," && depth === 0) { collected.push(current); current = ""; continue; }
      current += c;
    }
    collected.push(current);
    const args = collected.map((value) => value.trim()).filter(Boolean);
    return { text: args.join(", "), balanced: true, positional: true };
  }
  let depth = 0;
  for (let j = i; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") { depth -= 1; if (depth === 0) return { text: source.slice(i, j + 1), balanced: true, positional: false }; }
  }
  return { text: source.slice(i), balanced: false, positional: true };
}

/**
 * True when the match is a function/method *definition* rather than a call.
 *
 * This used to infer "binding pattern" from a colon-less `{ host, port }`, which
 * is wrong: at a call site `attemptDial({ host, port })` is a real dial that
 * rebuilds its options and can drop what the caller passed. That inference hid
 * exactly such a site in host-pi-meta-connect-proxy.mjs and made a broken fix
 * look guarded. Definitions are now recognised by the `function` keyword or an
 * assignment immediately before the name.
 */
function isDefinition(source, index) {
  const before = source.slice(Math.max(0, index - 60), index);
  return /\bfunction\s*$/.test(before) || /=\s*(?:async\s*)?function\s*$/.test(before);
}

function normalise(text) {
  return text.replace(/\s+/g, " ").trim();
}

/** Every dial-shaped call site in one source file. */
export function dialSites(input) {
  const source = stripComments(input);
  const sites = [];
  for (const match of source.matchAll(DIAL_CALL)) {
    if (isDefinition(source, match.index)) continue;
    const open = match.index + match[0].length;
    const { text, balanced, positional } = readArgument(source, open);
    const site = normalise(text);
    if (!balanced) continue;
    if (positional) {
      // `connect(socketPath)` and `connect(coreDir, launched, …)` are unix IPC
      // and adapter helpers. Only a positional dial naming a real provider port
      // counts, which still catches `connect(host, 443)` and `connect(443, host)`.
      if (!/\b443\b/.test(site) && !/\bfamily\b/.test(site)) continue;
    } else {
      if (!/\bhost\b/.test(site)) continue;
      if (!/\bport\b/.test(site) && !/\bfamily\b/.test(site)) continue;
    }
    const line = source.slice(0, match.index).split("\n").length;
    sites.push({ site, line });
  }
  return sites;
}

/**
 * A site is guarded when it names exactly one address family, or when it dials an
 * address this file demonstrably resolved itself. The `.address` form is only
 * honoured in a file that resolves with `{ all: true }`, so
 * `dial({ host: endpoint.address, port: 443 })` in a file that never resolves is
 * treated as unguarded rather than waved through.
 */
function isGuarded(site, fileResolvesAddresses) {
  if (/autoSelectFamily:\s*false/.test(site)) return true;
  if (/family:\s*[46]\b/.test(site)) return true;
  if (/\.address\b/.test(site) && fileResolvesAddresses) return true;
  return false;
}

function resolvesAddresses(source) {
  return /\ball:\s*true\b/.test(source) && /resolve|lookup/i.test(source);
}

async function sourceFiles(relativeDir) {
  const entries = await readdir(path.join(REPO_ROOT, relativeDir), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = path.join(relativeDir, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(relative));
    else if (entry.name.endsWith(".mjs") && !entry.name.endsWith(".test.mjs")) files.push(relative);
  }
  return files;
}

async function scan() {
  const files = await Promise.all(SCAN_ROOTS.map(sourceFiles));
  const rows = [];
  for (const relative of files.flat().sort()) {
    const source = await readFile(path.join(REPO_ROOT, relative), "utf8");
    const fileResolves = resolvesAddresses(source);
    for (const { site, line } of dialSites(source)) {
      rows.push({ relative, line, site, guarded: isGuarded(site, fileResolves),
        key: `${relative}:${site}` });
    }
  }
  return { files: files.flat().sort(), rows };
}

test("every confined provider dial names one address family or dials a pinned address", async () => {
  const { rows } = await scan();
  const unguarded = rows
    .filter((row) => !row.guarded && !FORWARDING_SITES.has(row.key))
    .map((row) => `${row.relative}:${row.line}  ${row.site}`);
  assert.deepEqual(unguarded, [],
    "unguarded provider dial: a hostname CONNECT dial needs autoSelectFamily: false, "
    + "an explicit family, or a literal address this file resolved itself. "
    + "Forwarding sites must be listed in FORWARDING_SITES with their terminal dial named.");
});

test("every required bridge is scanned and contributes a guarded dial", async () => {
  const { files, rows } = await scan();
  const guardedByFile = new Map();
  for (const row of rows) {
    if (!row.guarded) continue;
    guardedByFile.set(row.relative, (guardedByFile.get(row.relative) ?? 0) + 1);
  }
  for (const required of REQUIRED_BRIDGES) {
    assert.ok(files.includes(required), `${required} is not scanned`);
    assert.ok((guardedByFile.get(required) ?? 0) >= 1,
      `${required} contributes no guarded dial site, so its policy is unproven`);
  }
  // A forwarding exemption must not become a way to exempt a whole file.
  for (const key of FORWARDING_SITES) {
    const file = key.slice(0, key.indexOf(":"));
    assert.ok(rows.some((row) => row.relative === file),
      `${key} exempts a site this scan cannot see`);
  }
  assert.ok(rows.length >= REQUIRED_BRIDGES.length,
    `scan matched ${rows.length} sites, fewer than the ${REQUIRED_BRIDGES.length} bridges it must cover`);
});

test("the scanner sees nesting, positional dials, computed ports, and rebuilt options", () => {
  // Each shape a previous, brace-free regex over `port: 443` silently missed.
  assert.equal(dialSites("dial({ host: 'a', port: 443, agent: { timeout: 5 } });").length, 1,
    "a nested option literal must be read whole, not truncated at the inner brace");
  assert.equal(dialSites("connect('api.x.ai', 443);").length, 1,
    "a positional (host, port) dial must be seen");
  assert.equal(dialSites("dialUpstream({ host, port: Number(portText) }, client);").length, 1,
    "a computed port must be seen");
  assert.equal(dialSites("createConnection(socketPath);").length, 0,
    "unix-socket IPC is not a provider dial");
  assert.equal(dialSites("server.listen(0, '127.0.0.1', resolve);").length, 0);
});

test("a colon-less call site that rebuilds options is a dial, not a binding", () => {
  // The shape that hid the broken pi/meta fix: a wrapper that takes options,
  // re-pins nothing, and rebuilds { host, port } for the terminal dial.
  const wrapper = [
    "const dialUpstream = async (options) => {",
    "  try { return await attemptDial({ host, port }); }",
    "  catch (error) { throw error; }",
    "};",
  ].join("\n");
  const sites = dialSites(wrapper);
  assert.equal(sites.length, 1, "the rebuilt terminal dial must be seen");
  assert.equal(sites[0].site, "{ host, port }");
  // And it is unguarded, which is exactly why the route raced.
  assert.equal(isGuarded(sites[0].site, false), false);

  // A genuine definition is still not a site.
  assert.equal(dialSites("function attemptDial({ host, port }, client) {").length, 0);
  assert.equal(dialSites("const attemptDial = async (options, client) => {").length, 0);
});

test("a resolved-literal exemption requires the file to actually resolve", () => {
  assert.equal(resolvesAddresses("const a = await resolveHost(h, { all: true });"), true);
  assert.equal(resolvesAddresses("const a = await resolveHost(h, { verbatim: true });"), false,
    "without { all: true } there is no address set to pin");
  assert.equal(resolvesAddresses("const a = endpoint.address;"), false);
  assert.equal(isGuarded("dial({ host: addresses[0].address, port: 443 })", true), true);
  assert.equal(isGuarded("dial({ host: endpoint.address, port: 443 })", false), false,
    "an .address whose file never resolves must not be waved through");
});
