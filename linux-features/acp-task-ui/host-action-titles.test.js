"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { codexLinuxAcpActionTitle: title, codexLinuxAcpOpticsProjection: project,
  codexLinuxAcpRememberOptics: remember, applyAcpNativeToolOpticsSource,
  toolRuntimeSource, OPTICS_MARKER } = require("./host-agent-tools.js");
const { ROUTES } = require("./host-main-bridge.js");

function renderer() {
  const source = "var Z=P(),Gt=L({destinationHostId:x});function nativeRow(){return(0,Z.jsx)(`div`,{})}" +
    "function ir(){rr=[{namespace:_,render:tr,renderAgentActivityIcon:Bt,tool:p}]}" +
    "function Q(e){return en.find(t=>t.namespace===e.namespace&&t.tool===e.tool)}" +
    "function X(){en=[...Jt,...rr]}";
  const patched = applyAcpNativeToolOpticsSource(source);
  assert.notEqual(patched, source, "current signed spread registry is patched");
  const jsx = (type, props, key) => ({ type, props, key });
  return new Function("P", patched.slice(patched.indexOf(`/*${OPTICS_MARKER}*/`)) + ";return codexLinuxAcpNativeToolOptics;")(()=>({ jsx, jsxs: jsx }));
}
function payload(heading, role = "code-reviewer") {
  return { ok: true, child: { childId: "ct-test", agentKind: "pi", label: "[investigator] Old purpose",
    lastActivity: { messageId: "m-current" }, messages: [
      { messageId: "m-old", actor: "codex", text: "Old task" },
      { messageId: "m-current", actor: "codex", text: heading },
      { messageId: "m-reply", actor: "agent", text: "Reply is not a title" }],
    continuity: { history: [{ messageId: "m-current", role }, { messageId: "m-other", role: "workhorse" }] } } };
}
function textOf(node) {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join("");
  return node?.props ? textOf(node.props.children) : "";
}

test('grant-change activity renders the host comparison and unavailable history', () => {
  const render = renderer();
  const item = { tool: 'acp_get_grant_changes', completed: true, arguments: {}, result: {
    structuredContent: { ok: true, display: { title: 'ACP grant changed in 1 area',
      body: 'Test agent · model / high: changed\n  Process access: ordinary → trusted-full-host', agent: null } },
  } };
  const row = render(item, 'row');
  assert.match(textOf(row), /Check ACP grant changes/);
  assert.match(textOf(row), /Process access: ordinary → trusted-full-host/);
  item.result.structuredContent.display = { title: 'Previous ACP grant unavailable for comparison',
    body: 'The previous grant was not recorded; changes cannot be determined.', agent: null };
  assert.match(textOf(render(item, 'row')), /changes cannot be determined/);
  item.result.structuredContent = { ok: true, changes: { baseline: 'unavailable',
    notice: 'The previous grant is unavailable; changes cannot be determined.' } };
  assert.match(textOf(render(item, 'row')), /changes cannot be determined/);
});

test("action titles bound text and remove heading, controls and bidi without interpreting markup", () => {
  assert.equal(title("\n ## Fix proxy\nDetails"), "Fix proxy");
  assert.equal(title("Host-bound project context:\nMetadata\nTask:\n## Review changes\nMore"), "Review changes");
  assert.equal(title("Host-bound workspace context:\nNo project selected\nTask:\n## Write a script\nMore"), "Write a script");
  assert.equal(title("\u202e**bold** <img onerror='x'>\u2066\u0000"), "**bold** <img onerror='x'>");
  assert.equal(title("a".repeat(10000)).length, 120);
  assert.equal(title("a".repeat(118) + "😀 more"), "a".repeat(118) + "…");
  assert.equal(title("\u0085\u061c\u200e\u200fClean\u2029"), "Clean");
  assert.equal(title("a".repeat(65537)), null);
  assert.equal(title("\n \t"), null);
  assert.equal(title("---\nrole: investigator\ntakes: [investigation]\n---\n# Investigator"), null);
  assert.equal(title("Host-bound project context:\nContext\nTask:\n---\nrole: critic\n---\n# Critic"), null);
  assert.equal(title("---\n## Actual task\n---\nDetails"), "Actual task");
  assert.equal(title("\uFEFF---\n## Actual task"), "Actual task");
  // Internal role markers never reach a visible title.
  assert.equal(title("[role:workhorse]\nImplement the fix"), "Implement the fix");
  assert.equal(title("[role:workhorse] Implement the fix"), "Implement the fix");
  assert.equal(title("[role:workhorse]"), null);
  assert.equal(title("[task:critic] Judge the plan"), "Judge the plan");
  assert.equal(title("[critic]"), null);
  assert.equal(title("[investigator] Audit proxy"), "Audit proxy");
  assert.equal(title("[ROLE:Investigator]\r\n## Audit proxy"), "Audit proxy");
});

