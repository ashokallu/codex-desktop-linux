import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createChildTransferLedger } from "./host-child-transfer-ledger.mjs";
import { loadProjectCouncilDefaults } from "./host-council-defaults.mjs";
import { declaredFieldDigests } from "./host-release-contracts.mjs";

// Role-assigned one-click starts: a supported role writer on the owner's
// granted writable target derives a whole-target write scope when the caller
// omits one, while an explicit narrower scope is preserved and investigator /
// code-reviewer keep their explicit scope-and-intent boundary. Provider-free.

const modelOptions = [{ id: "model", label: "Model",
  effortOptions: [{ id: "high", label: "High" }] }];
const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
const runtimeRevision = "a".repeat(64);
const TASK = "task-role-scope";
const ROLE_NAMES = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function fixture(t) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "acp-role-scope-"));
  const source = path.join(rootDir, "source");
  mkdirSync(source);
  git(source, ["init", "-q", "-b", "main"]);
  mkdirSync(path.join(source, ".codex-council"));
  const seat = { agent: "pi", model: "model", "reasoning-effort": "high" };
  const roles = Object.fromEntries(ROLE_NAMES.map((role) => [role,
    { quorum: 1, width: 1, seats: [seat] }]));
  writeFileSync(path.join(source, ".codex-council", "config.jsonc"),
    JSON.stringify({ version: 2, roles }));
  for (const role of ROLE_NAMES) {
    writeFileSync(path.join(source, ".codex-council", `${role}.md`),
      `---\nrole: ${role}\n---\nBounded fixture brief for ${role}.\n`);
  }
  git(source, ["add", "."]);
  git(source, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "-qm", "fixture"]);
  const head = git(source, ["rev-parse", "HEAD"]);
  const events = [];
  const host = createAcpChildTaskHost({ rootDir: path.join(rootDir, "state"),
    storeFactory: createChildTaskStore, diagnostics: (event) => events.push(event) });
  const sessions = [], prompts = [];
  const role = { admittedBy: "fixture", roleId: "fixture", evidence: "fake adapter" };
  host.registerAgentAdapter({
    kind: "pi", label: "Pi", admission: role, readOnlyRole: role, worktreeRole: role,
    directBranchRole: role, nativeCurrentBranchRole: role,
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async ({ targetMode }) => ({
      target: targetMode === "current-branch" ? source : "/workspace" }),
    createSession: async ({ targetMode, target }) => {
      sessions.push({ targetMode, target });
      return { sessionId: `session-${sessions.length}`, connectionId: "connection",
        jobId: "job", provider: "pi", model: "model" };
    },
    sendMessage: async ({ text }) => {
      prompts.push(text);
      return { messages: [{ messageId: `reply-${prompts.length}`, actor: "agent", text: "done" }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: "job-2" };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  host.registerCheckoutWriterProver("pi", async ({ checkout }) => ({ verified: true,
    writerId: "fixture-writer", checkoutPath: checkout.checkoutRoot, headCommit: checkout.head }));
  t.after(async () => {
    await host.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  });
  const origin = { checkout: { checkoutRoot: source, head },
    assertCurrent() {}, assertCheckout: async () => {}, assertSource: async () => {} };
  let callSequence = 0;
  async function grant({ role, targetMode, turnId }) {
    const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: source })).turnPolicy;
    const preferences = {
      version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
      parallelAgents: Object.fromEntries(ROLE_NAMES.map((name) => [name, name === role ? 1 : 0])),
      selectedMembers: Object.fromEntries(ROLE_NAMES.map((name) => [name,
        name === role ? [{ kind: "pi", modelId: "model", effortId: "high" }] : []])),
    };
    const config = { kind: "pi", modelId: "model", effortId: "high",
      catalogRevision, runtimeRevision, ...(targetMode === "read-only" ? {} : { targetMode }) };
    const selection = { conversationId: TASK, agentKinds: ["pi"], agentConfigs: [config],
      projectRoot: source, councilPreferences: preferences };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId: TASK, turnId,
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
  }
  async function start({ role, targetMode, turnId, writeScope = null, intentId = null }) {
    const callId = `call-${++callSequence}`;
    const params = { conversationId: TASK, sourceThreadId: TASK, sourceTurnId: turnId,
      sourceHostId: "local", sourceCallId: callId, agentKind: "pi",
      message: `role ${role} start`, targetMode, councilRole: role,
      phaseId: "implement", sourceRevision: head };
    if (writeScope !== null) params.writeScope = writeScope;
    if (intentId !== null) params.intentId = intentId;
    const callOrigin = { ...origin, threadId: TASK, turnId, callId };
    return { callId, result: await host.nativeSend(params, callOrigin, []) };
  }
  return { rootDir, host, source, events, sessions, prompts, grant, start };
}

