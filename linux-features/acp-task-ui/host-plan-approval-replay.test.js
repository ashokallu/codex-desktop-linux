const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { observePlanApproval, checkPlanApproval } = require("./host-native-origin.js");

// A protocol-shape replay derived from an ACP council refusal. All local
// profile, host, thread, turn and call identifiers are synthetic fixtures. The owner approved
// the plan, the plan digest matched the displayed text byte for byte, and the
// host still refused every dispatch with `council_plan_approval_required`.
// The producer request event carries the calling tool's id as `itemId`; the
// refused build read `callId`, which the app-server never sends, so the
// approval could never bind to the decision that granted it.

// The non-sensitive plan shape is retained so its artifact digest stays bound.
const RECORDED_PLAN = "ACP round plan:\n- Objective: Inventory each selected ACP agent’s accessible tools and capabilities by having each agent author a dedicated Markdown report in `tmp/acp-agent-capabilities/`. Direct current-branch writes are not supported by this grant, so I will use the supported isolated-worktree write target and then integrate the five completed reports into the current checkout after full readback.\n- Council this turn: 5 selected, unassigned, write-admitted agents: agy (`gemini-4-argon` / `low`), claude-code (`haiku` / `high`), codex-acp (`gpt-6-luna` / `max`), deepseek (`deepseek-flash` / `max`), grok-build (`grok-4.7` / `xhigh`). No council role is assigned; I will use neutral unassigned labels and no role brief.\n- Who gets what, and why: Each agent gets one initial bounded prompt asking it to create only `tmp/acp-agent-capabilities/<agent>.md`, list every tool it can access and what it can do with each, and confirm actual write/readback within its admitted isolated-worktree scope. I need one file per agent so the reports remain independent and directly attributable.\n- Access: `isolated-worktree`, write scope limited to `tmp/acp-agent-capabilities/`; no `.git`, no source code edits, no commits, no pushes, no shell, no network, no build, no package, no install, no restart. Main will read complete child results and artifacts, then create the same files in the current checkout as integration.\n- Bounds: Up to 10 total provider prompts across all five agents, including initial prompts and any needed clarifying or corrective follow-ups; stop after five complete reports, 10 prompts, or a route-level refusal. No additional retries, reopens, transfers, or follow-ups beyond 10 without a new approval. Cost unknown.\n- Phase classification: Phase: capability inventory / revision 2. Work type/outcome: current checkout `tmp/acp-agent-capabilities/` with one Markdown capability report per agent. Owner: Main Codex as orchestrator and integrator; ACP agents as isolated writers. Allowed effects: isolated-worktree file writes limited to the named directory, plus Main-owned creation of the same five files in current checkout after complete readback. Excluded: source edits, Git operations, builds, tests, installs, restarts, remote writes, cleanup, and provider calls beyond 10. Risk: Complexity low (five bounded file writes); Risk medium (current grant is unassigned, and direct current-branch writes are unsupported, so isolated-worktree plus Main integration is the only safe route; route refusal or incomplete child result would block integration). Exit proof: five complete ACP child results with readable artifacts and five matching files in current checkout. Next owner: Main Codex for integration and final report.";

const RECORDED_THREAD_ID = "d8712488-be13-1c5c-a5ce-313c403376c0";
const RECORDED_TURN_ID = "4c58ffd1-b223-a0c4-b3bf-a6300cff4573";

