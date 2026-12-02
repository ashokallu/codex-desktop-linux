"use strict";

// Real renderer, synthetic inventory. No host bridge or provider traffic.
module.exports = function setupCouncilPreview() {
  const roles = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  const revision = "a".repeat(64);
  const agents = [
    ["muse", "Muse", "muse-wonder-full-1.0", "Muse Wonder Full 1.0", "max"],
    ["claude-code", "Claude Code", "sonnet", "Sonnet 5.5", "high"],
    ["codex-acp", "Codex CLI", "gpt-6.1-sol", "6.1 Sol", "xhigh"],
    ["opencode", "OpenCode", "xiaomi-token-plan-sgp/mimo-v2.6-flash", "MiMo V2.6 Flash", "max"],
  ].map(([kind, label, id, name, effort]) => ({ kind, label, eligible: true, status: "ready",
    catalogRevision: revision, runtimeRevision: revision,
    modelOptions: [{ id, label: name, effortOptions: [{ id: effort, label: effort }] }],
    capabilities: { readOnly: true, isolatedWorktree: true, nativeCurrentBranch: true },
    nativeWriteTuples: [{ modelId: id, effortId: effort, revision }] }));
  const policy = { loaded: true, roles: Object.fromEntries(roles.map(role => [role, {
    quorum: 1, width: 6, parallelAgents: 4, seats: agents.map((agent, i) => ({ agent: agent.kind,
      model: agent.modelOptions[0].id, "reasoning-effort": agent.modelOptions[0].effortOptions[0].id, rank: (i + 1) * 10 })) }])),
    defaults: agents.map((agent, i) => ({ kind: agent.kind,
    modelId: agent.modelOptions[0].id, effortId: agent.modelOptions[0].effortOptions[0].id,
    rank: (i + 1) * 10, roles })),
    roleSeats: roles.flatMap(role => agents.map((agent, i) => ({ role, kind: agent.kind,
      modelId: agent.modelOptions[0].id, effortId: agent.modelOptions[0].effortOptions[0].id, rank: (i + 1) * 10, order: i }))),
    turnPolicy: { revision,
    roles: Object.fromEntries(roles.map(role => [role, { quorum: 1, width: 6, parallelAgents: 4 }])) } };
  // Autopilot fixture: mirrors the host read, which reports Select all only while
  // every listed agent is selected. Preview-local state; no session or provider call.
  const autopilot = { enabled: false, allowAll: false, includeUnstarted: false, live: new Set(["muse", "claude-code"]), selected: new Set() };
  const autopilotKey = agent => JSON.stringify([agent.kind, agent.modelOptions[0].id, agent.modelOptions[0].effortOptions[0].id]);
  const autopilotRead = () => {
    const choices = agents.filter(agent => autopilot.includeUnstarted || autopilot.live.has(agent.kind)).map(agent => ({
      kind: agent.kind, modelId: agent.modelOptions[0].id, effortId: agent.modelOptions[0].effortOptions[0].id,
      targetMode: "read-only", accessMode: "ordinary", toolNetworkDisabled: false,
      liveSessionCount: autopilot.live.has(agent.kind) ? 1 : 0, selected: autopilot.selected.has(autopilotKey(agent)) }));
    return { conversationId: "fixture-council", enabled: autopilot.enabled, revision: "a".repeat(36), includeUnstarted: autopilot.includeUnstarted,
      allowAll: autopilot.enabled && autopilot.allowAll && choices.length > 0 && choices.every(choice => choice.selected), choices };
  };
  const autopilotSet = args => {
    autopilot.enabled = args.enabled === true; autopilot.allowAll = args.allowAll === true; autopilot.includeUnstarted = args.includeUnstarted === true;
    const listed = agents.filter(agent => autopilot.includeUnstarted || autopilot.live.has(agent.kind));
    const chosen = args.allowAll ? listed.map(autopilotKey) : args.choices.map(choice => JSON.stringify([choice.kind, choice.modelId, choice.effortId]));
    autopilot.selected = new Set(autopilot.enabled ? chosen : []);
    return { conversationId: "fixture-council", enabled: autopilot.enabled, revision: "a".repeat(36), conflict: false };
  };
  window.__codexLinuxAcpTaskUiBridge = { agents, eligibleAgents: agents, agentInventoryReady: true,
    readAutopilotMode: async () => autopilotRead(), setAutopilotMode: async args => autopilotSet(args),
    loadCouncilDefaults: async () => policy, refreshEligibleAgents: async () => {},
    readPlanAutoApproval: async () => ({ available: true, enabled: false, revision: '00000000-0000-4000-8000-000000000001' }),
    getGrantStatus: async () => ({ state: "none", threadId: "fixture-council", agents: [], observedAt: new Date().toISOString() }),
    prepareGrant: async () => { throw Error("Preview never grants access"); },
    abortGrant: async () => {}, grantCommit: async () => { throw Error("Preview never sends"); } };
  const picker = window.acpTurnPickerFactory();
  picker.Entry({ jsx: (_tag, props) => props, taskId: "fixture-council", projectRoot: "/fixture/project",
    submitKey: () => {} }).ref(document.getElementById("council"));
  window.setCouncilFixture = mode => {
    if (!["ready", "expired", "missing-write", "long-name", "checking", "granted", "access-error", "autopilot", "autopilot-empty", "empty-model"].includes(mode)) throw Error("Unknown council fixture");
    if (mode.startsWith("autopilot")) autopilot.live = new Set(mode === "autopilot-empty" ? [] : ["muse", "claude-code"]);
    agents[0].credentialExpiry = mode === "expired" ? { expiresAt: new Date(Date.now() - 60000).toISOString() } : null;
    agents[0].modelOptions[0].label = mode === "long-name" ? "ExceptionallyLongUnbrokenModelIdentifierForLayoutVerification0123456789" : "Muse Wonder Full 1.0";
    agents[0].nativeWriteTuples = mode === "missing-write" ? [] : [{ modelId: agents[0].modelOptions[0].id, effortId: "max", revision }];
    agents[0].capabilities.isolatedWorktree = mode !== "missing-write";
    const host = window.__codexLinuxAcpTaskUiBridge;
    host.agentInventoryReady = mode !== "checking";
    host.getGrantStatus = async () => {
      if (mode === "access-error") throw Error("Fixture host access unavailable");
      return { state: mode === "granted" ? "active" : "none", threadId: "fixture-council", turnId: "fixture-turn",
        agents: mode === "granted" ? [{ kind: "muse", modelId: agents[0].modelOptions[0].id, effortId: "max", targetMode: "isolated-worktree" }] : [], observedAt: new Date().toISOString() };
    };
    document.dispatchEvent(new CustomEvent("codex-acp-inventory-change"));
    if (mode === "empty-model") setTimeout(function () {
      // A choice added without a model is the state that shows "No model chosen".
      var settings = Array.from(document.querySelectorAll("[data-codex-acp-turn-picker] button")).find(function (button) { return button.textContent === "Show settings"; });
      if (settings) settings.click();
      var add = document.querySelector("[data-codex-acp-turn-picker] [data-acp-add-choice]");
      if (add) add.click();
    }, 0);
  };
};
