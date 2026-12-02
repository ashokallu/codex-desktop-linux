// The artifact locator a child's usage measurement is read from.
//
// A locator is only useful when the host can resolve it. The measurement is
// read while the turn is still running, so a locator that names nothing is
// not a degraded measurement: it is no measurement at all.
//
// These tests build the artifact each agent actually writes and check that
// the locator the adapter publishes resolves that artifact, and only that
// one.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { agyUsageArtifactLocator } from "./host-agy-adapter.mjs";
import { claudeUsageArtifactLocator } from "./host-claude-adapter.mjs";
import { codexUsageArtifactLocator } from "./host-codex-adapter.mjs";
import { qwenUsageArtifactLocator } from "./host-qwen-adapter.mjs";
import { piUsageArtifactLocator } from "./host-pi-trusted-host.mjs";
import { resolveAgentUsageArtifact } from "./host-usage-tokens.mjs";

// One Claude Code transcript: `<home>/.claude/projects/<project>/<session>.jsonl`.
async function writeClaudeTranscript(home, project, sessionId) {
  const directory = path.join(home, ".claude", "projects", project);
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, `${sessionId}.jsonl`);
  await fs.writeFile(file, `${JSON.stringify({ type: "assistant", requestRef: "request-1",
    timestamp: "2026-11-08T10:00:02.000Z",
    message: { id: "message-1", usage: { input_tokens: 2, output_tokens: 200 } } })}\n`);
  return file;
}

// One Antigravity trajectory: `<root>/gemini/antigravity-acp/conversations/<id>.db`.
async function writeAgyTrajectory(root, conversationId) {
  const directory = path.join(root, "gemini", "antigravity-acp", "conversations");
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, `${conversationId}.db`);
  await fs.writeFile(file, "SQLite format 3\0");
  return file;
}

// One Codex rollout: `<home>/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-<ts>-<session>.jsonl`.
// The file is named after the turn it records and ends with the session id.
async function writeCodexRollout(home, sessionId) {
  const directory = path.join(home, ".codex", "sessions", "2026", "11", "09");
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, `rollout-2026-11-09T15-14-07-${sessionId}.jsonl`);
  await fs.writeFile(file, [
    { type: "event_msg", timestamp: "2026-11-09T15:14:07.000Z", payload: { type: "task_started" } },
    { type: "token_usage_record", timestamp: "2026-11-09T15:14:09.000Z",
      payload: { usage: { output_tokens: 200 }, thread_token_usage: { input_tokens: 400, cached_input_tokens: 100 } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  return file;
}

// One Qwen chat: `<home>/.qwen/projects/<project>/chats/<session>.jsonl`.
async function writeQwenChat(home, sessionId) {
  const directory = path.join(home, ".qwen", "projects", "-home-ubuntu-work-", "chats");
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, `${sessionId}.jsonl`);
  await fs.writeFile(file, [
    { timestamp: "2026-11-09T15:14:09.000Z", usageMetadata: { promptTokenCount: 400,
      cachedContentTokenCount: 100, candidatesTokenCount: 200 } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  return file;
}

test("a confined Claude child resolves its own transcript", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "claude-private-home-"));
  t.after(async () => { await fs.rm(home, { recursive: true, force: true }); });
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const file = await writeClaudeTranscript(home, "-workspace", sessionId);
  const locator = claudeUsageArtifactLocator({ hostAccess: false, usageHome: home, sessionId });
  assert.deepEqual(locator, { agentKind: "claude", root: home, sessionId });
  const resolved = await resolveAgentUsageArtifact(locator);
  assert.equal(resolved, file);
});

test("a host-authority Claude child resolves its own transcript in the owner's history", async t => {
  const ownerHome = await fs.mkdtemp(path.join(os.tmpdir(), "claude-owner-home-"));
  t.after(async () => { await fs.rm(ownerHome, { recursive: true, force: true }); });
  const sessionId = "22222222-2222-4222-8222-222222222222";
  const mine = await writeClaudeTranscript(ownerHome, "-workspace", sessionId);
  // Another child's transcript shares the owner's history.
  await writeClaudeTranscript(ownerHome, "-workspace", "33333333-3333-4333-8333-333333333333");
  const locator = claudeUsageArtifactLocator({ hostAccess: true, ownerHome, sessionId });
  assert.deepEqual(locator, { agentKind: "claude", root: ownerHome, sessionId });
  const resolved = await resolveAgentUsageArtifact(locator);
  assert.equal(resolved, mine, "the owner's home plus the session id names this child's own transcript");
});

test("a confined Antigravity child resolves its own trajectory without a session id", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-private-home-"));
  t.after(async () => { await fs.rm(home, { recursive: true, force: true }); });
  const sessionId = "44444444-4444-4444-8444-444444444444";
  // The Antigravity conversation is not named after the ACP session id.
  const conversationId = "55555555-5555-4555-8555-555555555555";
  const file = await writeAgyTrajectory(home, conversationId);
  const locator = agyUsageArtifactLocator({ hostAccess: false, usageHome: home, sessionId });
  assert.equal(locator.sessionId, undefined,
    "the private home holds one conversation; the session id would name nothing");
  assert.deepEqual(locator, { agentKind: "agy", root: home });
  const resolved = await resolveAgentUsageArtifact(locator);
  assert.equal(resolved, file);
  // The trap this rule exists for: naming the session id resolves nothing.
  assert.equal(await resolveAgentUsageArtifact({ agentKind: "agy", root: home, sessionId }), null);
});

test("a host-authority Antigravity child resolves its own trajectory in the owner's credential home", async t => {
  const ownerHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-owner-home-"));
  t.after(async () => { await fs.rm(ownerHome, { recursive: true, force: true }); });
  const sessionId = "66666666-6666-4666-8666-666666666666";
  const credentialHome = path.join(ownerHome, ".local", "share", "codex-desktop",
    "acp-agents", "antigravity-acp", "credentials");
  const mine = await writeAgyTrajectory(credentialHome, sessionId);
  // Another conversation shares the owner's credential home.
  await writeAgyTrajectory(credentialHome, "77777777-7777-4777-8777-777777777777");
  const locator = agyUsageArtifactLocator({ hostAccess: true, ownerHome, sessionId });
  assert.equal(locator.root, credentialHome);
  assert.equal(locator.sessionId, sessionId);
  const resolved = await resolveAgentUsageArtifact(locator);
  assert.equal(resolved, mine, "the owner's credential home plus the session id names this child's trajectory");
});

test("an agent with no artifact home names no locator", () => {
  assert.equal(claudeUsageArtifactLocator({ hostAccess: false, usageHome: null, sessionId: "x" }), null);
  assert.equal(agyUsageArtifactLocator({ hostAccess: false, usageHome: null, sessionId: "x" }), null);
  assert.equal(agyUsageArtifactLocator({ hostAccess: true, ownerHome: null, sessionId: "x" }), null);
  assert.equal(codexUsageArtifactLocator({ hostAccess: false, usageHome: null, sessionId: "x" }), null);
  assert.equal(codexUsageArtifactLocator({ hostAccess: true, ownerHome: null, sessionId: "x" }), null);
  assert.equal(qwenUsageArtifactLocator({ hostAccess: false, usageHome: null, sessionId: "x" }), null);
  assert.equal(qwenUsageArtifactLocator({ hostAccess: true, ownerHome: null, sessionId: "x" }), null);
});

test("shared owner histories are never scanned without the exact child session", () => {
  for (const locator of [piUsageArtifactLocator, codexUsageArtifactLocator, qwenUsageArtifactLocator]) {
    for (const sessionId of [undefined, null, '', '   ', 'x'.repeat(257)])
      assert.equal(locator({ hostAccess: true, ownerHome: '/owner', sessionId }), null);
  }
});

test("a confined Codex child resolves its own rollout", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-private-home-"));
  t.after(async () => { await fs.rm(home, { recursive: true, force: true }); });
  const sessionId = "88888888-8888-4888-8888-888888888888";
  const file = await writeCodexRollout(home, sessionId);
  const locator = codexUsageArtifactLocator({ hostAccess: false, usageHome: home, sessionId });
  assert.deepEqual(locator, { agentKind: "codex", root: home, sessionId });
  assert.equal(await resolveAgentUsageArtifact(locator), file);
});