// A synthetic decision journal for that producer shape: one blocking question, one
// approval answered with feedback, then two approvals answered with Approve.
const RECORDED_RECORDS = [
{
      "binding": {
            "schema_version": 1,
            "namespace": "codex_app",
            "tool": "request_user_decision",
            "mode": "approval",
            "profile_id": "39e5ada38a6ec0fe1c1bd5656edf8ca3d1426b48b4fb180ecb0023d34a9b77d3",
            "auth_mode": "Chatgpt",
            "auth_revision": 0,
            "host_id": "36608cb4-6498-f888-632e-407728bc4138",
            "thread_id": "d8712488-be13-1c5c-a5ce-313c403376c0",
            "turn_id": "4c58ffd1-b223-a0c4-b3bf-a6300cff4573",
            "call_id": "call_fixture_7f8dbced6d2a6a1465514a50",
            "decision_id": "acp-capability-inventory-isolated-worktree",
            "version": "1",
            "artifact_digest": "sha256:d4c5cb5e1a6d8c098b74c7ccb1f034e60aa65e5adf55517a7de9a7ce302dd07b",
            "request_digest": "sha256:70aacb602b2bacc60c473935ca5019662ba78e487ac9ae6c2681a638e99c54d4"
      },
      "state": {
            "status": "resolved",
            "answers": [
                  "Feedback received"
            ],
            "disposition": "feedback",
            "resolved_at_ms": 1793004691794
      }
},
{
      "binding": {
            "schema_version": 1,
            "namespace": "codex_app",
            "tool": "request_user_decision",
            "mode": "approval",
            "profile_id": "39e5ada38a6ec0fe1c1bd5656edf8ca3d1426b48b4fb180ecb0023d34a9b77d3",
            "auth_mode": "Chatgpt",
            "auth_revision": 0,
            "host_id": "36608cb4-6498-f888-632e-407728bc4138",
            "thread_id": "d8712488-be13-1c5c-a5ce-313c403376c0",
            "turn_id": "4c58ffd1-b223-a0c4-b3bf-a6300cff4573",
            "call_id": "call_fixture_db45ac400485ba0817106e15",
            "decision_id": "acp-capability-inventory-isolated-worktree",
            "version": "2",
            "artifact_digest": "sha256:27f433037100d1a2a33a34201b60f97136949ec73bdab173a9cd802a6b314ba6",
            "request_digest": "sha256:65f4a24d17b33d68905aeeb210a4299192373bbc145fbb3eb6bd42d6a2a932ab"
      },
      "state": {
            "status": "resolved",
            "answers": [
                  "Approve"
            ],
            "disposition": "approved",
            "resolved_at_ms": 1793004786266
      }
},
{
      "binding": {
            "schema_version": 1,
            "namespace": "codex_app",
            "tool": "request_user_decision",
            "mode": "approval",
            "profile_id": "39e5ada38a6ec0fe1c1bd5656edf8ca3d1426b48b4fb180ecb0023d34a9b77d3",
            "auth_mode": "Chatgpt",
            "auth_revision": 0,
            "host_id": "36608cb4-6498-f888-632e-407728bc4138",
            "thread_id": "d8712488-be13-1c5c-a5ce-313c403376c0",
            "turn_id": "4c58ffd1-b223-a0c4-b3bf-a6300cff4573",
            "call_id": "call_fixture_d1f07df091072d49125e5693",
            "decision_id": "acp-capability-inventory-isolated-worktree-2",
            "version": "3",
            "artifact_digest": "sha256:27f433037100d1a2a33a34201b60f97136949ec73bdab173a9cd802a6b314ba6",
            "request_digest": "sha256:d4c6f5ad0afdc49f50deb18f95fe1267e079f974a7a2631ac0ccece3ae6de6d1"
      },
      "state": {
            "status": "resolved",
            "answers": [
                  "Approve"
            ],
            "disposition": "approved",
            "resolved_at_ms": 1793004966797
      }
},
{
      "binding": {
            "schema_version": 1,
            "namespace": "codex_app",
            "tool": "request_user_decision",
            "mode": "blocking_input",
            "profile_id": "39e5ada38a6ec0fe1c1bd5656edf8ca3d1426b48b4fb180ecb0023d34a9b77d3",
            "auth_mode": "Chatgpt",
            "auth_revision": 0,
            "host_id": "36608cb4-6498-f888-632e-407728bc4138",
            "thread_id": "d8712488-be13-1c5c-a5ce-313c403376c0",
            "turn_id": "4c58ffd1-b223-a0c4-b3bf-a6300cff4573",
            "call_id": "call_fixture_6be479a4874437dbdf7ca7c1",
            "decision_id": "acp-workhorse-write-role-selection",
            "version": "1",
            "artifact_digest": "sha256:b67f55ab18baf598ad4cc6b56380b9ccb86c6adab17907e9b5b3c0015f625c58",
            "request_digest": "sha256:387c57a34354c2c22b4a8f53e7115c224c1b7877662e1a73dffebf02dd151e8a"
      },
      "state": {
            "status": "resolved",
            "answers": [
                  "Feedback received"
            ],
            "disposition": "feedback",
            "resolved_at_ms": 1793004456454
      }
}
];

const RECORDED_PLAN_DIGEST =
  "sha256:" + createHash("sha256").update(RECORDED_PLAN).digest("hex");

