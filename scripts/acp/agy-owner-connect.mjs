#!/usr/bin/env node
// Owner terminal action: confined Google `oauth-personal` login for the pinned
// Antigravity ACP server. Desktop never starts this. It runs the staged
// controller against the real leased sandbox: a fresh private bridge root, the
// host CONNECT proxy pinned to the exact source-derived Google API hosts, the
// supervised bwrap namespace whose relay points at that proxy, the marked
// stderr URL capture, the in-namespace callback relay, and the host callback
// broker on the exact loopback port the server chose. The owner opens the
// printed URL in a browser on this machine; Google redirects to that port,
// the broker forwards the single callback into the sandbox, and the server
// exchanges the code itself through the tunnel and stores the credential
// under the private credential home. Nothing else is written.
//
// Usage: node scripts/acp/agy-owner-connect.mjs [--terminal-login] [--trusted-host] [--authorities host:443,...] [--json] [--no-debug-stderr]
// Exit 0 only when the server reported `authenticated: true` and cleanup was
// confirmed. The printed summary never contains the URL, code, or state. A
// heartbeat every five seconds reports what the host can see; Ctrl-C cancels
// the owner deadline so the lease tears down before the script exits. Unless
// --no-debug-stderr is given, the supervisor keeps a redacted copy of agent
// stderr in the lease's bridge root and its tail is printed on failure.

import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveToolLayout } from "./tool-layout.mjs";

// Runs from the repository checkout or from the installed package's staged
// copy (`<feature>/acp/`); --feature-dir / --core-dir override either.
const layout = resolveToolLayout(import.meta.url, process.argv.slice(2));
const { featureDir, coreDir } = layout;
const HEARTBEAT_MS = 5_000;

function feature(name) { return import(pathToFileURL(path.join(featureDir, name)).href); }
function log(line) { process.stderr.write(`${line}\n`); }

function parseArgs(argv) {
  const options = { authorities: null, json: false, debugStderr: true, trustedHost: false, terminalLogin: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--trusted-host") options.trustedHost = true;
    else if (arg === "--terminal-login") options.terminalLogin = true;
    else if (arg === "--no-debug-stderr") options.debugStderr = false;
    else if (arg === "--authorities") {
      options.authorities = String(argv[index + 1] ?? "").split(",").map((item) => item.trim()).filter(Boolean);
      index += 1;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (options.terminalLogin && (options.authorities !== null || options.json)) {
    throw new Error("--terminal-login signs in interactively and cannot be combined with --authorities or --json");
  }
  return options;
}

// Writes one newline-framed control message to the supervisor's private
// socket under this lease's bridge root and resolves with its exact reply.
function supervisorControl(message, { timeoutMs, bridgeRoot }) {
  return new Promise((resolve, reject) => {
    const socket = connect(path.join(bridgeRoot, "agy-control.sock"));
    let reply = "";
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("supervisor control timed out")); }, timeoutMs);
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    socket.on("data", (chunk) => { reply += chunk; if (reply.length > 64) socket.destroy(); });
    socket.once("close", () => { clearTimeout(timer); resolve(reply.trim()); });
    socket.once("connect", () => socket.end(`${JSON.stringify(message)}\n`));
  });
}

// The outer bwrap group being empty does not prove the supervisor's inner
// descendants are gone. Scan for any surviving server or supervisor command
// line and require the lease's bridge root to be removed.
async function verifyDescendantsEmpty({ bridgeRoot }) {
  const survivors = [];
  for (const entry of await readdir("/proc")) {
    if (!/^[0-9]+$/.test(entry)) continue;
    let cmdline = "";
    try { cmdline = (await readFile(`/proc/${entry}/cmdline`)).toString("utf8"); } catch { continue; }
    if (cmdline.includes("/opt/agy/agy_acp_server.par") ||
        cmdline.includes("host-agy-sandbox-supervisor.mjs") ||
        cmdline.includes("/opt/agy/localharness_external")) survivors.push(Number(entry));
  }
  const bridgePresent = bridgeRoot !== null && await stat(bridgeRoot).then(() => true, () => false);
  if (survivors.length > 0) return { confirmedEmpty: false, reason: "agy-process-alive" };
  if (bridgePresent) return { confirmedEmpty: false, reason: "bridge-root-present" };
  return { confirmedEmpty: true };
}

