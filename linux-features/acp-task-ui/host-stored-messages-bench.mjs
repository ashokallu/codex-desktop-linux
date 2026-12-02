#!/usr/bin/env node
// Provider-free benchmark for the ACP stored-message read path.
//
// The panel's "Loading exact stored messages…" is the host `read` route with
// `historyView: "timing"`. It resolves the first page of journal metadata,
// and the panel then walks the rest of the journal one page at a time. This
// benchmark measures that path end to end on a real store and a real host
// service, with a fixture adapter and no provider, network or credential.
//
// It reports:
//   * the first timing read, which is the latency the panel spinner shows,
//   * the full timing page walk the panel runs afterwards,
//   * the number of journal frames the walk actually read, so a page that is
//     read and then trimmed shows up as a re-read,
//   * the bounded "Read messages" view.
//
// Usage:
//   node linux-features/acp-task-ui/host-stored-messages-bench.mjs \
//     [--turns 74] [--message-bytes 400] [--reply-bytes 1200] [--json true]
//
// Scratch lives on disk under $XDG_CACHE_HOME/codex-desktop-dev/tmp because
// /tmp on the maintainer machine is a RAM-backed tmpfs.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

const options = { turns: 74, "message-bytes": 400, "reply-bytes": 1200, json: false };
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

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000;
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
async function timed(fn) {
  const started = now();
  const value = await fn();
  return { ms: Number((now() - started).toFixed(3)), value };
}

