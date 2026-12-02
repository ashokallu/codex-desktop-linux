import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AGY_EGRESS_RELAY_PORT, AgySandboxSupervisor, agyBrowserMarkerLine,
  readAgySupervisorControlMessage, redactAgyStderrLine, replyAndClose, startAgyEgressRelay,
  validateAgySupervisorControl } from "./host-agy-sandbox-supervisor.mjs";
import { AGY_BROWSER_AUTH_MARKER } from "../../scripts/acp/stdio-transport.mjs";
import { createAgySupervisedConnectSandboxArgs, verifyAgyConnectBridgeRoot } from
  "./host-agy-runtime.mjs";

const CALLBACK = Object.freeze({ type: "bind-callback",
  callbackOrigin: "http://127.0.0.1:42729", callbackPath: "/",
  state: "opaque-state-1234567890" });

function setenv(args, name) {
  const index = args.indexOf(name);
  return index > 0 && args[index - 1] === "--setenv" ? args[index + 1] : null;
}

test("AGY supervisor accepts only one exact opaque callback binding", () => {
  assert.deepEqual(validateAgySupervisorControl(CALLBACK), {
    callbackOrigin: CALLBACK.callbackOrigin, callbackPath: "/", state: CALLBACK.state,
  });
  assert.equal(Object.isFrozen(validateAgySupervisorControl(CALLBACK)), true);
  for (const bad of [
    { ...CALLBACK, type: "refresh-models" },
    { ...CALLBACK, callbackOrigin: "http://localhost:42729" },
    { ...CALLBACK, callbackOrigin: "https://127.0.0.1:42729" },
    { ...CALLBACK, callbackOrigin: "http://127.0.0.1:42729/path" },
    { ...CALLBACK, callbackOrigin: "http://127.0.0.1:42729/?code=secret" },
    { ...CALLBACK, callbackPath: "/other" },
    { ...CALLBACK, state: "short" },
    { ...CALLBACK, state: "opaque-state-1234567890\n" },
    { ...CALLBACK, extra: "replay" },
  ]) assert.throws(() => validateAgySupervisorControl(bad), /unavailable/);
});

