#!/usr/bin/env node
// Provider-free latency bench for the real ACP host routes.
//
// It drives the production entry points that Main uses during a council round:
//   * host.codexSend / host.send   -> the send route and its dispatch receipt
//   * host.codexList                -> the session status/list route
//   * host.codexRead (mode observe) -> the session observation route
//   * store.list                    -> the journal-backed child store list
//
// No provider, network, model or credential is involved. A fixture adapter
// answers immediately, so every number here is host overhead only.
//
// Usage:
//   node linux-features/acp-task-ui/host-session-latency-bench.mjs \
//     [--children 4] [--foreign 8] [--turns 2] [--iterations 3]
//     [--worktrees 0] [--json true]
//
// Scratch lives on disk under $XDG_CACHE_HOME/codex-desktop-dev/tmp because
// /tmp on the maintainer machine is a RAM-backed tmpfs.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createIsolatedWorktree } from "./host-isolated-worktree.mjs";

const options = { children: 4, foreign: 8, turns: 2, iterations: 3, worktrees: 0, json: false };
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index].replace(/^--/, "");
  const value = process.argv[index + 1];
  if (!(key in options)) continue;
  options[key] = key === "json" ? value !== "false" : Number(value);
}

const scratchRoot = path.join(
  process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
  "codex-desktop-dev",
  "tmp",
);
await fs.mkdir(scratchRoot, { recursive: true });