test("initial read titles use their purpose; follow-ups use only the current prompt", () => {
  const p = payload("---\nrole: investigator\n---\n# Investigator", "investigator");
  p.child.lastActivity.messageId = "m-old";
  p.child.messages[0].text = "Host-bound project context:\nContext\nTask:\n---\nrole: investigator\n---\n# Investigator";
  p.child.label = "[investigator] Audit proxy";
  assert.equal(project(p).actionTitle, "Audit proxy");
  p.child.label = "---";
  assert.equal(project(p).actionTitle, null, "an autogenerated divider label is not a title");
  p.child.label = "[investigator] Audit transfer";
  p.child.messages[0].text = "[Council transfer context]\nTask follows";
  assert.equal(project(p).actionTitle, "Audit transfer");
  p.child.label = "[investigator] Audit replacement";
  p.child.messages[0].text = "[Linked checkpoint replacement]\nTask follows";
  assert.equal(project(p).actionTitle, "Audit replacement");
  p.child.lastActivity.messageId = "m-current";
  assert.equal(project(p).actionTitle, null, "a role-brief follow-up has no task heading");
  p.child.messages[1].text = "Revise proxy audit\nDetails";
  assert.equal(project(p).actionTitle, "Revise proxy audit");
});

test("read title and role require exact same-result prompt identity", () => {
  const p = payload("## Current review");
  assert.equal(project(p).actionTitle, "Current review");
  assert.equal(project(p).councilRole, "code-reviewer");
  p.child.lastActivity.messageId = "m-absent";
  assert.equal(project(p).actionTitle, null);
  assert.equal(project(p).councilRole, null);
  p.child.lastActivity.messageId = "m-reply";
  assert.equal(project(p).actionTitle, null);
  const badRole = payload("Task", "invented-role");
  assert.equal(project(badRole).councilRole, null);
  badRole.child.continuity.history = Array(65).fill({ messageId: "m-current", role: "critic" });
  assert.equal(project(badRole).councilRole, null);
  badRole.child.messages = Array(10001).fill(badRole.child.messages[1]);
  assert.equal(project(badRole).actionTitle, null);
});

test("observe rows show the current task and role without exposing a transient child ID", () => {
  const observation = { ok: true, observation: { childId: "ct-test", agentKind: "claude-code",
    status: "running", actionTitle: "## Judge adapter upgrade investigation",
    councilRole: "critic" } };
  assert.equal(project(observation, "acp_observe_child_task").actionTitle,
    "Judge adapter upgrade investigation");
  const render = renderer();
  const item = { tool: "acp_observe_child_task", completed: false,
    arguments: { child_id: "ct-test" } };
  assert.equal(textOf(render(item, "row").props.children[0]),
    "ACP · Observe child task · Task details pending · ACP client");
  assert.doesNotMatch(textOf(render(item, "row").props.children[0]), /ct-test/);
  item.completed = true;
  item.result = { structuredContent: observation };
  assert.equal(textOf(render(item, "row").props.children[0]),
    "ACP · Observe child task · Role: Critic · Judge adapter upgrade investigation · claude-code");
  assert.match(textOf(render(item, "row")), /ct-test/);
  assert.equal(textOf(render(item, "compact")),
    "ACP · Observe child task · Role: Critic · Judge adapter upgrade investigation · claude-code");
});

test("a grouped observation has one descriptive row without child identifiers", () => {
  const render = renderer();
  const item = { tool: "acp_observe_child_task", completed: false,
    arguments: { child_ids: ["ct-first", "ct-second"] } };
  const summary = textOf(render(item, "row").props.children[0]);
  assert.equal(summary, "ACP · Wait for sessions · 2 sessions · ACP client");
  assert.doesNotMatch(summary, /ct-first|ct-second/);
});

