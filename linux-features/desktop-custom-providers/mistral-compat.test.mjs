import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createMistralCompatibilityServer, normalizeMistralRequest } from "./mistral-compat.mjs";
import { activateMistralCompatibility, prepareMistralConfiguration } from "./mistral-compat-activate.mjs";

let scratch, cert, upstream, bridge, upstreamPort, bridgePort;
const received = [];

before(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), "mistral-compat-test-"));
  const keyPath = path.join(scratch, "key.pem"), certPath = path.join(scratch, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath,
    "-out", certPath, "-days", "1", "-subj", "/CN=localhost", "-addext",
    "subjectAltName=IP:127.0.0.1,DNS:localhost", "-addext", "basicConstraints=critical,CA:FALSE"],
  { stdio: "ignore" });
  const key = await readFile(keyPath); cert = await readFile(certPath);
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      received.push({ method: req.method, path: req.url, authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8") });
      if (req.url === "/v1/models/redirect") {
        res.writeHead(302, { location: "https://example.invalid/" }); res.end(); return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "x-test-header": "preserved" });
      res.write("data: first\n\n");
      res.end("data: second\n\n");
    });
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  upstreamPort = upstream.address().port;
  bridge = createMistralCompatibilityServer({ tls: { key, cert },
    bridgeToken: () => "synthetic-bridge-token", upstreamKey: () => "synthetic-vendor-key",
    requestUpstream: (options, callback) => {
      assert.equal(options.hostname, "api.mistral.ai");
      assert.equal(options.protocol, "https:");
      return http.request({ ...options, protocol: "http:", hostname: "127.0.0.1", port: upstreamPort }, callback);
    },
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  bridgePort = bridge.address().port;
});

after(async () => {
  await Promise.all([bridge, upstream].filter(Boolean).map(server => new Promise(resolve => server.close(resolve))));
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

function callBridge({ body = "", token = "synthetic-bridge-token", requestPath = "/v1/responses", ca = cert } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: "127.0.0.1", port: bridgePort, method: "POST", path: requestPath,
      ca, headers: { authorization: `Bearer ${token}`, "content-type": "application/json",
        "content-length": Buffer.byteLength(body), accept: "text/event-stream" } }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject); req.end(body);
  });
}

test("normalizes only standalone native task inputs, retaining their text and order", () => {
  const input = { input: [
    { type: "function_call_output", namespace: "codex_app", name: "create_thread",
      output: "<codex_delegation>synthetic assignment</codex_delegation>" },
    { type: "function_call_output", namespace: "codex_app", name: "send_message_to_thread", call_id: null,
      output: "synthetic follow-up" },
    { type: "function_call_output", namespace: "codex_app", name: "create_thread", call_id: "paired", output: "paired result" },
    { type: "function_call_output", namespace: "other", name: "create_thread", output: "unrelated" },
  ] };
  const result = normalizeMistralRequest(Buffer.from(JSON.stringify(input)));
  const output = JSON.parse(result.bytes.toString()).input;
  assert.equal(result.normalized, 2);
  assert.deepEqual(output.slice(0, 2).map(item => [item.role, item.content[0].text]), [
    ["user", input.input[0].output], ["user", input.input[1].output],
  ]);
  assert.deepEqual(output.slice(2), input.input.slice(2));
});

test("preserves all unrelated JSON bytes, including integers beyond JavaScript precision", () => {
  const paired = '{"number":9007199254740993,"input":[{"type":"function_call_output","call_id":"paired","output":"ok"}]}';
  assert.equal(normalizeMistralRequest(Buffer.from(paired)).bytes.toString(), paired);
  const orphan = '{"number":9007199254740993,"input":[{"type":"function_call_output","namespace":"codex_app","name":"create_thread","output":"task"}],"tail":{"n":9007199254740995}}';
  const output = normalizeMistralRequest(Buffer.from(orphan)).bytes.toString();
  assert.ok(output.includes('"number":9007199254740993'));
  assert.ok(output.includes('"tail":{"n":9007199254740995}'));
  assert.equal(JSON.parse(output).input[0].content[0].text, "task");
});

