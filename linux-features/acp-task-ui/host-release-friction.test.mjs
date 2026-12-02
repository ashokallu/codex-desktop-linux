import {fileURLToPath} from 'node:url';
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import {dispatchNative} from "./host-native-dispatch.mjs";
const {coreIngress,mcpIngress,observeMcpSource}=createRequire(import.meta.url)("./host-native-origin.js");
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createChildTransferLedger } from "./host-child-transfer-ledger.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { loadProjectCouncilDefaults } from "./host-council-defaults.mjs";
import { assemblePages, pageText } from "./host-complete-result.mjs";
import { classifyEffectiveCouncil, demandWaves } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-demand.mjs";
import { waitForInvocationAck } from "./host-dispatch-ack.mjs";
import { freezeInputs, stageFrozenInputs, verifyHarnessView } from "./host-input-staging.mjs";
import { captureBaseline, inventoryCheckout } from "./host-output-inventory.mjs";
import { classifyFailureView, healthyContinuationDecision, readVersionedRecord, requestDigest, declaredFieldDigests } from "./host-release-contracts.mjs";

const scratch = fileURLToPath(new URL('../../tmp/acp/scratch/release-friction/',import.meta.url));
mkdirSync(scratch, { recursive: true });
const temporaryRoots=[];
test.after(()=>{for(const root of temporaryRoots)rmSync(root,{recursive:true,force:true});});
function temp(name) {
  const root=mkdtempSync(path.join(scratch, `${name}-`));temporaryRoots.push(root);return root;
}

test("unknown contract versions stay readable and are not executable", () => {
  const unknown = readVersionedRecord("dispatch-operation", { schema: 9, intentId: "abc" });
  assert.equal(unknown.readable, true);
  assert.equal(unknown.executable, false);
  assert.equal(unknown.held, true);
  const legacy = readVersionedRecord("target-binding", { schema: 1, creatorPath: "not-absolute" });
  assert.equal(legacy.executable, false);
  assert.equal(legacy.held, true);
  const release = readVersionedRecord("release-record", { schema: 1, writer: "legacy" });
  assert.equal(release.executable, false);
  assert.equal(release.releaseCommit ?? release.record.releaseCommit, false);
  const valid = readVersionedRecord("dispatch-operation", {
    schema: 1, intentId: "intent_one", operationId: "op_1", parentTaskId: "parent-1",
    state: "preparing", delivery: "not-dispatched", requestDigest: "a".repeat(64),
  });
  assert.equal(valid.executable, true);
  assert.equal(classifyFailureView({ contactPossible: true, state: "prompt-invoked" }), "contact-held");
  assert.equal(healthyContinuationDecision({ recordedMode: "isolated-worktree" }).inferred, true);
  assert.equal(healthyContinuationDecision({ recordedMode: "read-only", requestedMode: "isolated-worktree" }).reason, "read-only-upgrade");
  assert.equal(healthyContinuationDecision({ requestedMode: "current-branch", recordedMode: "current-branch" }).ok, true);
  assert.equal(healthyContinuationDecision({ requestedMode: "current-branch", recordedMode: "read-only" }).reason, "read-only-upgrade");
  assert.equal(healthyContinuationDecision({ requestedMode: "isolated-worktree", recordedMode: "current-branch" }).reason, "mode-mismatch");
});