test("send rows separate colored role and current request, never immutable follow-up purpose", () => {
  const render = renderer();
  const item = { tool: "acp_send_child_task", completed: true, arguments: {
    child_id: "ct-test", council_role: "code-reviewer", agent_kind: "pi", message: "## Verify proxy revision\nDetails" },
    result: { structuredContent: { ok: true, label: "[investigator] Old purpose" } } };
  const row = render(item, "row");
  assert.equal(textOf(row.props.children[0]), "ACP · Follow up · Role: Code reviewer · Verify proxy revision · pi");
  const badge = row.props.children[0].props.children.find(x => x?.props?.["aria-label"]);
  assert.equal(badge.props["aria-label"], "Role: Code reviewer");
  assert.match(badge.props.style.color, /color-mix/);
  assert.equal(row.props.children[0].props.children.find(x => x?.props?.dir === "auto").props.style.unicodeBidi, "isolate");
  assert.equal(textOf(render(item, "compact")), "ACP · Follow up · Role: Code reviewer · Verify proxy revision · pi");
  delete item.arguments.council_role;
  assert.doesNotMatch(textOf(render(item, "row").props.children[0]), /Role unavailable/);
  assert.doesNotMatch(textOf(render(item, "row").props.children[0]), /investigator|Old purpose/);
  delete item.arguments.child_id;
  item.arguments.purpose_label = "[planner] New plan";
  item.arguments.council_role = "planner";
  assert.equal(textOf(render(item, "row").props.children[0]), "ACP · Send message · Role: Planner · New plan · pi");
  item.arguments.purpose_label = "---";
  item.arguments.message = "---\nrole: planner\n---\n# Planner";
  assert.equal(textOf(render(item, "row").props.children[0]), "ACP · Send message · Role: Planner · pi");
  item.arguments.child_id = "ct-test";
  delete item.arguments.purpose_label;
  assert.equal(textOf(render(item, "row").props.children[0]), "ACP · Follow up · Role: Planner · pi");
  const cancel = { tool: "acp_cancel_child_task", completed: true, arguments: { child_id: "ct-test" } };
  assert.equal(textOf(render(cancel, "row").props.children[0]), "ACP · Cancel child task · ct-test");
  assert.equal(textOf(render(cancel, "compact")), "ACP · Cancel child task · ct-test");
});

test("per-call snapshots survive reload without historical title or role leakage", () => {
  const keys = ["__codexLinuxAcpNativeToolResults", "__codexLinuxAcpOpticsSeenScopes",
    "__codexLinuxAcpOpticsCacheDisabled", "__codexLinuxAcpChildIdentity", "localStorage"];
  const saved = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k));
  const stored = new Map();
  const scope = { hostId: "local", threadId: "task", turnId: "turn" };
  const render = renderer();
  try {
    for (const k of keys) delete globalThis[k];
    globalThis.localStorage = { getItem: k => stored.get(k), setItem: (k, v) => stored.set(k, v) };
    for (const [callId, heading] of [["call-1", "## First action"], ["call-2", "## Second action"]]) {
      remember({ contentItems: [{ type: "inputText", text: JSON.stringify(payload(heading)) }] },
        { callId, ...scope }, "acp_read_child_task");
    }
    delete globalThis.__codexLinuxAcpNativeToolResults;
    const item = { tool: "acp_read_child_task", completed: true, callId: "call-1", arguments: { child_id: "ct-test" } };
    const summary = context => textOf(render(item, "row", null, null, context).props.children[0]);
    assert.match(summary({ hostId: "local", threadId: "task" }), /Role: Code reviewer · First action/);
    item.callId = "call-2";
    assert.match(summary(scope), /Role: Code reviewer · Second action/);
    assert.match(summary({ ...scope, turnId: "other" }), /Action unavailable/);
    assert.match(summary({ ...scope, threadId: "other" }), /Action unavailable/);
    globalThis.__codexLinuxAcpChildIdentity = new Map([["task", new Map([["ct-test", { label: "[critic] New shared title" }]])]]);
    item.callId = "missing";
    assert.match(summary(scope), /New shared title/,
      "a task-scoped identity title is not historical call leakage");
    item.callId = "call-1";
    globalThis.__codexLinuxAcpOpticsSeenScopes.set("call-1", null);
    assert.match(summary(scope), /New shared title/);
    assert.doesNotMatch(summary(scope), /First action|Second action|\[critic\]/);
  } finally {
    keys.forEach((k, i) => { delete globalThis[k]; if (saved[i]) Object.defineProperty(globalThis, k, saved[i]); });
  }
});

