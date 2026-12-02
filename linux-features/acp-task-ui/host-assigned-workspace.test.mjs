// Owner-granted workspace folders through the native grant and tool path. The
// fixture adapter is provider-free and records exactly what the host launches.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createChildTransferLedger } from "./host-child-transfer-ledger.mjs";
import { dispatchNative } from "./host-native-dispatch.mjs";
import { createTrustedHostRoutes } from "./host-trusted-host-access.mjs";
import { projectReadOnlyMount } from "./host-project-context.mjs";

const { coreIngress, mcpIngress, observeMcpSource } = createRequire(import.meta.url)("./host-native-origin.js");
const GIT = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
const MODELS = [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }];
const CATALOG = createHash("sha256").update(JSON.stringify(MODELS)).digest("hex");
const RUNTIME = "a".repeat(64);
const PARENT_B = "01a00000-0000-7000-8000-00000000b002";

async function treeSnapshot(root) {
  const entries = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const info = await lstat(full);
      const rel = path.relative(root, full);
      const stamp = `${info.mode}:${info.size}:${info.mtimeMs}`;
      if (info.isDirectory()) { entries.push(`${rel}/ ${stamp}`); await walk(full); }
      else entries.push(`${rel} ${stamp} ${createHash("sha256").update(await readFile(full)).digest("hex")}`);
    }
  };
  await walk(root);
  return entries.sort();
}

