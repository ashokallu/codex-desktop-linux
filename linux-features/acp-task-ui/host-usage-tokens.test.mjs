import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, promises as fsPromises } from "node:fs";
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink, open, rename, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

import {
  AGENT_USAGE_ARTIFACT_KINDS,
  CLAUDE_USAGE_METHOD,
  MCODE_USAGE_METHOD,
  MCODE_SPEED_METHOD,
  MCODE_REQUEST_DURATION_SPEED_METHOD,
  QWEN_REQUEST_DURATION_SPEED_METHOD,
  PI_SPEED_METHOD,
  VIBE_SPEED_METHOD,
  USAGE_TOKEN_NUMERIC_FIELDS,
  agentReportedUsageMeaning,
  cacheReadShare,
  createUsageCaptureLimiter,
  formatTokenCount,
  formatTokensPerSecond,
  hasArtifactUsage,
  mergeUsageSpeed,
  mergeUsageTokens,
  parseUsageUpdate,
  readAgentLiveUsageArtifact,
  readAgentUsageArtifact,
  resolveAgentUsageArtifact,
  runBoundedUsageCapture,
  summarizeRequestRates,
  summarizeUsageTokens,
  usageTokensFromObservation,
  validateUsageTokens,
} from "./host-usage-tokens.mjs";
import { contextWindow, createChildTaskStore } from "./child-task-store.mjs";

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "acp-usage-tokens-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeLines(dir, name, records) {
  const file = path.join(dir, name);
  await writeFile(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  return file;
}

test("parseUsageUpdate reads only the agent-reported pair", () => {
  assert.equal(parseUsageUpdate(null), null);
  assert.equal(parseUsageUpdate({ sessionUpdate: "agent_message_chunk", used: 5 }), null);
  const parsed = parseUsageUpdate({ sessionUpdate: "usage_update", used: 42, size: 200000 });
  assert.equal(parsed.agentReportedTokens, 42);
  assert.equal(parsed.agentReportedWindowTokens, 200000);
  // A malformed count is dropped, never coerced to zero.
  const partial = parseUsageUpdate({ sessionUpdate: "usage_update", used: -1, size: 1.5 });
  assert.equal(partial.agentReportedTokens, null);
  assert.equal(partial.agentReportedWindowTokens, null);
});

test("usageTokensFromObservation parses one observed ACP usage update", () => {
  const tokens = usageTokensFromObservation({
    update: { sessionUpdate: "usage_update", used: 30, size: 100 },
    at: "2026-10-29T10:00:02.000Z",
  });
  assert.equal(tokens.agentReportedTokens, 30);
  assert.equal(tokens.agentReportedWindowTokens, 100);
  assert.equal(tokens.source, "acp-usage-update");
  assert.equal(tokens.observedAt, "2026-10-29T10:00:02.000Z");
  // An adapter that timestamps the entry as observedAt is read the same way.
  const observed = usageTokensFromObservation({
    update: { sessionUpdate: "usage_update", used: 12, size: 64 },
    observedAt: "2026-10-29T10:00:03.000Z",
  });
  assert.equal(observed.observedAt, "2026-10-29T10:00:03.000Z");
  // An observation without a usable token count is not evidence.
  assert.equal(usageTokensFromObservation({ update: { sessionUpdate: "agent_message_chunk" } }), null);
  assert.equal(usageTokensFromObservation({ update: { sessionUpdate: "usage_update" } }), null);
  assert.equal(usageTokensFromObservation(undefined), null);
});

test("mergeUsageTokens keeps cumulative buckets and lets the wire pair move", () => {
  const first = {
    agentReportedTokens: 100,
    agentReportedWindowTokens: 1000,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 50,
    source: "agent-artifact",
    observedAt: "2026-10-29T10:00:00.000Z",
  };
  const second = {
    agentReportedTokens: 40,
    agentReportedWindowTokens: 1000,
    inputTokens: 4,
    outputTokens: 9,
    cacheReadTokens: 70,
    source: "acp-usage-update",
    observedAt: "2026-10-29T10:00:05.000Z",
  };
  const merged = mergeUsageTokens(first, second);
  // Cumulative artifact buckets never decrease.
  assert.equal(merged.inputTokens, 10);
  assert.equal(merged.outputTokens, 9);
  assert.equal(merged.cacheReadTokens, 70);
  // The agent-reported pair is last-observation-wins.
  assert.equal(merged.agentReportedTokens, 40);
  // The artifact tier is never dropped by a later wire-only observation.
  assert.equal(merged.source, "acp-usage-update+agent-artifact");
  assert.equal(merged.observedAt, "2026-10-29T10:00:05.000Z");
});

test("mergeUsageTokens preserves the newer timestamp between older artifact and newer wire observations", () => {
  const wire = {
    agentReportedTokens: 100,
    agentReportedWindowTokens: 1000,
    source: "acp-usage-update",
    observedAt: "2026-10-29T10:00:05.000Z",
  };
  const artifact = {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 50,
    source: "agent-artifact",
    observedAt: "2026-10-29T10:00:00.000Z",
  };
  // Wire (newer) merged with artifact (older)
  const merged1 = mergeUsageTokens(wire, artifact);
  assert.equal(merged1.observedAt, "2026-10-29T10:00:05.000Z");
  assert.equal(merged1.source, "acp-usage-update+agent-artifact");
  assert.equal(merged1.agentReportedTokens, 100);
  assert.equal(merged1.inputTokens, 10);

  // Artifact (older) merged with wire (newer)
  const merged2 = mergeUsageTokens(artifact, wire);
  assert.equal(merged2.observedAt, "2026-10-29T10:00:05.000Z");
  assert.equal(merged2.source, "acp-usage-update+agent-artifact");
  assert.equal(merged2.agentReportedTokens, 100);
  assert.equal(merged2.inputTokens, 10);

  // When artifact observation is newer than wire observation
  const newerArtifact = { ...artifact, observedAt: "2026-10-29T10:00:10.000Z" };
  const merged3 = mergeUsageTokens(wire, newerArtifact);
  assert.equal(merged3.observedAt, "2026-10-29T10:00:10.000Z");
  const merged4 = mergeUsageTokens(newerArtifact, wire);
  assert.equal(merged4.observedAt, "2026-10-29T10:00:10.000Z");
});


test("validateUsageTokens drops malformed buckets instead of repairing them", () => {
  assert.equal(validateUsageTokens(null), null);
  assert.equal(validateUsageTokens({ inputTokens: "12" }), null);
  const cleaned = validateUsageTokens({
    inputTokens: 12,
    outputTokens: -3,
    cacheReadTokens: 7,
    source: "agent-artifact",
    observedAt: "2026-10-29T10:00:00.000Z",
  });
  assert.equal(cleaned.inputTokens, 12);
  assert.equal(cleaned.outputTokens, null);
  assert.equal(cleaned.cacheReadTokens, 7);
  assert.equal(cleaned.source, "agent-artifact");
  const unknown = validateUsageTokens({ inputTokens: 1, source: "guessed" });
  assert.equal(unknown.source, null);
});

test("Claude artifact usage separates uncached input from the cache tiers", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "session.jsonl", [
    { timestamp: "2026-10-29T10:00:00.000Z", message: { role: "assistant", usage: {
      input_tokens: 2, cache_creation_input_tokens: 28784, cache_read_input_tokens: 23595,
      output_tokens: 193, output_tokens_details: { thinking_tokens: 40 } } } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "claude", artifactPath: file });
  assert.equal(usage.inputTokens, 2);
  assert.equal(usage.cacheWriteTokens, 28784);
  assert.equal(usage.cacheReadTokens, 23595);
  assert.equal(usage.outputTokens, 193);
  assert.equal(usage.reasoningTokens, 40);
  assert.equal(usage.source, "agent-artifact");
});

test("Claude counts each response once and times it from its own request", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "claude-blocks.jsonl", [
    { type: "api-request", id: "request-1", timestamp: "2026-10-29T10:00:00.000Z" },
    { type: "assistant", requestRef: "request-1", timestamp: "2026-10-29T10:00:01.000Z",
      message: { id: "message-1", usage: { input_tokens: 2, output_tokens: 200,
        cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } },
    { type: "assistant", timestamp: "2026-10-29T10:00:02.000Z",
      message: { id: "message-1", usage: { input_tokens: 1, output_tokens: 100,
        cache_read_input_tokens: 90, cache_creation_input_tokens: 10 } } },
    { type: "api-request", id: "request-2", timestamp: "2026-10-29T10:00:05.000Z" },
    { type: "assistant", requestRef: "request-2", timestamp: "2026-10-29T10:00:08.000Z",
      message: { id: "message-2", usage: { input_tokens: 3, output_tokens: 300,
        cache_read_input_tokens: 150, cache_creation_input_tokens: 30 } } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "claude", artifactPath: file });
  assert.equal(usage.inputTokens, 5);
  assert.equal(usage.outputTokens, 500);
  assert.equal(usage.cacheReadTokens, 250);
  assert.equal(usage.cacheWriteTokens, 50);
  assert.deepEqual(usage.requests, [
    { generatedTokens: 200, durationMs: 2000, promptTokens: 122 },
    { generatedTokens: 300, durationMs: 3000, promptTokens: 183 },
  ]);
});

test("Codex artifact usage subtracts the cached portion from an inclusive prompt count", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "rollout.jsonl", [
    { timestamp: "2026-10-28T23:10:07.594Z", type: "token_usage_record", payload: {
      usage: { input_tokens: 45753, cached_input_tokens: 0, cache_write_input_tokens: 0,
        output_tokens: 389, reasoning_output_tokens: 123, total_tokens: 46142 },
      thread_token_usage: { input_tokens: 47500, cached_input_tokens: 45568, cache_write_input_tokens: 0,
        output_tokens: 461, reasoning_output_tokens: 110, total_tokens: 47961 } } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "codex", artifactPath: file });
  assert.equal(usage.inputTokens, 47500 - 45568);
  assert.equal(usage.cacheReadTokens, 45568);
  assert.equal(usage.outputTokens, 461);
  assert.equal(usage.reasoningTokens, 110);
});

test("Codex does not invent an uncached count when cached input exceeds total input", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "rollout.jsonl", [{ timestamp: "2026-10-28T23:10:07.594Z",
    type: "token_usage_record", payload: { thread_token_usage: {
      input_tokens: 10, cached_input_tokens: 20, output_tokens: 3 } } }]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "codex", artifactPath: file });
  assert.equal(usage.inputTokens, null);
  assert.equal(usage.cacheReadTokens, 20);
});

test("the codex rollout is selected by the child's own thread id", async (t) => {
  const dir = await fixture(t);
  const home = path.join(dir, "run-root");
  const sessions = path.join(home, ".codex/sessions/2000/01/02");
  await mkdir(sessions, { recursive: true });
  // The codex ACP session id is the codex thread id, and the rollout file is
  // named after that thread.
  const thread = "00dc7289-3600-7000-8000-00000000000b";
  const own = path.join(sessions, `rollout-2000-01-02T12-00-00-${thread}.jsonl`);
  // A native subagent thread writes its own rollout under the same home.
  const foreign = path.join(sessions, "rollout-2000-01-02T12-00-45-11111111-2222-3333-4444-555555555555.jsonl");
  await writeFile(own, JSON.stringify({ timestamp: "2000-01-02T12:00:00.912Z", type: "token_usage_record", payload: {
    usage: { input_tokens: 1000, cached_input_tokens: 0, cache_write_input_tokens: 0,
      output_tokens: 120, reasoning_output_tokens: 30, total_tokens: 1150 },
    thread_token_usage: { input_tokens: 1200, cached_input_tokens: 900, cache_write_input_tokens: 0,
      output_tokens: 150, reasoning_output_tokens: 40, total_tokens: 1390 } } }) + "\n");
  await writeFile(foreign, JSON.stringify({ timestamp: "2000-01-02T12:00:45.000Z", type: "token_usage_record", payload: {
    usage: { input_tokens: 7, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 3,
      reasoning_output_tokens: 0, total_tokens: 10 },
    thread_token_usage: { input_tokens: 7, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 3,
      reasoning_output_tokens: 0, total_tokens: 10 } } }) + "\n");
  // The child's own rollout wins; the subagent thread's rollout is not a
  // candidate for it.
  const resolved = await resolveAgentUsageArtifact({ agentKind: "codex", root: home, sessionId: thread });
  assert.equal(resolved, await realpath(own));
  const usage = await readAgentUsageArtifact({ agentKind: "codex", artifactPath: resolved, root: home, sessionId: thread });
  assert.equal(usage.inputTokens, 1200 - 900);
  assert.equal(usage.cacheReadTokens, 900);
  assert.equal(usage.outputTokens, 150);
  assert.equal(usage.reasoningTokens, 40);
  // A thread that is not there is no artifact. The reader never falls back to
  // another session, and never to the owner's own Codex history.
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "codex", root: home,
    sessionId: "99999999-2222-3333-4444-555555555555" }), null);
});

test("Qwen artifact usage subtracts cached content from an inclusive prompt count", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "chat.jsonl", [
    { timestamp: "2026-10-29T10:00:00.000Z", type: "assistant", usageMetadata: {
      promptTokenCount: 132871, cachedContentTokenCount: 130706, candidatesTokenCount: 1504,
      thoughtsTokenCount: 789, totalTokenCount: 134375 } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "qwen", artifactPath: file });
  assert.equal(usage.inputTokens, 132871 - 130706);
  assert.equal(usage.cacheReadTokens, 130706);
  assert.equal(usage.outputTokens, 1504);
  assert.equal(usage.reasoningTokens, 789);
});

test("Qwen artifact timestamps do not fabricate request speeds", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "chat.jsonl", [
    { timestamp: "2026-10-29T10:00:00.000Z", type: "user" },
    { timestamp: "2026-10-29T10:00:00.001Z", type: "assistant", usageMetadata: {
      promptTokenCount: 200, cachedContentTokenCount: 100, candidatesTokenCount: 120 } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "qwen", artifactPath: file, offload: true });
  assert.equal(usage.outputTokens, 120);
  assert.equal(usage.speed, null);
});