test("generated tools retain read-only renderer authority while forwarding logical intents and inputs", async () => {
  const vm=require("node:vm"),context=vm.createContext({});
  new vm.Script(toolRuntimeSource({requestAsset:"request.js",requestExportName:"post",routes:ROUTES})).runInContext(context);
  new vm.Script(`codexLinuxAcpRequest=async()=>async(route,body)=>{globalThis.captured=body.params;return {ok:true,json:{childId:"ct_test"}};}`).runInContext(context);
  const definitions=new vm.Script('codexLinuxAcpToolDefinitions()').runInContext(context);
  const schema=definitions.find(d=>d.name==="acp_send_child_task").inputSchema;
  assert.equal(schema.properties.inputs.items.additionalProperties,false);
  assert.equal(schema.properties.inputs.maxItems,256);
  assert.equal(schema.properties.selection_group_id.maxLength,64);
  const call=input=>{context.input=input;return new vm.Script('codexLinuxAcpToolCall("codexSend",globalThis.input,{hostId:"local",threadId:"thread",turnId:"turn",callId:"call"})').runInContext(context);};
  const refused=await call({agent_kind:"codex-acp",message:"write",target_mode:"isolated-worktree",intent_id:"write"});
  assert.equal(JSON.parse(refused.contentItems[0].text).code,"unattested_source");assert.equal(context.captured,undefined);
  await call({agent_kind:"codex-acp",message:"inspect",intent_id:"stable",inputs:[],completion:"settled"});
  assert.equal(context.captured.intentId,"stable");assert.equal(context.captured.completion,"settled");assert.equal(context.captured.targetMode,"read-only");
  assert.equal(JSON.stringify(context.captured.inputs),"[]");
  await call({selection_group_id:"owner-bound",message:"inspect"});
  assert.equal(context.captured.selectionGroupId,"owner-bound");
  assert.equal(context.captured.agentKind,undefined);
});

function withChildIdentity(entries, run) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "__codexLinuxAcpChildIdentity");
  const previous = globalThis.__codexLinuxAcpChildIdentity;
  globalThis.__codexLinuxAcpChildIdentity = entries;
  try { return run(); } finally {
    if (had) globalThis.__codexLinuxAcpChildIdentity = previous;
    else delete globalThis.__codexLinuxAcpChildIdentity;
  }
}