test("AGY supervisor launch binds one private bridge, proxy env, and controlled browser", async () => {
  const fixtureHome = await mkdtemp(path.join(os.tmpdir(), "ags-"));
  const agentRoot = path.join(fixtureHome, ".local", "share", "codex-desktop",
    "acp-agents", "antigravity-acp");
  const credentialHome = path.join(agentRoot, "credentials");
  // Bridge roots hold Unix sockets, so they live under a short runtime
  // parent rather than the credential tree; the parent is explicit here.
  const bridgeParent = path.join(fixtureHome, "run");
  const bridgeRoot = path.join(bridgeParent, "fixed-bridge-123456");
  try {
    await mkdir(credentialHome, { recursive: true, mode: 0o700 });
    await mkdir(bridgeRoot, { recursive: true, mode: 0o700 });
    await chmod(credentialHome, 0o700);
    await chmod(bridgeRoot, 0o700);
    const seed = path.join(credentialHome, "gemini", "antigravity-acp");
    await mkdir(seed, { recursive: true, mode: 0o700 });
    for (const name of ["acp_token.json", "settings.json"]) {
      await writeFile(path.join(seed, name), "{}", { mode: 0o600 });
    }
    assert.equal(await verifyAgyConnectBridgeRoot(bridgeRoot, bridgeParent), bridgeRoot);
    const args = await createAgySupervisedConnectSandboxArgs("/private/agy", "/private/group",
      "/private/feature", credentialHome, bridgeRoot, fixtureHome, bridgeParent);
    assert.ok(args.includes("--unshare-net"));
    assert.deepEqual(args.slice(args.indexOf("--ro-bind", args.indexOf("/opt/acp-feature") - 2),
      args.indexOf("--ro-bind", args.indexOf("/opt/acp-feature") - 2) + 3),
    ["--ro-bind", "/private/feature", "/opt/acp-feature"]);
    assert.ok(args.some((item, index) => item === "--bind" &&
      args[index + 1] === path.join(bridgeRoot, "session-home") && args[index + 2] === "/sandbox-home"));
    assert.equal(args.includes(credentialHome), false);
    assert.ok(args.some((item, index) => item === "--ro-bind" &&
      args[index + 1] === bridgeRoot && args[index + 2] === "/agy-bridge"));
    assert.equal(setenv(args, "AGY_ACP_OWNER_CONNECT"), null);
    const ownerArgs = await createAgySupervisedConnectSandboxArgs("/private/agy", "/private/group",
      "/private/feature", credentialHome, bridgeRoot, fixtureHome, bridgeParent,
      { ownerConnect: true });
    assert.ok(ownerArgs.some((item, index) => item === "--bind" &&
      ownerArgs[index + 1] === credentialHome && ownerArgs[index + 2] === "/sandbox-home"));
    assert.ok(ownerArgs.some((item, index) => item === "--bind" &&
      ownerArgs[index + 1] === bridgeRoot && ownerArgs[index + 2] === "/agy-bridge"));
    assert.equal(setenv(ownerArgs, "AGY_ACP_OWNER_CONNECT"), "1");
    assert.deepEqual(args.slice(-3), ["--", "/usr/bin/node",
      "/opt/acp-feature/host-agy-sandbox-supervisor.mjs"]);
    assert.ok(args.some((item, index) => item === "--ro-bind" &&
      args[index + 1] === path.join("/private/agy", "agy_acp_server.par") &&
      args[index + 2] === "/opt/agy/agy_acp_server.par"));
    assert.equal(args.slice(-3).includes("/opt/agy/agy_acp_server.par"), false,
      "the supervisor, not the server, is the sandbox entry point");
    // Every egress stack in the pinned server honours HTTPS_PROXY; the relay
    // port is fixed and loopback stays direct so the SDK's websocket to the
    // helper and the credential proxy are never sent into the tunnel.
    const proxyUrl = `http://127.0.0.1:${AGY_EGRESS_RELAY_PORT}`;
    assert.equal(setenv(args, "HTTPS_PROXY"), proxyUrl);
    assert.equal(setenv(args, "https_proxy"), proxyUrl);
    assert.equal(setenv(args, "NO_PROXY"), "localhost,127.0.0.1");
    assert.equal(setenv(args, "no_proxy"), "localhost,127.0.0.1");
    assert.equal(setenv(args, "HTTP_PROXY"), null, "plain HTTP egress is never routed");
    // No browser and no helper run inside the namespace on any shape; the
    // supervisor hands the vendor's printed URL to the host instead.
    assert.equal(setenv(args, "BROWSER"), "/bin/true");
    assert.equal(args.filter((item) => item === "BROWSER").length, 1);
    await chmod(bridgeRoot, 0o755);
    await assert.rejects(verifyAgyConnectBridgeRoot(bridgeRoot, bridgeParent), /mode check/);
  } finally {
    await rm(fixtureHome, { recursive: true, force: true });
  }
});

test("AGY supervisor rejects symlinked, out-of-scope, or over-long bridge roots", async () => {
  const fixtureHome = await mkdtemp(path.join(os.tmpdir(), "ags-"));
  const bridgeParent = path.join(fixtureHome, "run");
  const bridgeRoot = path.join(bridgeParent, "fixed-bridge-123456");
  try {
    await mkdir(bridgeParent, { recursive: true });
    await mkdir(path.join(fixtureHome, "other"), { mode: 0o700 });
    await symlink(path.join(fixtureHome, "other"), bridgeRoot);
    await assert.rejects(verifyAgyConnectBridgeRoot(bridgeRoot, bridgeParent), /mode check/);
    await assert.rejects(verifyAgyConnectBridgeRoot(path.join(fixtureHome, "other"), bridgeParent),
      /private scope/);
    // A Unix socket path is capped at 107 bytes; a root that would overrun it
    // is refused before any listener is attempted.
    const deep = path.join(fixtureHome, "a".repeat(60), "b".repeat(30));
    await assert.rejects(verifyAgyConnectBridgeRoot(path.join(deep, "lease-0123456789abcdef"), deep),
      /too long for a Unix socket/);
  } finally {
    await rm(fixtureHome, { recursive: true, force: true });
  }
});