test("rejects ambiguous input keys and malformed standalone outputs", () => {
  assert.throws(() => normalizeMistralRequest(Buffer.from('{"input":[],"input":[]}')), /duplicate/);
  assert.throws(() => normalizeMistralRequest(Buffer.from(JSON.stringify({ input: [{
    type: "function_call_output", namespace: "codex_app", name: "create_thread", output: { text: "task" },
  }] }))), /standalone/);
});

test("only a top-level input array is changed, including escaped property names and text", () => {
  const raw = '{"nested":{"input":[{"type":"function_call_output","namespace":"codex_app","name":"create_thread","output":"nested"}]},' +
    '"in\\u0070ut":[{"type":"function_call_output","namespace":"codex_app","name":"create_thread","output":"a } [ \\\" b"}]}';
  const result = normalizeMistralRequest(Buffer.from(raw));
  const parsed = JSON.parse(result.bytes.toString());
  assert.equal(result.normalized, 1);
  assert.equal(parsed.nested.input[0].output, "nested");
  assert.equal(parsed.input[0].content[0].text, 'a } [ " b');
});

test("TLS and bearer authentication reject untrusted and unauthorized clients before forwarding", async () => {
  const beforeCount = received.length;
  await assert.rejects(callBridge({ body: '{"input":[]}', ca: [] }));
  const unauthorized = await callBridge({ body: '{"input":[]}', token: "wrong" });
  assert.equal(unauthorized.status, 401);
  assert.equal(received.length, beforeCount);
});

test("forwards normalized requests and streams provider responses without exposing the bridge token", async () => {
  const input = JSON.stringify({ model: "synthetic", input: [{ type: "function_call_output",
    namespace: "codex_app", name: "create_thread", output: "synthetic task" }], stream: true });
  const result = await callBridge({ body: input });
  assert.equal(result.status, 200);
  assert.equal(result.body, "data: first\n\ndata: second\n\n");
  assert.equal(result.headers["x-test-header"], "preserved");
  const forwarded = received.at(-1);
  assert.equal(forwarded.authorization, "Bearer synthetic-vendor-key");
  assert.equal(forwarded.path, "/v1/responses");
  assert.equal(JSON.parse(forwarded.body).input[0].content[0].text, "synthetic task");
  assert.ok(!forwarded.body.includes("synthetic-bridge-token"));
});

test("keeps normal requests byte-identical and refuses invalid or unrelated routes", async () => {
  const original = '{"number":9007199254740993,"input":[{"type":"message","role":"user","content":"hi"}]}';
  assert.equal((await callBridge({ body: original })).status, 200);
  assert.equal(received.at(-1).body, original);
  const beforeCount = received.length;
  assert.equal((await callBridge({ body: '{"input":[],"input":[]}' })).status, 400);
  assert.equal((await callBridge({ body: original, requestPath: "/v1/unrelated" })).status, 404);
  assert.equal(received.length, beforeCount);
});

test("does not pass an upstream redirect to the client", async () => {
  const result = await callBridge({ body: "{}", requestPath: "/v1/models/redirect" });
  assert.equal(result.status, 502);
  assert.equal(result.headers.location, undefined);
});

test("launcher trust keeps existing roots and does not overwrite the environment on failure", async () => {
  const state = path.join(scratch, "trust"), base = path.join(scratch, "existing-roots.pem");
  await mkdir(state, { mode: 0o700 });
  await writeFile(base, "synthetic existing roots");
  await writeFile(path.join(state, "cert.pem"), cert);
  const script = fileURLToPath(new URL("./mistral-compat-trust.sh", import.meta.url));
  const environment = { PATH: "/usr/bin:/bin", CODEX_MISTRAL_COMPAT_STATE: state, SSL_CERT_FILE: base, TRUST_SCRIPT: script };
  const result = execFileSync("/bin/sh", ["-c", '. "$TRUST_SCRIPT"; printf "%s" "$SSL_CERT_FILE"'],
    { env: environment, encoding: "utf8" });
  assert.equal(result, path.join(state, "ca-bundle.pem"));
  assert.equal((await stat(result)).mode & 0o777, 0o600);
  assert.deepEqual(await readFile(result), Buffer.concat([Buffer.from("synthetic existing roots\n"), cert]));
  await rm(path.join(state, "cert.pem"));
  execFileSync("/bin/sh", ["-c", 'if . "$TRUST_SCRIPT"; then exit 1; else [ "$SSL_CERT_FILE" = "$EXPECTED_BASE" ]; fi'],
    { env: { ...environment, EXPECTED_BASE: base }, stdio: "ignore" });
});