const roleDefaultEvents = (events) => events.filter((event) => event.type === "role-writer-defaults");

test("supported role writers derive the whole-target scope for a granted isolated start", async (t) => {
  const f = fixture(t);
  for (const role of ["workhorse", "planner", "architect", "critic"]) {
    const turnId = `turn-${role}`;
    await f.grant({ role, targetMode: "isolated-worktree", turnId });
    const { result } = await f.start({ role, targetMode: "isolated-worktree", turnId });
    assert.equal(result.ok, true, `${role}: ${result.error}`);
    const defaults = roleDefaultEvents(f.events).filter((event) => event.role === role);
    assert.equal(defaults.length, 1, `${role} reports one derived scope`);
    assert.deepEqual(defaults[0].writeScope, { prefixes: ["."] });
    assert.equal(defaults[0].targetMode, "isolated-worktree");
    const prompt = f.prompts.at(-1);
    assert.ok(prompt.startsWith("Host-bound project context:\n"));
    const briefPath = `.codex-council/${role}.md`;
    assert.ok(prompt.includes(`Read and follow \`${briefPath}\` in your assigned project checkout before starting.`));
    const brief = readFileSync(path.join(f.sessions.at(-1).target, briefPath), "utf8");
    assert.ok(brief.includes(`Bounded fixture brief for ${role}.`));
    assert.ok(!prompt.includes(brief.trim()));
    assert.ok(prompt.endsWith(`### Assigned task\n\nrole ${role} start`));
    assert.equal(prompt.split("### Council role brief").length, 2);
  }
  assert.equal(f.sessions.length, 4);
  assert.equal(f.prompts.length, 4);
  const list = await f.host.codexList({ conversationId: TASK, sourceThreadId: TASK,
    sourceTurnId: "turn-critic", sourceHostId: "local", roles: ["workhorse"],
    agentKinds: ["pi"], view: "summary", limit: 1, sessionState: "all" });
  assert.equal(list.ok, true, list.error);
  assert.equal(list.json.totalMatching, 1);
  assert.equal(list.json.children[0].councilRole, "workhorse");
  assert.equal(list.json.children[0].phaseEvidence, undefined);
  assert.equal(list.json.nextOffset, null);
  assert.equal(f.prompts.length, 4);
});

