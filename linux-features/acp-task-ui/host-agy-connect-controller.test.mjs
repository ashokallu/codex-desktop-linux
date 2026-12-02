import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AGY_CONNECT_GATES,
  evaluateAgyEgressPolicy,
  runAgyOwnerConnect,
} from "./host-agy-connect-controller.mjs";
import { createAgyConnectDeadline } from "./host-agy-connect-deadline.mjs";
import { AGY_PERSONAL_OAUTH_AUTHORITIES } from "./host-agy-connect-guard.mjs";
import { AGY_CONNECT_OWNER_ACTION } from "./host-agy-runtime.mjs";
import { AgySandboxSupervisor, validateAgySupervisorControl } from
  "./host-agy-sandbox-supervisor.mjs";

const STATE = "owner-state-0123456789";
const CALLBACK = "http://127.0.0.1:51234/";
const AUTH_URL = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=${STATE}` +
  `&redirect_uri=${encodeURIComponent(CALLBACK)}`;
const AUTH_METHODS = [{ id: "oauth-personal", type: "agent", name: "Personal OAuth" }];
const OUTER_PID = 4242;
const BRIDGE_ROOT = "/home/owner/.local/share/codex-desktop/acp-agents/antigravity-acp/bridges/lease-0123456789abcdef01234567";
const APPROVED = Object.freeze(["oauth2.googleapis.com:443", "www.googleapis.com:443"]);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// A faithful AGY mock: the authorization URL appears ONLY while the agent is
// servicing an `authenticate` request, and the request resolves only after the
// owner's callback has been delivered. `authenticate` takes one string and
// resolves `{methodId, authenticated:true}`, exactly like scripts/acp/core.mjs.
// The lease binds egress itself: its reap closes the proxy and removes the
// bridge root, exactly like host-agy-runtime.mjs's leased transport.
function harness(overrides = {}) {
  const calls = [];
  const urlGate = deferred();
  const authGate = deferred();
  const seen = { authArgs: [], coreOptions: null, leaseArgs: null, controlOptions: null };
  const transport = {
    identity: { executable: "/usr/bin/bwrap", pid: OUTER_PID,
      processGroupId: OUTER_PID, startTicks: "991122" },
    closed: false,
    hasExactLiveIdentity() { return !this.closed; },
    async ready() { calls.push("transport.ready"); return this; },
    close() { calls.push("transport.close"); this.closed = true; },
    async reap() {
      calls.push("transport.reap");
      calls.push("proxy.close");
      return { status: "CONFIRMED_EMPTY", remainingMembers: 0,
        providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 },
        bridgeRootRemoved: true };
    },
  };
  const binding = Object.freeze({ authorizationUrl: AUTH_URL,
    authorizationAuthority: "accounts.google.com:443",
    callbackOrigin: "http://127.0.0.1:51234", callbackPath: "/", state: STATE });
  const base = {
    ownerAction: AGY_CONNECT_OWNER_ACTION,
    approvedAuthorities: [...APPROVED],
    runtime: { createOwnerConnectTransport: async (args) => {
      seen.leaseArgs = args;
      calls.push("runtime.transport");
      calls.push("proxy.start");
      return { confined: true, egressBound: true, bridgeRoot: BRIDGE_ROOT, transport,
        providerEgress: () => ({ accepted: 1, acceptedByAuthority: { "oauth2.googleapis.com:443": 1 } }) };
    } },
    coreFactory: (options) => {
      seen.coreOptions = options;
      return {
        async initialize() { calls.push("core.initialize"); return { authMethods: AUTH_METHODS }; },
        authenticate(methodId) {
          seen.authArgs.push(methodId);
          calls.push("core.authenticate");
          // AGY prints its sign-in URL only now.
          urlGate.resolve(binding);
          return authGate.promise;
        },
        shutdown() { calls.push("core.shutdown"); authGate.reject(new Error("core shut down")); },
      };
    },
    captureFactory: () => ({
      whenBound: () => urlGate.promise,
      takeForBoundLiveTransport: () => binding,
      close: () => calls.push("capture.close"),
    }),
    brokerFactory: (options) => {
      seen.brokerOptions = options;
      return {
        status: { listening: true, used: true, closed: false },
        async start() { calls.push("broker.start"); return this; },
        async close() { calls.push("broker.close"); this.status.listening = false;
          this.status.closed = true; },
      };
    },
    supervisorControl: async (_message, options) => {
      seen.controlOptions = options;
      calls.push("supervisor.bind"); return "READY";
    },
    presentUrl: () => {
      calls.push("present");
      // The owner finishes sign-in; AGY's authenticate request resolves.
      authGate.resolve({ methodId: "oauth-personal", authenticated: true });
    },
    verifyDescendantsEmpty: async () => { calls.push("descendants"); return { confirmedEmpty: true }; },
  };
  return { calls, transport, binding, urlGate, authGate, seen,
    options: { ...base, ...overrides } };
}

test("gate order binds egress before authenticate and everything before presentation", () => {
  assert.equal(AGY_CONNECT_GATES[0], "owner-action");
  assert.equal(AGY_CONNECT_GATES.at(-1), "authenticate");
  const at = (gate) => AGY_CONNECT_GATES.indexOf(gate);
  assert.equal(at("inner-identity"), -1, "the direct-dial inner identity gate is retired");
  assert.ok(at("transport") < at("egress"));
  assert.ok(at("egress") < at("auth-method"));
  assert.ok(at("egress") < at("url-capture"));
  assert.ok(at("url-capture") < at("callback-relay"));
  assert.ok(at("callback-relay") < at("callback-broker"));
  assert.ok(at("callback-broker") < at("presentation"));
});

test("egress stays closed until the approved authority set is declared", () => {
  const bare = evaluateAgyEgressPolicy();
  assert.equal(bare.allowed, false);
  assert.deepEqual(bare.missingBoundaries, ["egress-authority-declaration"]);
  assert.deepEqual(bare.pendingVerification, ["oauth-result", "live-egress-observation"]);
  for (const bad of [[], ["*.googleapis.com:443"], ["accounts.google.com:443"],
    ["other.googleapis.com:443"], ["oauth2.googleapis.com:443", "oauth2.googleapis.com:443"],
    "oauth2.googleapis.com:443"]) {
    assert.equal(evaluateAgyEgressPolicy({ approvedAuthorities: bad }).allowed, false);
  }
  assert.equal(evaluateAgyEgressPolicy({ approvedAuthorities: [...APPROVED] }).allowed, true);
  assert.equal(evaluateAgyEgressPolicy({
    approvedAuthorities: [...AGY_PERSONAL_OAUTH_AUTHORITIES] }).allowed, true);
});

test("a closed egress policy refuses before launching any child or showing a URL", async () => {
  const { calls, options } = harness({ approvedAuthorities: null });
  await assert.rejects(runAgyOwnerConnect(options), (error) => {
    assert.equal(error.agyConnectGate, "egress");
    assert.equal(error.agyConnectMissingBoundary, "egress-authority-declaration");
    assert.deepEqual(error.agyConnectMissingBoundaries, ["egress-authority-declaration"]);
    return true;
  });
  assert.deepEqual(calls, []);
});

test("an implicit owner action never reaches the runtime", async () => {
  const { calls, options } = harness({ ownerAction: "refresh-models" });
  await assert.rejects(runAgyOwnerConnect(options),
    (error) => error.agyConnectGate === "owner-action");
  assert.deepEqual(calls, []);
});

test("a lease without bound egress stops before authenticate and still reaps", async () => {
  const { calls, options, transport } = harness({
    runtime: { createOwnerConnectTransport: async () => {
      calls.push("runtime.transport");
      return { confined: true, egressBound: false, transport };
    } },
  });
  await assert.rejects(runAgyOwnerConnect(options),
    (error) => error.agyConnectGate === "egress" && error.agyConnectDetail === "egress-not-bound");
  assert.equal(calls.includes("core.authenticate"), false);
  assert.equal(calls.includes("present"), false);
  assert.equal(calls.includes("transport.reap"), true);
});

test("authenticate starts after egress is bound and before the URL is awaited", async () => {
  const { calls, options, seen } = harness();
  const result = await runAgyOwnerConnect(options);
  assert.equal(result.connected, true);
  assert.equal(result.presented, true);
  assert.equal(result.relayBound, true);
  assert.equal(result.alreadyAuthenticated, false);
  assert.equal(result.authMethodId, "oauth-personal");
  assert.equal(result.selectable, false);
  assert.deepEqual(result.proxy.acceptedByAuthority, { "oauth2.googleapis.com:443": 1 });
  // The lease receives the exact declared set and the owner action.
  assert.deepEqual(seen.leaseArgs, { ownerAction: AGY_CONNECT_OWNER_ACTION,
    approvedAuthorities: [...APPROVED] });
  // The supervisor control and the broker are told the lease's bridge root.
  assert.equal(seen.controlOptions.bridgeRoot, BRIDGE_ROOT);
  assert.equal(seen.brokerOptions.bridgeRoot, BRIDGE_ROOT);
  // `authenticate` is invoked with one exact string, not an options object.
  assert.deepEqual(seen.authArgs, ["oauth-personal"]);
  assert.equal(typeof seen.authArgs[0], "string");
  // The authorization budget reaches the core constructor, because
  // authenticate() accepts no per-call timeout.
  assert.ok(Number.isInteger(seen.coreOptions.requestTimeoutMs));
  assert.ok(seen.coreOptions.requestTimeoutMs >= 5_000);
  const order = calls.filter((name) => ["proxy.start", "core.initialize",
    "core.authenticate", "broker.start", "supervisor.bind", "present"].includes(name));
  assert.deepEqual(order, ["proxy.start", "core.initialize", "core.authenticate",
    "supervisor.bind", "broker.start", "present"]);
});

test("the callback broker cannot start until the supervisor owns its private relay socket", async () => {
  const { calls, options } = harness({
    brokerFactory: () => ({
      status: { listening: true, used: true, closed: false },
      async start() {
        calls.push("broker.start");
        assert.equal(calls.includes("supervisor.bind"), true,
          "the private relay socket must exist before broker.start");
        return this;
      },
      async close() { calls.push("broker.close"); this.status.listening = false;
        this.status.closed = true; },
    }),
  });
  const result = await runAgyOwnerConnect(options);
  assert.equal(result.connected, true);
  assert.equal(calls.includes("broker.start"), true);
});

test("an already-authenticated private profile needs no URL and no presentation", async () => {
  const { calls, options, authGate } = harness({
    captureFactory: () => ({
      // No URL is ever emitted from a warm file-backed profile.
      whenBound: () => new Promise(() => {}),
      takeForBoundLiveTransport: () => { throw new Error("unreachable"); },
      close: () => calls.push("capture.close"),
    }),
    presentUrl: () => calls.push("present"),
  });
  authGate.resolve({ methodId: "oauth-personal", authenticated: true });
  const result = await runAgyOwnerConnect(options);
  assert.equal(result.connected, true);
  assert.equal(result.alreadyAuthenticated, true);
  assert.equal(result.presented, false);
  assert.equal(result.relayBound, false);
  assert.equal(calls.includes("present"), false);
  // Egress was open for the silent token refresh even though no URL appeared.
  assert.equal(calls.indexOf("proxy.start") < calls.indexOf("core.authenticate"), true);
  assert.equal(calls.includes("transport.reap"), true);
  assert.equal(result.cleanupConfirmed, true);
});

test("an authenticate failure before any URL fails Connect and still reaps", async () => {
  const { calls, options, authGate } = harness({
    captureFactory: () => ({
      whenBound: () => new Promise(() => {}),
      takeForBoundLiveTransport: () => { throw new Error("unreachable"); },
      close: () => calls.push("capture.close"),
    }),
  });
  authGate.reject(new Error("agent refused the authentication method"));
  // Mark the fixture rejection handled so the pre-start gap cannot trip the
  // runner's unhandled-rejection guard; the controller still observes it.
  void authGate.promise.catch(() => undefined);
  await assert.rejects(runAgyOwnerConnect(options), /refused the authentication method/);
  assert.equal(calls.includes("present"), false);
  assert.equal(calls.includes("transport.reap"), true);
});

test("an authenticate failure during bridge setup never shows a stale URL", async () => {
  const { calls, options, authGate } = harness({
    supervisorControl: async () => {
      calls.push("supervisor.bind");
      // AGY dies after the URL was captured but before presentation.
      authGate.reject(new Error("agent exited during authorization"));
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      return "READY";
    },
  });
  await assert.rejects(runAgyOwnerConnect(options), /exited during authorization/);
  assert.equal(calls.includes("supervisor.bind"), true);
  assert.equal(calls.includes("present"), false);
  assert.equal(calls.includes("transport.reap"), true);
});

test("a captured URL whose authority set disagrees with the declaration is never presented", async () => {
  const foreign = { authorizationUrl: AUTH_URL,
    authorizationAuthority: "accounts.example:443",
    callbackOrigin: "http://127.0.0.1:51234", callbackPath: "/", state: STATE };
  const { calls, options } = harness({
    captureFactory: () => ({
      whenBound: async () => foreign,
      takeForBoundLiveTransport: () => foreign,
      close: () => calls.push("capture.close"),
    }),
  });
  await assert.rejects(runAgyOwnerConnect(options), /unavailable|did not match/);
  assert.equal(calls.includes("supervisor.bind"), false);
  assert.equal(calls.includes("present"), false);
  assert.equal(calls.includes("transport.reap"), true);
});

test("teardown is not pinned to an authenticate request the core refuses to shut down", async () => {
  // The real core throws ACTIVE_REQUESTS from shutdown() while authenticate is
  // pending, and the vendor keeps that request open for its whole 300-second
  // login window. The reap must settle it, and the wait afterwards is bounded.
  const { calls, options } = harness({
    coreFactory: () => ({
      async initialize() { calls.push("core.initialize"); return { authMethods: AUTH_METHODS }; },
      authenticate(methodId) {
        calls.push(`core.authenticate:${methodId}`);
        return new Promise(() => {}); // never settles: the login window is open
      },
      shutdown() { calls.push("core.shutdown"); throw new Error("cannot shut down while ACP operations are active"); },
    }),
    captureFactory: () => ({
      whenBound: async () => ({ authorizationUrl: AUTH_URL,
        authorizationAuthority: "accounts.google.com:443",
        callbackOrigin: "http://127.0.0.1:51234", callbackPath: "/", state: STATE }),
      takeForBoundLiveTransport: (transport) => ({ authorizationUrl: AUTH_URL,
        authorizationAuthority: "accounts.google.com:443",
        callbackOrigin: "http://127.0.0.1:51234", callbackPath: "/", state: STATE, transport }),
      close: () => calls.push("capture.close"),
    }),
    supervisorControl: async () => { calls.push("supervisor.bind"); return "REJECTED"; },
  });
  const startedAt = Date.now();
  await assert.rejects(runAgyOwnerConnect(options),
    (error) => error.agyConnectGate === "callback-relay");
  // Well under the 300-second authorization budget: reap first, then a
  // bounded settle wait.
  assert.ok(Date.now() - startedAt < 10_000, "teardown must not wait for the login window");
  assert.equal(calls.includes("transport.reap"), true);
  assert.equal(calls.includes("present"), false);
  assert.ok(calls.indexOf("transport.reap") < calls.lastIndexOf("core.shutdown"));
});

test("a relay that is not READY aborts before presentation and still reaps", async () => {
  const { calls, options } = harness({ supervisorControl: async () => {
    calls.push("supervisor.bind"); return "REJECTED";
  } });
  await assert.rejects(runAgyOwnerConnect(options),
    (error) => error.agyConnectGate === "callback-relay");
  assert.equal(calls.includes("present"), false);
  assert.equal(calls.includes("broker.start"), false);
  assert.equal(calls.includes("proxy.close"), true);
  assert.equal(calls.includes("transport.reap"), true);
});

test("a broker that is not listening aborts after the private relay is bound", async () => {
  const { calls, options } = harness({ brokerFactory: () => ({
    status: { listening: false, used: false },
    async start() { calls.push("broker.start"); return this; },
    async close() { calls.push("broker.close"); },
  }) });
  await assert.rejects(runAgyOwnerConnect(options),
    (error) => error.agyConnectGate === "callback-broker");
  assert.equal(calls.includes("supervisor.bind"), true);
  assert.equal(calls.includes("present"), false);
  assert.equal(calls.includes("transport.reap"), true);
});

test("an owner cancel mid-flight shuts the core down, reaps, and presents nothing", async () => {
  const { calls, options } = harness({
    captureFactory: () => ({
      whenBound: () => new Promise(() => {}),
      takeForBoundLiveTransport: () => { throw new Error("unreachable"); },
      close: () => calls.push("capture.close"),
    }),
  });
  const window = createAgyConnectDeadline();
  const pending = runAgyOwnerConnect({ ...options, deadline: window });
  // The owner presses Cancel while authenticate is still in flight. This
  // timer stays referenced: the awaited Connect cannot settle without it.
  setTimeout(() => window.cancel("owner-cancelled"), 10);
  await assert.rejects(pending, /deadline ended/);
  assert.equal(calls.includes("core.authenticate"), true);
  assert.equal(calls.includes("present"), false);
  assert.equal(calls.includes("core.shutdown"), true);
  assert.equal(calls.includes("transport.reap"), true);
});

test("cleanup is confirmed only when bwrap, inner descendants, proxy, and bridge root are all gone", async () => {
  const both = await runAgyOwnerConnect(harness().options);
  assert.equal(both.cleanup.status, "CONFIRMED_EMPTY");
  assert.equal(both.descendants.status, "CONFIRMED_EMPTY");
  assert.equal(both.proxyCleanup.status, "CONFIRMED_CLOSED");
  assert.equal(both.cleanupConfirmed, true);

  // An empty outer bwrap group does not prove the supervisor's descendants.
  const noProver = await runAgyOwnerConnect(harness({ verifyDescendantsEmpty: null }).options);
  assert.equal(noProver.cleanup.status, "CONFIRMED_EMPTY");
  assert.equal(noProver.descendants.status, "UNPROVEN");
  assert.equal(noProver.descendants.reason, "no-descendant-prover");
  assert.equal(noProver.cleanupConfirmed, false);

  const lingering = await runAgyOwnerConnect(harness({
    verifyDescendantsEmpty: async () => ({ confirmedEmpty: false, reason: "relay-pid-alive" }),
  }).options);
  assert.equal(lingering.descendants.status, "UNPROVEN");
  assert.equal(lingering.descendants.reason, "relay-pid-alive");
  assert.equal(lingering.cleanupConfirmed, false);

  const thrower = await runAgyOwnerConnect(harness({
    verifyDescendantsEmpty: async () => { throw new Error("procfs denied"); },
  }).options);
  assert.equal(thrower.descendants.reason, "descendant-prover-failed");
  assert.equal(thrower.cleanupConfirmed, false);
});

test("a removed child cannot mask an unremoved proxy socket or bridge root", async () => {
  const { options, transport } = harness();
  transport.reap = async () => ({ status: "CONFIRMED_EMPTY", remainingMembers: 0,
    providerEgress: { closed: true, socketRemoved: false, remainingPeers: 0 },
    bridgeRootRemoved: false });
  const result = await runAgyOwnerConnect(options);
  assert.equal(result.cleanup.status, "CONFIRMED_EMPTY");
  assert.equal(result.descendants.status, "CONFIRMED_EMPTY");
  assert.equal(result.proxyCleanup.status, "UNPROVEN");
  assert.equal(result.cleanup.bridgeRootRemoved, false);
  assert.equal(result.cleanupConfirmed, false);
});

test("a failed broker close cannot be reported as clean teardown", async () => {
  const { options } = harness({ brokerFactory: () => ({
    status: { listening: true, used: true, closed: false },
    async start() { return this; },
    async close() { throw new Error("callback listener did not close"); },
  }) });
  const result = await runAgyOwnerConnect(options);
  assert.equal(result.brokerCleanup.status, "UNPROVEN");
  assert.equal(result.cleanupConfirmed, false);
});

test("an unproven outer reap is reported, never escalated or claimed as clean", async () => {
  const { calls, options, transport } = harness();
  transport.reap = async () => {
    calls.push("transport.reap");
    return { status: "UNPROVEN", remainingMembers: 2 };
  };
  const result = await runAgyOwnerConnect(options);
  assert.equal(result.connected, true);
  assert.equal(result.cleanupConfirmed, false);
  assert.equal(result.cleanup.status, "UNPROVEN");
  assert.equal(result.cleanup.remainingMembers, 2);
  assert.equal(result.proxyCleanup.status, "UNPROVEN");
  // No broader remedy than the transport's own exact child identity path.
  assert.deepEqual(calls.filter((name) => name.startsWith("transport.")),
    ["transport.ready", "transport.close", "transport.reap"]);
});

test("a reap that throws still reports UNPROVEN instead of rejecting Connect", async () => {
  const { options, transport } = harness();
  transport.reap = async () => { throw new Error("procfs read failed"); };
  const result = await runAgyOwnerConnect(options);
  assert.equal(result.cleanupConfirmed, false);
  assert.equal(result.cleanup.status, "UNPROVEN");
  assert.equal(result.cleanup.remainingMembers, null);
});

test("a child spawned after the deadline is lost is still reaped, not leaked", async () => {
  const { calls, options, transport } = harness();
  const spent = createAgyConnectDeadline();
  spent.cancel("owner-cancelled");
  // The launch is already in flight when the window closes: its bwrap child
  // resolves with no awaiting owner, which is exactly the zombie case.
  const late = { ...options, deadline: spent,
    // Referenced on purpose: teardown must stay awake long enough to adopt and
    // reap this late child, which is the property under test.
    runtime: { createOwnerConnectTransport: () => new Promise((resolve) => {
      setTimeout(() => {
        calls.push("runtime.transport");
        resolve({ confined: true, egressBound: true, bridgeRoot: BRIDGE_ROOT, transport,
          providerEgress: () => ({}) });
      }, 25);
    }) } };
  await assert.rejects(runAgyOwnerConnect(late), /deadline ended/);
  assert.equal(calls.includes("runtime.transport"), true);
  assert.equal(calls.includes("transport.reap"), true);
  assert.equal(calls.includes("present"), false);
  assert.equal(calls.includes("core.authenticate"), false);
});

test("supervisor control keeps its established shape and accepts a deadline slice", () => {
  const message = { type: "bind-callback", callbackOrigin: "http://127.0.0.1:42729",
    callbackPath: "/", state: "opaque-state-1234567890" };
  assert.deepEqual(validateAgySupervisorControl(message), {
    callbackOrigin: message.callbackOrigin, callbackPath: "/", state: message.state,
  });
  assert.deepEqual(validateAgySupervisorControl({ ...message, lifetimeMs: 240_000 }), {
    callbackOrigin: message.callbackOrigin, callbackPath: "/", state: message.state,
    lifetimeMs: 240_000,
  });
  for (const bad of [0, 999, 300_001, 1.5, "240000", null]) {
    assert.throws(() => validateAgySupervisorControl({ ...message, lifetimeMs: bad }),
      /unavailable/);
  }
});

test("supervisor cleanup readback is a separate surface from status", () => {
  const supervisor = new AgySandboxSupervisor();
  assert.deepEqual(supervisor.status, {
    started: false, controlListening: false, callbackBound: false, closed: false,
    egressRelayListening: false,
  });
  assert.deepEqual(supervisor.cleanupStatus(),
    { controlSocketRemoved: true, relay: null, egressRelay: null });
});

test("one deadline governs every stage budget and can be cancelled", () => {
  let clock = 0;
  const deadline = createAgyConnectDeadline({ totalMs: 300_000, now: () => clock });
  assert.equal(deadline.totalMs, 300_000);
  assert.equal(deadline.remaining(), 300_000);
  assert.equal(deadline.budget(5_000), 5_000);
  clock = 299_000;
  // A stage can never draw more than the shared window has left.
  assert.equal(deadline.budget(30_000), 1_000);
  assert.equal(deadline.cancel("owner-cancelled"), "owner-cancelled");
  assert.equal(deadline.expired, true);
  assert.throws(() => deadline.budget(1_000), /deadline ended/);
  clock = 400_000;
  const elapsed = createAgyConnectDeadline({ totalMs: 1_000, now: () => clock });
  clock = 401_001;
  assert.equal(elapsed.expired, true);
  assert.equal(elapsed.reason, "elapsed");
  assert.throws(() => createAgyConnectDeadline({ totalMs: 300_001 }), RangeError);
});

test("a per-stage bound cannot consume the whole owner window", async () => {
  const window = createAgyConnectDeadline();
  const stalled = new Promise(() => {});
  // Every timer inside the deadline is unref'd, so hold the loop open with one
  // referenced handle to keep this assertion deterministic.
  const keepalive = setTimeout(() => {}, 1_000);
  try {
    await assert.rejects(window.guard(stalled, 50), /stage-timeout/);
  } finally { clearTimeout(keepalive); }
  // The window itself is still open for the remaining stages.
  assert.equal(window.expired, false);
  assert.ok(window.remaining() > 200_000);
});
