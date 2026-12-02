// Provider-free tests for scripts/acp/muse-acp-agent.mjs driven through the
// real host core against test-fixtures/fake-muse-serve.mjs.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AcpControlCore } from "./core.mjs";
import { StdioJsonRpcTransport } from "./stdio-transport.mjs";
import { resolveSystemMuseNode, resolveSystemMuseSdk } from '../../linux-features/acp-task-ui/host-muse-runtime.mjs';
const FIXTURE_MODELS = ['muse-spark-1.3', 'muse-wonder-1.0', 'muse-wonder-full-1.0', 'future-test-model'];

const here = path.dirname(fileURLToPath(import.meta.url));
const agentPath = path.join(here, "muse-acp-agent.mjs");
const fakeMuse = path.join(here, "test-fixtures", "fake-muse-serve.mjs");
let sdkEntry = null;
try {
  sdkEntry = path.join(await resolveSystemMuseSdk(os.homedir(), await resolveSystemMuseNode()), 'dist/src/index.js');
} catch (error) {
  if (!/^System Muse SDK was not found/u.test(error?.message ?? '')) throw error;
}
// These cases exercise the real SDK bridge and cannot run without the SDK.
// Report each as skipped rather than failing the entire CI file at import.
const test = (name, run) => sdkEntry === null
  ? nodeTest(name, { skip: 'Muse SDK not installed; bridge not exercised' }, run)
  : nodeTest(name, run);
const MODEL = "muse-wonder-full-1.0";
const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) };

async function harness(t, { workspaceOverride = null, effort = "max", model = MODEL, targetMode = "read-only", startupApprovalMode = null, nativeStderr = null, rootOverride = null, durable = false, trustedHost = false, denySessionMcp = false, compactTimeoutMs = null } = {}) {
  await chmod(fakeMuse, 0o755);
  const root = rootOverride ?? await mkdtemp(path.join(os.tmpdir(), "muse-agent-test-"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  let museBin = fakeMuse;
  if (nativeStderr !== null) {
    museBin = path.join(root, 'native-stderr-fixture.mjs');
    await writeFile(museBin, `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(nativeStderr)});\nawait import(${JSON.stringify(pathToFileURL(fakeMuse).href)});\n`, { mode: 0o700 });
  }
  if(startupApprovalMode!==null) await writeFile(path.join(workspace,'.fake-muse-approval-mode'),startupApprovalMode);
  if (denySessionMcp) await writeFile(path.join(workspace, '.fake-muse-no-session-mcp'), '1');
  const updates = [], errors = [];
  let cancelBarrier;
  const transport = new StdioJsonRpcTransport({ command: process.execPath, args: [agentPath], cwd: workspace,
    env: { HOME: root, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8",
      MUSE_ACP_MUSE_BIN: museBin, MUSE_ACP_SDK_ENTRY: sdkEntry, MUSE_ACP_WORKSPACE: workspaceOverride ?? workspace,
      ...(model === null ? { MUSE_ACP_DISCOVERY: '1' } : { MUSE_ACP_MODEL: model }), MUSE_ACP_EFFORT: effort, MUSE_ACP_TARGET_MODE:targetMode,
      ...(trustedHost ? { MUSE_ACP_TRUSTED_HOST: '1' } : {}),
      ...(compactTimeoutMs ? { MUSE_ACP_COMPACT_TIMEOUT_MS: String(compactTimeoutMs) } : {}),
      ...(durable ? { MUSE_ACP_DURABLE_SESSION_HOME: '1' } : {}) },
    expectedExecutables: [process.execPath], maxFrameBytes: 1024 * 1024,
    captureSensitiveStderr: nativeStderr !== null });
  const subscribe = transport.onMessage.bind(transport);
  transport.onMessage = callback => subscribe(frame => {
    if (frame.id === 'test-cancel-barrier') { cancelBarrier(frame); return; }
    if (frame.error) errors.push(frame.error); callback(frame);
  });
  await transport.ready({ timeoutMs: 5_000 });
  const core = new AcpControlCore({ transport, clock, connectionId: "muse-test", coreInstanceId: "muse-test",
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close", "session.resume"],
    sessionReadExtensions: ['_muse-model-catalog/read'],
    requestTimeoutMs: 20_000, promptRequestTimeoutMs: 60_000, promptIdleTimeoutMs: 20_000,
    onSessionUpdate(update, owner) { updates.push({ update, jobId: owner.jobId }); } });
  const text = (jobId) => updates.filter((u) => u.jobId === jobId && u.update.sessionUpdate === "agent_message_chunk")
    .map((u) => u.update.content.text).join("");
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try { core.shutdown(); } catch {}
    transport.close();
    const reaped = await transport.reap();
    assert.equal(reaped.status, "CONFIRMED_EMPTY");
    assert.equal(reaped.remainingMembers, 0);
  };
  t.after(async () => {
    await stop();
    if (rootOverride === null) await rm(root, { recursive: true, force: true });
  });
  const flushCancel = sessionId => new Promise((resolve, reject) => {
    cancelBarrier = frame => frame.error ? reject(new Error(frame.error.message)) : resolve();
    // Stdio ordering: this response proves the earlier cancel notification was
    // handled, while the fake native turn ACK remains withheld by the test.
    transport.send({ jsonrpc: '2.0', id: 'test-cancel-barrier', method: 'session/set_config_option',
      params: { sessionId, configId: 'thought_level', value: effort } });
  });
  return { core, transport, workspace, root, stop, updates, text, errors, flushCancel };
}

test('trusted-host Muse refuses initialization if session MCP support is not granted', async t => {
  const { core } = await harness(t, { trustedHost: true, denySessionMcp: true });
  await assert.rejects(core.initialize(), /MUSE_PROJECT_TOOLS_CAPABILITY_UNAVAILABLE/);
});

test('Muse resumes a durable provider session after its process closes without replaying a prompt', async t => {
  const first = await harness(t, { durable: true });
  const init = await first.core.initialize();
  assert.ok(init.capabilities.includes('session.resume'));
  const original = await first.core.createSession({ cwd: first.workspace });
  assert.equal((await first.core.prompt(original.jobId, 'PING NONCE:ORIGINAL_CONTEXT')).outcome, 'SUCCEEDED');
  await first.stop();
  const second = await harness(t, { rootOverride: first.root, durable: true });
  await second.core.initialize();
  const resumed = await second.core.resumeSession({ sessionId: original.sessionId, cwd: second.workspace });
  assert.equal(resumed.sessionId, original.sessionId);
  const stateFile = path.join(first.root, '.local/share/muse/sessions', `${original.sessionId}.json`);
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).turnCount, 1);
  assert.equal((await second.core.prompt(resumed.jobId, 'RECALL')).outcome, 'SUCCEEDED');
  assert.equal(second.text(resumed.jobId), 'ORIGINAL_CONTEXT');
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).turnCount, 2);
  await second.stop();
});