test("Qwen session telemetry supplies request speed and the reported window", async (t) => {
  const dir = await fixture(t);
  const response = (id, input, output, reasoning, total, duration) => ({ type: "system", subtype: "ui_telemetry",
    systemPayload: { uiEvent: { "event.name": "qwen-code.api_response", response_id: id,
      status_code: 200, input_token_count: input, output_token_count: output,
      thoughts_token_count: reasoning, total_token_count: total, duration_ms: duration } } });
  const assistant = (total, window) => ({ type: "assistant", timestamp: "2026-11-11T15:00:00.000Z",
    contextWindowSize: window, usageMetadata: { promptTokenCount: total - 20, cachedContentTokenCount: 80,
      candidatesTokenCount: 20, thoughtsTokenCount: 5, totalTokenCount: total } });
  const records = [response("r1", 100, 20, 5, 120, 2000), assistant(120, 1000),
    response("r2", 150, 10, 5, 165, 5000), assistant(170, 2000),
    response("r2", 150, 10, 5, 165, 5000)];
  const file = await writeLines(dir, "qwen-telemetry.jsonl", records);
  for (const offload of [false, true]) {
    const usage = await readAgentUsageArtifact({ root: dir, agentKind: "qwen", artifactPath: file, offload });
    assert.equal(usage.agentReportedWindowTokens, 2000);
    assert.equal(usage.speed.method, QWEN_REQUEST_DURATION_SPEED_METHOD);
    assert.equal(usage.speed.requestCount, 2, "duplicate telemetry does not double count");
    assert.equal(usage.speed.meanTokensPerSecond, 6.5);
    assert.equal(usage.speed.meanNonReasoningTokensPerSecond, 4.75);
    assert.equal(usage.speed.lastRequestTokens, 165);
    const context = contextWindow({ agentKind: "qwen-code", usageTokens: usage,
      usageSpeed: { ...usage.speed, source: "agent-artifact", observedAt: usage.observedAt } });
    assert.equal(context.reportedWindowTokens, 2000);
    assert.equal(context.estimatedTokens, 165);
    assert.equal(context.occupancyKnown, false);
  }
  records.push(response("r3", null, 10, 5, 165, 5000));
  const partialFile = await writeLines(dir, "qwen-partial.jsonl", records);
  const partial = await readAgentUsageArtifact({ root: dir, agentKind: "qwen", artifactPath: partialFile, offload: true });
  assert.equal(partial.speed.requestCount, 2);
  assert.equal(partial.speed.lastRequestTokens, undefined, "an incomplete newer response retires the estimate");
  const unknownReasoning = await writeLines(dir, "qwen-no-reasoning.jsonl", [
    response("r4", 100, 20, 0, 120, 2000), assistant(120, 1000),
  ]);
  const noSplit = await readAgentUsageArtifact({ root: dir, agentKind: "qwen", artifactPath: unknownReasoning, offload: true });
  assert.equal(noSplit.speed.meanTokensPerSecond, 10);
  assert.equal(noSplit.speed.meanNonReasoningTokensPerSecond, undefined,
    "a zero that can also mean missing reasoning does not invent a split");
  const mixedFile = await writeLines(dir, "qwen-mixed-reasoning.jsonl", [
    response("r1", 100, 20, 5, 120, 2000), response("r4", 100, 20, 0, 120, 2000), assistant(120, 1000),
  ]);
  const mixed = await readAgentUsageArtifact({ root: dir, agentKind: "qwen", artifactPath: mixedFile, offload: true });
  assert.equal(mixed.speed.requestCount, 2);
  assert.equal(mixed.speed.meanNonReasoningTokensPerSecond, undefined,
    "an incomplete split cannot appear to describe every timed request");
});

test("Qwen ignores unusable or inconsistent response telemetry", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "qwen-invalid-telemetry.jsonl", [
    { type: "assistant", timestamp: "2026-11-11T15:00:00.000Z", contextWindowSize: 0,
      usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 50, candidatesTokenCount: 20 } },
    { type: "system", subtype: "ui_telemetry", systemPayload: { uiEvent: {
      "event.name": "qwen-code.api_response", status_code: 200, input_token_count: 100,
      output_token_count: 20, thoughts_token_count: 5, total_token_count: 180, duration_ms: 3000 } } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "qwen", artifactPath: file, offload: true });
  assert.equal(usage.speed, null);
  assert.equal(usage.agentReportedWindowTokens, undefined);
});

test("Grok artifact usage subtracts the cached prompt portion", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "unified.jsonl", [
    { timestamp: "2026-10-29T10:00:00.000Z", usage: {
      prompt_tokens: 134233, cached_prompt_tokens: 126208, completion_tokens: 1378 } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "grok", artifactPath: file });
  assert.equal(usage.inputTokens, 134233 - 126208);
  assert.equal(usage.cacheReadTokens, 126208);
  assert.equal(usage.outputTokens, 1378);
  // Grok reports no cache-write bucket, so the bucket stays absent.
  assert.equal(usage.cacheWriteTokens, null);
});

for (const agentKind of ["grok", "qwen"]) {
  test(`${agentKind} does not report a cache share for incomplete prompt records`, async (t) => {
    const root = await fixture(t);
    const records = agentKind === "grok"
      ? [{ usage: { prompt_tokens: 100, completion_tokens: 1 } }, { usage: { prompt_tokens: 100, cached_prompt_tokens: 90 } }]
      : [{ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 1 } },
        { usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 90 } }];
    const artifactPath = await writeLines(root, "partial.jsonl", records);
    const usage = await readAgentUsageArtifact({ agentKind, root, artifactPath });
    assert.equal(usage.inputTokens, null);
    assert.equal(usage.cacheReadTokens, null);
    assert.equal(cacheReadShare(usage), null);
    const merged = mergeUsageTokens({ inputTokens: 10, cacheReadTokens: 20, source: "agent-artifact" }, usage);
    assert.equal(merged.inputTokens, null, "a newer incomplete artifact withdraws the stale input bucket");
    assert.equal(cacheReadShare(merged), null);
  });
  test(`${agentKind} with an output-only usage record does not claim a complete cache share`, async (t) => {
    const root = await fixture(t);
    const records = agentKind === "grok"
      ? [{ usage: { prompt_tokens: 100, cached_prompt_tokens: 90 } }, { usage: { completion_tokens: 3 } }]
      : [{ usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 90 } },
        { usageMetadata: { candidatesTokenCount: 3 } }];
    const artifactPath = await writeLines(root, "partial.jsonl", records);
    const usage = await readAgentUsageArtifact({ agentKind, root, artifactPath });
    assert.equal(usage.inputTokens, null);
    assert.equal(cacheReadShare(usage), null);
  });
}

test("Pi and OpenCode never compute a cache share from different records", async (t) => {
  const root = await fixture(t);
  const pi = await writeLines(root, "pi.jsonl", [
    { message: { usage: { input: 10, cacheRead: 90 } } },
    { message: { usage: { input: 100 } } },
  ]);
  const piUsage = await readAgentUsageArtifact({ agentKind: "pi", root, artifactPath: pi });
  assert.equal(cacheReadShare(piUsage), null);
  const messages = path.join(root, "opencode-session");
  await mkdir(messages);
  await writeFile(path.join(messages, "one.json"), JSON.stringify({ tokens: { input: 10, cache: { read: 90 } } }));
  await writeFile(path.join(messages, "two.json"), JSON.stringify({ tokens: { input: 100 } }));
  const opencode = await readAgentUsageArtifact({ agentKind: "opencode", root, artifactPath: messages });
  assert.equal(cacheReadShare(opencode), null);
});

test("Pi artifact usage keeps input separate from the cache buckets", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "session.jsonl", [
    { timestamp: "2026-10-29T10:00:00.000Z", message: { role: "assistant", usage: {
      input: 852, output: 73, cacheRead: 11264, cacheWrite: 0, reasoning: 12, totalTokens: 12201 } } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "pi", artifactPath: file });
  assert.equal(usage.inputTokens, 852);
  assert.equal(usage.outputTokens, 73);
  assert.equal(usage.cacheReadTokens, 11264);
  assert.equal(usage.cacheWriteTokens, 0);
  assert.equal(usage.reasoningTokens, 12);
});

test("Pi speed uses the assistant's recorded duration", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "pi-session.jsonl", [
    { timestamp: "2026-10-29T10:00:00.000Z", message: { role: "user" } },
    { timestamp: "2026-10-29T10:00:00.001Z", message: { role: "assistant", durationMs: 2000,
      usage: { input: 10, cacheRead: 20, cacheWrite: 0, output: 100 } } },
    { timestamp: "2026-10-29T10:00:00.002Z", message: { role: "assistant",
      usage: { input: 10, cacheRead: 20, output: 100 } } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "pi", artifactPath: file, offload: true });
  // Pi reports its reasoning beside its output, so the non-reasoning count is
  // the output count, and the prompt total is the request's own size.
  assert.deepEqual(usage.speed, { meanTokensPerSecond: 50, medianTokensPerSecond: 50, requestCount: 1,
    meanNonReasoningTokensPerSecond: 50, medianNonReasoningTokensPerSecond: 50, nonReasoningRequestCount: 1,
    lastRequestTokens: 130 });
});

test("Pi artifact costs preserve estimates, provider provenance, and missing data", async (t) => {
  const root = await fixture(t);
  const row = cost => ({ timestamp: "2026-11-06T07:00:00.000Z", message: { role: "assistant",
    usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, ...(cost === undefined ? {} : { cost }) } } });
  const estimatedFile = await writeLines(root, "estimated.jsonl", [
    row({ total: 0.001, totalFromProvider: false }), row({ total: 0.002, totalFromProvider: false }),
  ]);
  const estimated = await readAgentUsageArtifact({ root, agentKind: "pi", artifactPath: estimatedFile, offload: true });
  assert.equal(estimated.cost.source, "estimated");
  assert.ok(Math.abs(estimated.cost.amount - 0.003) < 1e-10);
  const providerFile = await writeLines(root, "provider.jsonl", [row({ total: 0.004, totalFromProvider: true })]);
  const provider = await readAgentUsageArtifact({ root, agentKind: "pi", artifactPath: providerFile });
  assert.equal(provider.cost.source, "provider-reported");
  const partialFile = await writeLines(root, "partial-cost.jsonl", [row({ total: 0.001 }), row(undefined)]);
  assert.equal((await readAgentUsageArtifact({ root, agentKind: "pi", artifactPath: partialFile })).cost, undefined);
  const zeroFile = await writeLines(root, "unknown-zero.jsonl", [row({ total: 0, totalFromProvider: false })]);
  assert.equal((await readAgentUsageArtifact({ root, agentKind: "pi", artifactPath: zeroFile })).cost, undefined);
});

test("OpenCode artifact usage sums the session message directory", async (t) => {
  const dir = await fixture(t);
  const messages = path.join(dir, "ses_abc", "msg_1");
  await mkdir(messages, { recursive: true });
  await writeFile(path.join(messages, "msg_1.json"), JSON.stringify({
    id: "msg_1", role: "assistant", time: { created: 1768129881329, completed: 1768129884825 },
    tokens: { input: 147, output: 67, reasoning: 0, cache: { read: 107648, write: 0 } }, cost: 0 }));
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "opencode", artifactPath: messages });
  assert.equal(usage.inputTokens, 147);
  assert.equal(usage.outputTokens, 67);
  assert.equal(usage.cacheReadTokens, 107648);
  assert.equal(usage.cacheWriteTokens, 0);
  assert.equal(usage.observedAt, new Date(1768129884825).toISOString());
  assert.equal(usage.cost, undefined, "an unpriced zero is not a reported cost");
  await writeFile(path.join(messages, "msg_1.json"), JSON.stringify({
    id: "msg_1", role: "assistant", time: { created: 1768129881329, completed: 1768129884825 },
    tokens: { input: 147, output: 67, reasoning: 0, cache: { read: 107648, write: 0 } }, cost: 0.01 }));
  const priced = await readAgentUsageArtifact({ root: dir, agentKind: "opencode", artifactPath: messages });
  assert.equal(priced.cost.amount, 0.01);
  assert.equal(priced.cost.source, "estimated");
});

test("the OpenCode artifact resolves to the session that owns the messages", async (t) => {
  const home = await fixture(t);
  const sessionId = "ses_abc";
  const messages = path.join(home, "data/opencode/storage/message", sessionId);
  await mkdir(messages, { recursive: true });
  await writeFile(path.join(messages, "msg_1.json"), JSON.stringify({
    id: "msg_1", role: "assistant", time: { created: 1768129881329, completed: 1768129884825 },
    tokens: { input: 147, output: 67, reasoning: 0, cache: { read: 107648, write: 0 } }, cost: 0 }));
  await writeFile(path.join(messages, "msg_2.json"), JSON.stringify({
    id: "msg_2", role: "assistant", time: { created: 1768129886000, completed: 1768129889000 },
    tokens: { input: 3, output: 13, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }));
  // Another session of the same run root must never be counted.
  const other = path.join(home, "data/opencode/storage/message", "ses_other");
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, "msg_9.json"), JSON.stringify({
    id: "msg_9", role: "assistant", time: { created: 1768129881329, completed: 1768129884825 },
    tokens: { input: 999999, output: 999999, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }));

  const resolved = await resolveAgentUsageArtifact({ agentKind: "opencode", root: home, sessionId });
  assert.equal(resolved, await realpath(messages), "the artifact is the session directory, not a file inside it");
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "opencode", artifactPath: resolved });
  assert.equal(usage.inputTokens, 150, "every message of the session is counted");
  assert.equal(usage.outputTokens, 80);
  assert.equal(usage.cacheReadTokens, 107648);
  assert.equal(usage.observedAt, new Date(1768129889000).toISOString());
  // A session that is not there is no artifact, and the scan root that holds
  // every session of the run is never read as one.
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "opencode", root: home, sessionId: "ses_missing" }), null);
});