test("send intent reservation replays, conflicts, and holds contact without a second id", async () => {
  const root = temp("intent");
  const first = createChildTransferLedger({ rootDir: root });
  const claim = (message) => {
    const fieldDigests = declaredFieldDigests({ message, targetMode: "read-only", inputDeclarations: [] });
    return { parentTaskId: "parent-1", intentId: "intent_one", fieldDigests, requestDigest: requestDigest(fieldDigests) };
  };
  const reserved = await first.reserveSendIntent(claim("same"));
  assert.equal(reserved.role, "owner");
  const again = await first.reserveSendIntent(claim("same"));
  // A follower decision always names its role. The reserved identity is the
  // same operation, so the caller must not treat it as a new one.
  assert.equal(again.role, "follower");
  assert.equal(again.operationId, reserved.operationId);
  assert.equal(again.childId, reserved.childId);
  await assert.rejects(first.reserveSendIntent(claim("different")), (error) => {
    assert.equal(error.code, "CONFLICT");
    assert.ok(error.fields.includes("message"));
    assert.equal(JSON.stringify(error.fields).includes("different"), false);
    return true;
  });
  const other = await first.reserveSendIntent({ ...claim("same"), intentId: "intent_two" });
  assert.notEqual(other.operationId, reserved.operationId);
  await first.updateSendIntent("parent-1", "intent_one", { contactPossible: true });
  const restarted = createChildTransferLedger({ rootDir: root });
  const held = await restarted.reserveSendIntent(claim("same"));
  assert.equal(held.held, true);
  assert.equal(held.childId, reserved.childId);
  await restarted.updateSendIntent("parent-1", "intent_one", { invoked: true, delivery: "invoked-unconfirmed" });
  await restarted.updateSendIntent("parent-1", "intent_one", { settled: true, receipt: { childId: reserved.childId }, delivery: "response-observed" });
  const replay = await restarted.reserveSendIntent(claim("same"));
  assert.equal(replay.replay, true);
  await restarted.updateSendIntent("parent-1", "intent_one", { retire: true, authorized: true });
  const expired = await restarted.readSendIntent("parent-1", "intent_one");
  assert.equal(expired.expired, true);
});

test("concurrent identical intents share one reservation and a byte change conflicts", async () => {
  const root = temp("intent-race");
  const ledger = createChildTransferLedger({ rootDir: root });
  const digests = declaredFieldDigests({ message: "same", targetMode: "read-only", inputBytes: "a".repeat(64) });
  const claim = { parentTaskId: "parent-1", intentId: "intent_race", fieldDigests: digests, requestDigest: requestDigest(digests) };
  const [left, right] = await Promise.all([ledger.reserveSendIntent(claim), ledger.reserveSendIntent(claim)]);
  const owner = [left, right].filter((row) => row.role === "owner");
  assert.equal(owner.length, 1);
  assert.equal(left.operationId, right.operationId);
  const changed = declaredFieldDigests({ message: "same", targetMode: "read-only", inputBytes: "b".repeat(64) });
  await assert.rejects(ledger.reserveSendIntent({ ...claim, fieldDigests: changed, requestDigest: requestDigest(changed) }), { code: "CONFLICT" });
});

test("staging rejects symlink, escape, overlap and oversize before a copy", async () => {
  const root = temp("stage");
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  mkdirSync(source);
  mkdirSync(target);
  writeFileSync(path.join(source, "real.txt"), "alpha\n");
  symlinkSync(path.join(source, "real.txt"), path.join(source, "link.txt"));
  const linked = await freezeInputs({ sourceRoot: source, entries: [{ source: "link.txt", destination: "link.txt", purpose: "working-baseline" }] });
  assert.equal(linked.ok, false);
  assert.equal(linked.reason, "symlink");
  const escaped = await freezeInputs({ sourceRoot: source, entries: [{ source: "real.txt", destination: "../real.txt", purpose: "working-baseline" }] });
  assert.equal(escaped.ok, false);
  const overlap = await freezeInputs({ sourceRoot: source, entries: [
    { source: "real.txt", destination: "dir", purpose: "working-baseline" },
    { source: "real.txt", destination: "dir/file", purpose: "working-baseline" },
  ] });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.reason, "overlap");
  const sealed = await freezeInputs({ sourceRoot: source, entries: [{ source: "real.txt", destination: "ev.txt", purpose: "evidence" }], sealedMountSupported: false });
  assert.equal(sealed.held, true);
  assert.equal(sealed.reason, "sealed-evidence-unsupported");
  const frozen = await freezeInputs({ sourceRoot: source, entries: [{ source: "real.txt", destination: "real.txt", purpose: "working-baseline" }] });
  assert.equal(frozen.ok, true);
  const staged = await stageFrozenInputs({ targetRoot: target, manifest: frozen.manifest, contents: frozen.contents });
  assert.equal(staged.ok, true);
  const again = await stageFrozenInputs({ targetRoot: target, manifest: frozen.manifest, contents: frozen.contents });
  assert.equal(again.reason, "destination-exists");
  writeFileSync(path.join(target, "real.txt"), "mutated\n");
  const view = await verifyHarnessView({ sourceRoot: source, targetRoot: target, manifest: frozen.manifest, staged: staged.staged });
  assert.equal(view.ok, false);
  assert.equal(view.reason, "mutated");
  const huge = await freezeInputs({ sourceRoot: source, entries: [{ source: "real.txt", destination: "big.txt", purpose: "working-baseline", sha256: "0".repeat(64) }] });
  assert.equal(huge.reason, "digest-mismatch");
});