test('Muse does not advertise resume without a retained session home', async t => {
  const { core } = await harness(t);
  const init = await core.initialize();
  assert.ok(!init.capabilities.includes('session.resume'));
});

test('Muse refuses to resume altered or unsettled native sessions without prompting', async t => {
  const cases = [
    { session: { workspaceRoot: '/different' } },
    { session: { modelId: 'different-model' } },
    { session: { providerId: 'different-provider' } },
    { session: { approvalMode: { mode: 'allowAll' } } },
    { session: { activeTurnId: 'still-active' } },
    { result: { pendingRequests: [{}] } },
    { result: { queuedInputs: [{}] } },
    { result: { blockedPrompt: { text: 'not replayed' } } },
  ];
  for (const override of cases) {
    const first = await harness(t, { durable: true });
    await first.core.initialize();
    const original = await first.core.createSession({ cwd: first.workspace });
    await first.stop();
    await writeFile(path.join(first.workspace, '.fake-muse-resume-state'), JSON.stringify(override));
    const second = await harness(t, { rootOverride: first.root, durable: true });
    await second.core.initialize();
    await assert.rejects(second.core.resumeSession({ sessionId: original.sessionId, cwd: second.workspace }),
      /retained session identity or pending state cannot be confirmed/);
    const stateFile = path.join(first.root, '.local/share/muse/sessions', `${original.sessionId}.json`);
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(state.turnCount, 0);
    assert.equal(state.resumeCount, 1, 'the native resume reply is checked before a new prompt');
    await second.stop();
  }
});