test("the OpenCode reader counts the messages nested below the session directory", async (t) => {
  const home = await fixture(t);
  const session = path.join(home, "storage/message/ses_abc");
  await mkdir(path.join(session, "msg_1"), { recursive: true });
  await writeFile(path.join(session, "msg_1", "msg_1.json"), JSON.stringify({
    id: "msg_1", role: "assistant", time: { created: 1768129881329, completed: 1768129884825 },
    tokens: { input: 147, output: 67, reasoning: 0, cache: { read: 107648, write: 0 } }, cost: 0 }));
  await mkdir(path.join(session, "msg_2"), { recursive: true });
  await writeFile(path.join(session, "msg_2", "msg_2.json"), JSON.stringify({
    id: "msg_2", role: "assistant", time: { created: 1768129886000, completed: 1768129889000 },
    tokens: { input: 3, output: 13, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }));
  const resolved = await resolveAgentUsageArtifact({ agentKind: "opencode", root: home, sessionId: "ses_abc" });
  assert.equal(resolved, await realpath(session));
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "opencode", artifactPath: resolved });
  assert.equal(usage.inputTokens, 150, "the whole session is counted, not one message");
  assert.equal(usage.outputTokens, 80);
  assert.equal(usage.cacheReadTokens, 107648);
});

test("an artifact whose stamp cannot be parsed reports no observed moment", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "session.jsonl", [
    { timestamp: "not-a-timestamp", message: { role: "assistant", usage: { input_tokens: 2, output_tokens: 193 } } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "claude", artifactPath: file });
  assert.equal(usage.inputTokens, 2);
  assert.equal(usage.outputTokens, 193);
  assert.equal(usage.observedAt, null, "an unparseable stamp is no observation");
});

test("the Grok artifact reads its own ts field as the observed moment", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "unified.jsonl", [
    { ts: 1768129884825, usage: { prompt_tokens: 100, completion_tokens: 20 } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "grok", artifactPath: file });
  assert.equal(usage.outputTokens, 20);
  assert.equal(usage.observedAt, new Date(1768129884825).toISOString(),
    "the observed moment comes from the same stamp the window is measured with");
});

test("a malformed artifact record is normalized so the store never refuses a finished child", async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({
    parentTaskId: "parent", agentKind: "claude", targetMode: "read-only",
    target: "/workspace", actor: "codex", text: "Investigate",
  });
  // The raw artifact record would be refused: its observed moment cannot be
  // parsed, and a refusal would flip a finished child into a reconciliation
  // case.
  await assert.rejects(() => store.setStatus({ childId, status: "succeeded",
    usageTokens: { inputTokens: 2, source: "agent-artifact", observedAt: "not-a-timestamp" } }));
  const tokens = validateUsageTokens({ inputTokens: 2, source: "agent-artifact", observedAt: "not-a-timestamp" });
  assert.ok(tokens, "the measured counts survive the normalization");
  assert.equal(tokens.observedAt, null, "the unparseable moment is dropped, not carried");
  await store.setStatus({ childId, status: "succeeded", usageTokens: tokens });
  const child = (await store.read({ childId })).child;
  assert.equal(child.usageTokens.inputTokens, 2);
  assert.equal(child.usageTokens.observedAt, null);
  assert.equal(child.status, "succeeded", "a finished child never needs reconciliation over a stamp");
});

test("an unreadable or unsupported artifact yields no evidence", async (t) => {
  const dir = await fixture(t);
  assert.equal(await readAgentUsageArtifact({ root: dir, agentKind: "claude", artifactPath: path.join(dir, "missing.jsonl") }), null);
  assert.equal(await readAgentUsageArtifact({ root: dir, agentKind: "cursor", artifactPath: dir }), null);
  assert.equal(await readAgentUsageArtifact({ agentKind: "claude" }), null);
  assert.deepEqual(AGENT_USAGE_ARTIFACT_KINDS,
    ["agy", "claude", "codex", "deepseek", "grok", "mcode", "mimo", "opencode", "pi", "qwen"]);
});

test("each agent records the request window it measured itself", async (t) => {
  const dir = await fixture(t);
  // Claude Code: without a matching recorded API request there is no
  // trustworthy start time for a response.
  const claude = await writeLines(dir, "claude.jsonl", [
    { timestamp: "2026-10-29T10:00:00.000Z", type: "user", message: { role: "user" } },
    { timestamp: "2026-10-29T10:00:02.000Z", type: "assistant", message: { role: "assistant",
      usage: { input_tokens: 10, output_tokens: 200 } } },
    { timestamp: "2026-10-29T10:00:04.000Z", type: "assistant", message: { role: "assistant",
      usage: { input_tokens: 10, output_tokens: 300 } } },
  ]);
  const claudeUsage = await readAgentUsageArtifact({ root: dir, agentKind: "claude", artifactPath: claude });
  assert.deepEqual(claudeUsage.requests, []);

  // Codex: use a turn start or completed tool output as the next observed
  // request boundary. The gap between responses can include tool time.
  const codex = await writeLines(dir, "rollout.jsonl", [
    { timestamp: "2026-10-29T10:00:00.000Z", type: "event_msg", payload: { type: "task_started" } },
    { timestamp: "2026-10-29T10:00:02.000Z", type: "token_usage_record", payload: {
      usage: { input_tokens: 100, output_tokens: 50 },
      thread_token_usage: { input_tokens: 100, output_tokens: 50 } } },
    { timestamp: "2026-10-29T10:00:12.000Z", type: "response_item", payload: { type: "custom_tool_call_output" } },
    { timestamp: "2026-10-29T10:00:14.000Z", type: "token_usage_record", payload: {
      usage: { input_tokens: 120, output_tokens: 150 },
      thread_token_usage: { input_tokens: 220, output_tokens: 200 } } },
    { timestamp: "2026-10-29T10:00:14.001Z", type: "token_usage_record", payload: {
      usage: { input_tokens: 1, output_tokens: 100 },
      thread_token_usage: { input_tokens: 221, output_tokens: 300 } } },
  ]);
  const codexUsage = await readAgentUsageArtifact({ root: dir, agentKind: "codex", artifactPath: codex });
  assert.deepEqual(codexUsage.requests, [{ generatedTokens: 50, durationMs: 2000, promptTokens: 100 },
    { generatedTokens: 150, durationMs: 2000, promptTokens: 120 }]);

  // OpenCode: the artifact stores the exact bounds of the request.
  const messages = path.join(dir, "ses_abc", "msg_1");
  await mkdir(messages, { recursive: true });
  await writeFile(path.join(messages, "msg_1.json"), JSON.stringify({
    id: "msg_1", role: "assistant", time: { created: 1768129881329, completed: 1768129884825 },
    tokens: { input: 147, output: 67, reasoning: 0, cache: { read: 107648, write: 0 } } }));
  const opencode = await readAgentUsageArtifact({ root: dir, agentKind: "opencode", artifactPath: messages });
  assert.deepEqual(opencode.requests, [{ generatedTokens: 67, durationMs: 3496,
    promptTokens: 107795, nonReasoningTokens: 67 }]);
});

test("the request rate counts every token the model generated in the window", async (t) => {
  const dir = await fixture(t);
  // A store that reports its reasoning beside its output: the rate counts both
  // sides, or it would describe the visible text alone.
  const messages = path.join(dir, "ses_abc", "msg_1");
  await mkdir(messages, { recursive: true });
  await writeFile(path.join(messages, "msg_1.json"), JSON.stringify({
    id: "msg_1", role: "assistant", time: { created: 1768129881329, completed: 1768129884825 },
    tokens: { input: 147, output: 67, reasoning: 33, cache: { read: 107648, write: 0 } } }));
  const opencode = await readAgentUsageArtifact({ root: dir, agentKind: "opencode", artifactPath: messages });
  assert.deepEqual(opencode.requests, [{ generatedTokens: 100, durationMs: 3496,
    promptTokens: 107795, nonReasoningTokens: 67 }]);
  assert.equal(opencode.outputTokens, 67, "the buckets still report each side on its own");
  assert.equal(opencode.reasoningTokens, 33);

  // Pi reports its reasoning beside its output in the same way.
  const pi = await writeLines(dir, "pi-reasoning.jsonl", [
    { timestamp: "2026-10-29T10:00:00.000Z", message: { role: "assistant", durationMs: 2000,
      usage: { input: 10, cacheRead: 20, output: 100, reasoning: 100 } } },
  ]);
  const piUsage = await readAgentUsageArtifact({ root: dir, agentKind: "pi", artifactPath: pi });
  assert.deepEqual(piUsage.requests, [{ generatedTokens: 200, durationMs: 2000,
    nonReasoningTokens: 100 }], "an unreported cache-write bucket cannot be assumed empty");

  // A provider that counts its reasoning inside its output count must not have
  // that reasoning added a second time.
  const claude = await writeLines(dir, "claude-thinking.jsonl", [
    { type: "api-request", id: "request-1", timestamp: "2026-10-29T10:00:00.000Z" },
    { type: "assistant", requestRef: "request-1", timestamp: "2026-10-29T10:00:02.000Z",
      message: { id: "message-1", usage: { input_tokens: 2, output_tokens: 200,
        output_tokens_details: { thinking_tokens: 150 } } } },
  ]);
  const claudeUsage = await readAgentUsageArtifact({ root: dir, agentKind: "claude", artifactPath: claude });
  // Anthropic counts its thinking inside `output_tokens`, so the
  // non-reasoning count is the output minus the thinking.
  assert.deepEqual(claudeUsage.requests, [{ generatedTokens: 200, durationMs: 2000,
    nonReasoningTokens: 50 }]);
  assert.equal(claudeUsage.reasoningTokens, 150, "the reasoning stays its own reported bucket");
});

test("the request-rate summary reports the mean, the median and the sample size", () => {
  const summary = summarizeRequestRates([
    { generatedTokens: 100, durationMs: 1000 },
    { generatedTokens: 300, durationMs: 1000 },
    { generatedTokens: 200, durationMs: 1000 },
  ]);
  assert.equal(summary.requestCount, 3);
  assert.equal(summary.meanTokensPerSecond, 200);
  assert.equal(summary.medianTokensPerSecond, 200);
  // A request that produced no output has no generation rate, and a window of
  // zero length cannot be divided. Neither is counted as a zero rate.
  const filtered = summarizeRequestRates([
    { generatedTokens: 0, durationMs: 1000 },
    { generatedTokens: 100, durationMs: 0 },
    { generatedTokens: 100, durationMs: 1000 },
  ]);
  assert.equal(filtered.requestCount, 1);
  assert.equal(filtered.meanTokensPerSecond, 100);
  assert.equal(summarizeRequestRates([]), null);
  assert.equal(summarizeRequestRates(null), null);
  assert.equal(summarizeRequestRates([{ generatedTokens: 10, durationMs: 1000 }, { generatedTokens: 10, durationMs: 2000 }])
    .medianTokensPerSecond, 7.5);
  const stale = summarizeRequestRates([{ generatedTokens: 10, durationMs: 1000, promptTokens: 20 },
    { generatedTokens: 20, durationMs: 1000, promptTokens: null }]);
  assert.equal(stale.lastRequestTokens, undefined, 'an incomplete later request retires the prior estimate');
});

test("a rate is rendered with the precision it carries", () => {
  assert.equal(formatTokensPerSecond(4.25), "4.25 tok/s");
  assert.equal(formatTokensPerSecond(83.24), "83.2 tok/s");
  assert.equal(formatTokensPerSecond(423), "423 tok/s");
  assert.equal(formatTokensPerSecond(0), null);
  assert.equal(formatTokensPerSecond(null), null);
});

test("the artifact resolver finds the child's own session inside its sandbox home", async (t) => {
  const dir = await fixture(t);
  const home = path.join(dir, "run-root");
  const session = path.join(home, ".pi/agent/sessions/wd_workspace");
  await mkdir(session, { recursive: true });
  await writeFile(path.join(session, "2026-10-29T10-00-00_child-1.jsonl"), "{}\n");
  await writeFile(path.join(session, "2026-10-29T10-00-00_child-2.jsonl"), "{}\n");
  // The session id matches the file name exactly.
  const expected = await realpath(path.join(session, "2026-10-29T10-00-00_child-2.jsonl"));
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "pi", root: home, sessionId: "child-2" }), expected);
  // Without a session id the newest file inside the child's own home wins.
  const newest = await resolveAgentUsageArtifact({ agentKind: "pi", root: home });
  assert.ok(newest.startsWith(await realpath(session) + path.sep));
  // An unknown agent, a relative root, or a home without a session yields
  // no artifact rather than a guess.
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "cursor", root: home }), null);
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "pi", root: "relative/path" }), null);
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "pi", root: path.join(dir, "empty") }), null);
  assert.equal(await resolveAgentUsageArtifact({}), null);
});

test("an oversized named session never falls back to another artifact", async (t) => {
  const root = await fixture(t);
  const directory = path.join(root, ".pi/agent/sessions/workspace");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "other-session.jsonl"), "{}\n");
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "pi", root, sessionId: "x".repeat(257) }), null);
});

test("the child-task store persists and merges normalized token usage", async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({
    parentTaskId: "parent", agentKind: "opencode", targetMode: "read-only",
    target: "/workspace", actor: "codex", text: "Investigate",
  });
  await store.setStatus({ childId, status: "running", usageTokens: {
    agentReportedTokens: 100, agentReportedWindowTokens: 1000,
    source: "acp-usage-update", observedAt: "2026-10-29T10:00:00.000Z" } });
  await store.setStatus({ childId, status: "succeeded", usageTokens: {
    agentReportedTokens: 120, inputTokens: 40, outputTokens: 12,
    source: "agent-artifact", observedAt: "2026-10-29T10:00:05.000Z" } });
  const child = (await store.read({ childId })).child;
  assert.equal(child.usageTokens.agentReportedTokens, 120);
  assert.equal(child.usageTokens.agentReportedWindowTokens, 1000);
  assert.equal(child.usageTokens.inputTokens, 40);
  assert.equal(child.usageTokens.outputTokens, 12);
  assert.equal(child.usageTokens.source, "acp-usage-update+agent-artifact");
  // A later observation cannot lower a cumulative bucket.
  await store.setStatus({ childId, status: "succeeded", usageTokens: { inputTokens: 5 } });
  const merged = (await store.read({ childId })).child.usageTokens;
  assert.equal(merged.inputTokens, 40);
  assert.equal(merged.agentReportedTokens, 120);
});

test("the child-task store rejects a malformed token record", async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({
    parentTaskId: "parent", agentKind: "opencode", targetMode: "read-only",
    target: "/workspace", actor: "codex", text: "Investigate",
  });
  await assert.rejects(() => store.setStatus({ childId, status: "running", usageTokens: { inputTokens: -1 } }));
  await assert.rejects(() => store.setStatus({ childId, status: "running", usageTokens: { source: "guessed", inputTokens: 1 } }));
  await assert.rejects(() => store.setStatus({ childId, status: "running", usageTokens: { inputTokens: 1.5 } }));
});