test("UTF-16 pages survive an emoji boundary and partial results are not verdicts", () => {
  const text = `a${"😀".repeat(3)}b`;
  const pages = pageText(text, 2).map((page) => ({ ...page, promptId: "m_1" }));
  assert.equal(pages.some((page) => /[\uDC00-\uDFFF]/.test(page.text[0] ?? "")), false);
  const assembled = assemblePages(pages, { promptId: "m_1", remoteComplete: true, expectedSha256: createHash("sha256").update(text).digest("hex"), expectedBytes: Buffer.byteLength(text) });
  assert.equal(assembled.verdict, true);
  assert.equal(assembled.body, text);
  assert.equal(assembled.sha256, createHash("sha256").update(text).digest("hex"));
  const partial = assemblePages(pages, { promptId: "m_1", remoteComplete: false });
  assert.equal(partial.verdict, false);
  assert.equal(partial.partial, true);
  const largePartial = assemblePages(pageText('x'.repeat(7000)), { promptId: 'm_1', remoteComplete: false });
  assert.equal(largePartial.complete, false);
  assert.equal(largePartial.verdict, false);
  assert.equal(largePartial.requiresArtifactRead, true);
  assert.equal(largePartial.body.length, 7000);
  const omitted = assemblePages(pages.slice(1), { promptId: "m_1" });
  assert.equal(omitted.reason, "missing-page");
  const wrong = assemblePages(pages.map((page) => ({ ...page, promptId: "m_2" })), { promptId: "m_1" });
  assert.equal(wrong.reason, "wrong-prompt");
});

test("inventory reports uncommitted bytes and does not touch the index", async () => {
  const root = temp("inventory");
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(root, "tracked"), "one\n");
  git("add", "tracked");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  const baseline = await captureBaseline(root, { inputDigests: { tracked: createHash("sha256").update("one\n").digest("hex") } });
  writeFileSync(path.join(root, "tracked"), "two\n");
  writeFileSync(path.join(root, "notes.md"), "uncommitted\n");
  symlinkSync("notes.md", path.join(root, "linked.md"));
  const indexBefore = readFileSync(path.join(root, ".git", "index"));
  const inventory = await inventoryCheckout(root, baseline);
  assert.equal(readFileSync(path.join(root, ".git", "index")).equals(indexBefore), true);
  assert.equal(inventory.complete, false);
  assert.ok(inventory.unsupported.some((row) => row.path === "linked.md"));
  assert.ok(inventory.changes.some((row) => row.path === "notes.md" && row.kind === "untracked"));
  assert.ok(inventory.changes.some((row) => row.path === "tracked"));
  rmSync(path.join(root, "linked.md"));
  const cleanUnsupported = await inventoryCheckout(root, baseline);
  assert.equal(cleanUnsupported.complete, true);
  assert.equal(cleanUnsupported.nonempty, true);
  assert.equal(cleanUnsupported.digest === null, false);
});

test("dispatch acknowledgement waits after invocation and a lost frame is not a second send", async () => {
  let deliveries = "invoked-unconfirmed";
  const operation = new Promise((resolve) => setTimeout(() => resolve({ done: true }), 20));
  const waited = await waitForInvocationAck({
    operation, timeoutMs: 1000, currentDelivery: () => deliveries,
    subscribe(listener) { const timer = setTimeout(() => { deliveries = "local-write-complete"; listener(); }, 5); return () => clearTimeout(timer); },
  });
  assert.equal(waited.kind, "delivery");
  assert.equal(waited.delivery, "local-write-complete");
  const rejected = await waitForInvocationAck({
    operation: Promise.reject(new Error("adapter")), timeoutMs: 50, currentDelivery: () => "invoked-unconfirmed", subscribe() { return () => {}; },
  });
  assert.equal(rejected.kind, "rejected");
  assert.equal(rejected.delivery, "invoked-unconfirmed");
});

