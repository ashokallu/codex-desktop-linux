// The in-progress usage measurement of a running turn.
//
// The host reads the child's own session artifact while the turn is still
// running, so the card can show what the agent has generated so far instead
// of waiting for the turn to settle. The measurement is partial by
// construction, so it is stored beside the settled one and never replaces it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store.mjs";
import { createChildTaskStore as createJournalStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = {
  kind: "test-agent",
  modelId: "test-model",
  effortId: "high",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "c".repeat(64),
};

async function ownerSend(host, params) {
  const granted = await host.commitOwnerDirectSend(params);
  assert.equal(granted.ok, true, granted.error);
  const sent = await host.send({ ...params, ownerDirectToken: granted.json.ownerDirectToken });
  assert.equal(sent.ok, true, sent.error);
  return sent.json;
}

// One Claude Code session artifact with a single measured request.
async function writeClaudeArtifact(usageHome) {
  const logs = path.join(usageHome, ".claude", "projects", "fixture");
  await fs.mkdir(logs, { recursive: true });
  await fs.writeFile(path.join(logs, "session-1.jsonl"), [
    { type: "api-request", id: "request-1", timestamp: "2026-10-29T10:00:00.000Z" },
    { type: "assistant", requestRef: "request-1", timestamp: "2026-10-29T10:00:02.000Z",
      message: { id: "message-1", usage: { input_tokens: 2, output_tokens: 200,
        cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
}

// One Claude Code session artifact with token counts but no linked request
// start, so the artifact tier alone cannot carry a rate.
async function writeClaudeArtifactWithoutRequestStart(usageHome) {
  const logs = path.join(usageHome, ".claude", "projects", "fixture");
  await fs.mkdir(logs, { recursive: true });
  await fs.writeFile(path.join(logs, "session-1.jsonl"), [
    { type: "assistant", timestamp: "2026-10-29T10:00:02.000Z",
      message: { id: "message-1", usage: { input_tokens: 2, output_tokens: 200,
        cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
}

test("a trusted MiniMax store publishes its own rate and context through the live host", async t => {
  if (!existsSync("/usr/bin/sqlite3") || !existsSync("/usr/bin/bwrap")) {
    t.skip("SQLite sandbox is unavailable");
    return;
  }
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-mcode-live-"));
  const usageHome = path.join(rootDir, "owner-mcode");
  const dbDir = path.join(usageHome, "v2/sqlite");
  await fs.mkdir(dbDir, { recursive: true });
  const db = path.join(dbDir, "runtime-state.sqlite");
  const sql = statement => execFileSync("/usr/bin/sqlite3", [db, statement]);
  sql("CREATE TABLE local_runtime_token_usage (id INTEGER PRIMARY KEY, session_id TEXT, ts INTEGER, " +
    "input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_tokens INTEGER, " +
    "cache_write_tokens INTEGER, raw TEXT)");
  sql("CREATE TABLE local_runtime_message_rows (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, " +
    "created_at_ms INTEGER, data_json TEXT)");
  sql("INSERT INTO local_runtime_token_usage VALUES (1, 'fixture-session', 1768129881329, 100, 200, 0, 30, 0, NULL)");
  const data = JSON.stringify({ usage: { input_tokens: 100, output_tokens: 200, cache_read: 30,
    request_duration_ms: 2000 }, context_usage: { usedTokens: 300, contextWindowTokens: 512000 } });
  sql(`INSERT INTO local_runtime_message_rows VALUES (1, 'fixture-session', 'assistant', 1768129881329, '${data}')`);
  const host = createAcpChildTaskHost({ rootDir: path.join(rootDir, "state"),
    storeFactory: createJournalStore, liveUsageIntervalMs: 25 });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let childId, duringTurn;
  host.registerAgentAdapter({ kind: "test-agent", label: "Test", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId: "fixture-session", connectionId: "fixture-connection", jobId: "fixture-job",
        provider: "test-agent", model: "test-model",
        usageArtifact: { agentKind: "mcode", root: usageHome, sessionId: "fixture-session", store: "shared" } };
    },
    sendMessage: async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        duringTurn = (await host.read({ conversationId: "parent-task", childId })).json.child;
        if (duringTurn?.usageLive?.speed) break;
      }
      return { turnComplete: true, sessionClosed: false, nextJobId: "next-job",
        messages: [{ messageId: "fixture-reply", actor: "agent", text: "done" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  await ownerSend(host, { conversationId: "parent-task", agentKind: "test-agent", targetMode: "read-only",
    acknowledgedDirectBranch: false, agentConfig, message: "Inspect" });
  assert.equal(duringTurn?.usageLive?.speed?.method, "mcode-request-duration-v1");
  assert.equal(duringTurn.usageLive.speed.meanTokensPerSecond, 100);
  assert.equal(duringTurn.usageLive.tokens.agentReportedTokens, 300);
  assert.equal(duringTurn.usageLive.tokens.agentReportedWindowTokens, 512000);
});

test("a running Antigravity session publishes a last-request context estimate", async t => {
  if (!existsSync("/usr/bin/sqlite3") || !existsSync("/usr/bin/bwrap")) {
    t.skip("SQLite sandbox is unavailable");
    return;
  }
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-agy-context-"));
  const usageHome = path.join(rootDir, "usage-home"), dbDir = path.join(usageHome, "gemini/antigravity-acp/conversations");
  await fs.mkdir(dbDir, { recursive: true });
  const db = path.join(dbDir, "fixture.db"), sql = statement => execFileSync("/usr/bin/sqlite3", [db, statement]);
  const varint = value => { const out = []; do { let b = value % 128; value = Math.floor(value / 128); if (value) b += 128; out.push(b); } while (value); return Buffer.from(out); };
  const field = (n, value) => Buffer.concat([varint(n * 8), varint(value)]);
  const message = (n, value) => Buffer.concat([varint(n * 8 + 2), varint(value.length), value]);
  const started = field(1, 1768129881), ended = field(1, 1768129884);
  const usage = Buffer.concat([field(2, 100), field(3, 25), field(5, 900), field(9, 5)]);
  const metadata = Buffer.concat([message(1, started), message(7, ended), message(8, ended), message(9, usage)]);
  const step = message(5, metadata);
  sql("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB NOT NULL)");
  sql(`INSERT INTO steps VALUES (0, x'${step.toString("hex")}')`);
  const host = createAcpChildTaskHost({ rootDir: path.join(rootDir, "state"),
    storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let childId, duringTurn;
  host.registerAgentAdapter({ kind: "agy", label: "Antigravity CLI", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId: "fixture-session", connectionId: "fixture-connection", jobId: "fixture-job",
        provider: "agy", model: "test-model", usageArtifact: { agentKind: "agy", root: usageHome } };
    },
    sendMessage: async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        duringTurn = (await host.read({ conversationId: "parent-task", childId })).json.child;
        if (duringTurn?.contextWindow?.estimatedTokens) break;
      }
      return { turnComplete: true, sessionClosed: false, nextJobId: "next-job",
        messages: [{ messageId: "fixture-reply", actor: "agent", text: "done" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  await ownerSend(host, { conversationId: "parent-task", agentKind: "agy", targetMode: "read-only",
    acknowledgedDirectBranch: false, agentConfig: { ...agentConfig, kind: "agy" }, message: "Inspect" });
  assert.equal(duringTurn?.usageLive?.speed?.method, "agy-step-generation-window-v1");
  assert.equal(duringTurn.contextWindow.estimatedTokens, 1030);
  assert.equal(duringTurn.contextWindow.source, "host-estimate");
  assert.equal(duringTurn.contextWindow.occupancyKnown, false);
  assert.equal(duringTurn.contextWindow.ratio, null);
});

test('a restarted host does not present an old persisted sample as live', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-live-usage-restart-'));
  const store = createJournalStore({ rootDir });
  const created = await store.create({ parentTaskId: 'parent-task', agentKind: 'test-agent',
    targetMode: 'read-only', target: '/workspace', actor: 'user', text: 'fixture' });
  await store.setStatus({ childId: created.childId, status: 'running' });
  await store.setUsageLive({ childId: created.childId, usageLive: { tokens: { outputTokens: 99 },
    observedAt: '2026-11-08T00:00:00Z' } });
  await store.setStatus({ childId: created.childId, status: 'failed' });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createJournalStore });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  const read = await host.read({ conversationId: 'parent-task', childId: created.childId });
  const list = await host.list({ conversationId: 'parent-task' });
  assert.equal(read.json.child.usageLive, undefined);
  assert.equal(list.json.children[0].usageLive, null);
});

for (const [label, storeFactory] of [["the record store", createChildTaskStore],
  ["the journal store", createJournalStore]]) {
  test(`a running turn publishes the measurement its own artifact holds so far (${label})`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-live-usage-"));
    const usageHome = path.join(rootDir, "usage-home");
    await writeClaudeArtifact(usageHome);
    let liveStoreWrites = 0;
    const measuredStoreFactory = options => {
      const store = storeFactory(options);
      return { ...store, setUsageLive: (...args) => { liveStoreWrites++; return store.setUsageLive(...args); } };
    };
    const host = createAcpChildTaskHost({ rootDir, storeFactory: measuredStoreFactory, liveUsageIntervalMs: 25 });
    t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
    let childId = null;
    let duringTurn = null;
    let duringList = null;
    host.registerAgentAdapter({
      kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
      readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
        expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision: agentConfig.runtimeRevision, modelOptions,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: "/workspace" }),
      createSession: async options => {
        childId = options.childId;
        return { sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
          provider: "test-agent", model: "test-model",
          // The adapter publishes the child's own usage home, so the host can
          // read the same artifact while the turn is still running.
          usageArtifact: { agentKind: "claude", root: usageHome, sessionId: "session-1" } };
      },
      sendMessage: async ({ captureUsageArtifact }) => {
        // The turn is still running. The host must publish the measurement the
        // artifact already holds before the turn settles.
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 20));
          const read = await host.read({ conversationId: "parent-task", childId }).catch(() => null);
          duringTurn = read?.json?.child ?? null;
          if (duringTurn?.usageLive) {
            duringList = (await host.list({ conversationId: 'parent-task' })).json.children.find(child => child.childId === childId);
            break;
          }
        }
        return { turnComplete: true, sessionClosed: false, nextJobId: "job-2",
          messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }],
          usageArtifact: { agentKind: "claude", root: usageHome, sessionId: "session-1" },
          usageCaptured: await captureUsageArtifact({ agentKind: "claude", root: usageHome, sessionId: "session-1" }) };
      },
      cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
      shutdown: async () => ({ confirmedEmpty: true }),
    });
    const result = await ownerSend(host, { conversationId: "parent-task", agentKind: "test-agent",
      targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Inspect" });
    assert.ok(duringTurn?.usageLive, "the host published a measurement while the turn was running");
    assert.equal(liveStoreWrites, 0, "live samples do not add journal writes or lock contention");
    assert.equal(duringList?.usageLive?.tokens?.outputTokens, 200, "session listing includes the current sample");
    assert.equal(duringTurn.usageLive.tokens.outputTokens, 200);
    assert.equal(duringTurn.usageLive.tokens.cacheReadTokens, 100);
    assert.equal(duringTurn.usageLive.speed.meanTokensPerSecond, 100);
    assert.equal(duringTurn.usageLive.speed.requestCount, 1);
    // The live record carries the moment it was observed. The panel compares
    // it with the settled observation to decide which one is current, so a
    // record without it could never be shown.
    assert.ok(Number.isFinite(Date.parse(duringTurn.usageLive.observedAt)),
      "the live measurement carries the moment it was observed");
    assert.ok(Number.isFinite(Date.parse(duringTurn.usageLive.tokens.observedAt)),
      "the live tokens carry their observation moment");
    // The partial measurement is a separate record: it never replaces a
    // settled measurement, and there is none yet.
    assert.equal(duringTurn.usageTokens, undefined);
    const child = (await host.read({ conversationId: "parent-task", childId: result.childId })).json.child;
    assert.equal(child.usageLive, undefined, "the live measurement retires with the turn");
    assert.equal(child.usageTokens.outputTokens, 200);
    assert.equal(child.usageSpeed.meanTokensPerSecond, 100);
    assert.equal(child.usageSpeed.requestCount, 1);
  });
}

test('live usage re-resolves a moved named artifact without waiting for the cache to expire', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-live-usage-move-'));
  const usageHome = path.join(rootDir, 'usage-home');
  await writeClaudeArtifact(usageHome);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  t.after(async () => { release(); await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let childId;
  host.registerAgentAdapter({
    kind: 'test-agent', label: 'Test agent', readOnlyRole: { roleId: 'readonly' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId: 'session-1', connectionId: 'connection-1', jobId: 'job-1',
        provider: 'test-agent', model: 'test-model',
        usageArtifact: { agentKind: 'claude', root: usageHome, sessionId: 'session-1' } };
    },
    sendMessage: async () => { await held; return { turnComplete: true, sessionClosed: false,
      nextJobId: 'job-2', messages: [{ messageId: 'reply', actor: 'agent', text: 'done' }] }; },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const sent = ownerSend(host, { conversationId: 'parent-task', agentKind: 'test-agent',
    targetMode: 'read-only', acknowledgedDirectBranch: false, agentConfig, message: 'Inspect' });
  async function waitForTokens(expected) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 30));
      if (!childId) continue;
      const read = await host.read({ conversationId: 'parent-task', childId });
      if (read.json?.child?.usageLive?.tokens?.outputTokens === expected) return;
    }
    assert.fail(`live usage did not reach ${expected} output tokens`);
  }
  await waitForTokens(200);
  const oldFile = path.join(usageHome, '.claude', 'projects', 'fixture', 'session-1.jsonl');
  const newDir = path.join(usageHome, '.claude', 'projects', 'moved');
  await fs.mkdir(newDir);
  await fs.rename(oldFile, path.join(newDir, 'session-1.jsonl'));
  await fs.writeFile(path.join(newDir, 'session-1.jsonl'), `${JSON.stringify({ type: 'assistant',
    timestamp: '2026-10-29T10:00:02.000Z', message: { id: 'message-2', usage: { output_tokens: 300 } } })}\n`);
  await waitForTokens(300);
  release();
  await sent;
});

for (const artifactState of ["available", "missing", "absent"]) test(`a route publishes its measured live rate with the token artifact ${artifactState}`, async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-live-usage-route-rate-"));
  const usageHome = path.join(rootDir, "usage-home");
  if (artifactState === "available") await writeClaudeArtifactWithoutRequestStart(usageHome);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let childId = null;
  let duringTurn = null;
  let asked = 0;
  const measuredRate = () => ({ meanTokensPerSecond: 75, medianTokensPerSecond: 70, requestCount: 2,
    source: "broker-observed", method: "claude-request-ref-v1", observedAt: new Date().toISOString() });
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
        provider: "test-agent", model: "test-model",
        ...(artifactState === "absent" ? {} : { usageArtifact: { agentKind: "claude", root: usageHome, sessionId: "session-1" } }) };
    },
    // The route measures the provider request itself, so it can report the
    // rate it has observed so far while the turn is still running.
    liveUsage: ({ childId: requested }) => {
      asked += 1;
      return requested === childId ? measuredRate() : null;
    },
    sendMessage: async ({ captureUsageArtifact }) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const read = await host.read({ conversationId: "parent-task", childId }).catch(() => null);
        duringTurn = read?.json?.child ?? null;
        if (duringTurn?.usageLive) break;
      }
      const captured = artifactState === "available"
        ? await captureUsageArtifact({ agentKind: "claude", root: usageHome, sessionId: "session-1" }) : null;
      return { turnComplete: true, sessionClosed: false, nextJobId: "job-2",
        messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }],
        ...(artifactState === "available" ? { usageArtifact: { agentKind: "claude", root: usageHome, sessionId: "session-1" } } : {}),
        usageCaptured: { ...captured, speed: measuredRate() } };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const result = await ownerSend(host, { conversationId: "parent-task", agentKind: "test-agent",
    targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Inspect" });
  assert.ok(asked > 0, "the host asked the route for the rate it has measured");
  assert.ok(duringTurn?.usageLive, "the host published a measurement while the turn was running");
  // The artifact carries the token counts but no request duration, so the
  // rate can only come from the route that measured the request itself.
  if (artifactState === "available") assert.equal(duringTurn.usageLive.tokens.outputTokens, 200);
  else assert.equal(duringTurn.usageLive.tokens, undefined);
  assert.equal(duringTurn.usageLive.speed.meanTokensPerSecond, 75);
  assert.equal(duringTurn.usageLive.speed.medianTokensPerSecond, 70);
  assert.equal(duringTurn.usageLive.speed.requestCount, 2);
  assert.equal(duringTurn.usageLive.speed.source, "broker-observed");
  assert.equal(duringTurn.usageLive.speed.method, "claude-request-ref-v1");
  const child = (await host.read({ conversationId: "parent-task", childId: result.childId })).json.child;
  assert.equal(child.usageLive, undefined, "the live measurement retires with the turn");
  assert.equal(child.usageSpeed.meanTokensPerSecond, 75);
  assert.equal(child.usageSpeed.requestCount, 2);
});

test("a route that publishes a live companion shows the running request's prompt side", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-live-usage-companion-"));
  const usageHome = path.join(rootDir, "usage-home");
  await fs.mkdir(path.join(usageHome, "usage"), { recursive: true });
  // The route publishes the request that is still running beside its settled
  // artifact. The provider reports the prompt side first and the completion
  // count only when the request ends.
  await fs.writeFile(path.join(usageHome, "usage/live.json"), JSON.stringify({
    at: Date.now(),
    requests: [{ usage: { input_tokens: 25, cache_read_input_tokens: 1024, cache_creation_input_tokens: 64 },
      elapsedMs: 3496 }],
  }));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let childId = null;
  let duringTurn = null;
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
        provider: "test-agent", model: "test-model",
        // The route names its own usage home, so the host can read the
        // running request while the turn is still running.
        usageArtifact: { agentKind: "deepseek", root: usageHome } };
    },
    sendMessage: async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const read = await host.read({ conversationId: "parent-task", childId }).catch(() => null);
        duringTurn = read?.json?.child ?? null;
        if (duringTurn?.usageLive) break;
      }
      return { turnComplete: true, sessionClosed: false, nextJobId: "job-2",
        messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const result = await ownerSend(host, { conversationId: "parent-task", agentKind: "test-agent",
    targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Inspect" });
  assert.ok(duringTurn?.usageLive, "the host published a measurement while the turn was running");
  assert.equal(duringTurn.usageLive.tokens.inputTokens, 25, "the running request's prompt side is shown");
  assert.equal(duringTurn.usageLive.tokens.cacheReadTokens, 1024);
  assert.equal(duringTurn.usageLive.tokens.cacheWriteTokens, 64);
  assert.equal(duringTurn.usageLive.tokens.outputTokens, null,
    "the completion count stays with the settled record");
  assert.equal(duringTurn.usageLive.speed, undefined,
    "a request that has not ended has no measured rate");
  assert.equal(duringTurn.usageTokens, undefined,
    "the partial measurement never becomes the settled one");
  const child = (await host.read({ conversationId: "parent-task", childId: result.childId })).json.child;
  assert.equal(child.usageLive, undefined, "the live measurement retires with the turn");
  assert.equal(child.usageTokens, undefined,
    "the settled tier never reads the live companion");
});

test("a route that publishes its companion in a host home of its own is read from that home", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-live-usage-live-home-"));
  const usageHome = path.join(rootDir, "usage-home");
  const liveHome = path.join(rootDir, "live-home");
  await fs.mkdir(path.join(usageHome, "usage"), { recursive: true });
  await fs.mkdir(path.join(liveHome, "usage"), { recursive: true });
  // The harness owns the home that holds the settled artifact, so the running
  // request is published in a host home of its own and the locator names that
  // home. The companion in the harness's home is never read.
  await fs.writeFile(path.join(liveHome, "usage/live.json"), JSON.stringify({
    at: Date.now(),
    requests: [{ usage: { input_tokens: 25, cache_read_input_tokens: 1024, cache_creation_input_tokens: 64 },
      elapsedMs: 3496 }],
  }));
  await fs.writeFile(path.join(usageHome, "usage/live.json"), JSON.stringify({
    at: Date.now(),
    requests: [{ usage: { input_tokens: 999999 }, elapsedMs: 1 }],
  }));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let childId = null;
  let duringTurn = null;
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
        provider: "test-agent", model: "test-model",
        usageArtifact: { agentKind: "mcode", root: usageHome, liveRoot: liveHome } };
    },
    sendMessage: async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const read = await host.read({ conversationId: "parent-task", childId }).catch(() => null);
        duringTurn = read?.json?.child ?? null;
        if (duringTurn?.usageLive) break;
      }
      return { turnComplete: true, sessionClosed: false, nextJobId: "job-2",
        messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const result = await ownerSend(host, { conversationId: "parent-task", agentKind: "test-agent",
    targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Inspect" });
  assert.ok(duringTurn?.usageLive, "the host published a measurement while the turn was running");
  assert.equal(duringTurn.usageLive.tokens.inputTokens, 25,
    "the companion is read from the host's own home, not from the harness's home");
  assert.equal(duringTurn.usageLive.tokens.cacheReadTokens, 1024);
  assert.equal(duringTurn.usageLive.tokens.outputTokens, null,
    "the completion count stays with the settled record");
  const child = (await host.read({ conversationId: "parent-task", childId: result.childId })).json.child;
  assert.equal(child.usageLive, undefined, "the live measurement retires with the turn");
});

// One Pi session store in the owner's own home, as a host-authority session
// writes it: the session file is named with the child's own session id.
async function writePiOwnerArtifact(ownerHome, sessionId) {
  const session = path.join(ownerHome, ".pi/agent/sessions/--fixture-project--");
  await fs.mkdir(session, { recursive: true });
  await fs.writeFile(path.join(session, `2026-11-09T09-43-05-052Z_${sessionId}.jsonl`), [
    { id: "m1", parentId: null, timestamp: "2026-11-09T09:43:27.825Z", type: "message",
      message: { role: "assistant", durationMs: 10000,
        usage: { input: 100, output: 800, reasoning: 200, cacheRead: 50, cacheWrite: 0,
          totalTokens: 1150, cost: { total: 0.25, totalFromProvider: true } } } },
    { id: "m2", parentId: "m1", timestamp: "2026-11-09T09:43:40.000Z", type: "message",
      message: { role: "assistant", durationMs: 5000,
        usage: { input: 100, output: 400, reasoning: 100, cacheRead: 50, cacheWrite: 0,
          totalTokens: 650, cost: { total: 0.1, totalFromProvider: true } } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
}

test("a host-authority Pi session publishes its tokens and rate while the turn runs", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-live-usage-pi-host-"));
  const ownerHome = path.join(rootDir, "owner-home");
  const sessionId = "f0000002-0000-4000-8000-000000000000";
  await writePiOwnerArtifact(ownerHome, sessionId);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let childId = null;
  let duringTurn = null;
  host.registerAgentAdapter({
    kind: "pi", label: "Pi", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId, connectionId: "connection-1", jobId: "job-1",
        provider: "pi", model: "test-model",
        // A host-authority session has no private home: the locator names the
        // owner's home and this child's own session id inside it.
        usageArtifact: { agentKind: "pi", root: ownerHome, sessionId } };
    },
    sendMessage: async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const read = await host.read({ conversationId: "parent-task", childId }).catch(() => null);
        duringTurn = read?.json?.child ?? null;
        if (duringTurn?.usageLive) break;
      }
      return { turnComplete: true, sessionClosed: false, nextJobId: "job-2",
        messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  await ownerSend(host, { conversationId: "parent-task", agentKind: "pi",
    targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Inspect" });
  assert.ok(duringTurn?.usageLive, "the host published a measurement while the turn was running");
  assert.equal(duringTurn.usageLive.tokens.outputTokens, 1200);
  assert.equal(duringTurn.usageLive.tokens.reasoningTokens, 300);
  assert.equal(duringTurn.usageLive.tokens.cacheReadTokens, 100);
  // Pi records the request duration on the assistant message, so the rate
  // comes from the same artifact that carries the tokens.
  assert.equal(duringTurn.usageLive.speed.meanTokensPerSecond, 100);
  assert.equal(duringTurn.usageLive.speed.medianTokensPerSecond, 100);
  assert.equal(duringTurn.usageLive.speed.requestCount, 2);
  assert.equal(duringTurn.usageLive.speed.method, "pi-request-duration-v1");
});

// One Codex rollout in the owner's own home, as a host-authority session
// writes it: the rollout is named with the child's own session id and records
// the request boundary the agent reported.
async function writeCodexOwnerArtifact(ownerHome, sessionId) {
  const directory = path.join(ownerHome, ".codex/sessions/2026/11/09");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, `rollout-2026-11-09T15-14-07-${sessionId}.jsonl`), [
    { type: "event_msg", timestamp: "2026-11-09T15:14:07.000Z", payload: { type: "task_started" } },
    { type: "token_usage_record", timestamp: "2026-11-09T15:14:09.000Z",
      payload: { usage: { output_tokens: 200 },
        thread_token_usage: { input_tokens: 400, cached_input_tokens: 100,
          output_tokens: 600, reasoning_output_tokens: 60 } } },
    { type: "event_msg", timestamp: "2026-11-09T15:14:20.000Z", payload: { type: "task_started" } },
    { type: "token_usage_record", timestamp: "2026-11-09T15:14:22.000Z",
      payload: { usage: { output_tokens: 400 },
        thread_token_usage: { input_tokens: 800, cached_input_tokens: 200,
          output_tokens: 1000, reasoning_output_tokens: 120 } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
}

// One Qwen chat in the owner's own home, as a host-authority session writes
// it: the chat file is named with the child's own session id and carries the
// token counts, response duration and model window the CLI reported.
async function writeQwenOwnerArtifact(ownerHome, sessionId) {
  const directory = path.join(ownerHome, ".qwen/projects/-home-ubuntu-work-/chats");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, `${sessionId}.jsonl`), [
    { type: "system", subtype: "ui_telemetry", systemPayload: { uiEvent: {
      "event.name": "qwen-code.api_response", response_id: "response-1", status_code: 200,
      input_token_count: 400, output_token_count: 200, thoughts_token_count: 40,
      total_token_count: 600, duration_ms: 2000 } } },
    { type: "assistant", timestamp: "2026-11-09T15:14:09.000Z", contextWindowSize: 1000000,
      usageMetadata: { promptTokenCount: 400, cachedContentTokenCount: 100,
        candidatesTokenCount: 200, thoughtsTokenCount: 40, totalTokenCount: 600 } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
}

test("a host-authority Codex session publishes its tokens and rate while the turn runs", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-live-usage-codex-host-"));
  const ownerHome = path.join(rootDir, "owner-home");
  const sessionId = "f0000001-0000-4000-8000-000000000000";
  await writeCodexOwnerArtifact(ownerHome, sessionId);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let childId = null;
  let duringTurn = null;
  host.registerAgentAdapter({
    kind: "codex-acp", label: "Codex ACP", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId, connectionId: "connection-1", jobId: "job-1",
        provider: "chatgpt", model: "test-model",
        // A host-authority session has no private home: the locator names the
        // owner's home and this child's own session id inside it.
        usageArtifact: { agentKind: "codex", root: ownerHome, sessionId } };
    },
    sendMessage: async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const read = await host.read({ conversationId: "parent-task", childId }).catch(() => null);
        duringTurn = read?.json?.child ?? null;
        if (duringTurn?.usageLive) break;
      }
      return { turnComplete: true, sessionClosed: false, nextJobId: "job-2",
        messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  await ownerSend(host, { conversationId: "parent-task", agentKind: "codex-acp",
    targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Inspect" });
  assert.ok(duringTurn?.usageLive, "the host published a measurement while the turn was running");
  // Codex reports the prompt count inclusive of the cached portion, so the
  // uncached remainder is 800 - 200.
  assert.equal(duringTurn.usageLive.tokens.inputTokens, 600);
  assert.equal(duringTurn.usageLive.tokens.outputTokens, 1000);
  assert.equal(duringTurn.usageLive.tokens.reasoningTokens, 120);
  assert.equal(duringTurn.usageLive.tokens.cacheReadTokens, 200);
  // The rollout records the request boundary the agent reported, so the rate
  // comes from the same artifact that carries the tokens.
  assert.equal(duringTurn.usageLive.speed.meanTokensPerSecond, 150);
  assert.equal(duringTurn.usageLive.speed.medianTokensPerSecond, 150);
  assert.equal(duringTurn.usageLive.speed.requestCount, 2);
  assert.equal(duringTurn.usageLive.speed.method, "codex-request-window-v1");
});

test("a host-authority Qwen session publishes tokens, speed and context while the turn runs", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-live-usage-qwen-host-"));
  const ownerHome = path.join(rootDir, "owner-home");
  const sessionId = "f0000003-0000-4000-8000-000000000000";
  await writeQwenOwnerArtifact(ownerHome, sessionId);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let childId = null;
  let duringTurn = null;
  host.registerAgentAdapter({
    kind: "qwen-code", label: "Qwen Code", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId, connectionId: "connection-1", jobId: "job-1",
        provider: "qwen-official", model: "test-model",
        // A host-authority session has no private home: the locator names the
        // owner's home and this child's own session id inside it.
        usageArtifact: { agentKind: "qwen", root: ownerHome, sessionId } };
    },
    sendMessage: async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const read = await host.read({ conversationId: "parent-task", childId }).catch(() => null);
        duringTurn = read?.json?.child ?? null;
        if (duringTurn?.usageLive) break;
      }
      return { turnComplete: true, sessionClosed: false, nextJobId: "job-2",
        messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  await ownerSend(host, { conversationId: "parent-task", agentKind: "qwen-code",
    targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Inspect" });
  assert.ok(duringTurn?.usageLive, "the host published a measurement while the turn was running");
  assert.equal(duringTurn.usageLive.tokens.inputTokens, 300);
  assert.equal(duringTurn.usageLive.tokens.outputTokens, 200);
  assert.equal(duringTurn.usageLive.tokens.reasoningTokens, 40);
  assert.equal(duringTurn.usageLive.tokens.cacheReadTokens, 100);
  assert.equal(duringTurn.usageLive.speed.method, "qwen-request-duration-v1");
  assert.equal(duringTurn.usageLive.speed.meanTokensPerSecond, 100);
  assert.equal(duringTurn.contextWindow.reportedWindowTokens, 1000000);
  assert.equal(duringTurn.contextWindow.estimatedTokens, 600);
  assert.equal(duringTurn.contextWindow.occupancyKnown, false);
});

test("an agent that publishes no artifact home keeps the settled measurement only", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-live-usage-absent-"));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let duringTurn = null;
  let childId = null;
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
        provider: "test-agent", model: "test-model" };
    },
    sendMessage: async () => {
      await new Promise(resolve => setTimeout(resolve, 150));
      duringTurn = (await host.read({ conversationId: "parent-task", childId }).catch(() => null))?.json?.child ?? null;
      return { turnComplete: true, sessionClosed: false, nextJobId: "job-2",
        messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  await ownerSend(host, { conversationId: "parent-task", agentKind: "test-agent",
    targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Inspect" });
  assert.ok(duringTurn, "the child was readable while the turn ran");
  assert.equal(duringTurn.usageLive, undefined, "no in-progress tier without an artifact home");
});

test("a follow-up turn on the same session measures it again", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-live-usage-followup-"));
  const usageHome = path.join(rootDir, "usage-home");
  await writeClaudeArtifact(usageHome);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let childId = null;
  let turn = 0;
  let duringFollowUp = null;
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => {
      childId = options.childId;
      return { sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
        provider: "test-agent", model: "test-model",
        usageArtifact: { agentKind: "claude", root: usageHome, sessionId: "session-1" } };
    },
    sendMessage: async () => {
      turn += 1;
      const current = turn;
      if (current === 1) {
        return { turnComplete: true, sessionClosed: false, nextJobId: "job-2",
          messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }] };
      }
      // The follow-up runs on the same session, so it must publish the
      // measurement of that session again.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const read = await host.read({ conversationId: "parent-task", childId }).catch(() => null);
        duringFollowUp = read?.json?.child ?? null;
        if (duringFollowUp?.usageLive) break;
      }
      return { turnComplete: true, sessionClosed: false, nextJobId: "job-3",
        messages: [{ messageId: "reply-2", actor: "agent", text: "complete" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const request = { conversationId: "parent-task", agentKind: "test-agent",
    targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Inspect" };
  const first = await ownerSend(host, request);
  assert.equal(turn, 1, "the first turn settled");
  await ownerSend(host, { ...request, childId: first.childId, message: "Continue" });
  assert.ok(duringFollowUp?.usageLive, "the follow-up turn published a measurement of its own session");
  assert.equal(duringFollowUp.usageLive.tokens.outputTokens, 200);
  const child = (await host.read({ conversationId: "parent-task", childId: first.childId })).json.child;
  assert.equal(child.usageLive, undefined, "the live measurement retires with the follow-up too");
});