function replay(t, { records = RECORDED_RECORDS, requestFields = "itemId" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-replay-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const connection = {
    hostId: "local",
    connection: {},
    disposed: false,
    isLocalAppServerConnection: () => true,
  };
  const source = {
    sourceThreadId: RECORDED_THREAD_ID,
    sourceTurnId: RECORDED_TURN_ID,
    sourceHostId: "local",
    sourceCallId: "recorded-send",
  };
  const notify = (method, params) => observePlanApproval(connection, {
    method,
    params: { threadId: RECORDED_THREAD_ID, turnId: RECORDED_TURN_ID, ...params },
  });
  notify("turn/started", { turn: { id: RECORDED_TURN_ID, status: "inProgress" } });
  const publish = (text = RECORDED_PLAN) =>
    notify("item/completed", { item: { type: "agentMessage", id: "plan", text } });
  // The recorded request event, exactly as the app-server delivers it.
  const ask = (id = 7, fields = requestFields) => observePlanApproval(connection, {
    id,
    method: "item/tool/requestUserInput",
    params: {
      threadId: RECORDED_THREAD_ID,
      turnId: RECORDED_TURN_ID,
      ...(fields === "itemId"
        ? { itemId: "call_fixture_d1f07df091072d49125e5693" }
        : { callId: "call_fixture_d1f07df091072d49125e5693" }),
      questions: [
        {
          id: "decision",
          header: "Approval",
          question: "Approve the ACP round plan immediately above?",
          isOther: false,
          isSecret: false,
          options: ["Approve", "Decline", "Give feedback"].map((label) => ({ label })),
        },
      ],
    },
  });
  const answer = (id = 7, value = "Approve") =>
    observePlanApproval(connection, {
      id,
      result: { answers: { decision: { answers: [value] } } },
    }, true);
  // The observer only accepts a record whose profile_id names the directory
  // that holds it, so the synthetic profile is used consistently.
  const profile = records[0].binding.profile_id;
  const root = path.join(home, "structured-user-decisions");
  const dir = path.join(root, profile);
  const journal = (list = records) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(root, 0o700);
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(
      path.join(dir, "journal.json"),
      JSON.stringify({ schema_version: 2, records: list }),
      { mode: 0o600 },
    );
  };
  const check = (params = source) => checkPlanApproval(params, home);
  return { source, connection, notify, publish, ask, answer, journal, check, dir };
}

test("the recorded owner's approval dispatches on the current host", (t) => {
  const f = replay(t);
  f.publish();
  f.ask();
  f.answer();
  f.journal();
  assert.equal(
    f.check(),
    true,
    "the recorded approval must bind, so the refused dispatch becomes dispatchable",
  );
});

test("the refused build's request field is the only difference that blocked the recorded run", (t) => {
  const f = replay(t, { requestFields: "callId" });
  f.publish();
  f.ask();
  f.answer();
  f.journal();
  assert.equal(
    f.check(),
    false,
    "a request that carries only the never-sent callId grants nothing, so every dispatch was refused",
  );
});

test("the recorded feedback and earlier approvals cannot stand in for the last one", (t) => {
  const feedbackOnly = RECORDED_RECORDS.filter((record) => record.state.disposition !== "approved");
  const withoutTheApproved = replay(t, { records: feedbackOnly });
  withoutTheApproved.publish();
  withoutTheApproved.ask();
  withoutTheApproved.answer();
  withoutTheApproved.journal(feedbackOnly);
  assert.equal(withoutTheApproved.check(), false, "feedback is not approval");

  const earlierApproval = replay(t, {
    records: RECORDED_RECORDS.filter(
      (record) => record.binding.call_id !== "call_fixture_d1f07df091072d49125e5693",
    ),
  });
  earlierApproval.publish();
  earlierApproval.ask();
  earlierApproval.answer();
  earlierApproval.journal(
    RECORDED_RECORDS.filter((record) => record.binding.call_id !== "call_fixture_d1f07df091072d49125e5693"),
  );
  assert.equal(
    earlierApproval.check(),
    false,
    "an approval for an earlier tool call does not approve the latest one",
  );
});

test("the recorded plan digest covers the trimmed displayed text", () => {
  assert.equal(
    RECORDED_PLAN_DIGEST,
    "sha256:27f433037100d1a2a33a34201b60f97136949ec73bdab173a9cd802a6b314ba6",
  );
  const plan = RECORDED_RECORDS.find(
    (record) => record.binding.call_id === "call_fixture_d1f07df091072d49125e5693",
  );
  assert.equal(plan.binding.artifact_digest, RECORDED_PLAN_DIGEST);
  assert.equal(plan.state.disposition, "approved");
  assert.deepEqual(plan.state.answers, ["Approve"]);
});