async function setup(t, { trustedHost = false } = {}) {
  const root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), "assigned-workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "chat-project");
  await mkdir(source);
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  await writeFile(path.join(source, "README.md"), "project\n");
  execFileSync("git", ["-C", source, "add", "."]);
  execFileSync("git", ["-C", source, ...GIT, "commit", "-qm", "project"]);

  // An existing folder with committed, staged, modified and untracked work.
  const folder = path.join(root, "owner-folder");
  await mkdir(folder);
  execFileSync("git", ["init", "-q", "-b", "main", folder]);
  await writeFile(path.join(folder, "tracked.txt"), "committed\n");
  execFileSync("git", ["-C", folder, "add", "."]);
  execFileSync("git", ["-C", folder, ...GIT, "commit", "-qm", "folder"]);
  await writeFile(path.join(folder, "tracked.txt"), "owner edit, not committed\n");
  await writeFile(path.join(folder, "staged.txt"), "staged\n");
  execFileSync("git", ["-C", folder, "add", "staged.txt"]);
  await writeFile(path.join(folder, "untracked.txt"), "scratch\n");

  const plain = path.join(root, "owner-plain");
  await mkdir(plain);
  await writeFile(path.join(plain, "notes.txt"), "keep this\n");

  const calls = { sessions: [], prompts: [], closeAfterPrompt: false, failNextPrompt: false };
  // A fake home keeps the desktop's own state roots out of the fixture's paths.
  const home = path.join(root, "home");
  await mkdir(home);
  const routes = createTrustedHostRoutes();
  if (trustedHost) routes.register("pi", { routeId: "pi-host", accessModes: ["trusted-full-host"],
    runtimeDigest: RUNTIME, runtimeDescriptor: { runtimeDigest: RUNTIME }, launchReady: true });
  const host = createAcpChildTaskHost({ rootDir: path.join(root, "state"), storeFactory: createChildTaskStore,
    trustedHostRoutes: routes,
    assignedFolder: { home, env: {}, uid: process.getuid() } });
  t.after(() => host.shutdown());
  const role = { admittedBy: "fixture", roleId: "fixture", evidence: "fake adapter" };
  host.registerAgentAdapter({
    kind: "pi", label: "Pi", admission: role, readOnlyRole: role, assignedFolderWriterRole: role,
    trustedHost, trustedHostTargetModes: trustedHost ? ["read-only", "current-branch"] : [],
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: RUNTIME, modelOptions: MODELS,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async (request) => {
      if (calls.verifyTrustedSelection && request.trustedHost != null)
        request.trustedHost.resolveCurrentSelection();
      if (request.targetMode === "read-only" && request.trustedHost == null) {
        if (calls.beforeReadOnlyMount) await calls.beforeReadOnlyMount();
        calls.readOnlyMount = projectReadOnlyMount(request.projectRoot);
      }
      calls.sessions.push({ target: request.target, projectRoot: request.projectRoot, targetMode: request.targetMode,
        trustedHost: request.trustedHost != null });
      return { sessionId: `session-${calls.sessions.length}`, connectionId: "connection", jobId: "job", provider: "pi", model: "model" };
    },
    resumeSession: async (request) => {
      calls.sessions.push({ target: request.target, projectRoot: request.projectRoot, targetMode: request.targetMode });
      return { sessionId: request.sessionId, connectionId: "resumed-connection", jobId: "resumed-job",
        provider: "pi", model: "model", resumed: true, resumedFromSessionId: request.sessionId };
    },
    sendMessage: async (request) => {
      calls.prompts.push({ target: request.target, targetMode: request.targetMode, verifier: request.verifyCurrentCheckout ?? null });
      if (calls.refuseBeforeWrite) return { turnComplete: false, sessionClosed: false, sessionRetained: true,
        nextJobId: request.jobId, messages: [], terminalSummary: { outcome: "BLOCKED", completeness: "COMPLETE",
          reason: "PROMPT_PRE_WRITE_REFUSED", failure: { code: "PROMPT_PRE_WRITE_REFUSED", method: "session/prompt",
            updatesObserved: 0, replaySafe: false, transportCause: "trusted-host-authority-changed" } } };
      if (calls.failNextPrompt) {
        calls.failNextPrompt = false;
        return { turnComplete: false, sessionClosed: true, cleanupComplete: true, messages: [],
          terminalSummary: { outcome: "FAILED", completeness: "COMPLETE", reason: "REMOTE_ERROR" } };
      }
      return { messages: [{ messageId: `reply-${calls.prompts.length}`, actor: "agent", text: "done" }],
        turnComplete: true, sessionClosed: calls.closeAfterPrompt, cleanupComplete: calls.closeAfterPrompt,
        nextJobId: `next-${calls.prompts.length}` };
    },
    cancel: async (request) => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const mcpConnection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {}, getConversation: () => null, getTurn: () => null };
  const nativeItems = new Map();
  const native = async ({ taskId, turnId, callId, message, targetMode, intentId = null, writeScope = null, completion = null,
      extra = {}, projectRoot = source }) => {
    const args = { message, target_mode: targetMode, agent_kind: "pi", purpose_label: "assigned workspace test",
      ...(intentId ? { intent_id: intentId } : {}), ...(writeScope ? { write_scope: writeScope } : {}),
      ...(completion ? { completion } : {}), ...extra };
    const item = { type: "mcpToolCall", id: callId, server: "codex_app", tool: "acp_send_child_task",
      status: "inProgress", arguments: structuredClone(args) };
    const key = `${taskId}: ${turnId}`;
    nativeItems.set(key, [...(nativeItems.get(key) ?? []), item]);
    mcpConnection.readThread = async () => ({ id: taskId, cwd: projectRoot,
      turns: [{ id: turnId, status: "inProgress", items: nativeItems.get(key) }] });
    observeMcpSource(mcpConnection, { method: "turn/started", params: { threadId: taskId, turn: { id: turnId, status: "inProgress" } } });
    observeMcpSource(mcpConnection, { method: "item/started", params: { threadId: taskId, turnId, item } });
    return mcpIngress(() => mcpConnection, { callerSource: "codex", hostId: "local", params: {
      namespace: "codex_app", tool: item.tool, threadId: taskId, turnId, callId, arguments: args } },
      new AbortController().signal, (bound, argumentsValue) => dispatchNative(host, bound, argumentsValue), coreIngress);
  };
  const grant = async ({ taskId, turnId, workspace = null, targetMode = null, projectRoot = source, hostAccess = false }) => {
    const config = { kind: "pi", modelId: "model", effortId: "high", catalogRevision: CATALOG, runtimeRevision: RUNTIME,
      ...(targetMode ? { targetMode } : {}), ...(workspace ? { workspace } : {}) };
    const selection = { conversationId: taskId, agentKinds: ["pi"], agentConfigs: [config], projectRoot,
      ...(hostAccess ? { trustedHosts: [{ agentKind: "pi", modelId: "model", effortId: "high",
        accessMode: "trusted-full-host", routeId: "pi-host" }] } : {}),
      diagnostics: ["host-resource-summary"] };
    return { selection, prepared: await host.prepareGrant(selection),
      commit: async (intentId) => host.grantCommit({ ...selection, threadId: taskId, turnId, intentId }) };
  };
  // A second read-only handle on the same durable state, for stored-record checks.
  const store = createChildTaskStore({ rootDir: path.join(root, "state") });
  const record = async (childId) => (await store.read({ childId })).child;
  return { root, source, folder, plain, host, calls, native, grant, record };
}

async function grantAndCommit(env, options) {
  const granted = await env.grant(options);
  assert.equal(granted.prepared.ok, true, granted.prepared.error);
  const committed = await granted.commit(granted.prepared.json.intentId);
  assert.equal(committed.ok, true, committed.error);
  return committed;
}