test("store accepts versioned evidence and rejects an unknown kind", async () => {
  const root = temp("store");
  const store = createChildTaskStore({ rootDir: root });
  const created = await store.create({
    parentTaskId: "parent-1", agentKind: "fixture", targetMode: "read-only", target: "/workspace",
    actor: "codex", text: "hello", modelId: "m", effortId: "high", catalogRevision: "c".repeat(64), runtimeRevision: "d".repeat(64),
  });
  const body = { childId: created.childId, kind: "release-record", schema: 1, writer: "legacy" };
  await store.appendEvidence(body);
  const read = await store.read({ childId: created.childId });
  assert.equal(read.child.releaseContracts["release-record"].executable, false);
  assert.equal(read.child.releaseContracts["release-record"].held, true);
  await assert.rejects(store.appendEvidence({ childId: created.childId, kind: "not-a-kind" }), { code: "INVALID_INPUT" });
});

test('legacy release-shaped handoff evidence is readable but never authoritative', async () => {
  const root = temp('legacy-release-shape');
  const store = createChildTaskStore({ rootDir: root });
  const created = await store.create({ parentTaskId: 'parent-legacy', agentKind: 'fixture',
    targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'hello',
    modelId: 'm', effortId: 'high', catalogRevision: 'c'.repeat(64), runtimeRevision: 'd'.repeat(64) });
  const legacy = { childId: created.childId, kind: 'release-record', schema: 1,
    creatorChildId: created.childId, sourceChildId: created.childId, ownerEpoch: 1,
    retainedStateDigest: 'a'.repeat(64), processReleased: true, effectsReconciled: true,
    releaseCommit: true, reusedByChildId: 'successor' };
  const classified = readVersionedRecord('release-record', legacy);
  assert.equal(classified.readable, true);
  assert.equal(classified.executable, false);
  assert.equal(classified.held, true);
  assert.equal(classified.record.releaseCommit, false);
  await store.appendEvidence(legacy);
  for (const reader of [store, createChildTaskStore({ rootDir: root })]) {
    const result = await reader.read({ childId: created.childId });
    const view = result.child.releaseContracts['release-record'];
    assert.equal(view.executable, false);
    assert.equal(view.held, true);
    assert.equal(view.releaseCommit, false);
  }
  const history = await store.readHistory({ childId: created.childId });
  const original = history.entries.find(entry => entry.body.kind === 'release-record');
  assert.equal(original.body.releaseCommit, true, 'historical evidence must remain unchanged');
});

test('unknown release versions cannot expose an authoritative commit', async () => {
  const root = temp('unknown-release-shape');
  const store = createChildTaskStore({ rootDir: root });
  const created = await store.create({ parentTaskId: 'parent-unknown', agentKind: 'fixture',
    targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'hello',
    modelId: 'm', effortId: 'high', catalogRevision: 'c'.repeat(64), runtimeRevision: 'd'.repeat(64) });
  const unknown = { childId: created.childId, kind: 'release-record', schema: 99, releaseCommit: true };
  const classified = readVersionedRecord('release-record', unknown);
  assert.equal(classified.readable, true);
  assert.equal(classified.executable, false);
  assert.equal(classified.held, true);
  assert.equal(classified.reason, 'unknown-version');
  assert.equal(classified.record.releaseCommit, false);
  await store.appendEvidence(unknown);
  for (const reader of [store, createChildTaskStore({ rootDir: root })]) {
    const result = await reader.read({ childId: created.childId });
    const view = result.child.releaseContracts['release-record'];
    assert.equal(view.executable, false);
    assert.equal(view.held, true);
    assert.equal(view.releaseCommit, false);
  }
  const history = await store.readHistory({ childId: created.childId });
  const original = history.entries.find(entry => entry.body.kind === 'release-record');
  assert.equal(original.body.releaseCommit, true, 'unknown historical evidence must remain unchanged');
});

test('handoff attempts remain history and cannot claim release authority', async () => {
  const root = temp('handoff-attempt');
  const store = createChildTaskStore({ rootDir: root });
  const created = await store.create({ parentTaskId: 'parent-handoff', agentKind: 'fixture',
    targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'hello',
    modelId: 'm', effortId: 'high', catalogRevision: 'c'.repeat(64), runtimeRevision: 'd'.repeat(64) });
  const event = { childId: created.childId, kind: 'handoff-attempt', schema: 1,
    creatorChildId: created.childId, sourceChildId: created.childId, ownerEpoch: 1,
    retainedStateDigest: 'a'.repeat(64), successorChildId: 'successor' };
  await store.appendEvidence(event);
  const result = await store.read({ childId: created.childId });
  assert.equal(result.child.releaseContracts?.['release-record'], undefined);
  const history = await store.readHistory({ childId: created.childId });
  const saved = history.entries.find(entry => entry.body.kind === 'handoff-attempt');
  assert.equal(saved.body.successorChildId, 'successor');
  assert.equal(saved.body.releaseCommit, undefined);
  await assert.rejects(store.appendEvidence({ ...event, releaseCommit: true }), { code: 'INVALID_INPUT' });
  await assert.rejects(store.appendEvidence({ ...event, sourceChildId: 'different-child' }), { code: 'INVALID_INPUT' });
});