test("the artifact tier and the wire tier compose into one record", async (t) => {
  const rootDir = await fixture(t);
  // The child's own sandbox home, with its Pi session inside it.
  const home = path.join(rootDir, "run-root");
  const session = path.join(home, ".pi/agent/sessions/wd_workspace");
  await mkdir(session, { recursive: true });
  await writeLines(session, "2026-10-29T10-00-00_child-1.jsonl", [
    { timestamp: "2026-10-29T10:00:00.000Z", type: "user", message: { role: "user" } },
    { timestamp: "2026-10-29T10:00:02.000Z", type: "assistant", message: { role: "assistant", durationMs: 2000,
      usage: { input: 434774, output: 110468, cacheRead: 13872640, cacheWrite: 20480, reasoning: 0 } } },
  ]);
  const artifactPath = await resolveAgentUsageArtifact({ agentKind: "pi", root: home, sessionId: "child-1" });
  const artifact = await readAgentUsageArtifact({ root: rootDir, agentKind: "pi", artifactPath });
  // The artifact tier carries the measured buckets and the request windows.
  assert.equal(artifact.inputTokens, 434774);
  assert.equal(artifact.cacheReadTokens, 13872640);
  assert.equal(artifact.cacheWriteTokens, 20480);
  assert.deepEqual(artifact.requests, [{ generatedTokens: 110468, durationMs: 2000,
    promptTokens: 14327894, nonReasoningTokens: 110468 }]);

  // The wire tier carries the agent-reported pair.
  const wire = usageTokensFromObservation({
    update: { sessionUpdate: "usage_update", used: 14417882, size: 1048576 },
    at: "2026-10-29T10:00:02.000Z" });
  const merged = mergeUsageTokens(wire, artifact);
  assert.equal(merged.agentReportedTokens, 14417882);
  assert.equal(merged.agentReportedWindowTokens, 1048576);
  assert.equal(merged.inputTokens, 434774);
  assert.equal(merged.cacheReadTokens, 13872640);
  assert.equal(merged.source, "acp-usage-update+agent-artifact");
  // The cache-read share of the prompt follows from the merged buckets.
  assert.equal(cacheReadShare(merged).toFixed(1), "96.8");

  // The rate summary and the composed record reach the store together.
  const rate = summarizeRequestRates(artifact.requests);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({
    parentTaskId: "parent", agentKind: "pi", targetMode: "read-only",
    target: "/workspace", actor: "codex", text: "Measure",
  });
  await store.setStatus({ childId, status: "succeeded", usageTokens: merged,
    usageSpeed: { ...rate, source: "agent-artifact", method: PI_SPEED_METHOD, observedAt: artifact.observedAt } });
  const child = (await store.read({ childId })).child;
  assert.equal(child.usageTokens.inputTokens, 434774);
  assert.equal(child.usageSpeed.meanTokensPerSecond, 55234);
  assert.equal(child.usageSpeed.medianTokensPerSecond, 55234);
  assert.equal(child.usageSpeed.requestCount, 1);
  // A malformed rate is refused rather than repaired.
  await assert.rejects(() => store.setStatus({ childId, status: "succeeded",
    usageSpeed: { meanTokensPerSecond: -1 } }));
  await assert.rejects(() => store.setStatus({ childId, status: "succeeded",
    usageSpeed: { requestCount: 1.5 } }));
});

test("summary rendering omits buckets that were never reported", () => {
  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(999), "999");
  assert.equal(formatTokenCount(128173), "128k");
  assert.equal(formatTokenCount(7560448), "7.6M");
  // The unit is chosen after rounding, so a value never reads 1000k/1000M.
  assert.equal(formatTokenCount(999500), "1.0M");
  assert.equal(formatTokenCount(999999999), "1.0B");
  assert.equal(formatTokenCount(999499), "999k");
  assert.equal(formatTokenCount(9499999), "9.5M");
  assert.equal(formatTokenCount(9950000), "10M");
  assert.equal(formatTokenCount(null), null);
  const rows = summarizeUsageTokens({
    agentReportedTokens: 100, inputTokens: 10, outputTokens: 5, cacheReadTokens: 50,
  });
  const labels = rows.map((row) => row.label);
  assert.ok(labels.includes("Uncached input"));
  assert.ok(labels.includes("Cache read"));
  assert.ok(!labels.includes("Cache write"));
  assert.equal(hasArtifactUsage({ agentReportedTokens: 100 }), false);
  assert.equal(hasArtifactUsage({ inputTokens: 0 }), true);
  assert.equal(USAGE_TOKEN_NUMERIC_FIELDS.length, 7);
});

test("cache read share divides the cached prompt by the whole prompt", () => {
  // The Pi session breakdown the owner supplied: 13,872,640 cached over
  // 13,872,640 cached + 434,774 uncached input is 97.0%.
  assert.equal(cacheReadShare({ cacheReadTokens: 13_872_640, inputTokens: 434_774 }).toFixed(1), "97.0");
  assert.equal(cacheReadShare({ cacheReadTokens: 130_706, inputTokens: 2_165 }).toFixed(1), "98.4");
  const claude = { inputTokens: 64, cacheReadTokens: 3_596_037, cacheWriteTokens: 217_816 };
  assert.equal(cacheReadShare(claude).toFixed(1), "94.3");
  assert.equal(summarizeUsageTokens(claude).find(row => row.label === "Input").value, "3.8M");
  // The share needs both sides of the ratio. A missing bucket leaves it
  // absent instead of claiming 0% or 100%.
  assert.equal(cacheReadShare({ cacheReadTokens: 100 }), null);
  assert.equal(cacheReadShare({ inputTokens: 100 }), null);
  assert.equal(cacheReadShare({ cacheReadTokens: 0, inputTokens: 0 }), null);
  assert.equal(cacheReadShare(null), null);
  assert.equal(cacheReadShare({ cacheReadTokens: -1, inputTokens: 10 }), null);
  // A prompt that was entirely cached is 100%, and one with no cache is 0%.
  assert.equal(cacheReadShare({ cacheReadTokens: 100, inputTokens: 0 }).toFixed(1), "100.0");
  assert.equal(cacheReadShare({ cacheReadTokens: 0, inputTokens: 100 }).toFixed(1), "0.0");
});

test("summary rendering reports the cache read share only when it is defined", () => {
  const withShare = summarizeUsageTokens({ inputTokens: 434_774, cacheReadTokens: 13_872_640 });
  const shareRow = withShare.find((row) => row.label === "Cache read %");
  assert.equal(shareRow.value, "97.0%");
  // The share row sits with the cache read it qualifies.
  assert.deepEqual(withShare.map((row) => row.label),
    ["Uncached input", "Cache read", "Cache read %"]);
  const withoutShare = summarizeUsageTokens({ cacheReadTokens: 13_872_640 });
  assert.ok(!withoutShare.some((row) => row.label === "Cache read %"));
});

test("Grok's live unified-log record is read from ctx with its measured window", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "unified.jsonl", [
    { ts: "2026-10-27T15:50:20.209Z", src: "shell", ver: "1.0.71",
      msg: "shell.turn.inference_done", ctx: { loop_index: 1, model_elapsed_ms: 11248,
        prompt_tokens: 28608, cached_prompt_tokens: 1792, completion_tokens: 931, reasoning_tokens: 684 } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "grok", artifactPath: file });
  assert.ok(usage, "the live ctx record is evidence");
  assert.equal(usage.inputTokens, 28608 - 1792);
  assert.equal(usage.cacheReadTokens, 1792);
  assert.equal(usage.outputTokens, 931);
  assert.equal(usage.reasoningTokens, 684);
  assert.equal(usage.observedAt, "2026-10-27T15:50:20.209Z");
  // Grok records the model's own elapsed time, so the request window is
  // measured rather than inferred from neighbouring events. Its completion
  // count carries the reasoning, so the non-reasoning count is the
  // difference.
  assert.deepEqual(usage.requests, [{ generatedTokens: 931, durationMs: 11248,
    promptTokens: 28608, nonReasoningTokens: 247 }]);
});

test("Grok does not treat idle time between events as model speed", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "unified.jsonl", [
    { ts: "2026-10-27T15:50:00Z", msg: "tool_finished" },
    { ts: "2026-10-27T15:50:20Z", msg: "shell.turn.inference_done",
      ctx: { prompt_tokens: 10, cached_prompt_tokens: 5, completion_tokens: 20 } },
  ]);
  const usage = await readAgentUsageArtifact({ root: dir, agentKind: "grok", artifactPath: file });
  assert.equal(usage.outputTokens, 20);
  assert.deepEqual(usage.requests, []);
});

test("a shared Grok log is read for one session only", async (t) => {
  const dir = await fixture(t);
  const file = await writeLines(dir, "unified.jsonl", [
    { ts: "2026-10-27T15:50:20.209Z", sid: "session-one", msg: "shell.turn.inference_done",
      ctx: { model_elapsed_ms: 1000, prompt_tokens: 100, cached_prompt_tokens: 40, completion_tokens: 10, reasoning_tokens: 4 } },
    { ts: "2026-10-27T15:51:20.209Z", sid: "session-two", msg: "shell.turn.inference_done",
      ctx: { model_elapsed_ms: 2000, prompt_tokens: 900, cached_prompt_tokens: 100, completion_tokens: 90, reasoning_tokens: 40 } },
  ]);
  // The profile's log holds every session that used it. The session id names
  // this child's records, so another session's turn is never counted here.
  const mine = await readAgentUsageArtifact({ root: dir, agentKind: "grok", artifactPath: file, sessionId: "session-two" });
  assert.ok(mine, "the named session is evidence");
  assert.equal(mine.inputTokens, 900 - 100);
  assert.equal(mine.outputTokens, 90);
  assert.equal(mine.reasoningTokens, 40);
  assert.deepEqual(mine.requests, [{ generatedTokens: 90, durationMs: 2000,
    promptTokens: 900, nonReasoningTokens: 50 }]);
  const other = await readAgentUsageArtifact({ root: dir, agentKind: "grok", artifactPath: file, sessionId: "session-one" });
  assert.equal(other.outputTokens, 10);
});

test("the Grok artifact is resolved inside the profile that holds the log", async (t) => {
  const dir = await fixture(t);
  await mkdir(path.join(dir, "logs"), { recursive: true });
  const file = path.join(dir, "logs", "unified.jsonl");
  await writeFile(file, JSON.stringify({ ts: "2026-10-27T15:50:20.209Z", sid: "session-two",
    msg: "shell.turn.inference_done", ctx: { prompt_tokens: 10, cached_prompt_tokens: 0, completion_tokens: 4 } }) + "\n");
  // A named session selects records, not a file: the log is one file for every
  // session that used the profile.
  const resolved = await resolveAgentUsageArtifact({ agentKind: "grok", root: dir, sessionId: "session-two" });
  assert.equal(resolved, file);
});

test("offloaded usage parsing keeps the event loop responsive and returns the same totals", async (t) => {
  const root = await fixture(t);
  const line = JSON.stringify({ usage: { prompt_tokens: 100, cached_prompt_tokens: 90,
    completion_tokens: 5, model_elapsed_ms: 1000 } }) + "\n";
  const artifactPath = path.join(root, "large.jsonl");
  await writeFile(artifactPath, line.repeat(20_000));
  let timerRan = false;
  const timer = setTimeout(() => { timerRan = true; }, 5);
  const result = await readAgentUsageArtifact({ agentKind: "grok", root, artifactPath, offload: true });
  clearTimeout(timer);
  assert.equal(timerRan, true, "the host event loop must run during parsing");
  assert.equal(result.inputTokens, 200_000);
  assert.equal(result.cacheReadTokens, 1_800_000);
  assert.equal(result.speed.requestCount, 20_000);
  assert.deepEqual(result.requests, []);
});

test("the host event loop runs while a usage worker parses a large transcript", { timeout: 10000 }, async (t) => {
  const line = JSON.stringify({ usage: { prompt_tokens: 100, cached_prompt_tokens: 90, completion_tokens: 5 } }) + "\n";
  const worker = new Worker(new URL("./host-usage-tokens.mjs", import.meta.url), {
    workerData: { acpUsageParse: true, payload: { kind: "lines", agentKind: "grok", text: line.repeat(100_000) } },
    execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 512 },
  });
  t.after(() => worker.terminate());
  let result;
  const finished = new Promise((resolve, reject) => {
    worker.once("message", value => { result = value; });
    worker.once("error", reject);
    worker.once("exit", code => code === 0 ? resolve() : reject(new Error(`worker exited ${code}`)));
  });
  await new Promise((resolve, reject) => { worker.once("online", resolve); worker.once("error", reject); });
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 5);
  await finished;
  clearTimeout(timer);
  assert.equal(ticked, true);
  assert.equal(result.buckets.inputTokens, 1_000_000);
});

test("an aborted offloaded usage read stops before returning", async (t) => {
  const root = await fixture(t);
  const artifactPath = path.join(root, "large.jsonl");
  const line = JSON.stringify({ usage: { prompt_tokens: 100, cached_prompt_tokens: 90, completion_tokens: 5 } }) + "\n";
  await writeFile(artifactPath, line.repeat(100_000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10);
  const result = await readAgentUsageArtifact({ agentKind: "grok", root, artifactPath,
    offload: true, signal: controller.signal });
  clearTimeout(timer);
  assert.equal(controller.signal.aborted, true);
  assert.equal(result, null);
});

test("concurrent large captures share one bounded slot and release it after abort", async (t) => {
  const root = await fixture(t);
  const artifactPath = path.join(root, "large.jsonl");
  const line = JSON.stringify({ usage: { prompt_tokens: 100, cached_prompt_tokens: 90, completion_tokens: 5 } }) + "\n";
  await writeFile(artifactPath, line.repeat(20_000));
  const limiter = createUsageCaptureLimiter({ concurrency: 1, maxQueued: 4 });
  let active = 0, peak = 0, entered;
  const firstEntered = new Promise(resolve => { entered = resolve; });
  let releaseFirst;
  const hold = new Promise(resolve => { releaseFirst = resolve; });
  const first = limiter.run(async () => {
    active++; peak = Math.max(peak, active); entered(); await hold;
    try { return await readAgentUsageArtifact({ agentKind: "grok", root, artifactPath, offload: true }); }
    finally { active--; }
  });
  await firstEntered;
  const controller = new AbortController();
  const cancelled = limiter.run(() => { throw new Error("aborted waiter ran"); }, controller.signal);
  const second = limiter.run(async () => {
    active++; peak = Math.max(peak, active);
    try { return await readAgentUsageArtifact({ agentKind: "grok", root, artifactPath, offload: true }); }
    finally { active--; }
  });
  controller.abort();
  assert.equal(await cancelled, null);
  releaseFirst();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.inputTokens, 200_000);
  assert.equal(b.inputTokens, 200_000);
  assert.equal(peak, 1);
  await assert.rejects(limiter.run(async () => { throw new Error("fixture failure"); }), /fixture failure/);
  assert.equal(await limiter.run(async () => "released"), "released");
});