const modelOptions = [{ id: "bench-model", label: "Bench", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = {
  kind: "bench-agent", modelId: "bench-model", effortId: "high",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "b".repeat(64),
};

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000;
async function timed(fn) {
  const started = now();
  const value = await fn();
  return { ms: Number((now() - started).toFixed(3)), value };
}

function fixtureAdapter(state) {
  return {
    kind: "bench-agent", label: "Bench",
    admission: { admittedBy: "bench", roleId: "bench-readonly", evidence: "bench fixture" },
    readOnlyRole: { admittedBy: "bench", roleId: "bench-readonly", evidence: "bench fixture" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async ({ childId }) => {
      state.sessions += 1;
      return { sessionId: `session-${childId}`, connectionId: `connection-${childId}`,
        jobId: `job-${state.sessions}`, provider: "bench-agent", model: "bench-model" };
    },
    sendMessage: async (request) => ({
      messages: [{ messageId: `reply-${request.jobId}`, actor: "agent", text: `bench reply ${request.jobId}` }],
      turnComplete: true, sessionClosed: false, nextJobId: `job-next-${request.jobId}`,
    }),
    cancel: async () => ({ cancelled: true, reconciled: true, jobId: null, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
}

async function seed(rootDir, { parentTaskId, children, turns }) {
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  const state = { sessions: 0 };
  host.registerAgentAdapter(fixtureAdapter(state));
  const base = { conversationId: parentTaskId, agentKind: "bench-agent", targetMode: "read-only",
    agentConfig, acknowledgedDirectBranch: false };
  const ids = [];
  try {
  for (let index = 0; index < children; index += 1) {
    const message = `bench prompt ${index}`;
    const committed = await host.commitOwnerDirectSend({ ...base, message });
    if (!committed.ok) throw new Error(`seed grant failed: ${committed.error}`);
    const sent = await host.send({ ...base, message,
      ownerDirectToken: committed.json.ownerDirectToken });
    if (!sent.ok) throw new Error(`seed send failed: ${sent.error}`);
    ids.push(sent.json.childId);
    for (let turn = 1; turn < turns; turn += 1) {
      const message = `bench follow-up ${index}-${turn}`;
      const followGrant = await host.commitOwnerDirectSend({ ...base, childId: sent.json.childId, message });
      if (!followGrant.ok) throw new Error(`seed follow-up grant failed: ${followGrant.error}`);
      const follow = await host.send({ ...base, childId: sent.json.childId, message,
        ownerDirectToken: followGrant.json.ownerDirectToken });
      if (!follow.ok) throw new Error(`seed follow-up failed: ${follow.error}`);
    }
  }
  return { host, ids };
  } catch (error) {
    await host.shutdown();
    throw error;
  }
}

// Foreign children live in the same store root under a different parent task.
// The store scans the whole root, so they widen the list route's cost.
async function seedForeign(rootDir, { parentTaskId, children }) {
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  const state = { sessions: 0 };
  host.registerAgentAdapter(fixtureAdapter(state));
  const base = { conversationId: parentTaskId, agentKind: "bench-agent", targetMode: "read-only",
    agentConfig, acknowledgedDirectBranch: false };
  try {
  for (let index = 0; index < children; index += 1) {
    const message = `foreign prompt ${index}`;
    const committed = await host.commitOwnerDirectSend({ ...base, message });
    if (!committed.ok) throw new Error(`foreign grant failed: ${committed.error}`);
    const sent = await host.send({ ...base, message,
      ownerDirectToken: committed.json.ownerDirectToken });
    if (!sent.ok) throw new Error(`foreign seed failed: ${sent.error}`);
  }
  } finally { await host.shutdown(); }
}

const report = { options, store: {}, host: {}, contention: {} };

{
  const rootDir = await fs.mkdtemp(path.join(scratchRoot, "acp-bench-store-"));
  const parentTaskId = "bench-parent";
  try {
  await seedForeign(rootDir, { parentTaskId: "other-parent", children: options.foreign });
  const seeded = await seed(rootDir, { parentTaskId, children: options.children, turns: options.turns });
  await seeded.host.shutdown();
  const store = createChildTaskStore({ rootDir });

  const storeList = [];
  for (let index = 0; index < options.iterations; index += 1) {
    storeList.push((await timed(() => store.list({ parentTaskId }))).ms);
  }
  report.store.listMs = storeList;
  report.store.listMedianMs = [...storeList].sort((a, b) => a - b)[Math.floor(storeList.length / 2)];

  // A concurrent store write measures how long a status read holds the journal
  // lock against an unrelated writer.
  const childId = (await store.list({ parentTaskId })).children[0].childId;
  const listing = store.list({ parentTaskId });
  const writeStarted = now();
  const write = store.appendMessage({ childId,
    actor: "codex", text: "concurrent probe", messageId: `probe-${Date.now()}` });
  await write;
  await listing;
  report.contention.appendAfterListMs = Number((now() - writeStarted).toFixed(3));
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
}

{
  const rootDir = await fs.mkdtemp(path.join(scratchRoot, "acp-bench-host-"));
  const parentTaskId = "bench-parent";
  let host;
  try {
  const seeded = await seed(rootDir, { parentTaskId, children: options.children, turns: options.turns });
  host = seeded.host;
  const { ids } = seeded;
  const selection = { conversationId: parentTaskId, agentKinds: ["bench-agent"], agentConfigs: [agentConfig] };
  const prepared = await host.prepareGrant(selection);
  if (!prepared.ok) throw new Error(`grant preparation failed: ${prepared.error}`);
  const granted = await host.grantCommit({ ...selection, threadId: parentTaskId, turnId: "bench-turn",
    intentId: prepared.json.intentId });
  if (!granted.ok) throw new Error(`grant failed: ${granted.error}`);

  const listAll = [];
  const listOpen = [];
  const observe = [];
  for (let index = 0; index < options.iterations; index += 1) {
    const listParams = { conversationId: parentTaskId, sourceThreadId: parentTaskId,
      sourceTurnId: "bench-turn", sourceHostId: "local", sourceCallId: `list-${index}` };
    const all = await timed(() => host.codexList({ ...listParams, sessionState: "all", turnScope: "all" }));
    if (!all.value.ok) throw new Error(`codexList(all) failed: ${all.value.error}`);
    listAll.push(all.ms);
    const open = await timed(() => host.codexList({ ...listParams, sessionState: "open", turnScope: "all" }));
    if (!open.value.ok) throw new Error(`codexList(open) failed: ${open.value.error}`);
    listOpen.push(open.ms);
    const seen = await timed(() => host.codexRead({ conversationId: parentTaskId, sourceThreadId: parentTaskId,
      sourceTurnId: "bench-turn", sourceHostId: "local", sourceCallId: `observe-${index}`,
      childId: ids[0], mode: "observe" }));
    if (!seen.value.ok) throw new Error(`codexRead failed: ${seen.value.error}`);
    observe.push(seen.ms);
  }
  report.host.listAllMs = listAll;
  report.host.listOpenMs = listOpen;
  report.host.observeMs = observe;
  report.host.listAllMedianMs = [...listAll].sort((a, b) => a - b)[Math.floor(listAll.length / 2)];
  report.host.listOpenMedianMs = [...listOpen].sort((a, b) => a - b)[Math.floor(listOpen.length / 2)];
  report.host.observeMedianMs = [...observe].sort((a, b) => a - b)[Math.floor(observe.length / 2)];

  const sendTimes = [];
  const base = { conversationId: parentTaskId, agentKind: "bench-agent", targetMode: "read-only",
    agentConfig, acknowledgedDirectBranch: false };
  for (let index = 0; index < options.iterations; index += 1) {
    const message = `bench timed prompt ${index}`;
    const committed = await host.commitOwnerDirectSend({ ...base, message });
    if (!committed.ok) throw new Error(`timed grant failed: ${committed.error}`);
    const sent = await timed(() => host.send({ ...base, message,
      ownerDirectToken: committed.json.ownerDirectToken }));
    if (!sent.value.ok) throw new Error(`timed send failed: ${sent.value.error}`);
    sendTimes.push(sent.ms);
  }
  report.host.sendMs = sendTimes;
  report.host.sendMedianMs = [...sendTimes].sort((a, b) => a - b)[Math.floor(sendTimes.length / 2)];

  } finally {
    try { if (host) await host.shutdown(); }
    finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  }
}

if (options.worktrees > 0) {
  const rootDir = await fs.mkdtemp(path.join(scratchRoot, "acp-bench-worktrees-"));
  const source = path.join(rootDir, "source"), stateRoot = path.join(rootDir, "state");
  let host;
  try {
    await fs.mkdir(source);
    const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    await fs.writeFile(path.join(source, "tracked.txt"), "fixture\n");
    git("add", "tracked.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    const baseHead = git("rev-parse", "HEAD");
    const store = createChildTaskStore({ rootDir: stateRoot });
    for (let index = 0; index < options.worktrees; index += 1) {
      const child = await store.create({ parentTaskId: "bench-parent", agentKind: "bench-agent",
        targetMode: "isolated-worktree", target: "/workspace", actor: "user", text: "fixture" });
      const clone = await createIsolatedWorktree({ rootDir: path.join(source, "tmp"), childId: child.childId,
        sourcePath: source, baseHead, branch: `acp/child/${child.childId}` });
      await store.setWorktree({ childId: child.childId, ...clone, path: clone.worktreePath,
        lifecycleState: "active", cleanupEligible: false, proofKind: "owner-panel-selection" });
      await store.setStatus({ childId: child.childId, status: "succeeded" });
    }
    host = createAcpChildTaskHost({ rootDir: stateRoot, storeFactory: createChildTaskStore });
    host.registerAgentAdapter(fixtureAdapter({ sessions: 0 }));
    const selection = { conversationId: "bench-parent", agentKinds: ["bench-agent"], agentConfigs: [agentConfig] };
    const prepared = await host.prepareGrant(selection);
    if (!prepared.ok) throw new Error(`worktree grant preparation failed: ${prepared.error}`);
    const granted = await host.grantCommit({ ...selection, threadId: "bench-parent", turnId: "bench-turn",
      intentId: prepared.json.intentId });
    if (!granted.ok) throw new Error(`worktree grant failed: ${granted.error}`);
    const samples = [];
    for (let index = 0; index < options.iterations; index += 1) {
      const result = await timed(() => host.codexList({ conversationId: "bench-parent",
        sourceThreadId: "bench-parent", sourceTurnId: "bench-turn", sourceHostId: "local",
        sourceCallId: `worktree-list-${index}`, sessionState: "all", view: "full", limit: 1 }));
      if (!result.value.ok || result.value.json.children.length !== 1 ||
          result.value.json.totalMatching !== options.worktrees || result.value.json.children[0].path === null) {
        throw new Error("worktree page did not return the expected verified checkout");
      }
      samples.push(result.ms);
    }
    report.host.worktreePageMs = samples;
    report.host.worktreePageMedianMs = [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
  } finally {
    try { if (host) await host.shutdown(); }
    finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  }
}

if (options.json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  const lines = [];
  lines.push(`options: children=${options.children} foreign=${options.foreign} turns=${options.turns} iterations=${options.iterations}`);
  lines.push(`store.list median:      ${report.store.listMedianMs} ms   (${report.store.listMs.join(", ")})`);
  lines.push(`host.codexList all:      ${report.host.listAllMedianMs} ms   (${report.host.listAllMs.join(", ")})`);
  lines.push(`host.codexList open:     ${report.host.listOpenMedianMs} ms   (${report.host.listOpenMs.join(", ")})`);
  lines.push(`host.codexRead observe:  ${report.host.observeMedianMs} ms   (${report.host.observeMs.join(", ")})`);
  lines.push(`host.send median:        ${report.host.sendMedianMs} ms   (${report.host.sendMs.join(", ")})`);
  lines.push(`append-after-list:       ${report.contention.appendAfterListMs} ms`);
  if (report.host.worktreePageMs) lines.push(`one worktree page:       ${report.host.worktreePageMedianMs} ms   (${report.host.worktreePageMs.join(", ")})`);
  process.stdout.write(`${lines.join("\n")}\n`);
}