test("demand waves keep three reviewers when capacity is two and empty is not populated", () => {
  const seats = [{ agent: "a" }, { agent: "b" }, { agent: "c" }, { agent: "d" }];
  const waves = demandWaves(seats, { required: 3, capacity: 2, width: 5 });
  assert.equal(waves.assigned.length, 3);
  assert.deepEqual(waves.waves.map((wave) => wave.length), [2, 1]);
  const short = demandWaves(seats, { required: 3, capacity: 2, width: 2 });
  assert.equal(short.held, true);
  assert.equal(short.assigned.length, 0);
  const roles = Object.fromEntries(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"].map((role) => [role, { seats: [] }]));
  assert.equal(classifyEffectiveCouncil({ ok: true, roles }).state, "empty");
  assert.equal(classifyEffectiveCouncil({ ok: false }).state, "unknown");
  roles.critic.seats = [{ agent: "codex-acp" }];
  assert.equal(classifyEffectiveCouncil({ ok: true, roles }, { roles: { critic: { availableCount: 0 }, investigator: { availableCount: 0 }, planner: { availableCount: 0 }, architect: { availableCount: 0 }, workhorse: { availableCount: 0 }, "code-reviewer": { availableCount: 0 } } }).state, "populated-unavailable");
});

for(const fault of [null,"invocation-publication","terminal-publication","council-replay",...["core","mcp"].flatMap(route=>["retire","replace","revoke"].map(event=>route+"-"+event))]) test("dispatch ownership, replay and durable holds: "+(fault??"healthy"), async t => {
  const root = temp("service");
  let sessions = 0;
  let sends = 0;
  let release;
  let gate = new Promise((resolve) => { release = resolve; });
  const native=/^(core|mcp)-/.test(fault??""),council=fault==="council-replay",kind=council?"codex-acp":"test-agent";
  let councilPreferences=null;
  if(council){execFileSync("git",["-C",root,"init","-q","-b","main"]);mkdirSync(path.join(root,".codex-council"));const roles=Object.fromEntries(["investigator","planner","architect","workhorse","critic","code-reviewer"].map(r=>[r,{quorum:1,width:1,seats:r==="critic"?[{agent:kind,model:"test-model","reasoning-effort":"high",rank:10}]:[]}]));writeFileSync(path.join(root,".codex-council/config.jsonc"),JSON.stringify({version:2,roles}));writeFileSync(path.join(root,".codex-council/critic.md"),"Fixture critic brief.");}
  if(native){execFileSync("git",["-C",root,"init","-q","-b","main"]);execFileSync("git",["-C",root,"-c","user.name=Fixture","-c","user.email=f@example.invalid","commit","--allow-empty","-qm","native read fixture"]);}
  let injected=false;
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory: options=>{
    const store=createChildTaskStore(options);
    return {...store,recordActivity:async args=>{if(fault==="invocation-publication"&&!injected&&args.stage==="adapter-invoked"){injected=true;throw new Error("injected invocation journal failure");}return store.recordActivity(args);},
      appendEvidence:async args=>{if(fault==="terminal-publication"&&!injected&&args.kind==="dispatch-operation"&&args.state==="settled"){injected=true;throw new Error("injected terminal journal failure");}return store.appendEvidence(args);}};
  } });
  t.after(async()=>{release();await host.shutdown();});
  const modelOptions = [{ id: "test-model", label: "Test", effortOptions: [{ id: "high", label: "High" }] }];
  const agentConfig = { kind, modelId: "test-model", effortId: "high",
    catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"), runtimeRevision: "d".repeat(64) };
  host.registerAgentAdapter({
    kind, label: "Test", admission: { admittedBy: "t", roleId: "t", evidence: "t" },
    readOnlyRole: { admittedBy: "t", roleId: "t", evidence: "t" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: root }),
    createSession: async () => { sessions += 1; return { sessionId: "s", connectionId: "c", jobId: "j", provider: kind, model: "test-model" }; },
    sendMessage: (request) => {
      sends += 1;
      return (async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        await request.onLocalWrite({ method: "session/prompt", completed: true, requestId: 1, observedAt: new Date().toISOString() });
        await gate;
        return { messages: [{ messageId: "reply", actor: "agent", text: "done" }], turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: "j2" };
      })();
    },
    cancel: async (request) => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const threadId = native?"01a00000-0000-7000-8000-000000000002":"parent-thread";
  if(council){
    const policy=(await loadProjectCouncilDefaults({projectRoot:root})).turnPolicy;
    councilPreferences={version:1,revision:policy.revision,rankWorkhorses:false,
      parallelAgents:Object.fromEntries(["investigator","planner","architect","workhorse","critic","code-reviewer"]
        .map(role=>[role,role==="critic"?1:0]))};
  }
  const selection = { conversationId: threadId, agentKinds: [kind], agentConfigs: [agentConfig],projectRoot:council||native?root:undefined,
    ...(councilPreferences?{councilPreferences}:{}) };
  assert.equal((await host.prepareGrant(selection)).ok, true);
  const prepared = await host.prepareGrant(selection);
  assert.equal((await host.grantCommit({ ...selection, threadId, turnId: "turn-1", intentId: prepared.json.intentId })).ok, true);
  const route=/^(core|mcp)-/.test(fault??'')?fault.split('-')[0]:null;
  let retired=false;const handlers=new Set();
  const connection={hostId:'local',connection:{},disposed:false,isLocalAppServerConnection:()=>true,
    captureRequestLifetime:()=>{const transport=connection.connection;return()=>{if(retired||connection.connection!==transport)throw Error('retired test source');};},
    registerInternalNotificationHandler:fn=>{handlers.add(fn);return()=>handlers.delete(fn);},readThread:async()=>({id:threadId,cwd:root}),getConversation:()=>null,getTurn:()=>null};
  const send = async(extra) => {
    const params={conversationId:threadId,sourceThreadId:threadId,sourceTurnId:'turn-1',sourceHostId:'local',sourceCallId:`call-${randomBytes(4).toString('hex')}`,agentKind:kind,
      ...(council?{councilRole:'critic',phaseId:'review',sourceRevision:'base'}:{}),message:'Ship the fix',label:'Fix',targetMode:'read-only',...extra};
    if(!route)return host.codexSend(params);
    const args={agent_kind:kind,message:params.message,target_mode:'read-only',purpose_label:params.label,completion:params.completion,intent_id:params.intentId};
    const envelope={namespace:'codex_app',tool:'acp_send_child_task',threadId,turnId:'turn-1',callId:params.sourceCallId,arguments:args};
    let frame;
    if(route==='core')frame=await coreIngress(connection,{id:params.sourceCallId,method:'item/tool/call',params:envelope},(origin,value)=>dispatchNative(host,origin,value));
    else{
      const item={type:'mcpToolCall',id:params.sourceCallId,server:'codex_app',tool:'acp_send_child_task',status:'inProgress',arguments:args};
      observeMcpSource(connection,{method:'turn/started',params:{threadId,turn:{id:'turn-1',status:'inProgress'}}});
      observeMcpSource(connection,{method:'item/started',params:{threadId,turnId:'turn-1',item}});
      connection.readThread=async()=>({id:threadId,cwd:root,turns:[{id:'turn-1',status:'inProgress',items:[item]}]});
      frame=await mcpIngress(()=>connection,{callerSource:'codex',hostId:'local',params:envelope},new AbortController().signal,(origin,value)=>dispatchNative(host,origin,value),coreIngress);
    }
    assert.ok(frame,'native ingress owns this read-only dispatch request');const body=JSON.parse(frame.contentItems[0].text);return {ok:frame.success===true,json:body,error:body.error,code:body.code,delivery:body.delivery};
  };
  const first = await send({ completion: "dispatch", intentId: "intent_service" });
  if(fault!=="invocation-publication") {
    assert.equal(first.ok,true,first.error);assert.equal(first.json.delivery,"local-write-complete");assert.equal(first.json.providerAcceptance,false);
    const replay=await send({completion:"dispatch",intentId:"intent_service"});assert.equal(replay.ok,true,replay.error);assert.equal(replay.json.childId,first.json.childId);
    const conflict=await send({completion:"dispatch",intentId:"intent_service",message:"Different work"});assert.equal(conflict.ok,false);assert.equal(conflict.code,"intent-conflict");
  } else {
    assert.equal(first.ok,false);assert.equal(first.delivery,"invoked-unconfirmed");
    const pending=await send({completion:"dispatch",intentId:"intent_service"});assert.equal(pending.ok,false);
  }
  assert.equal(sessions,1);assert.equal(sends,1);
  if(council){
    release();
    const store=createChildTaskStore({rootDir:root});
    for(let i=0;i<200;i++){const row=(await store.read({childId:first.json.childId})).child;if(row.lastActivity?.stage==="complete"&&row.progress?.status==="idle")break;await new Promise(r=>setTimeout(r,10));}
    gate=new Promise(resolve=>{release=resolve;});
    const follow={childId:first.json.childId,label:null,intentId:"intent_follow",completion:"dispatch",message:"Review revised bytes"};
    let second;for(let i=0;i<100;i++){second=await send(follow);if(second.ok)break;assert.match(second.error,/reserved for a transfer|complete operation|still running/);assert.equal(second.delivery,"not-dispatched");await new Promise(r=>setTimeout(r,20));}assert.equal(second.ok,true,second.error);
    const replay=await send(follow);assert.equal(replay.ok,true,replay.error);assert.equal(replay.json.promptMessageId,second.json.promptMessageId);
    const conflict=await send({...follow,message:"Changed review"});assert.equal(conflict.code,"intent-conflict");assert.equal(sessions,1);assert.equal(sends,2);
    const view=await host.codexGrant({conversationId:threadId,sourceThreadId:threadId,sourceTurnId:"turn-1",sourceHostId:"local",sourceCallId:"view"});assert.equal(view.ok,true,view.error);assert.equal(view.json.councilWorkflow.dispatch.state,'host-check-required');assert.equal(view.json.councilWorkflow.seats.critic[0].readinessObservation,'matching-observation');
  }
  if(route){
    assert.equal(sends,1,'ACK returned while adapter settlement is still gated');
    if(fault.endsWith('retire')){retired=true;const event={method:'turn/completed',params:{threadId,turn:{id:'turn-1'}}};for(const handler of handlers)handler(event);observeMcpSource(connection,event);}
    if(fault.endsWith('replace'))connection.connection={};
    if(fault.endsWith('revoke'))assert.equal(host.revokeGrant({conversationId:threadId,threadId,turnId:'turn-1'}).ok,true);
  }
  const owner = await host.commitOwnerDirectSend({ conversationId: threadId, agentKind: "test-agent", message: "panel",
    targetMode: "read-only", agentConfig, label: "panel", completion: "dispatch", intentId: "intent_owner" });
  assert.equal(owner.ok, false);
  release();
  await host.shutdown();
  const retained=await createChildTransferLedger({rootDir:root}).readSendIntent(threadId,"intent_service");
  assert.equal(sends,council?2:1);assert.equal(sessions,1);
  if(fault?.includes("publication")){assert.equal(injected,true);assert.equal(retained.held,true);}else assert.equal(retained.state,"settled");
});