test("a host-authority Codex child resolves its own rollout in the owner's history", async t => {
  const ownerHome = await fs.mkdtemp(path.join(os.tmpdir(), "codex-owner-home-"));
  t.after(async () => { await fs.rm(ownerHome, { recursive: true, force: true }); });
  const sessionId = "99999999-9999-4999-8999-999999999999";
  const mine = await writeCodexRollout(ownerHome, sessionId);
  // Another child's rollout shares the owner's history.
  await writeCodexRollout(ownerHome, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  const locator = codexUsageArtifactLocator({ hostAccess: true, ownerHome, sessionId });
  assert.deepEqual(locator, { agentKind: "codex", root: ownerHome, sessionId });
  assert.equal(await resolveAgentUsageArtifact(locator), mine,
    "the owner's home plus the session id names this child's own rollout");
});

test("a confined Qwen child resolves its own chat", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "qwen-private-home-"));
  t.after(async () => { await fs.rm(home, { recursive: true, force: true }); });
  const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const file = await writeQwenChat(home, sessionId);
  const locator = qwenUsageArtifactLocator({ hostAccess: false, usageHome: home, sessionId });
  assert.deepEqual(locator, { agentKind: "qwen", root: home, sessionId });
  assert.equal(await resolveAgentUsageArtifact(locator), file);
});

test("a host-authority Qwen child resolves its own chat in the owner's history", async t => {
  const ownerHome = await fs.mkdtemp(path.join(os.tmpdir(), "qwen-owner-home-"));
  t.after(async () => { await fs.rm(ownerHome, { recursive: true, force: true }); });
  const sessionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const mine = await writeQwenChat(ownerHome, sessionId);
  // Another child's chat shares the owner's history.
  await writeQwenChat(ownerHome, "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
  const locator = qwenUsageArtifactLocator({ hostAccess: true, ownerHome, sessionId });
  assert.deepEqual(locator, { agentKind: "qwen", root: ownerHome, sessionId });
  assert.equal(await resolveAgentUsageArtifact(locator), mine,
    "the owner's home plus the session id names this child's own chat");
});

test("a named owner session survives a large history without accepting ambiguous matches", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "qwen-large-owner-home-"));
  t.after(async () => { await fs.rm(home, { recursive: true, force: true }); });
  const sessionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const mine = await writeQwenChat(home, sessionId);
  const chats = path.dirname(mine);
  for (let start = 0; start < 4200; start += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, offset) =>
      fs.writeFile(path.join(chats, `unrelated-${start + offset}.jsonl`), "")));
  }
  const locator = qwenUsageArtifactLocator({ hostAccess: true, ownerHome: home, sessionId });
  assert.equal(await resolveAgentUsageArtifact(locator), mine);
  const duplicateDir = path.join(home, ".qwen", "projects", "other-project", "chats");
  await fs.mkdir(duplicateDir, { recursive: true });
  await fs.writeFile(path.join(duplicateDir, `${sessionId}.jsonl`), "");
  assert.equal(await resolveAgentUsageArtifact(locator), null, "a second matching session remains ambiguous");
});