test("a queued usage capture is not charged for the capture it waits behind", async () => {
  const limiter = createUsageCaptureLimiter({ concurrency: 1, maxQueued: 4 });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  // The first capture owns the slot and holds it past its own work budget.
  const first = runBoundedUsageCapture(limiter, async () => { await held; return "first"; },
    { workDeadlineMs: 80, queueDeadlineMs: 5_000 });
  // The second capture queues behind it.
  const second = runBoundedUsageCapture(limiter, async () => "second",
    { workDeadlineMs: 80, queueDeadlineMs: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 250));
  release();
  assert.equal(await second, "second",
    "the capture budget starts when the capture owns the slot, not when it queued");
  assert.equal(await first, "first");
});

test("a capture that cannot take a slot in time yields no observation", async () => {
  const limiter = createUsageCaptureLimiter({ concurrency: 1, maxQueued: 4 });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const first = runBoundedUsageCapture(limiter, async () => { await held; return "first"; },
    { workDeadlineMs: 5_000, queueDeadlineMs: 5_000 });
  const queued = runBoundedUsageCapture(limiter, async () => "never",
    { workDeadlineMs: 5_000, queueDeadlineMs: 80 });
  await new Promise((resolve) => setTimeout(resolve, 250));
  release();
  assert.equal(await queued, null, "a capture that waited out the queue budget yields no observation");
  assert.equal(await first, "first");
});

test("an OpenCode session_message store is read and filtered by the child session", async (t) => {
  if (!existsSync("/usr/bin/sqlite3")) {
    t.skip("sqlite3 is not installed");
    return;
  }
  const home = await fixture(t);
  const dbDir = path.join(home, "data/opencode");
  await mkdir(dbDir, { recursive: true });
  const db = path.join(dbDir, "opencode.db");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", [db, statement], { encoding: "utf8" });
  sql("CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);");
  const message = (id, sessionId, seq, created, completed, tokens, cost) => sql(
    `INSERT INTO session_message VALUES ('${id}','${sessionId}','assistant',${seq},${created},${completed},'${JSON.stringify({
      time: { created, completed }, tokens, cost })}');`);
  message("m1", "ses_abc", 1, 1768129881329, 1768129884825,
    { input: 147, output: 67, reasoning: 3, cache: { read: 107648, write: 0 } }, 0.01);
  message("m2", "ses_abc", 2, 1768129886000, 1768129889000,
    { input: 3, output: 13, reasoning: 2, cache: { read: 0, write: 0 } }, 0.02);
  message("m3", "ses_other", 3, 1768129881329, 1768129884825,
    { input: 999999, output: 999999, reasoning: 0, cache: { read: 0, write: 0 } }, 9);
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "opencode", artifactPath: db, sessionId: "ses_abc", offload: true });
  assert.equal(usage.inputTokens, 150);
  assert.equal(usage.outputTokens, 80);
  assert.equal(usage.reasoningTokens, 5);
  assert.equal(usage.cacheReadTokens, 107648);
  assert.equal(usage.speed.requestCount, 2);
  assert.ok(Math.abs(usage.cost.amount - 0.03) < 1e-9);
  assert.equal(usage.cost.source, "estimated");
  sql("UPDATE session_message SET data = json_set(data, '$.cost', 0) WHERE id = 'm2';");
  const unpriced = await readAgentUsageArtifact({ root: home, agentKind: "opencode", artifactPath: db, sessionId: "ses_abc", offload: true });
  assert.equal(unpriced.cost, undefined, "a partially unpriced session is not presented as a complete estimate");
});

test("MiMo session usage, estimated cost and request timing are read from its own database", async (t) => {
  if (!existsSync("/usr/bin/sqlite3")) { t.skip("sqlite3 is not installed"); return; }
  const home = await fixture(t), dir = path.join(home, ".local/share/mimocode");
  await mkdir(dir, { recursive: true });
  const db = path.join(dir, "mimocode.db");
  const sql = statement => execFileSync("/usr/bin/sqlite3", [db, statement], { encoding: "utf8" });
  sql("CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);");
  const message = (id, sid, created, completed, tokens, cost) => sql(
    `INSERT INTO message VALUES ('${id}','${sid}',${created},${completed},'${JSON.stringify({
      role: "assistant", time: { created, completed }, tokens, cost })}');`);
  message("m1", "ses_abc", 1768129880000, 1768129882000,
    { input: 100, output: 30, reasoning: 70, cache: { read: 400, write: 0 } }, 0.01);
  message("m2", "ses_abc", 1768129883000, 1768129885000,
    { input: 20, output: 40, reasoning: 60, cache: { read: 100, write: 0 } }, 0.02);
  message("m3", "ses_other", 1768129880000, 1768129882000,
    { input: 999999, output: 999999, reasoning: 1, cache: { read: 1, write: 0 } }, 9);
  const resolved = await resolveAgentUsageArtifact({ agentKind: "mimo", root: home, sessionId: "ses_abc" });
  assert.equal(resolved, await realpath(db));
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "mimo", artifactPath: resolved, sessionId: "ses_abc", offload: true });
  assert.equal(usage.inputTokens, 120); assert.equal(usage.outputTokens, 70);
  assert.equal(usage.reasoningTokens, 130); assert.equal(usage.cacheReadTokens, 500);
  assert.equal(usage.speed.requestCount, 2); assert.equal(usage.speed.meanTokensPerSecond, 50);
  assert.ok(Math.abs(usage.cost.amount - 0.03) < 1e-9); assert.equal(usage.cost.source, "estimated");
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "mimo", artifactPath: resolved }), null);
});

test("an older OpenCode message store is read and filtered by the child session", async (t) => {
  if (!existsSync("/usr/bin/sqlite3")) {
    t.skip("sqlite3 is not installed");
    return;
  }
  const home = await fixture(t);
  const dbDir = path.join(home, "data/opencode");
  await mkdir(dbDir, { recursive: true });
  const db = path.join(dbDir, "opencode.db");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", [db, statement], { encoding: "utf8" });
  sql("CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);");
  const message = (id, sessionId, created, completed, tokens) => sql(
    `INSERT INTO message VALUES ('${id}','${sessionId}',${created},${completed},'${JSON.stringify({
      id, role: "assistant", time: { created, completed }, tokens })}');`);
  message("m1", "ses_abc", 1768129881329, 1768129884825,
    { input: 147, output: 67, reasoning: 0, cache: { read: 107648, write: 0 } });
  message("m2", "ses_abc", 1768129886000, 1768129889000,
    { input: 3, output: 13, reasoning: 0, cache: { read: 0, write: 0 } });
  message("m3", "ses_other", 1768129881329, 1768129884825,
    { input: 999999, output: 999999, reasoning: 0, cache: { read: 0, write: 0 } });

  const resolved = await resolveAgentUsageArtifact({ agentKind: "opencode", root: home, sessionId: "ses_abc" });
  assert.equal(resolved, await realpath(db), "the database is preferred over the legacy JSON roots");
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "opencode", artifactPath: resolved, sessionId: "ses_abc" });
  assert.equal(usage.inputTokens, 150, "only the named session is counted");
  assert.equal(usage.outputTokens, 80);
  assert.equal(usage.cacheReadTokens, 107648);
  assert.equal(usage.observedAt, new Date(1768129889000).toISOString());
  assert.deepEqual(usage.requests, [
    { generatedTokens: 67, durationMs: 3496, promptTokens: 107795, nonReasoningTokens: 67 },
    { generatedTokens: 13, durationMs: 3000, promptTokens: 3, nonReasoningTokens: 13 },
  ]);
  // A named session that the database does not contain is no artifact. The
  // resolver can only name the store; the reader owns the session filter.
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "opencode", artifactPath: resolved, sessionId: "ses_missing" }), null);
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "opencode", artifactPath: resolved }), null,
    "a sessionless read must not sum other sessions");
});

test("the Antigravity trajectory estimates generation speed from its step window", async (t) => {
  if (!existsSync("/usr/bin/sqlite3")) {
    t.skip("sqlite3 is not installed");
    return;
  }
  // The trajectory stores serialized `Step` protos. The test encodes the
  // fields the reader measures from with an independent encoder, so the
  // reader is checked against the wire format rather than against itself.
  const varint = (value) => {
    const bytes = [];
    let rest = value;
    do {
      let byte = rest % 128;
      rest = Math.floor(rest / 128);
      if (rest) byte += 128;
      bytes.push(byte);
    } while (rest);
    return Buffer.from(bytes);
  };
  const tag = (number, wire) => varint(number * 8 + wire);
  const field = (number, value) => Buffer.concat([tag(number, 0), varint(value)]);
  const message = (number, payload) => Buffer.concat([tag(number, 2), varint(payload.length), payload]);
  const usagePayload = Buffer.concat([
    field(2, 19081), field(3, 252), field(4, 64), field(5, 1024), field(9, 32)]);
  const startedAt = Buffer.concat([field(1, 1768129881), field(2, 0)]);
  const completedAt = Buffer.concat([field(1, 1768129884), field(2, 500000000)]);
  const metadata = Buffer.concat([
    message(1, startedAt), message(7, completedAt), message(32, completedAt), message(8, completedAt), message(9, usagePayload)]);
  const step = message(5, metadata);

  const home = await fixture(t);
  const dbDir = path.join(home, "gemini/antigravity-acp/conversations");
  await mkdir(dbDir, { recursive: true });
  const db = path.join(dbDir, "agy-session.db");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", [db, statement], { encoding: "utf8" });
  sql("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB NOT NULL);");
  sql(`INSERT INTO steps VALUES (0, x'${step.toString("hex")}');`);

  const resolved = await resolveAgentUsageArtifact({ agentKind: "agy", root: home });
  assert.equal(resolved, await realpath(db), "the lease's own trajectory is the artifact");
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "agy", artifactPath: resolved });
  assert.equal(usage.inputTokens, 19081);
  assert.equal(usage.outputTokens, 252);
  assert.equal(usage.reasoningTokens, 32);
  assert.equal(usage.cacheReadTokens, 1024);
  assert.equal(usage.cacheWriteTokens, 64);
  assert.equal(usage.observedAt, new Date(1768129884500).toISOString());
  // The step's creation-to-generation window estimates the model call; the
  // separately named started_at can equal completed_at in a real trajectory.
  // The step reports its reasoning separately, so the rate counts both sides.
  assert.deepEqual(usage.requests, [{ generatedTokens: 284, durationMs: 3500,
    promptTokens: 20169, nonReasoningTokens: 252 }]);
  const offloaded = await readAgentUsageArtifact({ root: home, agentKind: "agy", artifactPath: resolved, offload: true });
  assert.equal(offloaded.speed.requestCount, 1);
  assert.equal(offloaded.speed.meanTokensPerSecond, 81.14285714285714);
  // Proto3 omits zero scalar values. A missing cache-write field must not
  // erase the last-request estimate when input and cache-read are present.
  const noCacheWrite = Buffer.concat([field(2, 19081), field(3, 252), field(5, 1024), field(9, 32)]);
  const metadataWithoutWrite = Buffer.concat([
    message(1, startedAt), message(7, completedAt), message(8, completedAt), message(9, noCacheWrite)]);
  sql("DELETE FROM steps;");
  sql(`INSERT INTO steps VALUES (0, x'${message(5, metadataWithoutWrite).toString("hex")}');`);
  const withoutWrite = await readAgentUsageArtifact({ root: home, agentKind: "agy", artifactPath: resolved, offload: true });
  assert.equal(withoutWrite.cacheWriteTokens, null, "an omitted bucket remains absent in public totals");
  assert.equal(withoutWrite.speed.lastRequestTokens, 20389, "the last request includes input, cached input and generated tokens");
  // A recognized counter encoded with the wrong wire type is corrupt, not
  // an omitted proto3 zero that may be filled into the estimate.
  const malformedUsage = Buffer.concat([field(2, 19081), field(3, 252), message(4, Buffer.from([0])), field(5, 1024)]);
  const malformedMetadata = Buffer.concat([message(1, startedAt), message(7, completedAt), message(9, malformedUsage)]);
  sql("DELETE FROM steps;");
  sql(`INSERT INTO steps VALUES (0, x'${message(5, malformedMetadata).toString("hex")}');`);
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "agy", artifactPath: resolved }), null);
  const wrongUsageWire = Buffer.concat([message(1, startedAt), message(7, completedAt), field(9, 1)]);
  sql("DELETE FROM steps;");
  sql(`INSERT INTO steps VALUES (0, x'${message(5, wrongUsageWire).toString("hex")}');`);
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "agy", artifactPath: resolved }), null);
  // A trajectory without a usage block is no evidence rather than a zero.
  sql("DELETE FROM steps;");
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "agy", artifactPath: resolved }), null);
});