test("a newly advertised Muse model is accepted without a built-in allowlist", async (t) => {
  const { core, workspace } = await harness(t, { model: null });
  await core.initialize();
  let job = await core.createSession({ cwd: workspace });
  const model = job.configSelections.find(entry => entry.id === "model");
  assert.ok(model.options.some(option => option.value === 'future-test-model'));
  job = await core.setConfigOption(job.jobId, 'model', 'future-test-model');
  assert.equal(job.configSelections.find(entry => entry.id === 'model').currentValue, 'future-test-model');
  assert.deepEqual(job.configSelections.find(entry => entry.id === 'thought_level').options.map(option => option.value), ['low', 'max', 'deep-think']);
  const updated = await core.setConfigOption(job.jobId, 'thought_level', 'deep-think');
  assert.equal(updated.configSelections.find(entry => entry.id === 'thought_level').currentValue, 'deep-think');
  await core.release(job.jobId);
});

test('Muse catalog snapshot returns all advertised efforts without changing the session selection', async t => {
  const { core, workspace } = await harness(t, { model: null });
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const snapshot = await core.readSessionExtension(job.jobId, '_muse-model-catalog/read');
  assert.deepEqual(snapshot.models.map(row => row.id), FIXTURE_MODELS);
  assert.deepEqual(snapshot.models.at(-1).efforts, ['low', 'max', 'deep-think']);
  assert.deepEqual(core.observe(job.jobId).configSelections, job.configSelections);
  await core.release(job.jobId);
});

test('ordinary Muse sessions do not expose the discovery-only catalog snapshot', async t => {
  const { core, workspace } = await harness(t);
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  await assert.rejects(core.readSessionExtension(job.jobId, '_muse-model-catalog/read'), /extension was rejected/);
  await core.release(job.jobId);
});

test('Muse bridges the session usage event before completing the ACP turn', async t => {
  const { core, workspace, updates } = await harness(t);
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const terminal = await core.prompt(job.jobId, 'USAGE_FIXTURE');
  assert.equal(terminal.outcome, 'SUCCEEDED');
  const usage = updates.find(row => row.jobId === job.jobId && row.update?._meta?.museUsage)?.update._meta.museUsage;
  assert.equal(usage.promptTokens, 1000);
  assert.equal(usage.cacheReadTokens, 600);
  assert.equal(usage.durationMs, 2000);
  assert.deepEqual(usage.cost, { usd: 0.0123, partial: false });
});

test("handshake advertises close, model and effort options, and refuses a foreign cwd", async (t) => {
  const { core, workspace } = await harness(t);
  const init = await core.initialize();
  assert.ok(init.capabilities.includes("session.close"));
  await assert.rejects(core.createSession({ cwd: "/elsewhere" }), /confined Muse workspace/);
  let job = await core.createSession({ cwd: workspace });
  const model = job.configSelections.find((e) => e.id === "model");
  const effort = job.configSelections.find((e) => e.id === "thought_level");
  assert.deepEqual(model.options.map((o) => o.value), [MODEL]);
  assert.equal(effort.currentValue, "max");
  assert.deepEqual(effort.options.map((o) => o.value), ["max"]);
  job = await core.setConfigOption(job.jobId, "thought_level", "max");
  assert.ok(job.configSelections.some((e) => e.id === "thought_level" && e.currentValue === "max"));
  await core.release(job.jobId);
});

for(const targetMode of ['read-only','isolated-worktree']) {
  test(`Muse ${targetMode} refuses a widened approval mode in the startup snapshot`,async t=>{
    const {core,workspace}=await harness(t,{targetMode,startupApprovalMode:'allowAll'});
    await core.initialize();await assert.rejects(core.createSession({cwd:workspace}),/session identity/);
  });
  for(const prompt of ['MODE_DRIFT','MODEL_DRIFT']) test(`Muse ${targetMode} aborts on ${prompt} before accepting a completed turn`,async t=>{
    const {core,workspace}=await harness(t,{targetMode});await core.initialize();
    const job=await core.createSession({cwd:workspace}),terminal=await core.prompt(job.jobId,prompt);
    assert.equal(terminal.outcome,'FAILED');assert.equal(terminal.admissible,false);
  });
}

test('confined Muse writers still reject untracked native execution surfaces', async t => {
  const { core, workspace } = await harness(t, { targetMode: 'isolated-worktree' });
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const terminal = await core.prompt(job.jobId, 'SURFACE:reminderChild');
  assert.equal(terminal.outcome, 'FAILED');
  assert.equal(terminal.admissible, false);
});