test("shell startup keeps only a Community-selected bridge bundle", async () => {
  const home = path.join(scratch, "shell-home");
  const state = path.join(home, ".local/share/codex-desktop/mistral-compat/state");
  const bundle = path.join(state, "ca-bundle.pem"), defaultCa = "/etc/ssl/certs/ca-certificates.crt";
  await mkdir(state, { recursive: true, mode: 0o700 });
  await writeFile(bundle, "synthetic bundle");
  const script = fileURLToPath(new URL("./mistral-compat-shell-env.sh", import.meta.url));
  const run = env => execFileSync("/bin/sh", ["-c",
    '. "$SHELL_HOOK"; codex_mistral_compat_shell_ca "$DEFAULT_CA"; printf "%s" "$SSL_CERT_FILE"'],
  { env: { PATH: "/usr/bin:/bin", HOME: home, SHELL_HOOK: script, DEFAULT_CA: defaultCa, ...env }, encoding: "utf8" });
  assert.equal(run({ CODEX_MISTRAL_COMPAT_STATE: state, SSL_CERT_FILE: bundle }), bundle);
  assert.equal(run({ SSL_CERT_FILE: bundle }), defaultCa);
  assert.equal(run({ CODEX_MISTRAL_COMPAT_STATE: state, SSL_CERT_FILE: defaultCa }), defaultCa);
  assert.equal(run({ CODEX_MISTRAL_COMPAT_STATE: path.join(scratch, "other"), SSL_CERT_FILE: bundle }), defaultCa);
  await rm(bundle);
  assert.equal(run({ CODEX_MISTRAL_COMPAT_STATE: state, SSL_CERT_FILE: bundle }), defaultCa);
});

test("interactive zsh startup retains bridge trust instead of resetting it", async t => {
  try { await access("/usr/bin/zsh"); } catch { t.skip("zsh is unavailable"); return; }
  const home = path.join(scratch, "zsh-home"), dotdir = path.join(scratch, "zsh-config");
  const state = path.join(home, ".local/share/codex-desktop/mistral-compat/state");
  const bundle = path.join(state, "ca-bundle.pem"), defaultCa = "/etc/ssl/certs/ca-certificates.crt";
  await mkdir(state, { recursive: true, mode: 0o700 });
  await mkdir(dotdir, { mode: 0o700 });
  await writeFile(bundle, "synthetic bundle");
  const shellHook = fileURLToPath(new URL("./mistral-compat-shell-env.sh", import.meta.url));
  const env = { PATH: "/usr/bin:/bin", HOME: home, ZDOTDIR: dotdir, SHELL_HOOK: shellHook,
    DEFAULT_CA: defaultCa, CODEX_MISTRAL_COMPAT_STATE: state, SSL_CERT_FILE: bundle };
  const run = overrides => execFileSync("/usr/bin/zsh", ["-d", "-i", "-c", 'printf "%s" "$SSL_CERT_FILE"'],
    { env: { ...env, ...overrides }, encoding: "utf8" });
  await writeFile(path.join(dotdir, ".zshrc"), 'export SSL_CERT_FILE="$DEFAULT_CA"\n');
  assert.equal(run({}), defaultCa);
  await writeFile(path.join(dotdir, ".zshrc"), '. "$SHELL_HOOK"\ncodex_mistral_compat_shell_ca "$DEFAULT_CA"\n');
  assert.equal(run({}), bundle);
  assert.equal(run({ CODEX_MISTRAL_COMPAT_STATE: "" }), defaultCa);
});

const providerConfig = () => ({ version: 1, default_provider: "openai", providers: [
  { id: "openai", label: "OpenAI" },
  { id: "mistral", label: "Mistral", api: { base_url: "https://api.mistral.ai/v1", env_key: "MISTRAL_API_KEY" },
    web_search: "disabled" },
  { id: "other", label: "Other", api: { base_url: "https://example.invalid/v1", env_key: "OTHER_API_KEY" } },
], model_providers: { "synthetic-model": "mistral", "other-model": "other" } });