test("AGY supervisor is inert before a private bridge and agent launch", () => {
  const supervisor = new AgySandboxSupervisor();
  assert.deepEqual(supervisor.status, {
    started: false, controlListening: false, callbackBound: false, closed: false,
    egressRelayListening: false,
  });
  assert.deepEqual(supervisor.cleanupStatus(),
    { controlSocketRemoved: true, relay: null, egressRelay: null });
});

test("AGY egress relay pipes loopback TCP into the host socket and fails closed without it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-egress-relay-test-"));
  const socketPath = path.join(root, "agy-connect.sock");
  const hostProxy = createServer((peer) => {
    peer.once("data", (data) => peer.end(`HOST:${data.toString()}`));
  });
  await new Promise((resolve) => hostProxy.listen(socketPath, resolve));
  let relay = null;
  try {
    relay = await startAgyEgressRelay({ port: 0, socketPath });
    assert.equal(relay.status.listening, true);
    assert.ok(relay.status.port > 0);
    const exchange = (payload) => new Promise((resolve, reject) => {
      const client = connect({ host: "127.0.0.1", port: relay.status.port });
      let received = "";
      // The fail-closed path destroys the TCP peer, which this end may observe
      // as ECONNRESET rather than a clean FIN; either way nothing was relayed.
      client.once("error", (error) => {
        if (error?.code === "ECONNRESET" || error?.code === "EPIPE") return;
        reject(error);
      });
      client.on("data", (chunk) => { received += chunk; });
      client.once("close", () => resolve(received));
      client.once("connect", () => client.write(payload));
    });
    assert.equal(await exchange("CONNECT x"), "HOST:CONNECT x");
    assert.equal(relay.status.accepted, 1);
    // With the host socket gone, the TCP peer is closed and nothing is
    // buffered toward a socket that does not exist.
    await new Promise((resolve) => hostProxy.close(resolve));
    await unlink(socketPath).catch(() => {});
    assert.equal(await exchange("CONNECT y"), "");
    assert.equal(relay.status.failed, 1);
    assert.equal(relay.status.accepted, 1);
    const end = await relay.close();
    assert.equal(end.listening, false);
    assert.equal(end.closed, true);
    assert.equal(end.remainingPeers, 0);
  } finally {
    if (relay?.status.listening) await relay.close();
    if (hostProxy.listening) await new Promise((resolve) => hostProxy.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("AGY supervisor re-emits only the vendor's pinned sign-in prompt as one marked line", () => {
  const url = "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=abc0123456789012&redirect_uri=http%3A%2F%2F127.0.0.1%3A41713%2F";
  const marked = agyBrowserMarkerLine(`Open the following link to authenticate the ACP server: ${url}`);
  assert.equal(marked, `${AGY_BROWSER_AUTH_MARKER}${JSON.stringify(url)}\n`);
  assert.equal(JSON.parse(marked.slice(AGY_BROWSER_AUTH_MARKER.length)), url);
  for (const line of [
    "INFO Authenticate called with method_id='oauth-personal'",
    "Open the following link to authenticate the ACP server: ",
    "Open the following link to authenticate the ACP server: https://evil.example/?x=1",
    "Open the following link to authenticate the ACP server: http://accounts.google.com/o/oauth2/v2/auth?x=1",
    `Open the following link to authenticate the ACP server: ${url} trailing`,
    `Open the following link to authenticate the ACP server: ${url}`,
    `open the following link to authenticate the ACP server: ${url}`,
    42, null,
  ]) assert.equal(agyBrowserMarkerLine(line), null, String(line).slice(0, 60));
  assert.equal(agyBrowserMarkerLine(
    `Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?q=${"a".repeat(9000)}`), null);
});

test("AGY supervisor debug log redacts query strings, bearer values, and long tokens", () => {
  const url = "https://accounts.google.com/o/oauth2/v2/auth?state=SECRETSTATE0123&code_challenge=x";
  assert.equal(redactAgyStderrLine(`Open the following link to authenticate the ACP server: ${url}`),
    "Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?<redacted>");
  assert.equal(redactAgyStderrLine("Authorization: Bearer ya29.abc-DEF_ghi"), "Authorization: Bearer <redacted>");
  assert.equal(redactAgyStderrLine(`token=${"A".repeat(48)} done`), "token=<token> done");
  assert.equal(redactAgyStderrLine("INFO Credentials missing or invalid. Launching browser login flow..."),
    "INFO Credentials missing or invalid. Launching browser login flow...");
  assert.equal(redactAgyStderrLine("word ".repeat(400)).length, 512);
  assert.equal(redactAgyStderrLine(42), "");
});

test("AGY supervisor control exchange delivers READY intact to a host peer that half-closes", async () => {
  // Mirrors scripts/acp/agy-owner-connect.mjs: the host writes one line, ends
  // its side, collects data, and reads the reply on close. The reply must
  // survive the server closing right after it, which the old for-await loop
  // did not guarantee.
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-control-test-"));
  const socketPath = path.join(root, "agy-control.sock");
  const seen = [];
  const server = createServer({ allowHalfOpen: true }, (client) => {
    void (async () => {
      try {
        const message = await readAgySupervisorControlMessage(client);
        seen.push(message);
        await replyAndClose(client, validateAgySupervisorControl(message) ? "READY\n" : "REJECTED\n");
      } catch {
        await replyAndClose(client, "REJECTED\n");
      }
      server.close();
    })();
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const hostSide = (payload) => new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let reply = "";
    socket.once("error", reject);
    socket.on("data", (chunk) => { reply += chunk; });
    socket.once("close", () => resolve(reply.trim()));
    socket.once("connect", () => socket.end(payload));
  });
  try {
    assert.equal(await hostSide(`${JSON.stringify({ ...CALLBACK, lifetimeMs: 240_000 })}\n`), "READY");
    assert.deepEqual(seen, [{ ...CALLBACK, lifetimeMs: 240_000 }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("AGY supervisor control reader rejects overflow, trailing bytes, and early end without echo", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-control-test-"));
  const socketPath = path.join(root, "agy-control.sock");
  const outcomes = [];
  // Same half-open setting as the supervisor: a peer that ends before a
  // full line must still receive the rejection word.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    void readAgySupervisorControlMessage(client, { maxBytes: 64 }).then(
      (message) => { outcomes.push({ ok: true, message }); return replyAndClose(client, "READY\n"); },
      (error) => { outcomes.push({ ok: false, message: error.message }); return replyAndClose(client, "REJECTED\n"); });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const send = (payload, { end = true } = {}) => new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let reply = "";
    socket.once("error", reject);
    socket.on("data", (chunk) => { reply += chunk; });
    socket.once("close", () => resolve(reply.trim()));
    socket.once("connect", () => { if (end) socket.end(payload); else { socket.write(payload); socket.end(); } });
  });
  try {
    assert.equal(await send(`${"x".repeat(80)}\n`), "REJECTED");
    assert.equal(await send("{\"type\":\"bind-callback\"}\ntrailing"), "REJECTED");
    assert.equal(await send("{\"type\":\"bind-callback\""), "REJECTED");
    assert.equal(await send("not json\n"), "REJECTED");
    assert.equal(await send("{\"a\":1}\n"), "READY");
    assert.deepEqual(outcomes.map((entry) => entry.ok), [false, false, false, false, true]);
    assert.ok(outcomes.slice(0, 4).every((entry) => !/bind-callback|xxxx|not json/.test(entry.message)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("AGY egress relay refuses malformed ports, relative sockets, and unbounded peers", async () => {
  await assert.rejects(startAgyEgressRelay({ port: 70000, socketPath: "/agy-bridge/x.sock" }), /unavailable/);
  await assert.rejects(startAgyEgressRelay({ port: 0, socketPath: "relative.sock" }), /unavailable/);
  await assert.rejects(startAgyEgressRelay({ port: 0, socketPath: "/agy-bridge/x.sock", maxPeers: 0 }), /unavailable/);
  assert.equal(AGY_EGRESS_RELAY_PORT, 38123);
});