test("prompt streams text, same-session follow-up keeps state, and tool/thought events surface", async (t) => {
  const { core, workspace, updates, text } = await harness(t);
  await core.initialize();
  let job = await core.createSession({ cwd: workspace });
  const sessionId = job.sessionId;
  let terminal = await core.prompt(job.jobId, "PING NONCE:ALPHA42");
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(terminal.admissible, true);
  assert.equal(text(job.jobId), "PONG");
  job = core.continueSession(job.jobId);
  assert.equal(job.sessionId, sessionId);
  terminal = await core.prompt(job.jobId, "RECALL");
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(text(job.jobId), "ALPHA42");
  job = core.continueSession(job.jobId);
  terminal = await core.prompt(job.jobId, "TOOL THINK REMINDER");
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(text(job.jobId), "TOOL_DONE");
  const kinds = updates.filter((u) => u.jobId === job.jobId).map((u) => u.update.sessionUpdate);
  assert.ok(kinds.includes("tool_call"), `tool_call missing in ${kinds}`);
  assert.ok(kinds.includes("tool_call_update"));
  assert.ok(kinds.includes("agent_thought_chunk"));
  const call = updates.find((u) => u.update.sessionUpdate === "tool_call").update;
  assert.equal(call.kind, "read");
  assert.equal(call.status, "in_progress");
  await core.release(job.jobId);
});

test("active cancellation reaches a cancelled terminal with retained partial output", async (t) => {
  const { core, workspace, text } = await harness(t);
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const pending = core.prompt(job.jobId, "SLOW");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && text(job.jobId).length < 20) await new Promise((r) => setTimeout(r, 20));
  core.cancel(job.jobId);
  const terminal = await pending;
  assert.equal(terminal.outcome, "CANCELLED");
  assert.equal(terminal.reason, "CANCELLED_BY_PARENT");
  assert.ok(text(job.jobId).length >= 20);
  await core.release(job.jobId);
});

test("Muse manual compaction completes through the native compaction notification", async (t) => {
  const { core, workspace } = await harness(t);
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const terminal = await core.prompt(job.jobId, "/compact");
  assert.equal(terminal.outcome, "SUCCEEDED");
  await core.release(job.jobId);
});

test("Muse manual compaction reports a noop without provider output", async (t) => {
  const { core, workspace, updates } = await harness(t);
  await writeFile(path.join(workspace, ".fake-muse-compact-outcome"), "noop");
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const terminal = await core.prompt(job.jobId, "/compact");
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.match(updates.filter((row) => row.jobId === job.jobId).map((row) => row.update.content?.text ?? "").join(""),
    /no conversation context to compact/);
  await core.release(job.jobId);
});

test("Muse manual compaction fails closed on a provider failure", async (t) => {
  const { core, workspace } = await harness(t);
  await writeFile(path.join(workspace, ".fake-muse-compact-outcome"), "failed");
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const terminal = await core.prompt(job.jobId, "/compact");
  assert.notEqual(terminal.outcome, "SUCCEEDED");
  await core.release(job.jobId);
});

test("Muse manual compaction settles when the provider closes the session", async (t) => {
  const { core, workspace } = await harness(t);
  await writeFile(path.join(workspace, ".fake-muse-compact-outcome"), "abort");
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const terminal = await core.prompt(job.jobId, "/compact");
  assert.notEqual(terminal.outcome, "SUCCEEDED");
});

test("Muse manual compaction times out as unproved instead of hanging", async (t) => {
  const { core, workspace } = await harness(t, { compactTimeoutMs: 50 });
  await writeFile(path.join(workspace, ".fake-muse-compact-outcome"), "hold");
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const terminal = await core.prompt(job.jobId, "/compact");
  assert.notEqual(terminal.outcome, "SUCCEEDED");
  await core.release(job.jobId);
});

test("Muse manual compaction settles as cancelled when the owner cancels the prompt", async (t) => {
  const { core, workspace } = await harness(t);
  await writeFile(path.join(workspace, ".fake-muse-compact-outcome"), "hold");
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const pending = core.prompt(job.jobId, "/compact");
  await new Promise((resolve) => setTimeout(resolve, 100));
  core.cancel(job.jobId);
  const terminal = await pending;
  assert.equal(terminal.outcome, "CANCELLED");
  await core.release(job.jobId);
});