test("activation changes only the intended Mistral route, and honors later disablement", () => {
  const original = providerConfig(), raw = JSON.stringify(original);
  assert.equal(prepareMistralConfiguration(raw, 43210, false).state, "disabled");
  const prepared = prepareMistralConfiguration(raw, 43210, true);
  const updated = JSON.parse(prepared.text);
  assert.equal(prepared.state, "changed");
  assert.equal(updated.providers[1].api.base_url, "https://127.0.0.1:43210/v1");
  assert.equal(updated.providers[1].api.env_key, "MISTRAL_COMPAT_BRIDGE_API_KEY");
  updated.providers[1].api = original.providers[1].api;
  assert.deepEqual(updated, original);
  assert.equal(prepareMistralConfiguration(prepared.text, 43210, false).state, "active");
  const drift = providerConfig(); drift.providers[1].api.base_url = "https://other.invalid/v1";
  assert.throws(() => prepareMistralConfiguration(JSON.stringify(drift), 43210, true), /changed/);
  assert.throws(() => prepareMistralConfiguration(raw.replace('"default_provider"', '"future_number":9007199254740993,"default_provider"'), 43210, true), /unsafe/);
});

test("restart-time activation requires a healthy authenticated bridge and preserves a backup", async () => {
  const state = path.join(scratch, "activation"), keys = path.join(scratch, "activation-keys"), configFile = path.join(scratch, "providers.json");
  await mkdir(state, { mode: 0o700 });
  await mkdir(keys, { mode: 0o700 });
  await writeFile(path.join(keys, "MISTRAL_COMPAT_BRIDGE_API_KEY"), "synthetic-bridge-token", { mode: 0o600 });
  const original = JSON.stringify(providerConfig(), null, 2) + "\n";
  await writeFile(configFile, original, { mode: 0o600 });
  await writeFile(path.join(state, "settings.json"), JSON.stringify({ version: 1, port: bridgePort }), { mode: 0o600 });
  await writeFile(path.join(state, "cert.pem"), cert, { mode: 0o600 });
  await writeFile(path.join(state, "pending"), "enable-v1\n", { mode: 0o600 });
  assert.equal(await activateMistralCompatibility({ state, configFile, keys }), "active");
  assert.equal(JSON.parse(await readFile(configFile, "utf8")).providers[1].api.env_key, "MISTRAL_COMPAT_BRIDGE_API_KEY");
  assert.equal((await stat(configFile)).mode & 0o777, 0o600);
  const backups = (await readdir(state)).filter(name => name.startsWith("provider-before-"));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(path.join(state, backups[0]), "utf8"), original);
  await assert.rejects(access(path.join(state, "pending")), { code: "ENOENT" });
  assert.equal(await activateMistralCompatibility({ state, configFile, keys }), "active");
  await writeFile(configFile, original, { mode: 0o600 });
  assert.equal(await activateMistralCompatibility({ state, configFile, keys }), "disabled");
  assert.equal(await readFile(configFile, "utf8"), original);
});

test("restart-time activation leaves provider configuration untouched when bridge identity is untrusted", async () => {
  const state = path.join(scratch, "activation-untrusted"), keys = path.join(scratch, "activation-untrusted-keys"), configFile = path.join(scratch, "providers-untrusted.json");
  await mkdir(state, { mode: 0o700 });
  await mkdir(keys, { mode: 0o700 });
  await writeFile(path.join(keys, "MISTRAL_COMPAT_BRIDGE_API_KEY"), "synthetic-bridge-token", { mode: 0o600 });
  const original = JSON.stringify(providerConfig());
  await writeFile(configFile, original, { mode: 0o600 });
  await writeFile(path.join(state, "settings.json"), JSON.stringify({ version: 1, port: bridgePort }), { mode: 0o600 });
  await writeFile(path.join(state, "cert.pem"), "not a trusted certificate", { mode: 0o600 });
  await writeFile(path.join(state, "pending"), "enable-v1\n", { mode: 0o600 });
  await assert.rejects(activateMistralCompatibility({ state, configFile, keys }));
  assert.equal(await readFile(configFile, "utf8"), original);
  await access(path.join(state, "pending"));
});