test("follow-up rows name the task-scoped session and use the Sessions role badge", () => {
  const render = renderer();
  const item = { tool: "acp_send_child_task", completed: true, arguments: {
    child_id: "ct-workhorse", message: "[role:workhorse]\nImplement the review fix" } };
  const context = { hostId: "local", threadId: "task-follow" };
  withChildIdentity(new Map([["task-follow", new Map([["ct-workhorse", {
    agentKind: "deepseek", title: "Fix ACP Workbench confirmation, controls and duplicate buttons",
    role: "workhorse" }]])]]), () => {
    const row = render(item, "row", undefined, undefined, context);
    const summary = row.props.children[0];
    assert.equal(textOf(summary),
      "ACP · Follow up · Role: Workhorse · Fix ACP Workbench confirmation, controls and duplicate buttons · deepseek");
    assert.doesNotMatch(textOf(summary), /\[role:/, "visible title carries no raw role markup");
    assert.doesNotMatch(textOf(summary), /Implement the review fix/,
      "the current prompt heading does not replace the known session title");
    const badge = summary.props.children.find(part => part?.props?.["aria-label"] === "Role: Workhorse");
    assert.ok(badge, "role renders as the Sessions-style badge");
    assert.equal(badge.props.children, "Role: Workhorse");
    assert.match(badge.props.style.color, /color-mix\(in srgb,#4ade80 55%,CanvasText\)/);
    assert.equal(badge.props.style.border, "1px solid currentColor");
    assert.equal(badge.props.style.fontSize, "0.8em", "role badge is smaller than the tool title");
    assert.equal(badge.props.style.padding, "0 4px");
    const title = summary.props.children.find(part => part?.props?.dir === "auto");
    assert.equal(title.props.children, "Fix ACP Workbench confirmation, controls and duplicate buttons");
    assert.match(title.props.style.color, /color-mix\(in srgb,#4ade80 55%,CanvasText\)/,
      "session title is colored with the role identity");
    assert.equal(title.props.style.unicodeBidi, "isolate");
    // The expanded body still shows the real prompt; only the title is cleaned.
    assert.match(JSON.stringify(row), /\[role:workhorse\]\\nImplement the review fix/);
    const compact = render(item, "compact", undefined, undefined, context);
    assert.equal(textOf(compact),
      "ACP · Follow up · Role: Workhorse · Fix ACP Workbench confirmation, controls and duplicate buttons · deepseek");
  });
});

test("multiple same-provider same-role sessions keep distinct colored session titles", () => {
  const render = renderer();
  const identities = new Map([["ct-first", {
    agentKind: "deepseek", title: "Investigate and fix ACP auto-compact opt-in", role: "workhorse" }],
  ["ct-second", { agentKind: "deepseek", title: "Implement Saved connection and Failed turns filters",
    role: "workhorse" }]]);
  const context = { hostId: "local", threadId: "task-many" };
  withChildIdentity(new Map([["task-many", identities]]), () => {
    const rendered = ["ct-first", "ct-second"].map(childId => textOf(render({ tool: "acp_send_child_task",
      completed: true, arguments: { child_id: childId, agent_kind: "deepseek" } }, "compact",
      undefined, undefined, context)));
    assert.equal(rendered[0],
      "ACP · Follow up · Role: Workhorse · Investigate and fix ACP auto-compact opt-in · deepseek");
    assert.equal(rendered[1],
      "ACP · Follow up · Role: Workhorse · Implement Saved connection and Failed turns filters · deepseek");
    assert.notEqual(rendered[0], rendered[1], "same provider and role stay distinguishable by session title");
  });
});

test("legacy or missing session identity falls back without role markup", () => {
  const render = renderer();
  const context = { hostId: "local", threadId: "task-legacy" };
  // No identity record at all, and a marker-only follow-up prompt.
  withChildIdentity(undefined, () => {
    const bare = render({ tool: "acp_send_child_task", completed: true,
      arguments: { child_id: "ct-unknown", agent_kind: "muse", message: "[role:workhorse]" } },
      "compact", undefined, undefined, context);
    assert.equal(textOf(bare), "ACP · Follow up · Action unavailable · muse");
    assert.doesNotMatch(textOf(bare), /\[role:|workhorse/);
  });
  // Legacy cache entry that stored only the agent kind as a string.
  withChildIdentity(new Map([["task-legacy", new Map([["ct-legacy", "muse"]])]]), () => {
    const legacy = render({ tool: "acp_send_child_task", completed: true,
      arguments: { child_id: "ct-legacy", message: "[role:workhorse]\nImplement the Legacy fix" } },
      "compact", undefined, undefined, context);
    assert.equal(textOf(legacy), "ACP · Follow up · Implement the Legacy fix · muse");
    assert.doesNotMatch(textOf(legacy), /\[role:/);
  });
  // Legacy object entry with a sanitized label but no role metadata.
  withChildIdentity(new Map([["task-legacy", new Map([["ct-label",
    { agentKind: "muse", label: "[critic] New shared title" }]])]]), () => {
    const labelled = render({ tool: "acp_send_child_task", completed: true,
      arguments: { child_id: "ct-label" } }, "compact", undefined, undefined, context);
    assert.equal(textOf(labelled), "ACP · Follow up · New shared title · muse");
    assert.doesNotMatch(textOf(labelled), /\[critic\]|Role:/);
  });
});

test("an explicit call role wins over the session role badge", () => {
  const render = renderer();
  const context = { hostId: "local", threadId: "task-role" };
  withChildIdentity(new Map([["task-role", new Map([["ct-role", {
    agentKind: "deepseek", title: "Review the patch", role: "workhorse" }]])]]), () => {
    const summary = render({ tool: "acp_send_child_task", completed: true,
      arguments: { child_id: "ct-role", council_role: "critic" } }, "row",
      undefined, undefined, context).props.children[0];
    assert.match(textOf(summary), /Role: Critic · Review the patch/);
    assert.doesNotMatch(textOf(summary), /Role: Workhorse/);
  });
});
