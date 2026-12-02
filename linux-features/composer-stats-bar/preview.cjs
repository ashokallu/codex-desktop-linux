"use strict";

module.exports = function setupStatsPreview() {
  let clock = Math.floor(Date.now() / 1000) * 1000;
  Date.now = () => clock;
  const threadId = "fixture-task";
  const runtime = window.__codexLinuxStatsBar;
  const item = { id: "background", type: "mcpToolCall" };
  window.setStatsFixture = mode => {
    if (!["empty", "live", "background", "complete", "unknown"].includes(mode)) throw new Error("Unknown stats fixture");
    runtime.state.threads = Object.create(null);
    runtime.state.activeThreadId = null;
    const turnId = mode === "unknown" ? "fixture-unknown-turn-id" : "fixture-turn-id";
    if (mode === "empty") { runtime.render(); return; }
    if (mode !== "unknown") window.__codexLinuxStatsBarTurnStart({ threadId,
      turn: { id: turnId, startedAt: (clock - 20000) / 1000 } });
    window.__codexLinuxStatsBarItemStart({ threadId, turnId, item, startedAtMs: clock - 15000 });
    window.__codexLinuxStatsBarItemStart({ threadId, turnId,
      item: { id: "thinking", type: "reasoning" }, startedAtMs: clock - 13000 });
    window.__codexLinuxStatsBarItem({ threadId, turnId,
      item: { id: "thinking", type: "reasoning" }, completedAtMs: clock - 6000 });
    window.__codexLinuxStatsBarNotify({ threadId, turnId, tokenUsage: {
      last: { inputTokens: 170100, cachedInputTokens: 167000, outputTokens: 1000, reasoningOutputTokens: 500 },
      total: { inputTokens: 170100, cachedInputTokens: 167000, outputTokens: 1000 }, modelContextWindow: 258400 } });
    if (mode !== "live") window.__codexLinuxStatsBarItem({ threadId, turnId, item, completedAtMs: clock - 5000 });
    if (mode === "complete") window.__codexLinuxStatsBarTurn({ threadId,
      turn: { id: turnId, durationMs: 20000, startedAt: (clock - 20000) / 1000, completedAt: clock / 1000 } });
    runtime.render();
  };
  window.advanceStatsClock = ms => { clock += ms; runtime.render(); };
  window.setStatsFixture("background");
};