test("service restart recovery of ordinary intent replays settled result or holds without second dispatch", async () => {
  const root = temp("service-restart");
  const taskId = "task-restart-service";
  const modelOptions = [{ id: "model-1", label: "Model 1", effortOptions: [{ id: "high", label: "High" }] }];
  const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
  const runtimeRevision = "a".repeat(64);

  let starts1 = 0;
  let calls1 = 0;
  let failCreateSession = false;
  const admission = { admittedBy: "fixture", roleId: "synthetic-readonly", evidence: "fixture only" };
  const adapter1 = {
    kind: "synthetic",
    label: "Synthetic",
    admission,
    readOnlyRole: admission,
    inventoryModelIds: ["model-1"],
    readinessCheck: async () => ({
      eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: root }),
    createSession: async () => {
      starts1++;
      if (failCreateSession) throw new Error("simulated failure after contact-possible");
      return { sessionId: "s1", connectionId: "c1", jobId: "j1", provider: "synthetic", model: "model-1" };
    },
    sendMessage: async () => {
      calls1++;
      return {
        messages: [{ messageId: "m1", actor: "agent", text: "done" }],
        turnComplete: true, sessionClosed: true, cleanupComplete: true,
      };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };

  const host1 = createAcpChildTaskHost({ rootDir: root, storeFactory: createChildTaskStore });
  host1.registerAgentAdapter(adapter1);

  // 1. Send settled intent on Host 1
  const settledParams = {
    conversationId: taskId,
    agentKind: "synthetic",
    targetMode: "read-only",
    message: "settled work",
    intentId: "intent-service-settled",
    agentConfig: {
      kind: "synthetic",
      modelId: "model-1",
      effortId: "high",
      catalogRevision,
      runtimeRevision,
    },
  };
  const token1 = await host1.commitOwnerDirectSend(settledParams);
  assert.equal(token1.ok, true, token1.error);
  const send1 = await host1.send({ ...settledParams, ownerDirectToken: token1.json.ownerDirectToken });
  assert.equal(send1.ok, true, send1.error);
  assert.equal(starts1, 1);
  assert.equal(calls1, 1);
  const originalChildId = send1.json.childId;
  assert.ok(originalChildId);

  // 2. Send interrupted intent on Host 1 (reaches contact-possible, then fails in createSession)
  failCreateSession = true;
  const heldParams = {
    conversationId: taskId,
    agentKind: "synthetic",
    targetMode: "read-only",
    message: "held work",
    intentId: "intent-service-held",
    agentConfig: {
      kind: "synthetic",
      modelId: "model-1",
      effortId: "high",
      catalogRevision,
      runtimeRevision,
    },
  };
  const token1Held = await host1.commitOwnerDirectSend(heldParams);
  assert.equal(token1Held.ok, true, token1Held.error);
  const send1Held = await host1.send({ ...heldParams, ownerDirectToken: token1Held.json.ownerDirectToken });
  assert.equal(send1Held.ok, false);
  assert.equal(starts1, 2);

  // Verify intent state in ledger before restart
  const ledgerBeforeRestart = createChildTransferLedger({ rootDir: root });
  const heldIntentBefore = await ledgerBeforeRestart.readSendIntent(taskId, "intent-service-held");
  assert.equal(heldIntentBefore.held, true);

  await host1.shutdown();

  // Host 2 starts with identical rootDir (simulating service restart)
  let starts2 = 0;
  let calls2 = 0;
  const adapter2 = {
    ...adapter1,
    createSession: async () => {
      starts2++;
      return { sessionId: "s2", connectionId: "c2", jobId: "j2", provider: "synthetic", model: "model-1" };
    },
    sendMessage: async () => {
      calls2++;
      return {
        messages: [{ messageId: "m2", actor: "agent", text: "done2" }],
        turnComplete: true, sessionClosed: true, cleanupComplete: true,
      };
    },
  };

  const host2 = createAcpChildTaskHost({ rootDir: root, storeFactory: createChildTaskStore });
  host2.registerAgentAdapter(adapter2);

  // Case A: Settled intent replayed on restarted host -> replay without second dispatch
  const token2Settled = await host2.commitOwnerDirectSend(settledParams);
  assert.equal(token2Settled.ok, true, token2Settled.error);
  const replayRes = await host2.send({ ...settledParams, ownerDirectToken: token2Settled.json.ownerDirectToken });
  assert.equal(replayRes.ok, true, replayRes.error);
  assert.equal(replayRes.json.childId, originalChildId);
  assert.equal(starts2, 0, "settled intent replay on restart must not create provider session");
  assert.equal(calls2, 0, "settled intent replay on restart must not invoke provider message");

  // Case B: Interrupted/held intent on restarted host -> held without second dispatch
  const token2Held = await host2.commitOwnerDirectSend(heldParams);
  assert.equal(token2Held.ok, true, token2Held.error);
  const heldRes = await host2.send({ ...heldParams, ownerDirectToken: token2Held.json.ownerDirectToken });
  assert.equal(heldRes.ok, false);
  assert.equal(heldRes.json?.code ?? heldRes.code, "intent-held");
  // A held intent after a possible contact is a reconciliation state, never a
  // definite non-delivery: the caller must not treat this same intent as safe
  // to send again.
  assert.notEqual(heldRes.delivery ?? heldRes.json?.delivery, "not-dispatched",
    "a held intent after contact never reports a definite non-delivery");
  assert.equal(heldRes.uncertain === true || heldRes.json?.uncertain === true, true);
  assert.equal(starts2, 0, "held intent on restart must not create provider session");
  assert.equal(calls2, 0, "held intent on restart must not invoke provider message");

  await host2.shutdown();
});
