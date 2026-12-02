"use strict";

// Serialized into a provider-free page by scripts/ui/preview.cjs.
module.exports = function setupAcpPreview() {
  const task = "fixture-task", turn = "fixture-turn-id", previousTurn = "fixture-previous-turn";
  let mode = "ready";
  const children = [
    { childId: "ct_fixture_muse", agentKind: "muse", label: "[code-reviewer] Source timing review",
      parentTaskId: task, originTurnId: turn, status: "running", targetMode: "read-only",
      modelId: "muse-spark-1.3", effortId: "max", target: "/workspace", progress: { status: "idle" },
      usageUsd: 1, usageSource: "provider-reported",
      // Artifact tier present: normalized buckets plus the agent-reported pair.
      usageTokens: { agentReportedTokens: 132871, agentReportedWindowTokens: 1048576,
        inputTokens: 2165, outputTokens: 1504, reasoningTokens: 789,
        cacheReadTokens: 130706, cacheWriteTokens: 0,
        source: "acp-usage-update+agent-artifact", observedAt: "2026-10-10T11:56:35.795Z" } },
    { childId: "ct_fixture_grok", agentKind: "grok-build", label: "[code-reviewer] Review qualification boundaries",
      parentTaskId: task, originTurnId: turn, status: "running", targetMode: "read-only",
      modelId: "grok-4.7", effortId: "xhigh", target: "/workspace", progress: { status: "idle" },
      usageUsd: 1, usageSource: "provider-reported",
      // Wire tier only: the agent reported a token count but no breakdown.
      usageTokens: { agentReportedTokens: 48700, agentReportedWindowTokens: 262144,
        source: "acp-usage-update", observedAt: "2026-10-10T11:56:35.795Z" } },
    { childId: "ct_fixture_pi", agentKind: "pi", label: "[code-reviewer] Measure cache reuse",
      parentTaskId: task, originTurnId: turn, status: "running", targetMode: "read-only",
      modelId: "pi-kimi-coding", effortId: "high", target: "/workspace", progress: { status: "idle" },
      usageUsd: 1, usageSource: "provider-reported",
      // Artifact tier with a cache write, so the cache-read share and the
      // separate cache-write metric are both visible. The numbers are the
      // Pi session breakdown the owner supplied.
      usageTokens: { agentReportedTokens: 14417882, agentReportedWindowTokens: 1048576,
        inputTokens: 434774, outputTokens: 110468,
        cacheReadTokens: 13872640, cacheWriteTokens: 20480,
        source: "acp-usage-update+agent-artifact", observedAt: "2026-10-10T11:56:35.795Z" },
      // The request-rate summary of the same artifact: a request rate, not a
      // decode rate.
      usageSpeed: { meanTokensPerSecond: 58.9, medianTokensPerSecond: 83.2, requestCount: 12,
        source: "agent-artifact", observedAt: "2026-10-10T11:56:35.795Z" } },
  ];
  const event = { messageId: "m_fixture_message_id", method: "session/prompt", actor: "codex",
    stage: "complete", at: "2026-10-10T11:56:35.795Z", sourceTurnId: turn, sourceCallId: "fixture-tool-call-id" };
  const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
  const timing = { lastMessageAt: ago(5), lastMessageActor: "agent", lastPromptAt: ago(8), lastReplyAt: ago(5) };
  children.forEach(child => Object.assign(child, { activityState: "idle", messageTiming: timing,
    catalogRevision: "a".repeat(64), runtimeRevision: "b".repeat(64),
    progress: { kind: "status", status: "idle", observedAt: ago(5) },
    council: { version: 1, assignments: [{ role: "code-reviewer", turnId: turn, current: true }] } }));
  const activityChildren = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"].map((role, index) => ({
    ...children[index % 2], childId: "ct_activity_" + role, label: "[" + role + "] " +
      ["Inspect session recovery", "Plan boundary checks", "Review proposed workflow", "Implement activity view", "Assess design evidence", "Review final changes"][index],
    originTurnId: "older-turn", turnIds: [turn], messageTiming: timing,
    activityState: index === 0 || index === 2 ? "working" : "idle",
    progress: index === 0 || index === 2 ? { kind: "tool-call", title: "Read source", status: "completed", observedAt: ago(1) } :
      { kind: "status", title: "Waiting for follow-up", status: "idle", observedAt: ago(5 + index) },
    council: { version: 1, assignments: [{ role, turnId: turn, current: true }] },
  })).concat([{ ...children[0], childId: "ct_activity_old", originTurnId: "older-turn", council: null },
    { ...children[0], childId: "ct_activity_legacy", label: "[planner] Legacy session", council: null,
      activityState: "unknown", messageTiming: null }]);
  const sessionStates = [
    { childId: "ct_state_working", label: "[workhorse] Current implementation", activityState: "working", progress: { status: "running" } },
    { childId: "ct_state_idle", label: "[architect] Ready for follow-up" },
    { childId: "ct_state_stale", label: "[critic] Saved waiting session", activityObservedAt: ago(2), originTurnId: "older-turn" },
    { childId: "ct_state_retained", label: "[workhorse] Failed turn with retained session", lastActivity: { ...event, stage: "failed-after-response" } },
    { childId: "ct_state_cancelled", label: "[planner] Cancelled session", status: "cancelled" },
    { childId: "ct_state_failed", label: "[workhorse] Failed session", status: "failed" },
    { childId: "ct_state_completed", label: "[investigator] Completed session", status: "succeeded" },
  ].map(item => ({ ...children[0], council: null, usageUsd: 1, usageSource: "provider-reported", ...item }));
  // Collapsed-card rows: a long task name that must stay whole, a fresh working session,
  // a stale request-driven session, a retained failure and a completed session, so each
  // row and each state can be read at a wide and a narrow width.
  const cardRows = () => [
    { ...children[0], childId: "ct_rows_fresh", label: "[investigator] Improve ACP agent readiness across every collapsed session card while the long task name keeps wrapping whole instead of truncating for reviewers",
      status: "running", activityState: "working", activityObservedAt: new Date().toISOString(), council: null,
      usageSpeed: { meanTokensPerSecond: 64.2, medianTokensPerSecond: 71.0, requestCount: 8,
        source: "agent-artifact", observedAt: ago(1) },
      messageTiming: { lastMessageAt: ago(1), lastMessageActor: "agent", lastPromptAt: ago(2), lastReplyAt: ago(1) } },
    { ...children[0], childId: "ct_rows_stale", label: "[planner] Review qualification boundaries", status: "running", activityState: "working",
      activityObservedAt: ago(10), council: null, agentKind: "grok-build", modelId: "grok-4.7", effortId: "xhigh",
      messageTiming: { lastMessageAt: ago(10), lastMessageActor: "request", lastPromptAt: ago(10), lastReplyAt: ago(12) } },
    { ...children[0], childId: "ct_rows_presession_cancel", label: "[critic] Startup cancelled before session",
      status: "cancelled", hasSessionBinding: false, effortId: "", council: null,
      lastActivity: { ...event, stage: "recorded", prelaunchInterrupted: true },
      messageTiming: null, activityObservedAt: ago(4) },
    { ...children[0], childId: "ct_rows_retained", label: "[workhorse] Failed turn with retained session", council: null,
      lastActivity: { ...event, stage: "failed-after-response" } },
    { ...children[0], childId: "ct_rows_done", label: "[investigator] Completed session", status: "succeeded", council: null },
  ];
  // Resume fixtures: failed/cancelled WITH a stored binding enable "Resume
  // session"; the completed/session-retained rows carry no binding and the
  // unavailable row is reconciliation-required (suggest replacement).
  const resumableFixtureIds = new Set(["ct_state_failed", "ct_state_cancelled",
    "ct_fixture_failed", "ct_fixture_cancelled"]);
  const filterFixtures = [
    { ...children[0], childId: "ct_fixture_failed", label: "[workhorse] Failed implementation", status: "failed" },
    { ...children[0], childId: "ct_fixture_cancelled", label: "[workhorse] Cancelled older attempt", status: "cancelled", originTurnId: "older-turn" },
    { ...children[0], childId: "ct_fixture_unavailable", label: "[workhorse] Unavailable writer", status: "reconciliation-required" },
    { ...children[0], childId: "ct_fixture_retained", label: "[architect] Retained failed turn", originTurnId: "older-turn",
      turnIds: [turn], lastActivity: { ...event, stage: "failed-unconfirmed" } },
    { ...children[0], childId: "ct_fixture_success", label: "[workhorse] Successful implementation", status: "succeeded" },
  ];
  const retainedTurnFixtures = [
    ...Array.from({ length: 7 }, (_, index) => {
      const turnTag = "turn-retained-" + String(index + 1).padStart(2, "0");
      return {
        ...children[index % children.length],
        childId: "ct_retained_" + String(index + 1).padStart(2, "0"),
        label: "[workhorse] Retained turn " + (index + 1) + " pass",
        originTurnId: turnTag,
        turnIds: [turnTag],
        status: index % 2 === 0 ? "failed" : "cancelled",
        usageSpeed: { meanTokensPerSecond: 41.5 + index * 4.2, medianTokensPerSecond: 44.0, requestCount: 6 + index,
          source: "agent-artifact", observedAt: ago(15 + index) },
      };
    }),
    {
      ...children[1],
      childId: "ct_retained_noturn",
      label: "[workhorse] Direct panel session with no turn",
      originTurnId: null,
      turnIds: [],
      lastActivity: { ...event, sourceTurnId: null, stage: "complete" },
      status: "failed",
      council: null,
    },
  ];
  retainedTurnFixtures.forEach(item => resumableFixtureIds.add(item.childId));
  const statusGroupFixtures = [
    { ...children[0], childId: "ct_sg_starting", label: "[investigator] Starting probe", status: "starting", activityState: "starting" },
    { ...children[0], childId: "ct_sg_working", label: "[workhorse] Active author pass", status: "running", activityState: "working" },
    { ...children[1], childId: "ct_sg_idle", label: "[planner] Fresh idle check", status: "running", activityState: "idle" },
    { ...children[2], childId: "ct_sg_waiting", label: "[architect] Waiting on owner follow-up", status: "running",
      activityState: "unknown", activityObservedAt: ago(2), progress: { status: "idle", observedAt: ago(2) } },
    { ...children[0], childId: "ct_sg_recovering", label: "[code-reviewer] Recovering session", status: "running",
      automaticResume: { status: "attempting", attempts: 2, maxAttempts: 5 } },
    { ...children[0], childId: "ct_sg_failed", label: "[workhorse] Failed task session", status: "failed" },
    { ...children[1], childId: "ct_sg_cancelled_presession", label: "[critic] Pre-session cancelled launch", status: "cancelled",
      hasSessionBinding: false, effortId: "", lastActivity: { ...event, stage: "recorded", prelaunchInterrupted: true } },
    { ...children[1], childId: "ct_sg_cancelled", label: "[critic] Cancelled session", status: "cancelled",
      binding: { sessionId: "sess_sg_cancelled" } },
    { ...children[2], childId: "ct_sg_succeeded", label: "[investigator] Completed verification", status: "succeeded" },
    { ...children[0], childId: "ct_sg_unavailable", label: "[workhorse] Unavailable session", status: "reconciliation-required" },
  ];
  const fixturePool = [...children, ...sessionStates, ...filterFixtures, ...retainedTurnFixtures, ...statusGroupFixtures];
  // The queued follow-ups the panel renders. The bridge serves the exact text
  // of a queued item, so the row's edit control opens the real message.
  const followupItems = [
    { messageId: "fu_fixture_q1", text: "Review cache write efficiency and report stats",
      state: "queued", delivery: "queued", queuedAt: ago(12), position: 1, queueLength: 2,
      waitingFor: { kind: "active-prompt", messageId: "m_fixture_active_prompt", since: ago(23) } },
    { messageId: "fu_fixture_q2", text: "Report the follow-up delivery state to the owner",
      state: "queued", delivery: "queued", queuedAt: ago(4), position: 2, queueLength: 2,
      waitingFor: { kind: "active-prompt", messageId: "m_fixture_active_prompt", since: ago(23) } }
  ];
  const followupStates = [
    "followup-sending",
    "followup-queued",
    "followup-delivered",
    "followup-failed",
    "followup-uncertain",
    "followup-interrupted-not-dispatched",
    "followup-interrupted-uncertain",
    "followup-reply",
    "followup-steer",
  ];
  const allModes = [
    "ready", "loading", "empty", "error", "unconfirmed", "failed",
    "filters", "activity", "session-states", "last-turn", "acp-off", "stale", "cost-groups", "cost-collapsed", "retained-turns-resume", "status-groups", "card-rows", "card-rows-narrow", "stale-saved", "stale-saved-error", "stale-saved-dup", "stale-saved-recover", "busy-refresh", "stale-actions", ...followupStates
  ];
  // Stored-only fallback fixture. The first load lists 128 sessions with two
  // architects in the current turn. The next refresh fails, and the panel's
  // stored-only request then adds a third architect absent from that list. The
  // variants cover a stored failure, a duplicate and a foreign-parent entry, and a
  // recovery to the plain list.
  const savedFallback = { loads: 0, storedCalls: 0 };
  window.savedFallbackStats = savedFallback;
  const savedSession = index => ({ ...children[0], childId: "ct_saved_" + index,
    label: "[workhorse] Saved session " + index, originTurnId: "older-turn", status: "succeeded",
    council: null, activityState: "unknown", activityObservedAt: null });
  const savedBase = () => [
    { ...children[0], childId: "ct_saved_architect_a", label: "[architect] Architect planning review of the activity panel",
      originTurnId: turn, status: "running", council: null, activityState: "idle", activityObservedAt: ago(1) },
    { ...children[0], childId: "ct_saved_architect_b", label: "[architect] Architect boundary review",
      originTurnId: turn, status: "running", council: null, activityState: "idle", activityObservedAt: ago(1) },
    ...Array.from({ length: 126 }, (_, index) => savedSession(index + 1)),
  ];
  const savedArchitect = () => ({ ...children[0], childId: "ct_saved_architect_c",
    label: "[architect] Architect native task-thread orchestration", originTurnId: turn, status: "running",
    council: null, activityState: "unknown", activityObservedAt: null });
  function savedFallbackResult(payload) {
    if (payload && payload.storedFallback === true) {
      savedFallback.storedCalls += 1;
      if (mode === "stale-saved-error") throw new Error("Stored activity unavailable");
      const base = savedBase();
      const extra = [savedArchitect()];
      if (mode === "stale-saved-dup") {
        // A duplicate of a listed child must not replace it, and a child bound to
        // another task must not join this list.
        extra.push({ ...base[0], status: "succeeded" });
        extra.push({ ...base[0], childId: "ct_saved_foreign", parentTaskId: "other-task" });
      }
      return { children: base.concat(extra), storedOnly: true };
    }
    savedFallback.loads += 1;
    if (mode !== "stale-saved-recover" && savedFallback.loads > 1) throw new Error("Host temporarily unavailable");
    return { children: savedBase() };
  }
  // A single live refresh: the first list succeeds, and the next one fails. In busy mode the
  // failure is the host STORE_BUSY refusal, which must not start a stored-only request.
  const refreshOnce = { loads: 0 };
  function refreshOnceFixture(payload) {
    if (payload && payload.storedFallback === true) {
      savedFallback.storedCalls += 1;
      throw new Error("Stored activity unavailable");
    }
    refreshOnce.loads += 1;
    if (refreshOnce.loads === 1) return { children: savedBase() };
    if (mode === "busy-refresh") return { error: "child tasks could not be listed: store busy", code: "STORE_BUSY" };
    throw new Error("Host temporarily unavailable");
  }
  window.fixtureReads = 0;
  // Cost-group fixture: two roles, usage on most sessions, and one session with no usage,
  // so grouped cost cards show every measurement and the not-reported path.
  const costRoles = ["investigator", "workhorse"];
  const costGroupFixture = (item, index) => ({
    council: { version: 1, assignments: [{ role: costRoles[index % costRoles.length], turnId: turn, current: true }] },
    usageUsd: 0.4 + index * 0.1, usageSource: "provider-reported",
    usageTokens: index % 3 === 2 ? undefined : { inputTokens: 2165 + index * 311, outputTokens: 1504 + index * 97,
      reasoningTokens: 789 + index * 50, cacheReadTokens: 130706 + index * 1000, cacheWriteTokens: 0,
      source: "acp-usage-update", observedAt: "2026-10-10T11:56:00Z" },
    usageSpeed: index % 2 ? undefined : { meanTokensPerSecond: 58.9 + index, medianTokensPerSecond: 83.2, requestCount: 12 + index,
      source: "agent-artifact", observedAt: "2026-10-10T11:56:00Z" },
  });
  window.__codexLinuxAcpTaskUiBridge = {
    // ACP off keeps the saved snapshot, so the resume section shows the ACP-off explanation.
    get acpEnabled() { return mode === "acp-off" ? false : undefined; },
    get supportsSteering() { return mode === "followup-steer"; },
    get supportsQueueing() { return mode === "followup-steer" || mode === "followup-queued"; },
    get agents() {
      return ["muse", "grok-build", "pi"].map(kind => ({
        kind,
        dispatchCapabilities: {
          followUps: {
            steer: mode === "followup-steer",
            queue: mode === "followup-steer" || mode === "followup-queued",
          }
        },
        capabilities: {
          steering: mode === "followup-steer",
          queueing: mode === "followup-steer" || mode === "followup-queued",
        }
      }));
    },
    list: async (payload) => {
      if (String(mode).startsWith("stale-saved")) return savedFallbackResult(payload);
      if (mode === "busy-refresh" || mode === "stale-actions") return refreshOnceFixture(payload);
      // "stale" fails after a successful load, so the last known list stays on screen.
      if (mode === "error" || mode === "stale") throw new Error("Host temporarily unavailable");
      if (mode === "loading") return new Promise(() => {});
      const items = mode === "empty" ? [] : (mode === "card-rows" || mode === "card-rows-narrow") ? cardRows() : mode === "last-turn" ? [
        { ...children[0], childId: "ct_fixture_previous_closed", label: "[workhorse] Previous unavailable session",
          originTurnId: previousTurn, status: "reconciliation-required", council: null },
        { ...children[1], childId: "ct_fixture_previous_reused", label: "[workhorse] Previous reused session",
          originTurnId: "older-turn", turnIds: [previousTurn], council: null },
        children[2],
      ] : mode === "session-states" ? sessionStates : mode === "status-groups" ? statusGroupFixtures : mode === "retained-turns-resume" ? retainedTurnFixtures : mode === "activity" ? activityChildren : mode === "filters" ? children.concat(filterFixtures
      ).map(item => ({ ...item, usageUsd: 1, usageSource: "provider-reported" })) : mode === "followup-steer" ? children.map(item => ({
        ...item,
        activityState: "working",
        progress: { status: "running", kind: "working", title: "Review in progress" },
        dispatchCapabilities: { followUps: { steer: true, queue: true } },
        supportsSteering: true,
        supportsQueueing: true,
      })) : mode === "followup-queued" ? children.map(item => ({
        ...item,
        activityState: "working",
        progress: { status: "running", kind: "working", title: "Review in progress" },
        followUpCapabilities: { steering: false, queue: true },
        supportsQueueing: true,
      })) : children.map(item => ({ ...item,
        lastActivity: { ...event, stage: mode === "unconfirmed" ? "local-write-unconfirmed" : "complete" },
        status: mode === "failed" ? "reconciliation-required" : "running",
        progress: mode === "failed" ? { title: "Session needs reconciliation", status: "error" } : item.progress }));
      return { costSummary: { knownUsd: 0, reportedChildren: 0, unreportedChildren: items.length, complete: !items.length },
        children: items.map((item, index) => ({ ...item, ...((mode === "cost-groups" || mode === "cost-collapsed") ? costGroupFixture(item, index) : {}), activityObservedAt: item.activityObservedAt ?? new Date(Date.now()).toISOString() })) };
    },
    read: async ({ childId }) => {
      window.fixtureReads++;
      const found = fixturePool.find(item => item.childId === childId) ||
        children.find(item => item.childId === childId);
      const base = found || children[0];
      const binding = resumableFixtureIds.has(childId)
        ? { sessionId: "sess_" + childId, jobId: "job_" + childId,
            connectionId: "conn_" + childId, coreInstanceId: "core_" + childId }
        : undefined;
      const status = mode === "failed" && !resumableFixtureIds.has(childId)
        ? "reconciliation-required" : base.status;
      return {
        child: { ...base, childId, status,
          ...(mode === "followup-steer" ? { activityState: "working", dispatchCapabilities: { followUps: { steer: true, queue: true } }, supportsSteering: true, supportsQueueing: true } :
             mode === "followup-queued" ? { activityState: "working", followUpCapabilities: { steering: false, queue: true } } : {}),
          ...(binding ? { binding } : {}),
          activity: [{ ...event, stage: mode === "unconfirmed" ? "local-write-unconfirmed" : "complete" }],
          messages: [{ messageId: event.messageId, actor: "codex", createdAt: event.at,
            text: "Review model timing and qualification boundaries. Keep this fixture read-only." },
          { messageId: "m_fixture_reply", actor: "agent", createdAt: "2026-10-10T11:57:08.042Z",
            text: "## Fixture reply\n\n- Overlapping background tools must not inflate the **estimated rate**.\n- Raw HTML such as <b>this</b> stays literal text.\n\n```\nrate = tokens / activeSeconds\n```" }] },
        followUps: mode === "followup-queued" ? {
          schema: 1,
          queueLength: 2,
          draining: false,
          state: "queued",
          blocked: { kind: "active-prompt", messageId: "m_fixture_active_prompt", since: ago(23) },
          items: followupItems,
          recent: [
            { messageId: "fu_fixture_q1", text: "Review cache write efficiency and report stats", state: "queued", delivery: "queued" }
          ]
        } : undefined
      };
    },
    readQueuedFollowUpText: async ({ messageId }) => {
      const item = followupItems.find(entry => entry.messageId === messageId);
      if (!item) return { text: "", textComplete: false };
      return { text: item.text, textBytes: item.text.length, textComplete: true,
        revision: "fixture-revision-" + messageId, state: item.state, delivery: item.delivery,
        queuedAt: item.queuedAt, position: item.position, queueLength: item.queueLength,
        waitingFor: item.waitingFor };
    },
    editQueuedFollowUp: async ({ messageId, message }) => {
      const item = followupItems.find(entry => entry.messageId === messageId);
      if (item && typeof message === "string") item.text = message;
      return { edited: true };
    },
    deleteQueuedFollowUp: async ({ messageId }) => ({ deleted: true }),
    cancel: async (payload) => ({ ok: true, json: { childId: payload && payload.childId, status: "cancelling" } }),
    send: async (payload) => {
      const isSteer = payload && (payload.steer || payload.queue || mode === "followup-steer" || mode === "followup-queued");
      if (mode === "followup-failed") {
        return { error: "Host transport rejected the write" };
      }
      return {
        childId: payload.childId || "ct_fixture_muse",
        status: "running",
        delivery: isSteer ? "queued" : "delivered",
        queued: !!isSteer,
        steered: !!payload?.steer,
        messageId: "m_fixture_followup_" + Date.now(),
      };
    },
  };
  const factory = window.acpTaskInlineFactory();
  factory.Entry({ conversationId: task, entries: [{ turn: { turnId: previousTurn, status: "completed" } },
    { turn: { turnId: turn, status: "completed" } }],
    jsx: (_tag, props) => props }).ref(document.getElementById("activity"));
  window.setFixture = next => {
    if (!allModes.includes(next)) throw new Error("Unknown ACP fixture: " + next);
    mode = next;
    document.dispatchEvent(new CustomEvent("codex-acp-child-change", { detail: { taskId: task } }));
  };
  window.setPreviewState = async next => {
    window.setFixture(next);
    if (next === "acp-off") {
      const details = document.querySelector("[data-acp-resume-details]");
      if (details) details.open = true;
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    if (next === "cost-groups" || next === "cost-collapsed") {
      const byRole = document.querySelector('input[aria-label="Group by role"]');
      if (byRole && !byRole.checked) { byRole.checked = true; byRole.dispatchEvent(new Event("change")); }
      const costDetails = document.querySelector("[data-acp-cost-details]");
      if (costDetails) costDetails.open = true;
      if (next === "cost-collapsed") {
        const collapseBtn = document.querySelector("[data-acp-cost-toolbar] button:nth-child(2)");
        if (collapseBtn) collapseBtn.click();
      }
    } else if (next === "retained-turns-resume") {
      const resumeDetails = document.querySelector("[data-acp-resume-details]");
      if (resumeDetails) resumeDetails.open = true;
      const allTurnsRadio = document.querySelector('input[value="all"]');
      if (allTurnsRadio && !allTurnsRadio.checked) { allTurnsRadio.checked = true; allTurnsRadio.dispatchEvent(new Event("change")); }
    } else if (next === "status-groups") {
      const byStatus = document.querySelector('input[aria-label="Group by status"]');
      if (byStatus && !byStatus.checked) { byStatus.checked = true; byStatus.dispatchEvent(new Event("change")); }
      const closedBtn = Array.from(document.querySelectorAll("button")).find(btn => /^Show closed/.test(btn.textContent || ""));
      if (closedBtn && !closedBtn.disabled) closedBtn.click();
    }
    document.getElementById("activity").style.maxWidth = next === "card-rows-narrow" ? "300px" : "";
    const last = document.querySelector('[aria-label="Show only ACP sessions for the last turn"]');
    const lastSelected = last && (last.getAttribute("aria-pressed") === "true" || last.checked === true);
    if (last && lastSelected !== (next === "last-turn")) last.click();
    const topDetails = document.querySelector("#activity details");
    if (topDetails) topDetails.open = true;
    const card = document.querySelector("#activity [data-acp-session-card]");
    if (card) {
      card.open = true;
      const followup = card.querySelector("details");
      if (followup) followup.open = true;
      const sendStatus = card.querySelector("[data-acp-send-status]");
      const draft = card.querySelector("textarea");
      if (next === "followup-sending") {
        if (draft) draft.value = "Review cache write efficiency and report stats";
        if (sendStatus) {
          sendStatus.setAttribute("data-acp-send-state", "sending");
          sendStatus.textContent = "Sending follow-up…";
        }
      } else if (next === "followup-queued") {
        if (sendStatus) {
          sendStatus.setAttribute("data-acp-send-state", "queued");
          sendStatus.textContent = "Follow-up queued; not sent to the provider yet. It sends after the current turn settles, if its authorization still holds.";
        }
      } else if (next === "followup-delivered") {
        if (sendStatus) {
          sendStatus.setAttribute("data-acp-send-state", "delivered");
          sendStatus.textContent = "Follow-up delivered to local transport; provider receipt unconfirmed.";
        }
      } else if (next === "followup-failed") {
        if (draft) draft.value = "Investigate runtime timeout during trace generation";
        if (sendStatus) {
          sendStatus.setAttribute("data-acp-send-state", "failed");
          sendStatus.textContent = "Follow-up failed: host transport rejected the write";
        }
      } else if (next === "followup-uncertain") {
        if (draft) draft.value = "Inspect unresolved dispatch buffer";
        if (sendStatus) {
          sendStatus.setAttribute("data-acp-send-state", "uncertain");
          sendStatus.textContent = "Follow-up delivery uncertain. Draft retained.";
        }
      } else if (next === "followup-interrupted-not-dispatched") {
        if (draft) draft.value = "Retry dispatch after reset";
        if (sendStatus) {
          sendStatus.setAttribute("data-acp-send-state", "failed");
          sendStatus.textContent = "Follow-up interrupted before dispatch: host process restarted";
        }
      } else if (next === "followup-interrupted-uncertain") {
        if (draft) draft.value = "Verify if prompt was executed";
        if (sendStatus) {
          sendStatus.setAttribute("data-acp-send-state", "uncertain");
          sendStatus.textContent = "Follow-up interrupted; delivery uncertain: network dropped";
        }
      } else if (next === "followup-reply") {
        if (sendStatus) {
          sendStatus.setAttribute("data-acp-send-state", "reply");
          sendStatus.textContent = "Agent reply received.";
        }
      } else if (next === "followup-steer") {
        if (draft) draft.value = "Steer: prioritize cache reuse calculation";
      }
    }
  };
};