test('cancellation before the native turn ACK never approves or executes queued shell work', async t => {
  const { core, workspace, updates, flushCancel } = await harness(t, { targetMode: 'isolated-worktree' });
  const hold = path.join(workspace, '.fake-muse-hold-turn-ack');
  await writeFile(hold, 'hold');
  await core.initialize(); const job = await core.createSession({ cwd: workspace });
  const input = { cmd: 'node -e \'require("node:fs").writeFileSync("must-not-exist", "executed")\'', workdir: workspace };
  const pending = core.prompt(job.jobId, 'SHELL_FIXTURE:' + Buffer.from(JSON.stringify(input)).toString('base64'));
  const deadline = Date.now() + 5000;
  while (true) {
    try { await readFile(path.join(workspace, '.fake-muse-turn-ack-pending')); break; }
    catch (error) { if (error.code !== 'ENOENT' || Date.now() >= deadline) throw error; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  core.cancel(job.jobId); await flushCancel(job.sessionId); await rm(hold);
  assert.equal((await pending).outcome, 'CANCELLED');
  await assert.rejects(readFile(path.join(workspace, 'must-not-exist')), { code: 'ENOENT' });
  assert.equal(updates.some(e => e.update._meta?.museWriteEvidence?.decision === 'approved'), false);
  await core.release(job.jobId);
});

test("provider failure is a typed remote error and the session survives for a new turn", async (t) => {
  const { core, workspace, text } = await harness(t);
  await core.initialize();
  let job = await core.createSession({ cwd: workspace });
  const terminal = await core.prompt(job.jobId, "FAIL");
  assert.equal(terminal.outcome, "FAILED");
  assert.equal(terminal.reason, "REMOTE_ERROR");
  assertFailureWithoutUpdateCount(terminal.failure, {code:"REMOTE_ERROR",remoteCode:-32000,method:"session/prompt",
    replaySafe:false,messageClass:null,completion:"failed",sessionRetained:true});
  // A failed turn cannot continue; a fresh session on the same agent process still works.
  await core.release(job.jobId);
  job = await core.createSession({ cwd: workspace });
  const ok = await core.prompt(job.jobId, "PING");
  assert.equal(ok.outcome, "SUCCEEDED");
  assert.equal(text(job.jobId), "PONG");
  await core.release(job.jobId);
});

test('native Muse stderr reaches only the sensitive observer, never transport diagnostics', async t => {
  const sentinel = 'private-native-stderr: 429 too many requests\n';
  const { core, workspace, transport } = await harness(t, { nativeStderr: sentinel });
  let observed = '';
  transport.onSensitiveStderr(chunk => { observed += chunk.toString(); });
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  assert.equal((await core.prompt(job.jobId, 'PING')).outcome, 'SUCCEEDED');
  assert.ok(observed.includes(sentinel));
  assert.equal(JSON.stringify(transport.diagnostics).includes(sentinel.trim()), false);
  await core.release(job.jobId);
});

test("approval denial uses the SDK current requirement guard without host involvement", async (t) => {
  const { core, workspace, text } = await harness(t);
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const terminal = await core.prompt(job.jobId, "APPROVAL");
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(text(job.jobId), "DENIED_OK");
  await core.release(job.jobId);
});

test("invalid approval requirement aborts the turn without a decision", async (t) => {
  const { core, workspace, text } = await harness(t);
  await core.initialize();
  const job = await core.createSession({ cwd: workspace });
  const terminal = await core.prompt(job.jobId, "APPROVAL_BAD_REQUIREMENT");
  assert.equal(terminal.outcome, "FAILED");
  assertFailureWithoutUpdateCount(terminal.failure, {code:"REMOTE_ERROR",remoteCode:-32000,method:"session/prompt",
    replaySafe:false,messageClass:"REQUIREMENT",
    reasonDetail:"REQUIREMENT_APPROVAL_ID",completion:"unproved",sessionRetained:false});
  assert.doesNotMatch(text(job.jobId), /DENIED_OK/);
  await assert.rejects(core.release(job.jobId), /Unknown session/);
});

// The harness agent emits its update ordinals concurrently with the abort, so
// the observed count depends on scheduling. The count itself must still be a
// bounded integer; the classification around it is what this asserts.
function assertFailureWithoutUpdateCount(failure, expected) {
  const { updatesObserved, ...rest } = failure;
  assert.equal(Number.isSafeInteger(updatesObserved) && updatesObserved >= 0, true,
    'failure must carry a bounded update count');
  assert.deepEqual(rest, expected);
}
test("all current Muse models retain a bounded approval predicate on the follow-up turn", async (t) => {
  for (const model of FIXTURE_MODELS) {
    const { core, workspace, text } = await harness(t,{model});
    await core.initialize(); let job = await core.createSession({cwd:workspace});
    assert.equal((await core.prompt(job.jobId,"HELLO")).outcome,"SUCCEEDED");
    job = core.continueSession(job.jobId);
    const terminal = await core.prompt(job.jobId,"APPROVAL_BAD_SOURCE_INDEX");
    assertFailureWithoutUpdateCount(terminal.failure,{code:"REMOTE_ERROR",remoteCode:-32000,method:"session/prompt",
      replaySafe:false,messageClass:"REQUIREMENT",
      reasonDetail:"REQUIREMENT_SOURCE_INDEX_NEGATIVE",completion:"unproved",sessionRetained:false});
    assert.equal(terminal.outcome,"FAILED"); assert.equal(terminal.admissible,false);
    assert.doesNotMatch(text(job.jobId),/DENIED_OK/);
    await assert.rejects(core.release(job.jobId),/Unknown session/);
  }
});

test('approval abort classifications survive the bridge without raw details', async t => {
  for (const [mode,code,detail] of [
    ['COMMAND_REJECT','APPROVAL_COMMAND','COMMAND_FAILED'], ['ACK_FOREIGN','APPROVAL_ACK','ACK_APPROVAL_ID'],
    ['UPDATE_FOREIGN','APPROVAL_UPDATE','UPDATE_IDENTITY'], ['RESOLUTION_FOREIGN','APPROVAL_RESOLUTION','RESOLUTION_USER_COMMAND_ID'],
  ]) {
    const {core,workspace,errors} = await harness(t);
    await core.initialize();const job = await core.createSession({cwd:workspace});
    const terminal = await core.prompt(job.jobId,'APPROVAL_' + mode);
    assert.equal(terminal.outcome,'FAILED',mode);
    assertFailureWithoutUpdateCount(terminal.failure,{code:'REMOTE_ERROR',remoteCode:-32000,method:'session/prompt',
      replaySafe:false,messageClass:code,
      reasonDetail:detail,completion:'unproved',sessionRetained:false},mode);
    assert.doesNotMatch(JSON.stringify([terminal.failure,errors]),/private-foreign|private-value|\/private\/secret/);
    await assert.rejects(core.release(job.jobId),/Unknown session/);
  }
});

test("two sessions on one agent process are isolated", async (t) => {
  const { core, workspace, text } = await harness(t);
  await core.initialize();
  const a = await core.createSession({ cwd: workspace });
  const b = await core.createSession({ cwd: workspace });
  assert.notEqual(a.sessionId, b.sessionId);
  const [ta, tb] = await Promise.all([core.prompt(a.jobId, "PING NONCE:A1"), core.prompt(b.jobId, "PING NONCE:B2")]);
  assert.equal(ta.outcome, "SUCCEEDED"); assert.equal(tb.outcome, "SUCCEEDED");
  const a2 = core.continueSession(a.jobId); const b2 = core.continueSession(b.jobId);
  await Promise.all([core.prompt(a2.jobId, "RECALL"), core.prompt(b2.jobId, "RECALL")]);
  assert.equal(text(a2.jobId), "A1");
  assert.equal(text(b2.jobId), "B2");
  await core.release(a2.jobId); await core.release(b2.jobId);
});

test('native pre-item abort and failed outside item use metadata without phantom tools', async t => {
  const { core, workspace, updates, errors } = await harness(t, { targetMode: 'isolated-worktree' });
  await core.initialize(); const first = await core.createSession({ cwd: workspace });
  const prompt = value => 'NATIVE_DENIAL:' + Buffer.from(JSON.stringify(value)).toString('base64');
  const denied = await core.prompt(first.jobId, prompt({ args: { path: workspace + '/.git/config', find: '', replace: 'unsafe' } }));
  assert.equal(denied.outcome, 'SUCCEEDED', JSON.stringify({denied,errors}));
  const next = core.continueSession(first.jobId);
  assert.equal((await core.prompt(next.jobId, prompt({ outside: true, args: { path: workspace + '-sibling/sentinel', find: '', replace: 'unsafe' } }))).outcome, 'SUCCEEDED');
  await core.release(next.jobId);
});