test("restart-time activation refuses a bridge with the wrong credential", async () => {
  const state = path.join(scratch, "activation-wrong-token"), keys = path.join(scratch, "activation-wrong-keys"), configFile = path.join(scratch, "providers-wrong-token.json");
  await mkdir(state, { mode: 0o700 }); await mkdir(keys, { mode: 0o700 });
  const original = JSON.stringify(providerConfig());
  await writeFile(configFile, original, { mode: 0o600 });
  await writeFile(path.join(keys, "MISTRAL_COMPAT_BRIDGE_API_KEY"), "wrong-token", { mode: 0o600 });
  await writeFile(path.join(state, "settings.json"), JSON.stringify({ version: 1, port: bridgePort }), { mode: 0o600 });
  await writeFile(path.join(state, "cert.pem"), cert, { mode: 0o600 });
  await writeFile(path.join(state, "pending"), "enable-v1\n", { mode: 0o600 });
  await assert.rejects(activateMistralCompatibility({ state, configFile, keys }));
  assert.equal(await readFile(configFile, "utf8"), original);
  await access(path.join(state, "pending"));
});

test("restart-time activation refuses a bridge with no upstream credential", async () => {
  const state = path.join(scratch, "activation-missing-vendor"), keys = path.join(scratch, "activation-missing-vendor-keys"), configFile = path.join(scratch, "providers-missing-vendor.json");
  await mkdir(state, { mode: 0o700 }); await mkdir(keys, { mode: 0o700 });
  const original = JSON.stringify(providerConfig());
  await writeFile(configFile, original, { mode: 0o600 });
  await writeFile(path.join(keys, "MISTRAL_COMPAT_BRIDGE_API_KEY"), "synthetic-bridge-token", { mode: 0o600 });
  await writeFile(path.join(state, "cert.pem"), cert, { mode: 0o600 });
  await writeFile(path.join(state, "pending"), "enable-v1\n", { mode: 0o600 });
  const unavailable = createMistralCompatibilityServer({ tls: { key: await readFile(path.join(scratch, "key.pem")), cert },
    bridgeToken: () => "synthetic-bridge-token", upstreamKey: () => { throw Error("missing"); } });
  await new Promise(resolve => unavailable.listen(0, "127.0.0.1", resolve));
  try {
    await writeFile(path.join(state, "settings.json"), JSON.stringify({ version: 1, port: unavailable.address().port }), { mode: 0o600 });
    await assert.rejects(activateMistralCompatibility({ state, configFile, keys }));
    assert.equal(await readFile(configFile, "utf8"), original);
    await access(path.join(state, "pending"));
  } finally { await new Promise(resolve => unavailable.close(resolve)); }
});

test("launcher activation executable switches only an isolated fixture configuration", async () => {
  const state = path.join(scratch, "activation-cli"), keys = path.join(scratch, "activation-cli-keys"), home = path.join(scratch, "activation-cli-home");
  await mkdir(state, { mode: 0o700 }); await mkdir(keys, { mode: 0o700 }); await mkdir(home, { mode: 0o700 });
  const original = providerConfig(), configFile = path.join(home, "desktop-model-providers.json");
  await writeFile(configFile, JSON.stringify(original), { mode: 0o600 });
  await writeFile(path.join(keys, "MISTRAL_COMPAT_BRIDGE_API_KEY"), "synthetic-bridge-token", { mode: 0o600 });
  await writeFile(path.join(state, "settings.json"), JSON.stringify({ version: 1, port: bridgePort }), { mode: 0o600 });
  await writeFile(path.join(state, "cert.pem"), cert, { mode: 0o600 });
  await writeFile(path.join(state, "pending"), "enable-v1\n", { mode: 0o600 });
  const script = fileURLToPath(new URL("./mistral-compat-activate.mjs", import.meta.url));
  const child = spawn(process.execPath, [script], { env: { PATH: "/usr/bin:/bin", HOME: scratch, CODEX_HOME: home,
    CODEX_MISTRAL_COMPAT_STATE: state, CODEX_MISTRAL_PROVIDER_KEYS: keys }, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  assert.equal(code, 0, stderr);
  const updated = JSON.parse(await readFile(configFile, "utf8"));
  assert.equal(updated.providers[1].api.env_key, "MISTRAL_COMPAT_BRIDGE_API_KEY");
  updated.providers[1].api = original.providers[1].api;
  assert.deepEqual(updated, original);
});