test("a fresh role assignment with a missing project brief stops before dispatch", async (t) => {
  const f = fixture(t);
  const assignment = { role: "workhorse", targetMode: "isolated-worktree", turnId: "turn-workhorse" };
  await f.grant(assignment);
  rmSync(path.join(f.source, ".codex-council", "workhorse.md"));
  const { result } = await f.start(assignment);
  assert.equal(result.ok, false);
  assert.equal(result.code, "council_role_brief_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.deepEqual(f.sessions, []);
  assert.deepEqual(f.prompts, []);
});

test("a fresh role assignment stops when the isolated checkout has a different brief", async (t) => {
  const f = fixture(t);
  const assignment = { role: "workhorse", targetMode: "isolated-worktree", turnId: "turn-brief-revised" };
  writeFileSync(path.join(f.source, ".codex-council", "workhorse.md"), "# Revised Workhorse\n");
  await f.grant(assignment);
  const { result } = await f.start(assignment);
  assert.equal(result.ok, false);
  assert.equal(result.code, "council_role_brief_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.sessions.length, 0);
  assert.equal(f.prompts.length, 0);
});

test("a follow-up to a role-assigned session sends only the new assignment", async (t) => {
  const f = fixture(t);
  const assignment = { role: "workhorse", targetMode: "isolated-worktree", turnId: "turn-role-follow-up" };
  await f.grant(assignment);
  const { result: started } = await f.start(assignment);
  assert.equal(started.ok, true, started.error);
  assert.ok(f.prompts[0].includes(".codex-council/workhorse.md"));

  const message = "Continue with the next verified change.";
  const result = await f.host.sendGrantedFollowUp({ conversationId: TASK, childId: started.json.childId, message });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.childId, started.json.childId);
  assert.equal(f.sessions.length, 1);
  assert.equal(f.prompts.length, 2);
  assert.ok(f.prompts[1].endsWith(message));
  assert.ok(!f.prompts[1].includes(".codex-council/workhorse.md"));
  assert.ok(!f.prompts[1].includes("Bounded fixture brief"));
});

test("a granted Planner start derives scope and intent for the current checkout", async (t) => {
  const f = fixture(t);
  const turnId = "turn-planner-current";
  await f.grant({ role: "planner", targetMode: "current-branch", turnId });
  const { callId, result } = await f.start({ role: "planner", targetMode: "current-branch", turnId });
  assert.equal(result.ok, true, result.error);
  const defaults = roleDefaultEvents(f.events);
  assert.equal(defaults.length, 1);
  assert.deepEqual(defaults[0].writeScope, { prefixes: ["."] });
  assert.equal(defaults[0].targetMode, "current-branch");
  const intentId = `native_${createHash("sha256").update(JSON.stringify([TASK, turnId, callId]))
    .digest("hex")}`;
  const intent = await createChildTransferLedger({ rootDir: path.join(f.rootDir, "state") })
    .readSendIntent(TASK, intentId);
  assert.ok(intent, "the derived intent is durable");
  assert.equal(intent.fieldDigests.writeScope,
    declaredFieldDigests({ writeScope: { prefixes: ["."], ignoredPrefixes: [] } }).writeScope);
  assert.equal(f.sessions.length, 1);
});

test("an explicit narrower scope is preserved for a role writer", async (t) => {
  const f = fixture(t);
  const turnId = "turn-planner-narrow";
  await f.grant({ role: "planner", targetMode: "isolated-worktree", turnId });
  const scope = { prefixes: ["owned"] };
  const { callId, result } = await f.start({ role: "planner", targetMode: "isolated-worktree",
    turnId, writeScope: scope });
  assert.equal(result.ok, true, result.error);
  assert.equal(roleDefaultEvents(f.events).length, 0,
    "an explicit scope is never replaced by a derived one");
  const intentId = `native_${createHash("sha256").update(JSON.stringify([TASK, turnId, callId]))
    .digest("hex")}`;
  const intent = await createChildTransferLedger({ rootDir: path.join(f.rootDir, "state") })
    .readSendIntent(TASK, intentId);
  assert.equal(intent.fieldDigests.writeScope,
    declaredFieldDigests({ writeScope: { prefixes: ["owned"], ignoredPrefixes: [] } }).writeScope,
    "the explicit narrower scope reaches the durable intent");
});

test("investigator keeps the explicit scope and intent boundary", async (t) => {
  const f = fixture(t);
  const turnId = "turn-investigator";
  await f.grant({ role: "investigator", targetMode: "isolated-worktree", turnId });
  const { result } = await f.start({ role: "investigator", targetMode: "isolated-worktree", turnId });
  assert.equal(result.ok, false);
  assert.match(result.error, /writable investigator requires an explicit write_scope and intent_id/);
  assert.equal(f.sessions.length, 0, "an unscoped investigator start contacts no agent");
  assert.equal(roleDefaultEvents(f.events).length, 0);
});
