import assert from "node:assert/strict";
import test from "node:test";
import { formatAcpFailureDetail } from "./host-child-task-service.mjs";
test("failure readback distinguishes deadline phases without exposing provider text", () => {
  assert.equal(formatAcpFailureDetail({ method: "session/prompt", deadline: "idle", updatesObserved: 0 }),
    "; phase=session/prompt; deadline=idle; updates=0; replay=unsafe");
  assert.equal(formatAcpFailureDetail({ method: "session/new", deadline: "absolute", updatesObserved: 3 }),
    "; phase=session/new; deadline=absolute; updates=3; replay=unsafe");
  assert.equal(formatAcpFailureDetail({ method: "private provider data" }), "");
  assert.equal(formatAcpFailureDetail({ method: "session/prompt", deadline: "private", updatesObserved: Infinity }),
    "; phase=session/prompt; deadline=none; updates=unknown; replay=unsafe");
});

test("a lost transport reports its host-owned close reason and exit status", () => {
  assert.equal(formatAcpFailureDetail({ code: "TRANSPORT_LOST", method: null,
    transportCause: "grok-vendor-notice-bound", transportExit: "SIGTERM" }),
  "; cause=grok-vendor-notice-bound; exit=SIGTERM");
  assert.equal(formatAcpFailureDetail({ method: "session/prompt", deadline: "none", updatesObserved: 4,
    transportCause: "process-exit", transportExit: "1" }),
  "; phase=session/prompt; deadline=none; updates=4; replay=unsafe; cause=process-exit; exit=1");
  assert.equal(formatAcpFailureDetail({ method: null, transportCause: "Provider said: oops",
    transportExit: "exit 1" }), "");
});

test("a session-map miss retains only the bounded RPC fingerprint", () => {
  assert.equal(formatAcpFailureDetail({
    code: "SESSION_UNKNOWN", method: "session/set_config_option", remoteCode: -32602,
    sessionKnown: false, updatesObserved: 0, replaySafe: false,
  }), "; phase=session/set_config_option; deadline=none; updates=0; replay=unsafe; rpc=-32602; session=unknown");
  // Free-form agent text and non-numeric codes are never retained.
  assert.equal(formatAcpFailureDetail({
    method: "session/set_config_option", remoteCode: "Unknown session",
    sessionKnown: false, transportCause: "Provider said: secret",
  }), "; phase=session/set_config_option; deadline=none; updates=unknown; replay=unsafe; session=unknown");
  assert.equal(formatAcpFailureDetail({ method: "session/prompt", remoteCode: -32000 }),
    "; phase=session/prompt; deadline=none; updates=unknown; replay=unsafe; rpc=-32000");
  assert.equal(formatAcpFailureDetail({ method: null, remoteCode: -32602, sessionKnown: false }),
    "; rpc=-32602; session=unknown");
});

test("a create-window stderr classification is a bounded token only", () => {
  assert.equal(formatAcpFailureDetail({
    code: "SESSION_UNKNOWN", method: "session/set_config_option", remoteCode: -32602,
    sessionKnown: false, updatesObserved: 0, replaySafe: false,
    createStderr: { bytes: 42, tailBytes: 20, sha256: "a".repeat(64), classification: "session-state" },
  }), "; phase=session/set_config_option; deadline=none; updates=0; replay=unsafe; rpc=-32602; session=unknown; stderr-class=session-state");
  // unknown / hostile classifications never widen the token
  assert.equal(formatAcpFailureDetail({
    method: "session/new",
    createStderr: { classification: "unknown" },
  }), "; phase=session/new; deadline=none; updates=unknown; replay=unsafe");
  assert.equal(formatAcpFailureDetail({
    method: "session/new",
    createStderr: { classification: "PRIVATE TEXT 429" },
  }), "; phase=session/new; deadline=none; updates=unknown; replay=unsafe");
  assert.equal(JSON.stringify(formatAcpFailureDetail({
    method: "session/new",
    createStderr: { classification: "session-state", sha256: "a".repeat(64), bytes: 10, tailBytes: 4 },
  })).includes("PRIVATE"), false);
});

test("a host refusal reason is a bounded token that survives the evidence contract", () => {
  assert.equal(formatAcpFailureDetail({ method: "session/prompt", updatesObserved: 17,
    remoteCode: -32603, refusal: "credential-replaced" }),
  "; phase=session/prompt; deadline=none; updates=17; replay=unsafe; rpc=-32603; refusal=credential-replaced");
  assert.equal(formatAcpFailureDetail({ method: "session/prompt", updatesObserved: 0,
    remoteCode: -32603, refusal: "credential-generation-gap" }),
  "; phase=session/prompt; deadline=none; updates=0; replay=unsafe; rpc=-32603; refusal=credential-generation-gap");
  // A refusal outside the bounded vocabulary never widens the detail.
  assert.equal(formatAcpFailureDetail({ method: "session/prompt", updatesObserved: 0,
    refusal: "Provider said: secret" }),
  "; phase=session/prompt; deadline=none; updates=0; replay=unsafe");
  assert.equal(formatAcpFailureDetail({ method: "session/prompt", updatesObserved: 0,
    refusal: "PRIVATE" }),
  "; phase=session/prompt; deadline=none; updates=0; replay=unsafe");
  assert.equal(JSON.stringify(formatAcpFailureDetail({ method: "session/prompt",
    refusal: "credential-replaced" })).includes("private"), false);
});