test("an Antigravity trajectory with a malformed step yields no partial reading", async (t) => {
  if (!existsSync("/usr/bin/sqlite3")) {
    t.skip("sqlite3 is not installed");
    return;
  }
  const varint = (value) => {
    const bytes = [];
    let rest = value;
    do {
      let byte = rest % 128;
      rest = Math.floor(rest / 128);
      if (rest) byte += 128;
      bytes.push(byte);
    } while (rest);
    return Buffer.from(bytes);
  };
  const tag = (number, wire) => varint(number * 8 + wire);
  const field = (number, value) => Buffer.concat([tag(number, 0), varint(value)]);
  const message = (number, payload) => Buffer.concat([tag(number, 2), varint(payload.length), payload]);
  const usagePayload = Buffer.concat([field(2, 42), field(3, 7)]);
  const step = message(5, message(9, usagePayload));
  // A truncated varint after the usage field: the step decodes its input
  // count and then stops, so the step is not a complete reading.
  const malformed = Buffer.concat([step, Buffer.from([0x80])]);

  const home = await fixture(t);
  const dbDir = path.join(home, "gemini/antigravity-acp/conversations");
  await mkdir(dbDir, { recursive: true });
  const db = path.join(dbDir, "agy-session.db");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", [db, statement], { encoding: "utf8" });
  sql("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB NOT NULL);");
  sql(`INSERT INTO steps VALUES (0, x'${malformed.toString("hex")}');`);

  const resolved = await resolveAgentUsageArtifact({ agentKind: "agy", root: home });
  assert.equal(resolved, await realpath(db));
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "agy", artifactPath: resolved }), null,
    "a step that stopped decoding contributes nothing, not half of its split");
  // One malformed step makes the whole trajectory incomplete. A valid step next
  // to it must not produce a total that looks complete.
  sql("DELETE FROM steps;");
  const valid = Buffer.concat([field(2, 42), field(3, 7)]);
  const good = message(5, message(9, valid));
  sql(`INSERT INTO steps VALUES (0, x'${good.toString("hex")}');`);
  sql(`INSERT INTO steps VALUES (1, x'${malformed.toString("hex")}');`);
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "agy", artifactPath: resolved }), null,
    "a mixed valid and malformed trajectory yields no artifact at all");
  // The same trajectory without the malformed step is read normally.
  sql("DELETE FROM steps;");
  sql(`INSERT INTO steps VALUES (0, x'${good.toString("hex")}');`);
  const whole = await readAgentUsageArtifact({ root: home, agentKind: "agy", artifactPath: resolved });
  assert.equal(whole.inputTokens, 42);
  assert.equal(whole.outputTokens, 7);
});

test("an Antigravity timestamp outside the Date range costs the time, not the split", async (t) => {
  if (!existsSync("/usr/bin/sqlite3")) {
    t.skip("sqlite3 is not installed");
    return;
  }
  const varint = (value) => {
    const bytes = [];
    let rest = value;
    do {
      let byte = rest % 128;
      rest = Math.floor(rest / 128);
      if (rest) byte += 128;
      bytes.push(byte);
    } while (rest);
    return Buffer.from(bytes);
  };
  const tag = (number, wire) => varint(number * 8 + wire);
  const field = (number, value) => Buffer.concat([tag(number, 0), varint(value)]);
  const message = (number, payload) => Buffer.concat([tag(number, 2), varint(payload.length), payload]);
  const usagePayload = Buffer.concat([field(2, 42), field(3, 7)]);
  // 9_000_000_000_000 seconds is far past the range the Date type renders.
  // Formatting it would throw and discard the whole trajectory with it.
  const outOfRange = Buffer.concat([field(1, 9000000000000), field(2, 0)]);
  const metadata = Buffer.concat([
    message(1, outOfRange), message(7, outOfRange), message(8, outOfRange), message(9, usagePayload)]);
  const step = message(5, metadata);

  const home = await fixture(t);
  const dbDir = path.join(home, "gemini/antigravity-acp/conversations");
  await mkdir(dbDir, { recursive: true });
  const db = path.join(dbDir, "agy-session.db");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", [db, statement], { encoding: "utf8" });
  sql("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB NOT NULL);");
  sql(`INSERT INTO steps VALUES (0, x'${step.toString("hex")}');`);

  const resolved = await resolveAgentUsageArtifact({ agentKind: "agy", root: home });
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "agy", artifactPath: resolved });
  // The unreadable time costs only the time. The step's own split is still
  // evidence, and an unrenderable timestamp never discards the trajectory.
  assert.equal(usage.inputTokens, 42);
  assert.equal(usage.outputTokens, 7);
  assert.equal(usage.observedAt, null);
  assert.deepEqual(usage.requests, []);
});

test("more than one Antigravity trajectory in a home is ambiguous rather than the newest one", async (t) => {
  if (!existsSync("/usr/bin/sqlite3")) {
    t.skip("sqlite3 is not installed");
    return;
  }
  const home = await fixture(t);
  const dbDir = path.join(home, "gemini/antigravity-acp/conversations");
  await mkdir(dbDir, { recursive: true });
  for (const name of ["agy-first.db", "agy-second.db"]) {
    execFileSync("/usr/bin/sqlite3", [path.join(dbDir, name),
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB NOT NULL);"]);
  }
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "agy", root: home }), null,
    "the harness names no session, so two trajectories cannot be told apart");
});

test("the DeepSeek broker record is read as the provider's token split and its measured window", async (t) => {
  const home = await fixture(t);
  await mkdir(path.join(home, "usage"), { recursive: true });
  await writeFile(path.join(home, "usage/usage.jsonl"),
    JSON.stringify({ usage: { input_tokens: 25, output_tokens: 150, cache_read_input_tokens: 1024,
      cache_creation_input_tokens: 64 }, durationMs: 3496, at: 1768129884825 }) + "\n" +
    JSON.stringify({ usage: { input_tokens: 3, output_tokens: 13 }, durationMs: 3000, at: 1768129889000 }) + "\n");
  const resolved = await resolveAgentUsageArtifact({ agentKind: "deepseek", root: home });
  assert.equal(resolved, await realpath(path.join(home, "usage/usage.jsonl")),
    "the broker's record in the child's own home is the artifact");
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "deepseek", artifactPath: resolved });
  assert.equal(usage.inputTokens, 28, "the provider's uncached input is counted");
  assert.equal(usage.outputTokens, 163);
  // The second request reported no cache bucket, so the session's cache total
  // is unknown. It is withdrawn rather than shown as the first request's
  // smaller value, which would look like a complete but understated total.
  assert.equal(usage.cacheReadTokens, null);
  assert.equal(usage.cacheWriteTokens, null);
  assert.equal(usage.observedAt, new Date(1768129889000).toISOString());
  // The broker measured the window around each provider response itself. The
  // Anthropic-format count carries its reasoning inside the output count and
  // reports no reasoning subset, so the route states no non-reasoning count.
  assert.deepEqual(usage.requests, [
    { generatedTokens: 150, durationMs: 3496, promptTokens: 1113 },
    { generatedTokens: 13, durationMs: 3000 },
  ]);
  // Every request reported the cache buckets, so their totals are complete.
  await writeFile(path.join(home, "usage/usage.jsonl"),
    JSON.stringify({ usage: { input_tokens: 25, output_tokens: 150, cache_read_input_tokens: 1024,
      cache_creation_input_tokens: 64 }, durationMs: 3496, at: 1768129884825 }) + "\n" +
    JSON.stringify({ usage: { input_tokens: 3, output_tokens: 13, cache_read_input_tokens: 8,
      cache_creation_input_tokens: 2 }, durationMs: 3000, at: 1768129889000 }) + "\n");
  const complete = await readAgentUsageArtifact({ root: home, agentKind: "deepseek", artifactPath: resolved });
  assert.equal(complete.cacheReadTokens, 1032, "a cache total every request reported is kept");
  assert.equal(complete.cacheWriteTokens, 66);
  // A record without a usage block is no evidence rather than a zero.
  await writeFile(path.join(home, "usage/usage.jsonl"), JSON.stringify({ durationMs: 10, at: 1768129889000 }) + "\n");
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "deepseek", artifactPath: resolved }), null);
});

test("the DeepSeek live companion carries the prompt side of the request that is still running", async (t) => {
  const home = await fixture(t);
  await mkdir(path.join(home, "usage"), { recursive: true });
  await writeFile(path.join(home, "usage/live.json"), JSON.stringify({
    at: 1768129889000,
    requests: [{ usage: { input_tokens: 25, cache_read_input_tokens: 1024, cache_creation_input_tokens: 64 },
      elapsedMs: 3496 }],
  }));
  const companion = await readAgentLiveUsageArtifact({ agentKind: "deepseek", root: home });
  assert.equal(companion.buckets.inputTokens, 25, "the running request's prompt side is counted");
  assert.equal(companion.buckets.cacheReadTokens, 1024);
  assert.equal(companion.buckets.cacheWriteTokens, 64);
  assert.equal(companion.buckets.outputTokens, null,
    "the completion count stays with the settled record");
  assert.equal(companion.observedAt, new Date(1768129889000).toISOString());
  // The companion is not the settled artifact, so the settled tier never reads
  // a partial request.
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "deepseek", root: home }), null,
    "the live companion is never the settled artifact");
  // A route that publishes no companion has no in-progress measurement.
  assert.equal(await readAgentLiveUsageArtifact({ agentKind: "claude", root: home }), null);
  // A companion that names no request is no measurement.
  await writeFile(path.join(home, "usage/live.json"), JSON.stringify({ at: 1768129889000, requests: [] }));
  assert.equal(await readAgentLiveUsageArtifact({ agentKind: "deepseek", root: home }), null);
  // A companion that is not readable JSON is no evidence rather than a zero.
  await writeFile(path.join(home, "usage/live.json"), "{not json");
  assert.equal(await readAgentLiveUsageArtifact({ agentKind: "deepseek", root: home }), null);
  // A home without a companion yields no measurement.
  assert.equal(await readAgentLiveUsageArtifact({ agentKind: "deepseek", root: path.join(home, "missing") }), null);
});

test("a route that keeps its companion in a host home of its own reads it there", async (t) => {
  const home = await fixture(t);
  const liveHome = await fixture(t);
  await mkdir(path.join(home, "usage"), { recursive: true });
  await mkdir(path.join(liveHome, "usage"), { recursive: true });
  // The settled artifact of this route lives in the harness's own home, so
  // the companion is published in a host home of its own and the locator
  // names that home.
  await writeFile(path.join(liveHome, "usage/live.json"), JSON.stringify({
    at: 1768129889000,
    requests: [{ usage: { input_tokens: 25, cache_read_input_tokens: 1024, cache_creation_input_tokens: 64 },
      elapsedMs: 3496 }],
  }));
  const companion = await readAgentLiveUsageArtifact({ agentKind: "mcode", root: home, liveRoot: liveHome });
  assert.equal(companion.buckets.inputTokens, 25, "the running request's prompt side is counted");
  assert.equal(companion.buckets.cacheReadTokens, 1024);
  assert.equal(companion.buckets.cacheWriteTokens, 64);
  assert.equal(companion.buckets.outputTokens, null,
    "the completion count stays with the settled record");
  // The harness's own home holds no companion, so a route that names no live
  // home has no in-progress measurement.
  assert.equal(await readAgentLiveUsageArtifact({ agentKind: "mcode", root: home }), null);
  // A live home without a companion yields no measurement either.
  assert.equal(await readAgentLiveUsageArtifact({ agentKind: "mcode", root: home,
    liveRoot: path.join(liveHome, "missing") }), null);
  // A live home outside the owner's reach is still the only place that is
  // read: the settled home is never consulted for the companion.
  assert.equal(await readAgentLiveUsageArtifact({ agentKind: "mcode", root: liveHome,
    liveRoot: path.join(home, "usage") }), null,
    "a companion is read from the named live home, not from another one");
});

test("a broker record set that reached its bound yields no artifact rather than a partial total", async (t) => {
  const home = await fixture(t);
  await mkdir(path.join(home, "usage"), { recursive: true });
  // The broker stops recording when its file reaches the bound and leaves a
  // truncation marker. The recorded totals are then missing the requests that
  // no longer fit, so the artifact yields no evidence.
  await writeFile(path.join(home, "usage/usage.jsonl"),
    JSON.stringify({ usage: { input_tokens: 25, output_tokens: 150 }, durationMs: 3496, at: 1768129884825 }) + "\n" +
    JSON.stringify({ truncated: true, at: 1768129889000 }) + "\n");
  const resolved = await resolveAgentUsageArtifact({ agentKind: "deepseek", root: home });
  assert.equal(resolved, await realpath(path.join(home, "usage/usage.jsonl")));
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "deepseek", artifactPath: resolved }), null,
    "a truncated record set is no evidence rather than a smaller but definite total");
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "deepseek", artifactPath: resolved, offload: true }), null,
    "the off-thread reader honors the marker too");
  // Without the marker the same record set is the provider's split.
  await writeFile(path.join(home, "usage/usage.jsonl"),
    JSON.stringify({ usage: { input_tokens: 25, output_tokens: 150 }, durationMs: 3496, at: 1768129884825 }) + "\n");
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "deepseek", artifactPath: resolved });
  assert.equal(usage.outputTokens, 150);
  assert.equal(usage.inputTokens, 25);
});