async function onlyChild(env, conversationId) {
  const listed = await env.host.list({ conversationId, sessionState: "all" });
  return listed.json.children[0];
}

test("a read-write grant binds the owner's folder; the native writer runs on that exact folder and keeps its dirty work", async (t) => {
  const env = await setup(t);
  const before = await treeSnapshot(env.folder);
  const taskId = "01a00000-0000-7000-8000-000000000101";
  await grantAndCommit(env, { taskId, turnId: "turn-rw", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const view = await env.host.codexGrant({ conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "turn-rw", sourceHostId: "local" });
  assert.equal(view.ok, true, view.error);
  assert.deepEqual(view.json.agents.map(({ targetMode, workspace }) => [targetMode, workspace]),
    [["current-branch", { path: env.folder, access: "read-write" }]]);

  const sent = await env.native({ taskId, turnId: "turn-rw", callId: "call-rw", message: "edit the owner folder",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_rw_one" });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(env.calls.sessions[0].target, env.folder);
  assert.equal(env.calls.sessions[0].projectRoot, env.folder);
  assert.equal(env.calls.prompts[0].target, env.folder);
  const proof = await env.calls.prompts[0].verifier();
  assert.equal(proof.checkoutPath, env.folder);
  assert.equal(proof.headCommit, execFileSync("git", ["-C", env.folder, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());

  const child = await onlyChild(env, taskId);
  const stored = await env.record(child.childId);
  assert.equal(stored.targetMode, "current-branch");
  assert.equal(stored.projectRoot, env.folder);
  assert.equal(stored.target, env.folder);
  assert.equal(stored.assignedWorkspace.path, env.folder);
  assert.equal(stored.assignedWorkspace.access, "read-write");
  assert.equal(stored.currentCheckout.checkoutPath, env.folder, "a Git writer keeps the checkout proof it was granted");
  assert.equal(stored.worktree, undefined, "no isolated clone is recorded for an owner folder");
  assert.deepEqual(await treeSnapshot(env.folder), before, "admission and the prompt must not change the owner's folder");
});

test("a read-write folder whose HEAD moves after the grant is refused before any further prompt", async (t) => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000102";
  await grantAndCommit(env, { taskId, turnId: "turn-move", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const first = await env.native({ taskId, turnId: "turn-move", callId: "call-move-1", message: "first",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_move_one" });
  assert.equal(first.success, true, JSON.stringify(first));
  const child = await onlyChild(env, taskId);
  await writeFile(path.join(env.folder, "owner-commit.txt"), "the owner commits\n");
  execFileSync("git", ["-C", env.folder, "add", "owner-commit.txt"]);
  execFileSync("git", ["-C", env.folder, ...GIT, "commit", "-qm", "owner commit"]);
  const promptsBefore = env.calls.prompts.length;
  const followUp = await env.native({ taskId, turnId: "turn-move", callId: "call-move-2", message: "second",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_move_two" });
  assert.equal(followUp.success, false, "a moved HEAD must not receive another prompt");
  assert.equal(env.calls.prompts.length, promptsBefore);
  assert.ok(child.childId);
});

test("a second writer cannot take a folder while another writer on it is active", async (t) => {
  const env = await setup(t);
  const first = "01a00000-0000-7000-8000-000000000103", second = "01a00000-0000-7000-8000-000000000104";
  await grantAndCommit(env, { taskId: first, turnId: "turn-first", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const started = await env.native({ taskId: first, turnId: "turn-first", callId: "call-first", message: "hold the folder",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_first" });
  assert.equal(started.success, true, JSON.stringify(started));
  await grantAndCommit(env, { taskId: second, turnId: "turn-second", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const refused = await env.native({ taskId: second, turnId: "turn-second", callId: "call-second", message: "take the folder",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_second" });
  assert.equal(refused.success, false);
  assert.match(JSON.stringify(refused), /active writer/);
  assert.equal(env.calls.sessions.length, 1, "the refused writer must not start a session");
});

test("a read-only grant on the same folder is allowed alongside a writer and mounts it as its project", async (t) => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000105";
  await grantAndCommit(env, { taskId, turnId: "turn-ro", workspace: { path: env.folder, access: "read-only" } });
  // The native ingress intercepts a read-only send only with a minted intent and dispatch completion.
  const sent = await env.native({ taskId, turnId: "turn-ro", callId: "call-ro", message: "inspect the folder",
    targetMode: "read-only", completion: "dispatch", intentId: "intent_ro_one" });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(env.calls.sessions[0].target, '/workspace');
  assert.equal(env.calls.sessions[0].projectRoot, env.folder);
  assert.equal(env.calls.sessions[0].targetMode, "read-only");
  assert.deepEqual(env.calls.readOnlyMount, ["--ro-bind", env.folder, "/workspace"]);
  assert.equal(env.calls.prompts[0].verifier, null, "a read-only session has no writer verifier");
});

test("a replaced assigned folder is refused in the real read-only launch path", async t => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000116";
  await grantAndCommit(env, { taskId, turnId: "turn-swap", workspace: { path: env.plain, access: "read-only" } });
  env.calls.beforeReadOnlyMount = async () => {
    await rename(env.plain, `${env.plain}-original`);
    await mkdir(env.plain);
  };
  const result = await env.native({ taskId, turnId: "turn-swap", callId: "call-swap", message: "inspect",
    targetMode: "read-only", completion: "dispatch", intentId: "assigned_swap" });
  assert.equal(result.success, false);
  assert.equal(env.calls.prompts.length, 0, "no model prompt reaches the replacement folder");
});

test("an assigned folder can be read and written without a chat project", async t => {
  const env = await setup(t);
  for (const [index, access] of ["read-only", "read-write"].entries()) {
    const taskId = index ? "01a00000-0000-7000-8000-000000000112" : "01a00000-0000-7000-8000-000000000111";
    const targetMode = access === "read-write" ? "current-branch" : "read-only";
    await grantAndCommit(env, { taskId, turnId: "turn-projectless", projectRoot: null,
      workspace: { path: env.folder, access }, targetMode });
    const sent = await env.native({ taskId, turnId: "turn-projectless", callId: "call-projectless",
      projectRoot: null, message: "use the chosen folder", targetMode,
      intentId: `projectless_${index}`,
      ...(access === "read-write" ? { writeScope: { prefixes: ["."] } } : { completion: "dispatch" }) });
    assert.equal(sent.success, true, JSON.stringify(sent));
    assert.equal(env.calls.sessions.at(-1).projectRoot, env.folder);
  }
});

test("an explicitly selected ambient folder is usable for read-only work", async t => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000113";
  await grantAndCommit(env, { taskId, turnId: "turn-ambient", projectRoot: null,
    workspace: { path: "/tmp", access: "read-only" }, targetMode: "read-only" });
  const sent = await env.native({ taskId, turnId: "turn-ambient", callId: "call-ambient",
    projectRoot: null, message: "inspect the selected folder", targetMode: "read-only",
    intentId: "ambient_read", completion: "dispatch" });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(env.calls.sessions.at(-1).projectRoot, "/tmp");
});

test("trusted full-host grants use the selected existing folder for both access modes", async t => {
  const cases = [
    { access: "read-only", projectless: false },
    { access: "read-write", projectless: false },
    { access: "read-only", projectless: true },
    { access: "read-write", projectless: true },
  ];
  for (const [index, { access, projectless }] of cases.entries()) {
    const env = await setup(t, { trustedHost: true });
    env.calls.verifyTrustedSelection = true;
    const projectRoot = projectless ? null : env.source;
    const taskId = `01a00000-0000-7000-8000-${String(114 + index).padStart(12, "0")}`;
    const targetMode = access === "read-write" ? "current-branch" : "read-only";
    await grantAndCommit(env, { taskId, turnId: "turn-host", hostAccess: true, projectRoot,
      workspace: { path: env.folder, access }, targetMode });
    const sent = await env.native({ taskId, turnId: "turn-host", callId: "call-host", projectRoot,
      message: "use the chosen folder", targetMode, intentId: `host_folder_${index}`,
      ...(access === "read-write" ? { writeScope: { prefixes: ["."] } } : { completion: "dispatch" }) });
    assert.equal(sent.success, true, JSON.stringify(sent));
    assert.equal(env.calls.sessions.at(-1).projectRoot, env.folder);
    assert.equal(env.calls.sessions.at(-1).trustedHost, true);
  }
});

test("a retained pre-write refusal never records a provider response in the send intent", async t => {
  const env = await setup(t, { trustedHost: true });
  env.calls.refuseBeforeWrite = true;
  const taskId = "01a00000-0000-7000-8000-000000000119";
  await grantAndCommit(env, { taskId, turnId: "turn-refused", hostAccess: true,
    workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const sent = await env.native({ taskId, turnId: "turn-refused", callId: "call-refused",
    message: "refuse before writing", targetMode: "current-branch", intentId: "prewrite_refusal",
    writeScope: { prefixes: ["."] } });
  assert.equal(sent.success, false);
  const body = JSON.parse(sent.contentItems[0].text);
  assert.equal(body.code, "prompt_pre_write_refused");
  assert.equal(body.delivery, "not-dispatched");
  assert.equal(body.status, "running");
  const ledger = createChildTransferLedger({ rootDir: path.join(env.root, "state") });
  const intent = await ledger.readSendIntent(taskId, "prewrite_refusal");
  assert.equal(intent.state, "held");
  assert.equal(intent.delivery, "invoked-unconfirmed", "a host refusal is not a provider response");
  assert.equal(intent.receipt.delivery, "not-dispatched");
});

test("a plain directory is a writable workspace with no Git metadata to bind", async (t) => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000106";
  await grantAndCommit(env, { taskId, turnId: "turn-plain", workspace: { path: env.plain, access: "read-write" }, targetMode: "current-branch" });
  const sent = await env.native({ taskId, turnId: "turn-plain", callId: "call-plain", message: "write notes",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_plain" });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(env.calls.prompts[0].target, env.plain);
  const proof = await env.calls.prompts[0].verifier();
  assert.equal(proof.headCommit, null);
  assert.equal(proof.gitDirectory, null);
  assert.equal(await readFile(path.join(env.plain, "notes.txt"), "utf8"), "keep this\n");
});

test("a grant is refused when its access does not match its target, or when the folder cannot be proven writable", async (t) => {
  const env = await setup(t);
  const mismatch = await env.grant({ taskId: "01a00000-0000-7000-8000-000000000107", turnId: "t",
    workspace: { path: env.folder, access: "read-write" }, targetMode: "read-only" });
  assert.equal(mismatch.prepared.ok, false);
  const linkedFolder = path.join(env.root, "linked-folder");
  await mkdir(linkedFolder);
  const outside = path.join(env.root, "outside.txt");
  await writeFile(outside, "shared\n");
  await link(outside, path.join(linkedFolder, "inside.txt"));
  const unprovable = await env.grant({ taskId: "01a00000-0000-7000-8000-000000000108", turnId: "t",
    workspace: { path: linkedFolder, access: "read-write" }, targetMode: "current-branch" });
  assert.equal(unprovable.prepared.ok, false);
  assert.match(String(unprovable.prepared.error), /cannot be written/);
});

test("a writer's folder is never supplied by an owner-direct send without a grant", async (t) => {
  const env = await setup(t);
  const sent = await env.host.commitOwnerDirectSend({ conversationId: PARENT_B, agentKind: "pi", message: "no grant",
    targetMode: "current-branch", acknowledgedDirectBranch: true, agentConfig: { kind: "pi", modelId: "model", effortId: "high",
      catalogRevision: CATALOG, runtimeRevision: RUNTIME }, projectRoot: env.folder });
  assert.notEqual(sent.ok, true);
  assert.match(String(sent.error), /unavailable or not acknowledged|granted workspace folder/);
  assert.equal(env.calls.sessions.length, 0);
});

test("simultaneous writer starts cannot both claim the same existing folder", async (t) => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000110", turnId = "turn-concurrent";
  await grantAndCommit(env, { taskId, turnId, workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const sends = await Promise.all([0, 1].map(index => env.native({ taskId, turnId, callId: `concurrent-${index}`,
    message: "work in the folder", targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: `concurrent_${index}` })));
  assert.equal(sends.filter(result => result.success === true).length, 1);
  const refused = sends.find(result => result.success !== true);
  assert.match(JSON.stringify(refused), /assigned_folder_busy/);
  assert.equal(env.calls.sessions.length, 1);
});

test("a granted writer resumes on its own folder, and its resumed prompt is bound to that folder", async (t) => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000109";
  await grantAndCommit(env, { taskId, turnId: "turn-resume-1", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  env.calls.failNextPrompt = true;
  await env.native({ taskId, turnId: "turn-resume-1", callId: "call-resume-1", message: "first, then fail",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_resume_one" });
  const child = await onlyChild(env, taskId);
  assert.equal(child.status, "failed", "only a failed child can be resumed");
  await grantAndCommit(env, { taskId, turnId: "turn-resume-2", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const resumed = await env.native({ taskId, turnId: "turn-resume-2", callId: "call-resume-2", message: "resume the work",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_resume_two",
    extra: { resume_child_id: child.childId } });
  assert.equal(resumed.success, true, JSON.stringify(resumed));
  const last = env.calls.prompts.at(-1);
  assert.equal(last.target, env.folder);
  const proof = await last.verifier();
  assert.equal(proof.checkoutPath, env.folder);
  assert.equal((await env.record(child.childId)).assignedWorkspace.path, env.folder);
});
