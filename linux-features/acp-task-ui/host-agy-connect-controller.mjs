// Owner-initiated AGY Connect controller. It sequences the one leased bwrap
// launch (host CONNECT proxy plus supervised namespace), the exact-identity URL
// capture, the private callback bridge, and the owner presentation against a
// single 300-second deadline, then reaps through the lease's own exact child
// identity path.
//
// ORDER IS LOAD-BEARING. The official AGY server prints its authorization URL
// only while it is servicing an `authenticate` request, so the request must be
// started and left in flight before the URL can be observed. Awaiting the URL
// first deadlocks: AGY has nothing to print until asked. See `core.mjs:326` -
// `authenticate(methodId)` takes one string, resolves `{methodId,
// authenticated:true}`, and is bounded by the core's constructor
// `requestTimeoutMs`, not by any per-call option.
//
// Egress is bound before `authenticate`, not after the URL. A warm file-backed
// profile refreshes its token during `authenticate` without printing any URL,
// and a cold one exchanges the callback code the moment it arrives; both need
// the tunnel already open. The lease from `createOwnerConnectTransport` opens
// the host proxy and the supervisor relay together, so there is no separate
// proxy factory here and no window in which the agent has network without an
// allowlist.
//
// Two gates that earlier revisions kept closed are retired, not opened:
// "agy-inner-peer-identity" and "egress-peer-identity" assumed the vendor
// process would dial the host Unix socket itself. Every HTTP stack in the
// pinned 1.1.1 server rejects a Unix-socket proxy (agy-readonly-admission.md,
// 2026-09-17), so `SO_PEERCRED` can only ever name the supervisor's relay and
// those gates could never be satisfied. The one remaining precondition is a
// declared exact authority set; the record-declared list is the policy.

import { AGY_CONNECT_DEADLINE_MS, createAgyConnectDeadline } from "./host-agy-connect-deadline.mjs";
import { collectAgyObservedAuthorities } from "./host-agy-connect-guard.mjs";
import { AGY_CONNECT_OWNER_ACTION, requireAgyPersonalOAuthMethod,
  validAgyApprovedAuthorities } from "./host-agy-runtime.mjs";
import { AgyOwnerConnectUrlCapture } from "./host-agy-owner-connect-capture.mjs";
import { AgyHostCallbackBroker } from "./host-agy-callback-broker.mjs";

export { AGY_CONNECT_DEADLINE_MS };

// Ordered gates. `presentation` is only reached when every earlier gate has a
// positive readback, so the owner never sees a URL that cannot complete.
export const AGY_CONNECT_GATES = Object.freeze([
  "owner-action", "runtime", "transport", "egress", "auth-method",
  "url-capture", "callback-relay", "callback-broker", "presentation",
  "authenticate",
]);

const TRANSPORT_READY_MS = 5_000;
const INITIALIZE_MS = 30_000;
const CAPTURE_MS = 60_000;
const CONTROL_MS = 10_000;
const MIN_AUTHENTICATE_MS = 5_000;
const LATE_ADOPTION_MS = 3_000;
const AUTH_SETTLE_MS = 5_000;

function gateFailure(gate, missingBoundary, detail) {
  const error = new Error(`AGY Connect stopped at the ${gate} gate`);
  error.agyConnectGate = gate;
  error.agyConnectMissingBoundary = missingBoundary ?? null;
  // `detail` is a coarse slug only. A URL, code, or state must never reach it.
  error.agyConnectDetail = typeof detail === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(detail)
    ? detail : null;
  return error;
}

function requireFunction(value, label) {
  if (typeof value !== "function") throw new TypeError(`${label} is required`);
  return value;
}

// The egress-policy precondition. Pure, so a caller can ask whether Connect can
// start at all without launching a process or touching the network.
export function evaluateAgyEgressPolicy({ approvedAuthorities = null } = {}) {
  const missing = [];
  if (!validAgyApprovedAuthorities(approvedAuthorities)) {
    missing.push("egress-authority-declaration");
  }
  return Object.freeze({
    allowed: missing.length === 0,
    missingBoundaries: Object.freeze(missing),
    // The OAuth result and a live confirmation that only the declared
    // authorities are dialled are established by running Connect, never by
    // source inspection.
    pendingVerification: Object.freeze(["oauth-result", "live-egress-observation"]),
  });
}