test("the MiniMax Code local-runtime store is read as a turn split without a request rate", async (t) => {
  if (!existsSync("/usr/bin/sqlite3")) {
    t.skip("sqlite3 is not installed");
    return;
  }
  const home = await fixture(t);
  const dbDir = path.join(home, "data/v2/sqlite");
  await mkdir(dbDir, { recursive: true });
  const db = path.join(dbDir, "runtime-state.sqlite");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", [db, statement], { encoding: "utf8" });
  sql("CREATE TABLE local_runtime_token_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, " +
    "agent_name TEXT NOT NULL, framework_type TEXT NOT NULL, turn_id TEXT, model TEXT, ts INTEGER NOT NULL, " +
    "input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL, " +
    "cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL, cost_usd REAL, raw TEXT);");
  const turn = (id, sessionId, ts, input, output, cacheRead) => sql(
    `INSERT INTO local_runtime_token_usage (session_id, agent_name, framework_type, turn_id, model, ts, ` +
    `input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens) VALUES ` +
    `('${sessionId}','mavis','mcode','${id}','minimax/MiniMax-M3.1-Flash',${ts},${input},${output},0,${cacheRead},0);`);
  // Each row is a separate request. Cache reads are summed just as the CLI's
  // own session summary sums them.
  turn("t1", "mvs_sess", 1768129881329, 19081, 252, 128);
  turn("t2", "mvs_sess", 1768129884825, 544, 204, 19266);
  turn("t3", "mvs_sess", 1768129885696, 2974, 305, 19810);

  const resolved = await resolveAgentUsageArtifact({ agentKind: "mcode", root: home, sessionId: "mvs_sess" });
  assert.equal(resolved, await realpath(db), "the local-runtime store is the child's own artifact");
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "mcode", artifactPath: resolved, sessionId: "mvs_sess" });
  assert.equal(usage.inputTokens, 22599, "the uncached input of every turn is counted");
  assert.equal(usage.outputTokens, 761);
  assert.equal(usage.cacheReadTokens, 39204, "each request's cached input is counted");
  assert.equal(usage.reasoningTokens, null, "an unreported reasoning count is not fabricated as zero");
  assert.equal(usage.observedAt, new Date(1768129885696).toISOString());
  // The store records only when a turn finished. The gap since the previous
  // turn carries the owner's idle time and the work between the turns, so it
  // is not a request duration and no request rate is reported from it.
  assert.deepEqual(usage.requests, []);
  assert.equal(usage.speed, undefined, "the plain read keeps the raw windows; the host reads them off-thread");
  // The host reads the artifact off-thread, and that read carries the rate.
  const offloaded = await readAgentUsageArtifact({ root: home, agentKind: "mcode", artifactPath: resolved,
    sessionId: "mvs_sess", offload: true });
  assert.equal(offloaded.inputTokens, 22599);
  assert.equal(offloaded.speed, null, "there is no request rate without a request window");
  // A store that holds another session's turns is not this session's evidence.
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "mcode", artifactPath: resolved,
    sessionId: "mvs_missing" }), null);
  // A store that holds no turn at all is no evidence rather than a zero.
  sql("DELETE FROM local_runtime_token_usage;");
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "mcode", artifactPath: resolved, sessionId: "mvs_sess" }), null);
});

test("the owner's own MiniMax Code store is read in place for a trusted-host child", async (t) => {
  if (!existsSync("/usr/bin/sqlite3") || !existsSync("/usr/bin/bwrap")) {
    t.skip("SQLite sandbox is unavailable");
    return;
  }
  const home = await fixture(t);
  const dbDir = path.join(home, "v2/sqlite");
  await mkdir(dbDir, { recursive: true });
  const db = path.join(dbDir, "runtime-state.sqlite");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", [db, statement], { encoding: "utf8" });
  sql("CREATE TABLE local_runtime_token_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, " +
    "agent_name TEXT NOT NULL, framework_type TEXT NOT NULL, turn_id TEXT, model TEXT, ts INTEGER NOT NULL, " +
    "input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL, " +
    "cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL, cost_usd REAL, raw TEXT);");
  sql("CREATE TABLE local_runtime_message_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, " +
    "msg_id TEXT NOT NULL, role TEXT, turn_id TEXT, created_at_ms INTEGER NOT NULL, data_json TEXT NOT NULL);");
  const turn = (id, sessionId, ts, input, output, cacheRead) => sql(
    `INSERT INTO local_runtime_token_usage (session_id, agent_name, framework_type, turn_id, model, ts, ` +
    `input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens) VALUES ` +
    `('${sessionId}','mavis','mcode','${id}','minimax/MiniMax-M3.1-Flash',${ts},${input},${output},0,${cacheRead},0);`);
  // The message the call produced: the same counts as the row, plus how long
  // the provider request took and the context the call held.
  const message = (id, sessionId, ts, input, output, cacheRead, durationMs, used, window) => {
    const data = JSON.stringify({ msg_id: id, role: "assistant",
      usage: { total_tokens: input + output + cacheRead, context_window: window, input_tokens: input,
        output_tokens: output, cache_read: cacheRead, request_duration_ms: durationMs },
      context_usage: { contextWindowTokens: window, usedTokens: used } });
    sql(`INSERT INTO local_runtime_message_rows (session_id, msg_id, role, created_at_ms, data_json) VALUES ` +
      `('${sessionId}','${id}','assistant',${ts},'${data.replaceAll("'", "''")}');`);
  };
  turn("t1", "mvs_sess", 1768129881329, 19081, 252, 128);
  turn("t2", "mvs_sess", 1768129884825, 544, 204, 19266);
  message("m1", "mvs_sess", 1768129881359, 19081, 252, 128, 2000, 24000, 512000);
  message("m2", "mvs_sess", 1768129884855, 544, 204, 19266, 1500, 30000, 512000);
  // Another session of the owner shares the same store and is never this
  // child's evidence.
  turn("t3", "mvs_other", 1768129885696, 999, 111, 222);
  message("m3", "mvs_other", 1768129885726, 999, 111, 222, 900, 4000, 262144);

  const resolved = await resolveAgentUsageArtifact({ agentKind: "mcode", root: home,
    sessionId: "mvs_sess", store: "shared" });
  assert.equal(resolved, await realpath(db), "the owner's own store is the child's artifact");
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "mcode", artifactPath: resolved,
    sessionId: "mvs_sess", store: "shared" });
  assert.equal(usage.inputTokens, 19625, "only this child's own rows are counted");
  assert.equal(usage.outputTokens, 456);
  assert.equal(usage.cacheReadTokens, 19394);
  // The CLI records the duration of each provider request, so the route has
  // the rate the broker measures on a confined route.
  assert.equal(usage.speed.requestCount, 2);
  assert.equal(usage.speed.meanTokensPerSecond, 131, "252 tokens in 2000 ms and 204 in 1500 ms");
  assert.equal(usage.speed.method, MCODE_REQUEST_DURATION_SPEED_METHOD);
  // The CLI reports the tokens it holds in the window of the model it runs,
  // which is the pair its own usage update carries.
  assert.equal(usage.agentReportedTokens, 30000);
  assert.equal(usage.agentReportedWindowTokens, 512000);
  const offloaded = await readAgentUsageArtifact({ root: home, agentKind: "mcode", artifactPath: resolved,
    sessionId: "mvs_sess", store: "shared", offload: true });
  assert.equal(offloaded.speed.method, MCODE_REQUEST_DURATION_SPEED_METHOD,
    "the production worker parser retains the speed observer");
  assert.equal(offloaded.speed.meanTokensPerSecond, usage.speed.meanTokensPerSecond);
  assert.equal(offloaded.agentReportedTokens, 30000);
  assert.equal(offloaded.agentReportedWindowTokens, 512000);
  // The owner's other session is read as its own, never as this child's.
  const other = await readAgentUsageArtifact({ root: home, agentKind: "mcode", artifactPath: resolved,
    sessionId: "mvs_other", store: "shared" });
  assert.equal(other.inputTokens, 999);
  assert.equal(other.outputTokens, 111);
  assert.equal(other.speed.requestCount, 1);
  assert.equal(other.agentReportedWindowTokens, 262144);
  // A session the owner's store does not hold is no evidence.
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "mcode", artifactPath: resolved,
    sessionId: "mvs_missing", store: "shared" }), null);
  message("m4", "mvs_sess", 1768129887000, 300, 100, 0, 2000, 31000, undefined);
  for (const offload of [false, true]) {
    const partial = await readAgentUsageArtifact({ root: home, agentKind: "mcode", artifactPath: resolved,
      sessionId: "mvs_sess", store: "shared", offload });
    assert.equal(partial.agentReportedTokens, undefined, "a partial latest context is not paired with older data");
    assert.equal(partial.agentReportedWindowTokens, undefined);
  }
});

test("the DeepSeek harness's own session store is read for a trusted-host child", async (t) => {
  if (!existsSync("/usr/bin/zstd")) {
    t.skip("zstd is not installed");
    return;
  }
  const home = await fixture(t);
  const sessionId = "4ef52d0e-99ce-4da3-902b-ca808a5edf5e";
  const directory = path.join(home, "sessions", "--home-ubuntu-work--", sessionId);
  await mkdir(directory, { recursive: true });
  const records = [
    { type: "session", id: sessionId },
    { type: "model/selection", time: 1768129880000, data: { model: "qwen4-max-preview" } },
    { type: "turn/start", time: 1768129881000, data: { turn: 1 } },
    // The harness numbers its turns and its steps, so the reader pairs them
    // by that pair rather than by a name of its own.
    { type: "step/start", time: 1768129881100, data: { turn: 1, step: 1 } },
    { type: "request/context", time: 1768129881200, data: { provider: "alibaba-qwen",
      model: "qwen4-max-preview", contextWindow: 1000000 } },
    { type: "assistant/message", time: 1768129900000, data: { turn: 1, step: 1,
      usage: { inputTokens: 11428, outputTokens: 598, totalTokens: 12026 } } },
    { type: "step/end", time: 1768129900100, data: { turn: 1, step: 1 } },
    { type: "step/start", time: 1768129900200, data: { turn: 1, step: 2 } },
    { type: "assistant/message", time: 1768129907000, data: { turn: 1, step: 2,
      usage: { inputTokens: 4096, outputTokens: 155, totalTokens: 13467, cacheReadTokens: 9216 } } },
  ];
  const text = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  const compressed = execFileSync("/usr/bin/zstd", ["-q", "-c"], { input: text, maxBuffer: 8 * 1024 * 1024 });
  await writeFile(path.join(directory, "session.v4.jsonl.zstd"), compressed);

  const resolved = await resolveAgentUsageArtifact({ agentKind: "deepseek", root: home,
    sessionId, store: "session" });
  assert.equal(resolved, await realpath(directory), "the harness's own store is the child's artifact");
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "deepseek", artifactPath: resolved,
    sessionId, store: "session" });
  assert.equal(usage.inputTokens, 15524, "the uncached input of every answer is counted");
  assert.equal(usage.outputTokens, 753);
  assert.equal(usage.cacheReadTokens, 9216, "the cached input the harness reported is counted");
  assert.equal(usage.reasoningTokens, null, "an unreported reasoning count is not fabricated as zero");
  // The harness names the window of the model it is running, and that window
  // is the model's own advertised limit.
  assert.equal(usage.agentReportedWindowTokens, 1000000);
  assert.equal(usage.agentReportedTokens, 13467, "the harness's own last request total is reported as such");
  assert.equal(usage.observedAt, new Date(1768129907000).toISOString());
  // The harness measured the window around each of its own steps.
  assert.equal(usage.requests.length, 2);
  assert.equal(usage.requests[0].generatedTokens, 598);
  assert.equal(usage.requests[0].durationMs, 18900);
  assert.equal(usage.requests[1].generatedTokens, 155);
  assert.equal(usage.requests[1].durationMs, 6800);
  assert.equal(usage.speed.meanTokensPerSecond > 0, true, "the step windows carry a rate");
  assert.equal(usage.speed.requestCount, 2);
  // The harness's own total is the total of the request that produced an
  // answer, so the route says so instead of borrowing another route's meaning.
  assert.equal(agentReportedUsageMeaning("deepseek"), "last-request-total");
});

test("the owner's own OpenCode store is read in place for a trusted-host child", async (t) => {
  if (!existsSync("/usr/bin/sqlite3") || !existsSync("/usr/bin/bwrap")) {
    t.skip("SQLite sandbox is unavailable");
    return;
  }
  const home = await fixture(t);
  const db = path.join(home, "opencode.db");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", [db, statement], { encoding: "utf8" });
  sql("CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, data TEXT NOT NULL);");
  const message = (sessionId, tokens) => sql(
    `INSERT INTO session_message (session_id, data) VALUES ('${sessionId}',` +
    `'${JSON.stringify({ time: { created: 1768129900000 }, role: "assistant", tokens })}');`);
  message("ses_child", { input: 3164, output: 230, reasoning: 30, cache: { read: 94464, write: 0 } });
  message("ses_other", { input: 7, output: 9, reasoning: 0, cache: { read: 0, write: 0 } });

  const resolved = await resolveAgentUsageArtifact({ agentKind: "opencode", root: home,
    sessionId: "ses_child", store: "shared" });
  assert.equal(resolved, await realpath(db));
  const usage = await readAgentUsageArtifact({ root: home, agentKind: "opencode", artifactPath: resolved,
    sessionId: "ses_child", store: "shared" });
  assert.equal(usage.inputTokens, 3164);
  assert.equal(usage.outputTokens, 230);
  assert.equal(usage.reasoningTokens, 30);
  assert.equal(usage.cacheReadTokens, 94464);
  // Another session of the owner shares the same store.
  const other = await readAgentUsageArtifact({ root: home, agentKind: "opencode", artifactPath: resolved,
    sessionId: "ses_other", store: "shared" });
  assert.equal(other.inputTokens, 7);
});

test("OpenCode usage reads do not execute the host user's SQLite startup file", async (t) => {
  if (!existsSync("/usr/bin/sqlite3") || !existsSync("/usr/bin/bwrap")) return t.skip("SQLite sandbox is unavailable");
  const root = await fixture(t);
  const fakeHome = await fixture(t);
  const db = path.join(root, "opencode.db");
  const marker = path.join(fakeHome, "startup-ran");
  await writeFile(path.join(fakeHome, ".sqliterc"), `.shell touch ${marker}\n`);
  execFileSync("/usr/bin/sqlite3", [db,
    `CREATE TABLE message (session_id text, data text); INSERT INTO message VALUES ('ses_abc', '${JSON.stringify({
      role: "assistant", tokens: { input: 7, output: 1 },
    })}');`]);
  const moduleUrl = new URL("./host-usage-tokens.mjs", import.meta.url).href;
  const script = `import { readAgentUsageArtifact } from ${JSON.stringify(moduleUrl)};
    const result = await readAgentUsageArtifact({ agentKind: "opencode", root: process.argv[1],
      artifactPath: process.argv[2], sessionId: "ses_abc" });
    process.stdout.write(JSON.stringify(result?.inputTokens ?? null));`;
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", script, root, db],
    { encoding: "utf8", timeout: 5000, env: { HOME: fakeHome, PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } });
  assert.equal(result, "7");
  assert.equal(existsSync(marker), false, "the host startup file must not run");
});

