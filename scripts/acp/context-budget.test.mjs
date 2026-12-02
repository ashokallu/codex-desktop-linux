import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";
const root = new URL("../../", import.meta.url);
const base = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/";
const read = (file) => readFileSync(new URL(file, root), "utf8");

test("the self-contained ACP entry stays within 16 KiB and routes rather than eagerly loading every reference", () => {
  const entry = read(base + "SKILL.md");
  assert.ok(Buffer.byteLength(entry) <= 16 * 1024, Buffer.byteLength(entry));
  assert.match(entry, /never the entire reference tree or all six briefs/);
  assert.match(entry.replace(/\s+/g, " "), /only the selected role's brief/);
  assert.match(entry, /--require-ready/);
  assert.match(entry, /Hash equality alone cannot replace lost instructions/);
  for (const [, target] of entry.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
    assert.ok(existsSync(new URL(base + target, root)), target);
  }
});

test("the unassigned parallel example dispatches the stored shared prompt without role fields", async () => {
  const entry = read(base + "SKILL.md");
  const direct = entry.split("## Direct ACP Calls\n")[1].split("## Context budget\n")[0];
  const example = /```js\n([\s\S]*?)\n```/.exec(direct)?.[1];
  assert.ok(example);
  assert.match(direct, /read the grant once for the current turn and\s+selection/);
  const sharedPrompt = "same assignment for each selected agent";
  let sent, stored;
  const tools = { mcp__codex_app__acp_send_child_task: async args => { sent = args; return { ok: true }; } };
  const run = new (Object.getPrototypeOf(async function () {}).constructor)("tools", "load", "store", "text", example);
  await run(tools, key => key === "shared-prompt" ? sharedPrompt : undefined,
    (key, value) => { stored = { key, value }; }, () => {});
  assert.equal(sent.message, sharedPrompt);
  assert.equal(sent.completion, "dispatch");
  assert.equal(sent.target_mode, "read-only");
  assert.ok(sent.intent_id);
  for (const key of ["council_role", "phase_id", "source_revision"]) assert.equal(Object.hasOwn(sent, key), false);
  assert.deepEqual(stored, { key: "dispatch-1", value: { ok: true } });
});

test("the grouped wait example reports readiness without printing child identifiers", async () => {
  const direct = read(base + "SKILL.md").split("## Direct ACP Calls\n")[1].split("## Context budget\n")[0];
  const examples = [...direct.matchAll(/```js\n([\s\S]*?)\n```/g)].map(match => match[1]);
  assert.equal(examples.length, 2);
  let requested, stored, displayed;
  const tools = { mcp__codex_app__acp_observe_child_task: async args => {
    requested = args;
    return { structuredContent: { wakeReason: "ready", observations: [
      { childId: "ct_private", agentKind: "example", ready: true, wakeReason: "terminal" },
    ] } };
  } };
  const run = new (Object.getPrototypeOf(async function () {}).constructor)("tools", "load", "store", "notify", examples[1]);
  await run(tools, () => ["ct_private", "ct_other"], (key, value) => { stored = { key, value }; }, text => { displayed = text; });
  assert.deepEqual(requested, { child_ids: ["ct_private", "ct_other"], until_ready: true });
  assert.equal(stored.key, "ready-batch");
  assert.equal(JSON.parse(displayed).ready[0].ready, true);
  assert.doesNotMatch(displayed, /ct_private|ct_other/);
});

test("instruction reuse requires retained constraints and does not cache authority", () => {
  const budget = read(base + "references/context-budget.md").replace(/\s+/g, " ");
  for (const guard of [/Hash equality alone|A hash alone/, /Missing checkpoints/, /changed sources/,
    /lost active sections require a targeted reload/, /Refresh mutable grants, admissions, state and verdicts live/,
    /Never approve from an excerpt/, /not.*future model behavior/]) assert.match(budget, guard);
  const recovery = read(".codex/skills/work-orchestration/references/bootstrap-state-and-conflict.md").replace(/\s+/g, " ");
  assert.match(recovery, /task-bound instruction ledger/);
  assert.match(recovery, /mandatory constraints/);
  assert.match(recovery, /Reload missing, changed or incomplete active sections before acting/);
  assert.match(recovery, /compaction alone does not require a full-tree reload/);
});

test("bundled skills carry portable progress, memory and bounded-read guidance", () => {
  const acp = read(base + "references/context-budget.md");
  const desktopBase = "plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/";
  const desktopEntry = read(desktopBase + "SKILL.md");
  const desktop = read(desktopBase + "references/context-and-progress.md");
  assert.match(desktopEntry, /references\/context-and-progress\.md/);
  for (const guidance of [acp, desktop]) {
    assert.match(guidance, /desktop_memory_search/);
    assert.match(guidance, /desktop_task_list_(?:read|update)|Desktop task list/);
    assert.match(guidance, /1 KiB/);
    assert.match(guidance, /4,096 output tokens/);
    assert.doesNotMatch(guidance, /scripts\/read-bounded\.mjs/);
  }
  for (const plugin of ["acp-client", "computer-use"]) {
    const manifest = JSON.parse(read(`plugins/openai-bundled/plugins/${plugin}/.codex-plugin/plugin.json`));
    assert.equal(manifest.skills, "./skills/");
  }
});

test("ACP tool descriptions preserve history_view guidance within the byte budget", () => {
  const source = read("linux-features/acp-task-ui/host-agent-tools.js");
  const descriptions = new Map([...source.matchAll(/name:"(acp_[a-z_]+)",description:"([^"\\]*(?:\\.[^"\\]*)*)"/g)]
    .map(([, name, description]) => [name, JSON.parse('"' + description + '"')]));
  const readChild = descriptions.get("acp_read_child_task");
  assert.match(readChild, /history_view messages reads journal/);
  assert.match(readChild, /timing gives timestamps/);
  assert.match(readChild, /history_limit, message_actor, max_reply_bytes/);
  assert.match(readChild, /detailsRequired or entriesOmitted means evidence is NOT delivered/);
  const total = [...descriptions.values()].reduce((n, value) => n + Buffer.byteLength(value), 0);
  // O-1 (P6-01/P6-02): the seven round-1 contract descriptions cost 334 B to
  // restore and the one-click idempotency guidance adds 170 B, so the 19-tool
  // total is 9670 B. The 9.5 KiB (9728) cap retains 58 B of headroom above
  // the 50 B floor for the next edit.
  assert.ok(total <= 9728, `${total} decoded description bytes exceed 9728`);
  assert.ok(9728 - total >= 50, `${9728 - total} bytes of headroom is too thin for the next edit`);
});

test("canonical instruction mirrors remain byte-identical with bounded source-only entry cost", () => {
  const files = ["work-orchestration/SKILL.md", "work-orchestration/references/bootstrap-state-and-conflict.md",
    "work-orchestration/references/routing-policy.md",

    "codex-desktop-custom-build/SKILL.md", "codex-desktop-custom-build/references/shared.md",
    "codex-desktop-custom-build/references/routing-policy.md"];
  for (const file of files) for (const mirror of [".agents", ".claude"]) {
    assert.equal(read(`${mirror}/skills/${file}`), read(`.codex/skills/${file}`), `${mirror}/${file}`);
  }
  assert.ok(Buffer.byteLength(read(".codex/skills/work-orchestration/SKILL.md")) <= 28 * 1024);
  assert.ok(Buffer.byteLength(read(".codex/skills/codex-desktop-custom-build/SKILL.md")) <= 16 * 1024);
  assert.match(read(".codex/skills/codex-desktop-custom-build/SKILL.md"), /references\/routing-policy\.md/);
  assert.match(read(".codex/skills/codex-desktop-custom-build/references/routing-policy.md"), /For source-only diagnosis/);
  assert.match(read(".codex/skills/work-orchestration/SKILL.md"), /references\/routing-policy\.md/);
  assert.match(read(".codex/skills/work-orchestration/references/routing-policy.md"), /Do not preload future specialists/);
});