async function reapTransport(transport) {
  try {
    transport.close();
    const cleanup = await transport.reap();
    return Object.freeze({ status: cleanup?.status ?? "UNPROVEN",
      remainingMembers: cleanup?.remainingMembers ?? null,
      providerEgress: cleanup?.providerEgress ?? null,
      bridgeRootRemoved: cleanup?.bridgeRootRemoved === true });
  } catch {
    // Never escalate to a broad or process-group kill here. The transport owns
    // the only exact child identity, and an unproven reap stays unproven.
    return Object.freeze({ status: "UNPROVEN", remainingMembers: null,
      providerEgress: null, bridgeRootRemoved: false });
  }
}

// `coreFactory({ transport, requestTimeoutMs })` must construct the ACP core
// with that bound: the authorization request stays in flight for the whole
// owner sign-in, and `core.mjs` reads this only from its constructor.
//
// `supervisorControl(message, { timeoutMs, bridgeRoot })` must write one
// newline-framed `bind-callback` message to the supervisor's in-namespace
// control socket under `bridgeRoot` and resolve with its exact reply line. The
// controller never joins a namespace.
export async function runAgyOwnerConnect({
  ownerAction, runtime, approvedAuthorities = null,
  coreFactory, supervisorControl, presentUrl,
  verifyDescendantsEmpty = null,
  captureFactory = (options) => new AgyOwnerConnectUrlCapture(options).attach(),
  brokerFactory = (options) => new AgyHostCallbackBroker(options),
  deadline = null,
  totalMs = AGY_CONNECT_DEADLINE_MS,
} = {}) {
  if (ownerAction !== AGY_CONNECT_OWNER_ACTION) {
    throw gateFailure("owner-action", null, "implicit-action");
  }
  requireFunction(coreFactory, "AGY Connect ACP core factory");
  requireFunction(supervisorControl, "AGY Connect supervisor control writer");
  requireFunction(presentUrl, "AGY Connect owner presentation callback");
  requireFunction(runtime?.createOwnerConnectTransport, "AGY Connect runtime transport factory");

  // Gate order matters: the precondition is checked before a single process
  // is launched, so a closed gate costs no child and no OAuth attempt.
  const egress = evaluateAgyEgressPolicy({ approvedAuthorities });
  if (!egress.allowed) {
    throw Object.assign(
      gateFailure("egress", egress.missingBoundaries[0], "egress-not-allowed"),
      { agyConnectMissingBoundaries: egress.missingBoundaries,
        agyConnectPendingVerification: egress.pendingVerification },
    );
  }
  // The window starts only once the precondition has passed, so a refused
  // Connect never consumes part of the owner's 300 seconds.
  deadline ??= createAgyConnectDeadline({ totalMs });

  let launched = null;
  let capture = null;
  let broker = null;
  let core = null;
  let authTracked = null;
  let presented = false;
  let relayBound = false;
  let alreadyAuthenticated = false;
  let outcome = null;
  let tornDown = false;
  let cleanup = Object.freeze({ status: "UNPROVEN", remainingMembers: null,
    providerEgress: null, bridgeRootRemoved: false });
  let brokerCleanup = Object.freeze({ status: "NOT_STARTED" });
  let proxyCleanup = Object.freeze({ status: "NOT_STARTED" });
  let lateAdoptionObserved = false;
  let adoptionsSettled = true;
  const adoptions = new Set();

  // A stage that loses the deadline race is abandoned by `guard`, but its side
  // effect still lands: a spawned bwrap child, a bound host port, a listening
  // Unix socket. Adoption releases those late arrivals instead of leaking a
  // process or a socket that no longer has an owner.
  function adopt(promise, release) {
    adoptions.add(Promise.resolve(promise).then(
      (value) => {
        if (value != null && tornDown) {
          lateAdoptionObserved = true;
          return release(value);
        }
        return undefined;
      },
      () => undefined,
    ).catch(() => undefined));
    return promise;
  }

  try {
    launched = await deadline.guard(adopt(
      runtime.createOwnerConnectTransport({ ownerAction, approvedAuthorities }),
      (late) => reapTransport(late.transport),
    ));
    const transport = launched?.transport;
    if (!transport) throw gateFailure("transport", null, "no-transport");
    await deadline.guard(transport.ready({ timeoutMs: deadline.budget(TRANSPORT_READY_MS) }));
    // The lease must have bound its own egress: a private bridge root, the
    // host proxy on it, and the supervisor relay pointing at it. Without that
    // readback the agent would have no network and `authenticate` would fail
    // in a way that looks like a login problem.
    const bridgeRoot = launched.bridgeRoot;
    if (launched.egressBound !== true || typeof launched.providerEgress !== "function" ||
        typeof bridgeRoot !== "string" || !bridgeRoot.startsWith("/")) {
      throw gateFailure("egress", null, "egress-not-bound");
    }

    // One bound authorization budget for the whole sign-in. `authenticate()`
    // accepts no per-call timeout, so this must reach the core's constructor.
    const authBudget = deadline.budget(AGY_CONNECT_DEADLINE_MS, MIN_AUTHENTICATE_MS);
    core = coreFactory({ transport, requestTimeoutMs: authBudget });
    const initialized = await deadline.guard(core.initialize(), INITIALIZE_MS);
    let personalOAuth;
    try { personalOAuth = requireAgyPersonalOAuthMethod(initialized?.authMethods); }
    catch { throw gateFailure("auth-method", null, "no-personal-oauth"); }

    // Observers attach before the request that makes AGY print its URL.
    capture = captureFactory({ transport, authMethods: initialized.authMethods, ownerAction });

    // Start authentication and leave it in flight. AGY emits its authorization
    // URL while servicing this request, so awaiting it here would deadlock.
    // One permanent handler keeps an early failure from becoming an unhandled
    // rejection on any exit path.
    authTracked = core.authenticate(personalOAuth.id);
    void authTracked.catch(() => undefined);
    // Neither arm of the race rejects, so losing arms cannot leak a rejection.
    let authFailure = null;
    const authArm = authTracked.then(
      (value) => ({ kind: "authenticated", value }),
      (error) => { authFailure = error; return { kind: "auth-failed", error }; },
    );
    const captureArm = Promise.resolve(capture.whenBound()).then(
      (binding) => ({ kind: "url", binding }),
      (error) => ({ kind: "capture-failed", error }),
    );
    let captureTimer;
    const captureTimeout = new Promise((_resolve, reject) => {
      captureTimer = setTimeout(
        () => reject(gateFailure("url-capture", null, "no-url-observed")),
        deadline.budget(CAPTURE_MS),
      );
      captureTimer.unref?.();
    });
    let first;
    try {
      first = await deadline.guard(Promise.race([captureArm, authArm, captureTimeout]));
    } finally {
      clearTimeout(captureTimer);
      void captureTimeout.catch(() => undefined);
    }
    if (first.kind === "capture-failed") throw first.error;
    if (first.kind === "auth-failed") throw first.error;

    if (first.kind === "url") {
      const observed = first.binding;
      const binding = capture.takeForBoundLiveTransport(transport);

      // The pinned authorization URL and the declared authority set must
      // agree with the guard before anything is shown to the owner.
      collectAgyObservedAuthorities(observed, approvedAuthorities);

      // The host broker connects to the private Unix socket created by the
      // supervisor's relay. Bind the relay first, or broker.start() cannot
      // succeed in a real namespace even though isolated mocks can.
      const reply = await deadline.guard(supervisorControl({
        type: "bind-callback", callbackOrigin: binding.callbackOrigin,
        callbackPath: binding.callbackPath, state: binding.state,
        lifetimeMs: deadline.budget(AGY_CONNECT_DEADLINE_MS, MIN_AUTHENTICATE_MS),
      }, { timeoutMs: deadline.budget(CONTROL_MS), bridgeRoot }));
      if (reply !== "READY") throw gateFailure("callback-relay", null, "relay-not-ready");
      relayBound = true;

      broker = brokerFactory({ transport, binding, bridgeRoot,
        lifetimeMs: deadline.budget(AGY_CONNECT_DEADLINE_MS, MIN_AUTHENTICATE_MS) });
      await deadline.guard(broker.start());
      if (broker.status?.listening !== true) {
        throw gateFailure("callback-broker", null, "broker-not-listening");
      }

      // If the authorization request died while the bridge was being built,
      // its URL is already stale. Never show the owner a dead sign-in link.
      if (authFailure !== null) throw authFailure;

      // Only now is the URL presentable: the relay accepted the binding, the
      // host broker owns the exact callback port, and egress is bounded.
      await deadline.guard(Promise.resolve(presentUrl({
        authorizationUrl: binding.authorizationUrl,
        callbackOrigin: binding.callbackOrigin,
        expiresInMs: deadline.remaining(),
      })));
      presented = true;
    } else {
      // AGY completed authentication from its private file-backed profile
      // without printing a URL. Nothing was presented and no callback ran.
      alreadyAuthenticated = true;
    }

    const authenticated = await deadline.guard(authTracked);
    outcome = {
      ownerAction, gate: "authenticate",
      // The real core resolves `{methodId, authenticated:true}`.
      connected: authenticated?.authenticated === true,
      authMethodId: authenticated?.methodId ?? null,
      callbackDelivered: broker?.status?.used === true,
      presented, relayBound, alreadyAuthenticated,
      proxy: launched.providerEgress() ?? null,
      // Sign-in alone does not start a session; runtime readiness is checked separately.
      selectable: false,
      pendingVerification: egress.pendingVerification,
    };
  } finally {
    // Cancel first so every remaining stage sees one settled deadline, and
    // mark teardown so a late adoption releases itself instead of lingering.
    tornDown = true;
    deadline.cancel("teardown");
    try { capture?.close(); } catch { /* Capture teardown is best-effort. */ }
    if (broker) {
      brokerCleanup = Object.freeze({ status: "UNPROVEN" });
      try {
        await broker.close();
        if (broker.status?.closed === true && broker.status?.listening === false) {
          brokerCleanup = Object.freeze({ status: "CONFIRMED_CLOSED" });
        }
      } catch { /* An unproved broker close must not claim clean teardown. */ }
    }
    // The real core refuses `shutdown()` while `authenticate` is pending, and
    // the vendor keeps that request open for its whole 300-second login
    // window. Reap first: the transport's exact-group stop ends the child, the
    // transport reports closed, and the core faults every pending request.
    // Only then is the tracked promise awaited, and only briefly, so teardown
    // can never be pinned to the authorization budget. An earlier revision
    // awaited it before reaping and hung for the full window.
    try { core?.shutdown(); } catch { /* Refused while a request is pending; the reap settles it. */ }
    // Never repaired by a signal to anything wider than the transport's own
    // exact child identity. An unproven reap is reported, not escalated. The
    // lease closes its own proxy inside reap; its readback is judged here.
    if (launched?.transport) {
      cleanup = await reapTransport(launched.transport);
      proxyCleanup = Object.freeze({ status: cleanup.providerEgress?.closed === true &&
        cleanup.providerEgress?.socketRemoved === true ? "CONFIRMED_CLOSED" : "UNPROVEN" });
    }
    try { core?.shutdown(); } catch { /* Faulted or already closed; nothing left to release. */ }
    if (authTracked) {
      let settleTimer;
      await Promise.race([
        authTracked.then(() => undefined, () => undefined),
        new Promise((resolve) => { settleTimer = setTimeout(resolve, AUTH_SETTLE_MS); settleTimer.unref?.(); }),
      ]);
      clearTimeout(settleTimer);
    }
    // Give abandoned stages a bounded chance to hand back their resource. A
    // factory that never settles must not hold teardown open.
    if (adoptions.size > 0) {
      let timer;
      adoptionsSettled = await Promise.race([
        Promise.allSettled([...adoptions]).then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), LATE_ADOPTION_MS); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
    }
  }
  // The outer bwrap group being empty does not prove the supervisor's inner
  // descendants are gone. Without that separate readback, cleanup stays
  // unconfirmed rather than being claimed.
  let descendants = Object.freeze({ status: "UNPROVEN", reason: "no-descendant-prover" });
  if (typeof verifyDescendantsEmpty === "function") {
    try {
      const proof = await verifyDescendantsEmpty({ bridgeRoot: launched?.bridgeRoot ?? null });
      descendants = Object.freeze({
        status: proof?.confirmedEmpty === true ? "CONFIRMED_EMPTY" : "UNPROVEN",
        reason: proof?.confirmedEmpty === true ? null : proof?.reason ?? "descendants-unproven",
      });
    } catch { descendants = Object.freeze({ status: "UNPROVEN", reason: "descendant-prover-failed" }); }
  }
  return Object.freeze({ ...outcome, cleanup, descendants, brokerCleanup, proxyCleanup,
    lateAdoptionObserved, adoptionsSettled,
    deadline: deadline.status(),
    cleanupConfirmed: cleanup.status === "CONFIRMED_EMPTY" &&
      cleanup.bridgeRootRemoved === true &&
      descendants.status === "CONFIRMED_EMPTY" &&
      ["NOT_STARTED", "CONFIRMED_CLOSED"].includes(brokerCleanup.status) &&
      proxyCleanup.status === "CONFIRMED_CLOSED" &&
      !lateAdoptionObserved && adoptionsSettled });
}