test("a slow OpenCode SQLite view is bounded and produces no partial evidence", { timeout: 7000 }, async (t) => {
  if (!existsSync("/usr/bin/sqlite3") || !existsSync("/usr/bin/bwrap")) return t.skip("SQLite sandbox is unavailable");
  const root = await fixture(t);
  const db = path.join(root, "opencode.db");
  execFileSync("/usr/bin/sqlite3", [db,
    "CREATE VIEW message AS SELECT 'ses_abc' AS session_id, " +
    "(WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM n WHERE x < 1000000000) SELECT sum(x) FROM n) AS data;"]);
  const started = Date.now();
  assert.equal(await readAgentUsageArtifact({ agentKind: "opencode", root, artifactPath: db, sessionId: "ses_abc" }), null);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1000, "the slow query must actually reach its deadline");
  assert.ok(elapsed < 5000, "the confined SQLite process must be stopped on deadline");
});

test("aborting an OpenCode query joins it and removes its private copy", { timeout: 7000 }, async (t) => {
  if (!existsSync("/usr/bin/sqlite3")) return t.skip("sqlite3 is not installed");
  const parent = await fixture(t);
  const root = path.join(parent, "home");
  await mkdir(root);
  const db = path.join(root, "opencode.db");
  execFileSync("/usr/bin/sqlite3", [db, "CREATE VIEW message AS SELECT 'ses_abc' AS session_id, " +
    "(WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM n WHERE x < 1000000000) SELECT sum(x) FROM n) AS data;"]);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 500);
  const result = await readAgentUsageArtifact({ agentKind: "opencode", root, artifactPath: db,
    sessionId: "ses_abc", offload: true, signal: controller.signal });
  clearTimeout(timer);
  assert.equal(controller.signal.aborted, true);
  assert.equal(result, null);
  assert.deepEqual((await readdir(parent)).filter(name => name.startsWith(".acp-usage-db-")), []);
});

test("the resolver refuses a symlinked layout directory and a symlinked artifact file", async (t) => {
  const home = await fixture(t);
  const outside = await fixture(t);
  await mkdir(path.join(outside, "session"), { recursive: true });
  await writeFile(path.join(outside, "session", "2026-10-29T10-00-00_sym.jsonl"), "{}\n");
  await mkdir(path.join(home, ".pi/agent"), { recursive: true });
  await symlink(outside, path.join(home, ".pi/agent/sessions"));
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "pi", root: home, sessionId: "sym" }), null,
    "a symlinked layout directory is not inside the child's home");

  // A real directory containing a symlinked file is scanned, but the symlink
  // entry itself is never evidence.
  const home2 = await fixture(t);
  const session = path.join(home2, ".pi/agent/sessions/wd_workspace");
  await mkdir(session, { recursive: true });
  await symlink(path.join(outside, "session", "2026-10-29T10-00-00_sym.jsonl"),
    path.join(session, "2026-10-29T10-00-00_sym.jsonl"));
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "pi", root: home2, sessionId: "sym" }), null);
});

test("an ambiguous session artifact is refused and an exact file name wins", async (t) => {
  const home = await fixture(t);
  const projects = path.join(home, ".claude/projects");
  await mkdir(projects, { recursive: true });
  await writeLines(projects, "one_abc.jsonl", [{ message: { usage: { input_tokens: 1 } } }]);
  await writeLines(projects, "two_abc.jsonl", [{ message: { usage: { input_tokens: 2 } } }]);
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "claude", root: home, sessionId: "abc" }), null);
  await writeLines(projects, "abc.jsonl", [{ message: { usage: { input_tokens: 5 } } }]);
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "claude", root: home, sessionId: "abc" }),
    await realpath(path.join(projects, "abc.jsonl")));
});

test("an OpenCode session found in two message roots is ambiguous", async (t) => {
  const root = await fixture(t);
  for (const relative of ["data/opencode/storage/message", "storage/message"]) {
    const session = path.join(root, relative, "same-session");
    await mkdir(session, { recursive: true });
    await writeFile(path.join(session, "message.json"), "{}\n");
  }
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "opencode", root, sessionId: "same-session" }), null);
});

test("a transcript beyond the record cap yields no partial usage", { timeout: 10000 }, async (t) => {
  const root = await fixture(t);
  const artifactPath = path.join(root, "session.jsonl");
  await writeFile(artifactPath, JSON.stringify({ message: { usage: { input_tokens: 2 } } }) + "\n" + "{}\n".repeat(1_000_000));
  assert.equal(await readAgentUsageArtifact({ agentKind: "claude", root, artifactPath, offload: true }), null);
  await writeFile(artifactPath, JSON.stringify({ message: { usage: { input_tokens: 2 } } }) + "\n" +
    "{}\n".repeat(999_999) + '{"incomplete":');
  const exact = await readAgentUsageArtifact({ agentKind: "claude", root, artifactPath, offload: true });
  assert.equal(exact.inputTokens, 2, "a partial trailing line does not exceed the record cap");
});

test("artifact discovery does not enumerate a directory swapped to an outside symlink", async (t) => {
  const home = await fixture(t);
  const outside = await fixture(t);
  const nested = path.join(home, ".pi/agent/sessions/nested");
  await mkdir(nested, { recursive: true });
  await mkdir(path.join(outside, "outside-subdir"));
  const original = fsPromises.opendir;
  let swapped = false;
  let enumeratedOutside = false;
  fsPromises.opendir = async (directory, ...args) => {
    const target = await realpath(directory).catch(() => String(directory));
    if (!swapped && target === nested) {
      swapped = true;
      await rename(nested, `${nested}-old`);
      await symlink(outside, nested);
    }
    if (target.startsWith(outside + path.sep) || String(directory).includes("outside-subdir"))
      enumeratedOutside = true;
    return original.call(fsPromises, directory, ...args);
  };
  try {
    await resolveAgentUsageArtifact({ agentKind: "pi", root: home, sessionId: "missing" });
    assert.equal(swapped, true, "the race must be exercised");
    assert.equal(enumeratedOutside, false);
  } finally {
    fsPromises.opendir = original;
  }
});

test("artifact reads refuse paths outside the owning root and swapped parent directories", async (t) => {
  const root = await fixture(t);
  const outside = await fixture(t);
  const outsideFile = await writeLines(outside, "session.jsonl", [
    { message: { role: "assistant", usage: { input_tokens: 42, output_tokens: 1 } } },
  ]);
  assert.equal(await readAgentUsageArtifact({ agentKind: "claude", root, artifactPath: outsideFile }), null);
  assert.equal(await readAgentUsageArtifact({ agentKind: "claude", artifactPath: outsideFile }), null,
    "a reader without an owning root must fail closed");
  await symlink(outside, path.join(root, "swapped"));
  assert.equal(await readAgentUsageArtifact({ agentKind: "claude", root,
    artifactPath: path.join(root, "swapped", "session.jsonl") }), null);
});

test("a FIFO substituted for an artifact cannot block the host", async (t) => {
  if (!existsSync("/usr/bin/mkfifo")) return t.skip("mkfifo is not installed");
  const root = await fixture(t);
  const fifo = path.join(root, "session.jsonl");
  execFileSync("/usr/bin/mkfifo", [fifo]);
  const moduleUrl = new URL("./host-usage-tokens.mjs", import.meta.url).href;
  const script = `import { readAgentUsageArtifact } from ${JSON.stringify(moduleUrl)};
    const result = await readAgentUsageArtifact({ agentKind: "claude", root: process.argv[1], artifactPath: process.argv[2] });
    process.stdout.write(JSON.stringify(result));`;
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", script, root, fifo],
    { encoding: "utf8", timeout: 2000 });
  assert.equal(result, "null");
});

test("the OpenCode directory reader enforces its byte budget", async (t) => {
  const home = await fixture(t);
  const session = path.join(home, "data/opencode/storage/message/ses_abc");
  await mkdir(session, { recursive: true });
  const file = path.join(session, "msg_1.json");
  await writeFile(file, "{}");
  const handle = await open(file, "r+");
  try {
    await handle.truncate(65 * 1024 * 1024);
  } finally {
    await handle.close();
  }
  const resolved = await resolveAgentUsageArtifact({ agentKind: "opencode", root: home, sessionId: "ses_abc" });
  assert.ok(resolved, "the session directory still resolves");
  assert.equal(await readAgentUsageArtifact({ root: home, agentKind: "opencode", artifactPath: resolved, sessionId: "ses_abc" }),
    null, "an oversized message is not read as partial evidence");
});

test("the OpenCode directory reader rejects incomplete traversal instead of partial totals", async (t) => {
  const root = await fixture(t);
  const directory = path.join(root, "session");
  await mkdir(directory);
  await writeFile(path.join(directory, "message.json"), JSON.stringify({
    role: "assistant", tokens: { input: 3, output: 1 },
  }));
  assert.equal((await readAgentUsageArtifact({ agentKind: "opencode", root, artifactPath: directory })).inputTokens, 3);
  for (let start = 0; start < 4096; start += 128) {
    await Promise.all(Array.from({ length: 128 }, (_, index) =>
      writeFile(path.join(directory, `unrelated-${start + index}.txt`), "")));
  }
  assert.equal(await readAgentUsageArtifact({ agentKind: "opencode", root, artifactPath: directory }), null);
});

test("a source-less merge never invents a provenance label", () => {
  const merged = mergeUsageTokens(undefined, { inputTokens: 5 });
  assert.equal(merged.inputTokens, 5);
  assert.equal(merged.source, null, "provenance is evidence, never a default");
});

test("the child-task store requires a complete rate and drops unknown rate keys", async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({
    parentTaskId: "parent", agentKind: "pi", targetMode: "read-only",
    target: "/workspace", actor: "codex", text: "Measure",
  });
  await assert.rejects(() => store.setStatus({ childId, status: "running",
    usageSpeed: { meanTokensPerSecond: 10, requestCount: 2 } }), "a partial rate is refused");
  await assert.rejects(() => store.setStatus({ childId, status: "running",
    usageTokens: { source: "agent-artifact" } }), "a token record with no count is refused");
  await store.setStatus({ childId, status: "succeeded",
    usageSpeed: { meanTokensPerSecond: 10, medianTokensPerSecond: 8, requestCount: 2,
      source: "agent-artifact", method: PI_SPEED_METHOD, observedAt: "2026-10-29T10:00:00.000Z", unknown: 1 } });
  const child = (await store.read({ childId })).child;
  assert.deepEqual(Object.keys(child.usageSpeed).sort(),
    ["meanTokensPerSecond", "medianTokensPerSecond", "method", "observedAt", "requestCount", "source"]);
  assert.equal(child.usageSpeed.unknown, undefined);
});

test("mergeUsageSpeed rebuilds the record instead of spreading unknown keys", () => {
  const merged = mergeUsageSpeed(
    { meanTokensPerSecond: 1, medianTokensPerSecond: 1, requestCount: 1, source: "agent-artifact", observedAt: null },
    { meanTokensPerSecond: 2, medianTokensPerSecond: 2, requestCount: 2, source: "agent-artifact",
      observedAt: null, unknown: 1 });
  assert.equal(merged.unknown, undefined);
  assert.equal(merged.requestCount, 2);
});

test("the child-task store preserves Vibe's estimated turn speed", async (t) => {
  const store = createChildTaskStore({ rootDir: await fixture(t) });
  const { childId } = await store.create({ parentTaskId: "parent", agentKind: "vibe",
    targetMode: "read-only", target: "/workspace", actor: "codex", text: "Measure" });
  const speed = { meanTokensPerSecond: 80, medianTokensPerSecond: 80, requestCount: 2,
    source: "agent-session", method: VIBE_SPEED_METHOD };
  await store.setStatus({ childId, status: "running", usageSpeed: speed });
  const { child } = await store.read({ childId });
  assert.equal(child.usageSpeed.method, VIBE_SPEED_METHOD);
  assert.equal(child.usageSpeed.meanTokensPerSecond, 80);
  assert.equal(child.usageSpeed.requestCount, 2);
});

test("a corrected Claude capture replaces inflated legacy totals and speed", async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({ parentTaskId: "parent", agentKind: "claude-code",
    targetMode: "read-only", target: "/workspace", actor: "codex", text: "Measure" });
  await store.setStatus({ childId, status: "running",
    usageTokens: { inputTokens: 234, outputTokens: 320829, source: "agent-artifact" },
    usageSpeed: { meanTokensPerSecond: 5941, medianTokensPerSecond: 2490, requestCount: 117,
      source: "agent-artifact" } });
  await store.setStatus({ childId, status: "running",
    usageTokens: { inputTokens: 64, outputTokens: 102067, source: "agent-artifact", method: CLAUDE_USAGE_METHOD },
    usageSpeed: { meanTokensPerSecond: 217, medianTokensPerSecond: 230, requestCount: 32,
      source: "agent-artifact", method: CLAUDE_USAGE_METHOD } });
  const child = (await store.read({ childId })).child;
  assert.equal(child.usageTokens.outputTokens, 102067);
  assert.equal(child.usageTokens.inputTokens, 64);
  assert.equal(child.usageTokens.method, CLAUDE_USAGE_METHOD);
  assert.equal(child.usageSpeed.requestCount, 32);
  assert.equal(child.usageSpeed.meanTokensPerSecond, 217);
  assert.equal(child.usageSpeed.method, CLAUDE_USAGE_METHOD);
});

test("a corrected MiniMax capture replaces an old cached count and unreported reasoning zero", async (t) => {
  const store = createChildTaskStore({ rootDir: await fixture(t) });
  const { childId } = await store.create({ parentTaskId: "parent", agentKind: "mcode",
    targetMode: "read-only", target: "/workspace", actor: "codex", text: "Measure" });
  await store.setStatus({ childId, status: "running", usageTokens: { inputTokens: 73049, outputTokens: 38616,
    reasoningTokens: 0, cacheReadTokens: 105856, source: "agent-artifact" } });
  await store.setStatus({ childId, status: "running", usageTokens: { inputTokens: 73049, outputTokens: 38616,
    cacheReadTokens: 2726400, source: "agent-artifact", method: MCODE_USAGE_METHOD },
    usageSpeed: { meanTokensPerSecond: 100, medianTokensPerSecond: 90, requestCount: 2,
      source: "broker-observed", method: MCODE_SPEED_METHOD } });
  const child = (await store.read({ childId })).child;
  const usage = child.usageTokens;
  assert.equal(usage.cacheReadTokens, 2726400);
  assert.equal(usage.reasoningTokens, null);
  assert.equal(usage.method, MCODE_USAGE_METHOD);
  assert.equal(child.usageSpeed.method, MCODE_SPEED_METHOD);
  assert.equal(child.usageSpeed.source, "broker-observed");
});