// The redacted stderr copy the supervisor keeps when debugging is on. Read
// before teardown removes the bridge root; empty when the flag is off.
async function redactedStderrTail(bridgeRoot, lines = 12) {
  if (!bridgeRoot) return [];
  try {
    const text = await readFile(path.join(bridgeRoot, "agent-stderr.log"), "utf8");
    return text.split("\n").filter(Boolean).slice(-lines);
  } catch { return []; }
}

async function main() {
  const options = parseArgs(layout.argv);
  const [runtimeModule, controllerModule, guardModule, deadlineModule, coreModule] = await Promise.all([
    feature("host-agy-runtime.mjs"), feature("host-agy-connect-controller.mjs"),
    feature("host-agy-connect-guard.mjs"), feature("host-agy-connect-deadline.mjs"),
    import(pathToFileURL(path.join(coreDir, "core.mjs")).href),
  ]);
  const approvedAuthorities = options.authorities ?? [...guardModule.AGY_PERSONAL_OAUTH_AUTHORITIES];
  const runtime = runtimeModule.createAgy111CandidateRuntime({ featureDir, coreDir });
  if (options.terminalLogin) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error("--terminal-login requires an interactive owner terminal");
    }
    const profile = options.trustedHost ? "Trusted full host" : "sandbox";
    const scope = { trustedHost: options.trustedHost };
    const { command, args, cwd, env } = await runtime.ownerTerminalLoginCommand(runtimeModule.AGY_CONNECT_OWNER_ACTION, scope);
    log(`AGY Connect: running the official CLI terminal sign-in as your desktop account, using the dedicated ${profile} profile.`);
    const login = spawnSync(command, args, { cwd, env, stdio: "inherit" });
    if (login.error || login.status !== 0) throw new Error("Antigravity terminal sign-in did not complete");
    try {
      await runtime.verifyOwnerTerminalLogin(runtimeModule.AGY_CONNECT_OWNER_ACTION, scope);
    } catch {
      throw new Error(`Antigravity terminal sign-in did not save a usable login in the ${profile} profile`);
    }
    log("AGY Connect completed. Check eligibility or refresh models in Desktop.");
    return;
  }
  const proof = await runtime.verifyRuntime();
  if (!proof.runtimeIdentityVerified || !proof.confinementVerified) {
    throw new Error(`AGY prerequisites are not verified: ${proof.reason}`);
  }
  log(`AGY Connect: server ${proof.serverVersion}, runtime revision ${proof.runtimeRevision}`);
  log(`AGY Connect: CONNECT allowlist ${approvedAuthorities.join(", ")}`);

  const deadline = deadlineModule.createAgyConnectDeadline();
  const startedAt = Date.now();
  let launched = null;
  let stage = "launching sandbox";
  let lastTail = [];
  const heartbeat = setInterval(() => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const diagnostics = launched?.transport?.diagnostics ?? null;
    const egress = launched?.providerEgress?.() ?? null;
    log(`AGY Connect: ${elapsed}s, ${stage}; agent stderr bytes seen by host ${diagnostics?.stderrBytes ?? "n/a"}` +
      `${diagnostics?.stderrOverflow ? " (overflow)" : ""}; tunnel events ${egress?.events ?? "n/a"}, accepted ${egress?.accepted ?? "n/a"}, rejected ${egress?.rejected ?? "n/a"}`);
    void redactedStderrTail(launched?.bridgeRoot ?? null, 1).then((tail) => {
      if (tail.length && tail[0] !== lastTail[0]) { lastTail = tail; log(`AGY Connect: last agent stderr (redacted): ${tail[0]}`); }
    });
  }, HEARTBEAT_MS);
  heartbeat.unref();
  let interrupted = false;
  process.once("SIGINT", () => {
    interrupted = true;
    log("AGY Connect: Ctrl-C received; cancelling the owner deadline so the lease tears down");
    deadline.cancel("owner-cancelled");
  });

  let tail = [];
  let result = null;
  let failure = null;
  try {
    result = await controllerModule.runAgyOwnerConnect({
      ownerAction: runtimeModule.AGY_CONNECT_OWNER_ACTION,
      runtime: { createOwnerConnectTransport: async (args) => {
        launched = await runtime.createOwnerConnectTransport({ ...args,
          debugStderr: options.debugStderr, trustedHost: options.trustedHost });
        stage = "sandbox launched, egress tunnel bound; initializing ACP";
        return launched;
      } },
      approvedAuthorities, deadline,
      coreFactory: ({ transport, requestTimeoutMs }) => {
        const core = new coreModule.AcpControlCore({
          transport, connectionId: "agy-owner-connect", coreInstanceId: "agy-owner-connect",
          hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"],
          requestTimeoutMs, promptRequestTimeoutMs: requestTimeoutMs,
          clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) } });
        // Progress only; the URL itself is presented solely through presentUrl.
        const initialize = core.initialize.bind(core);
        core.initialize = async (...args) => {
          const answered = await initialize(...args);
          stage = "authenticate in flight, waiting up to 60 s for the vendor to print its sign-in URL";
          log(`AGY Connect: ${stage}`);
          return answered;
        };
        return core;
      },
      supervisorControl: async (message, controlOptions) => {
        stage = "sign-in URL captured; binding the in-namespace callback relay";
        return supervisorControl(message, controlOptions);
      },
      presentUrl: ({ authorizationUrl, callbackOrigin, expiresInMs }) => {
        stage = "waiting for the owner to finish Google sign-in in the browser";
        log("\nOpen this URL in a browser on THIS machine and finish the Google sign-in.");
        log(`The browser will be redirected to ${callbackOrigin}/ which only this run listens on.`);
        log(`You have about ${Math.floor(expiresInMs / 1000)} seconds.\n\n${authorizationUrl}\n`);
      },
      verifyDescendantsEmpty: async (args) => {
        tail = await redactedStderrTail(args.bridgeRoot ?? launched?.bridgeRoot ?? null);
        return verifyDescendantsEmpty(args);
      },
    });
  } catch (error) {
    failure = error;
  } finally {
    clearInterval(heartbeat);
    if (tail.length === 0) tail = await redactedStderrTail(launched?.bridgeRoot ?? null);
  }

  if (failure !== null) {
    if (tail.length) {
      log("AGY Connect: last agent stderr lines (redacted):");
      for (const line of tail) log(`  ${line}`);
    } else if (options.debugStderr) {
      log("AGY Connect: the agent wrote no stderr lines the supervisor could log");
    }
    if (launched?.providerEgress) log(`AGY Connect: tunnel ${JSON.stringify(launched.providerEgress())}`);
    if (interrupted) log("AGY Connect: interrupted by the owner");
    if (!options.trustedHost && /no browser is available|no graphical display/i.test(String(failure?.message))) {
      log("AGY Connect: the browser flow is unavailable inside the sandbox. Rerun this command with --terminal-login for the dedicated sandbox profile.");
    }
    throw failure;
  }
  if (result.connected === true && !options.trustedHost &&
      !(await runtime.verifyRuntime({ fresh: true })).credentialHomeReady) {
    throw new Error("Antigravity finished sign-in but did not save a usable login in the sandbox profile");
  }
  const summary = {
    connected: result.connected, authMethodId: result.authMethodId,
    presented: result.presented, alreadyAuthenticated: result.alreadyAuthenticated,
    callbackDelivered: result.callbackDelivered, relayBound: result.relayBound,
    egress: result.proxy, cleanup: result.cleanup, descendants: result.descendants,
    brokerCleanup: result.brokerCleanup, proxyCleanup: result.proxyCleanup,
    cleanupConfirmed: result.cleanupConfirmed, deadline: result.deadline,
    runtimeRevision: proof.runtimeRevision, approvedAuthorities,
    pendingVerification: result.pendingVerification,
  };
  process.stdout.write(options.json ? `${JSON.stringify(summary)}\n` : `${JSON.stringify(summary, null, 2)}\n`);
  if (result.connected !== true) throw new Error("AGY did not report authenticated: true");
  if (result.cleanupConfirmed !== true) throw new Error("AGY Connect cleanup is unproven; inspect the summary before retrying");
  log("AGY Connect completed. Next: codex-desktop-acp probe --kinds agy checks local runtime readiness without sending a prompt.");
}

main().catch((error) => {
  const detail = error?.agyConnectGate ? ` (gate ${error.agyConnectGate}${error.agyConnectDetail ? `, ${error.agyConnectDetail}` : ""})` : "";
  process.stderr.write(`AGY Connect failed${detail}: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