// One fixture adapter answers immediately, so every number here is host and
// store overhead only.
function fixtureAdapter() {
  return {
    kind: "bench-agent", label: "Bench",
    admission: { admittedBy: "bench", roleId: "bench-readonly", evidence: "bench fixture" },
    readOnlyRole: { admittedBy: "bench", roleId: "bench-readonly", evidence: "bench fixture" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: "b".repeat(64),
      modelOptions: [{ id: "bench-model", label: "Bench", effortOptions: [{ id: "high", label: "High" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `connection-${childId}`,
      jobId: `job-${childId}`, provider: "bench-agent", model: "bench-model" }),
    sendMessage: async () => ({ messages: [], turnComplete: true, sessionClosed: false, nextJobId: "job-next" }),
    cancel: async () => ({ cancelled: true, reconciled: true, jobId: null, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
}

// A child with a long journal: one prompt, one reply and the activity stages
// a real turn records.
async function seed(store, { childId, turns, messageBytes, replyBytes }) {
  for (let turn = 0; turn < turns; turn += 1) {
    const messageId = `prompt-${turn}`;
    await store.appendMessage({ childId, messageId, actor: "codex",
      text: `prompt ${turn} ${"p".repeat(messageBytes)}` });
    await store.recordActivity({ childId, messageId, stage: "adapter-invoked" });
    await store.recordActivity({ childId, messageId, stage: "local-write-complete",
      transportRequestId: turn, transportObservedAt: new Date().toISOString() });
    await store.appendMessage({ childId, messageId: `reply-${turn}`, actor: "agent",
      text: `reply ${turn} ${"r".repeat(replyBytes)}` });
    await store.recordActivity({ childId, messageId, stage: "response-observed" });
    await store.recordActivity({ childId, messageId, stage: "complete" });
  }
}

const report = { options, timing: {}, walk: {}, messages: {} };
const rootDir = await fs.mkdtemp(path.join(scratchRoot, "acp-stored-messages-"));
let host;
try {
  const parentTaskId = "bench-parent";
  const base = { parentTaskId, agentKind: "bench-agent", targetMode: "read-only",
    target: "/workspace", actor: "user", text: "bench" };
  // Count the journal frames the store actually read. readPage returns the
  // frames it read, so the page length is the number of frames read. The
  // counter is what shows a trimmed page being read again by the next one.
  let framesRead = 0;
  const rawStore = createChildTaskStore({ rootDir });
  const store = { ...rawStore, readHistory: async (args) => {
    const page = await rawStore.readHistory(args);
    framesRead += Array.isArray(page?.entries) ? page.entries.length : 0;
    return page;
  } };
  host = createAcpChildTaskHost({ rootDir, storeFactory: () => store });
  host.registerAgentAdapter(fixtureAdapter());
  const created = await store.create(base);
  const childId = created.childId;

  const seedStarted = now();
  await seed(store, { childId, turns: options.turns,
    messageBytes: options["message-bytes"], replyBytes: options["reply-bytes"] });
  report.seedMs = Number((now() - seedStarted).toFixed(3));

  // The panel's first read is the one its spinner waits for.
  framesRead = 0;
  const first = await timed(() => host.read({ conversationId: parentTaskId, childId, historyView: "timing" }));
  if (!first.value.ok) throw new Error(`timing read failed: ${first.value.error}`);
  report.timing.firstReadMs = first.ms;
  report.timing.firstReadEntries = first.value.json.history?.entries?.length ?? 0;
  report.timing.firstReadBytes = Buffer.byteLength(JSON.stringify(first.value.json));
  report.timing.firstReadFrames = framesRead;

  const warm = [];
  for (let index = 0; index < 5; index += 1) {
    warm.push((await timed(() => host.read({ conversationId: parentTaskId, childId, historyView: "timing" }))).ms);
  }
  report.timing.warmReadMs = warm;
  report.timing.warmReadMedianMs = median(warm);

  // The panel then walks the rest of the journal, one page per host read.
  framesRead = 0;
  const walkStarted = now();
  let cursor = first.value.json.history.nextBeforeSeq;
  let pages = 0;
  let entries = 0;
  const pageMs = [];
  while (Number.isSafeInteger(cursor) && cursor > 0) {
    const page = await timed(() => host.read({ conversationId: parentTaskId, childId,
      historyView: "timing", historyBeforeSeq: cursor, historyLimit: 128 }));
    if (!page.value.ok) throw new Error(`timing walk failed: ${page.value.error}`);
    pageMs.push(page.ms);
    pages += 1;
    entries += page.value.json.history?.entries?.length ?? 0;
    cursor = page.value.json.history.nextBeforeSeq;
  }
  report.walk.pages = pages;
  report.walk.entries = entries;
  report.walk.totalMs = Number((now() - walkStarted).toFixed(3));
  report.walk.pageMs = pageMs;
  report.walk.framesRead = framesRead;

  // The bounded "Read messages" view.
  const messages = await timed(() => host.read({ conversationId: parentTaskId, childId,
    historyView: "messages", historyLimit: 64 }));
  if (!messages.value.ok) throw new Error(`messages read failed: ${messages.value.error}`);
  report.messages.ms = messages.ms;
  report.messages.count = messages.value.json.history?.messages?.length ?? 0;
  report.messages.scannedFrames = messages.value.json.history?.scannedFrames ?? 0;
} finally {
  try { if (host) await host.shutdown(); }
  finally { await fs.rm(rootDir, { recursive: true, force: true }); }
}

if (options.json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  const lines = [];
  lines.push(`workload: ${options.turns} turns, ${options["message-bytes"]}B prompt, ${options["reply-bytes"]}B reply`);
  lines.push(`seed:                   ${report.seedMs} ms`);
  lines.push(`first timing read:      ${report.timing.firstReadMs} ms (${report.timing.firstReadEntries} entries, ${report.timing.firstReadBytes} B)`);
  lines.push(`warm timing read:       ${report.timing.warmReadMedianMs} ms median (${report.timing.warmReadMs.join(", ")})`);
  lines.push(`timing page walk:       ${report.walk.totalMs} ms over ${report.walk.pages} pages, ${report.walk.entries} entries`);
  lines.push(`  frames read:          ${report.walk.framesRead}`);
  lines.push(`  page times:           ${report.walk.pageMs.join(", ")}`);
  lines.push(`messages read:          ${report.messages.ms} ms (${report.messages.count} messages, ${report.messages.scannedFrames} frames scanned)`);
  process.stdout.write(`${lines.join("\n")}\n`);
}
