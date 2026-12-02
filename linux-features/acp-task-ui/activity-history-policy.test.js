// Focused regressions for the stored-conversation policy of the activity
// panel.
//
// The panel is renderer code that is serialized into the patched bundle, so
// its policy is exercised through the same self-contained factory the bundle
// uses. The factory needs no DOM to evaluate: the policy functions work on
// plain records, so the decisions that matter are checked directly.
//
// The journal sequence and the position inside the frame are the ordering
// authority for the stored conversation. A wall-clock rollback or an imported
// timestamp must not reorder the original messages, and a merged list has one
// order: a projection row without a journal position of its own is anchored
// to the journal-ordered rows around it by their message IDs.
//
// History completion is scoped to the journal head it was observed at. The
// observed head and the completed head are tracked separately, so a head that
// advanced cannot leave a completion standing for a conversation the journal
// has grown since.
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpTaskInlineFactory } = require("./patch.js");

// The factory is serialized with toString(), so it is evaluated the same way
// the bundle evaluates it. The policy functions do not touch the DOM.
const policy = vm.runInNewContext("(" + acpTaskInlineFactory.toString() + ")()", {}).historyPolicy;

const message = (messageId, actor, createdAt, journalOrder) => ({
  messageId, actor, createdAt, text: "text " + messageId, ...(journalOrder === undefined ? {} : { _journalOrder: journalOrder })
});

test("the journal order is the ordering authority when a timestamp would reorder the messages", () => {
  // The second message carries an earlier wall clock than the first, and a
  // later journal sequence. The original order is the journal order.
  const first = message("m-1", "codex", "2026-11-10T00:00:02.000Z", 1001);
  const second = message("m-2", "agent", "2026-11-10T00:00:01.000Z", 1002);
  const merged = [...policy.mergeMessages([], [first, second])];
  assert.deepEqual(merged.map(item => item.messageId), ["m-1", "m-2"],
    "a wall-clock rollback does not reorder the original messages");
  // Without a journal order there is no durable sequence to follow, so the
  // projection keeps the order the host supplied.
  const projected = [message("p-1", "codex", "2026-11-10T00:00:02.000Z"), message("p-2", "agent", "2026-11-10T00:00:01.000Z")];
  const unsequenced = [...policy.mergeMessages([], projected)];
  assert.deepEqual(unsequenced.map(item => item.messageId), ["p-1", "p-2"],
    "an unsequenced projection keeps the host's array order");
});

test("a merged list has one order: the journal order with the projection anchored by message ID", () => {
  // The page covered only the newest frame, so the projection's older rows
  // carry no journal position of their own. They are anchored to the
  // journal-ordered row they share a message ID with, and they keep the host's
  // array order among themselves.
  const journalRows = [message("m-3", "agent", "2026-11-10T00:00:03.000Z", 1003)];
  const projection = [
    message("m-1", "codex", "2026-11-10T00:00:01.000Z"),
    message("m-2", "codex", "2026-11-10T00:00:02.000Z"),
    message("m-3", "agent", "2026-11-10T00:00:03.000Z"),
  ];
  const merged = [...policy.mergeMessages(journalRows, projection)];
  assert.deepEqual(merged.map(item => item.messageId), ["m-1", "m-2", "m-3"],
    "the projection is anchored to the journal order instead of a second rule");
  // A projection row whose wall clock is older than the journal-ordered row
  // it follows still follows it.
  const skewed = [message("m-2", "agent", "2026-11-10T00:00:01.000Z", 1002)];
  const skewProjection = [
    message("m-2", "agent", "2026-11-10T00:00:01.000Z"),
    message("m-3", "codex", "2026-11-10T00:00:00.000Z"),
  ];
  const skewedMerged = [...policy.mergeMessages(skewed, skewProjection)];
  assert.deepEqual(skewedMerged.map(item => item.messageId), ["m-2", "m-3"],
    "a skewed timestamp does not move a projection row ahead of its anchor");
});

test("history completion is scoped to the journal head it was observed at", () => {
  const card = { allMessages: [message("m-1", "codex", "2026-11-10T00:00:00.000Z", 1001)],
    historyExhausted: true, historyBeforeSeq: null, historyLoading: false,
    journalHead: null, historyCompleteHead: null };
  // The first observation records the head. It cannot reopen anything: the
  // head did not change.
  assert.equal(policy.noteJournalHead(card, { seq: 7, hash: "a" }), false);
  assert.equal(card.journalHead, "7:a", "the observed head is recorded");
  // A completion made at the observed head covers the conversation.
  card.historyCompleteHead = card.journalHead;
  assert.equal(policy.historyIsComplete(card), true, "the completion covers the observed head");
  // The head advances. The completion made against the previous head is void.
  assert.equal(policy.noteJournalHead(card, { seq: 9, hash: "b" }), true, "an advanced head is reported");
  assert.equal(card.historyCompleteHead, null, "the completion is scoped to its head");
  assert.equal(policy.historyIsComplete(card), false, "a void completion is not a complete history");
  // The same sequence with a different frame hash is a different head.
  const rewrittenHead = { seq: 9, hash: "c" };
  assert.equal(policy.noteJournalHead(card, rewrittenHead), true, "a rewritten frame is a new head");
  assert.equal(card.journalHead, "9:c", "the observed head follows the frame hash");
  // An older observation does not move the observed head back: a page that
  // was read before this card observed a newer head is not a new head.
  assert.equal(policy.noteJournalHead(card, { seq: 8, hash: "d" }), false, "an older head is not an advance");
  assert.equal(card.journalHead, "9:c", "the observed head stays at the newest head");
  // Relabeling a previous walk does not restore exhaustion at the new head.
  card.historyCompleteHead = card.journalHead;
  assert.equal(policy.historyIsComplete(card), false);
  const page = policy.applyHistoryPage(card, {
    head: rewrittenHead, total: card.allMessages.length, nextBeforeSeq: null,
  });
  assert.equal(page.action, "complete");
  assert.equal(policy.historyIsComplete(card), true);
});

test("the known messages are counted by their IDs", () => {
  const known = policy.countKnownMessages([
    message("m-1", "codex", "2026-11-10T00:00:00.000Z", 1001),
    message("m-1", "codex", "2026-11-10T00:00:00.000Z", 1001),
    message("m-2", "agent", "2026-11-10T00:00:01.000Z", 1002),
  ]);
  assert.equal(known, 2, "a message that was read twice is one known message");
  assert.equal(policy.countKnownMessages([]), 0, "an empty list knows no message");
});

test("a collapse invalidates the walks a card started", () => {
  const card = { timingGeneration: 2, historyGeneration: 3, historyLoading: true };
  policy.invalidateCardWalks(card);
  assert.equal(card.timingGeneration, 3, "a late timing reply cannot publish after the invalidation");
  assert.equal(card.historyGeneration, 4, "the history walk stops at the invalidation");
  assert.equal(card.historyRestart, true, "the interrupted walk is restarted on reopen");
  // A card with no walk in flight has no unfinished work to restart.
  const idle = { timingGeneration: 1, historyGeneration: 1, historyLoading: false };
  policy.invalidateCardWalks(idle);
  assert.equal(idle.historyRestart, undefined, "an idle card has nothing to restart");
});

test("an older raw page cannot certify a newer head", () => {
  // The card observed a newer head while a page for the older head was in
  // flight. The page belongs to the older head, so it cannot move the cursor
  // and it cannot certify a completion.
  const card = { allMessages: [message("m-1", "codex", "2026-11-10T00:00:00.000Z", 1001)],
    historyExhausted: false, historyBeforeSeq: undefined, historyLoading: true,
    journalHead: null, historyCompleteHead: null, historyPartial: false };
  policy.noteJournalHead(card, { seq: 9, hash: "b" });
  const decision = policy.applyHistoryPage(card, { head: { seq: 7, hash: "a" },
    total: 1, nextBeforeSeq: null });
  assert.equal(decision.action, "restart", "a stale page restarts the walk");
  assert.equal(card.historyCompleteHead, null, "a stale page certifies nothing");
  assert.equal(card.historyExhausted, false, "a stale page does not complete the history");
  assert.equal(policy.historyIsComplete(card), false, "the history is not complete");
  assert.equal(card.journalHead, "9:b", "the newer head stays observed");
});

test("an exhausted page claims the completion for the head it was read at", () => {
  const card = { allMessages: [message("m-1", "codex", "2026-11-10T00:00:00.000Z", 1001)],
    historyExhausted: false, historyBeforeSeq: undefined, historyLoading: true,
    journalHead: null, historyCompleteHead: null, historyPartial: false };
  const decision = policy.applyHistoryPage(card, { head: { seq: 7, hash: "a" },
    total: 1, nextBeforeSeq: null });
  assert.equal(decision.action, "complete", "an exhausted page with coverage completes the walk");
  assert.equal(card.historyCompleteHead, "7:a", "the completion is recorded for the page's own head");
  assert.equal(card.historyExhausted, true);
  assert.equal(policy.historyIsComplete(card), true, "the completion covers the observed head");
});

test("an exhausted page without coverage reports partial history", () => {
  const card = { allMessages: [message("m-1", "codex", "2026-11-10T00:00:00.000Z", 1001)],
    historyExhausted: false, historyBeforeSeq: undefined, historyLoading: true,
    journalHead: null, historyCompleteHead: null, historyPartial: false };
  const decision = policy.applyHistoryPage(card, { head: { seq: 7, hash: "a" },
    total: 5, nextBeforeSeq: null });
  assert.equal(decision.action, "partial", "a walk that skipped messages stops as partial");
  assert.equal(card.historyExhausted, false, "a partial walk is not a complete history");
  assert.equal(card.historyCompleteHead, null, "a partial walk certifies nothing");
  assert.equal(card.historyPartial, true, "the panel reports the history as incomplete");
});

test("a retained prompt is placed exactly among the journal-ordered rows", () => {
  // The projection keeps the newest messages next to a prompt that is older
  // than them. The journal position places that prompt exactly, instead of
  // leaving it after a row that actually followed it.
  const projection = [
    message("p-1", "codex", "2026-11-10T00:00:01.000Z"),
    message("p-2", "agent", "2026-11-10T00:00:03.000Z"),
  ];
  policy.applyMessagePositions(projection, { "p-1": { seq: 4, index: 0 }, "p-2": { seq: 9, index: 0 } });
  const journalRows = [message("m-1", "agent", "2026-11-10T00:00:02.000Z", 6000)];
  const merged = [...policy.mergeMessages(journalRows, projection)];
  assert.deepEqual(merged.map(item => item.messageId), ["p-1", "m-1", "p-2"],
    "the retained prompt keeps its journal position");
});

test("the timing completion is scoped to the head it was read at", () => {
  const sameHead = { view: "timing", entries: [], nextBeforeSeq: null,
    metadataIncomplete: false, head: { seq: 9, hash: "b" } };
  assert.equal(policy.timingMatchesHead(sameHead, "9:b"), true,
    "a complete same-head snapshot is exact");
  assert.equal(policy.timingMatchesHead(sameHead, "11:c"), false,
    "a snapshot from an older head is not exact");
  assert.equal(policy.timingMatchesHead({ ...sameHead, nextBeforeSeq: 4 }, "9:b"), false,
    "an unfinished walk is not exact");
  assert.equal(policy.timingMatchesHead({ ...sameHead, metadataIncomplete: true }, "9:b"), false,
    "incomplete metadata is not exact");
  assert.equal(policy.timingMatchesHead(sameHead, null), false,
    "without an observed head nothing is exact");
});

test("a page from an older head is stale before its rows are merged", () => {
  const card = { allMessages: [], journalHead: "9:b", historyExhausted: false,
    historyCompleteHead: null, historyBeforeSeq: undefined, historyPartial: false };
  const probe = policy.historyPageHead(card, { head: { seq: 7, hash: "a" } });
  assert.equal(probe.stale, true, "a page read at an older head is stale");
  assert.equal(probe.head, "7:a", "the probe names the head the page was read at");
  assert.equal(policy.historyPageHead(card, { head: { seq: 9, hash: "b" } }).stale, false,
    "a page read at the observed head is not stale");
});

test("a late foreground read cannot certify the newer head", () => {
  const card = { journalHead: "9:b", allMessages: [] };
  const late = { historyHead: { seq: 7, hash: "a" }, historyTruncated: false,
    totalMessages: 3, messages: [message("m-1", "codex", "2026-11-10T00:00:00.000Z")] };
  assert.equal(policy.detailCompletesHistory(card, late), false,
    "a read of an older head says nothing about the newer head");
  const current = { historyHead: { seq: 9, hash: "b" }, historyTruncated: false,
    totalMessages: 1, messages: [message("m-1", "codex", "2026-11-10T00:00:00.000Z")] };
  assert.equal(policy.detailCompletesHistory(card, current), true,
    "a read of the observed head completes the conversation");
  assert.equal(policy.detailCompletesHistory(card, { ...current, historyTruncated: true }), false,
    "a truncated read does not complete the conversation");
});

test("a page without a total of its own snapshot cannot certify the head", () => {
  const card = { allMessages: [message("m-1", "codex", "2026-11-10T00:00:00.000Z")],
    historyExhausted: false, historyBeforeSeq: undefined, journalHead: null,
    historyCompleteHead: null, historyPartial: false };
  const decision = policy.applyHistoryPage(card, { head: { seq: 7, hash: "a" },
    total: null, nextBeforeSeq: null });
  assert.equal(decision.action, "partial", "an unverified total leaves the history partial");
  assert.equal(card.historyCompleteHead, null, "an unverified total certifies nothing");
  assert.equal(card.historyPartial, true, "the panel reports the history as incomplete");
});

test("a continuation cursor from another head restarts the walk", () => {
  // The cursor was taken at an older head, so the page skipped a range. The
  // walk restarts from the top instead of counting the page toward the
  // cursor's head.
  const card = { allMessages: [], journalHead: "9:b", historyExhausted: false,
    historyCompleteHead: null, historyBeforeSeq: 5, historyCursorHead: { seq: 7, hash: "a" },
    historyPartial: false };
  const decision = policy.applyHistoryPage(card, { head: { seq: 9, hash: "b" },
    expectHead: { seq: 7, hash: "a" }, total: 3, nextBeforeSeq: 4 });
  assert.equal(decision.action, "restart", "a page of another head restarts the walk");
  assert.equal(card.journalHead, "9:b", "the rejected page does not update the observed head");
  assert.equal(card.historyBeforeSeq, undefined, "the cursor is cleared");
  assert.equal(card.historyCursorHead, null, "the cursor binding is cleared");
});

test("a head change clears the exhaustion flag of the previous head", () => {
  const card = { journalHead: "7:a", historyExhausted: true, historyCompleteHead: "7:a",
    historyBeforeSeq: 3, historyCursorHead: { seq: 7, hash: "a" }, historyPartial: false };
  const advanced = policy.noteJournalHead(card, { seq: 9, hash: "b" });
  assert.equal(advanced, true, "the head advanced");
  assert.equal(card.historyExhausted, false, "the old exhaustion flag does not stop the next walk");
  assert.equal(card.historyCompleteHead, null, "the completion of the previous head is void");
  assert.equal(card.historyBeforeSeq, undefined, "the cursor of the previous head is void");
  assert.equal(card.historyCursorHead, null, "the cursor binding of the previous head is void");
});

test("message coverage and older raw frames cannot certify timing at the observed head", () => {
  const first = { seq: 3, hash: "first" };
  const next = { seq: 4, hash: "next" };
  const prompt = message("prompt", "codex", "2026-01-01T00:00:01.000Z");
  const reply = message("reply", "agent", "2026-01-01T00:00:02.000Z");
  const entries = [
    { kind: "record", messages: [prompt, reply] },
    { kind: "turn-final", promptMessageId: prompt.messageId, finalMessageId: reply.messageId, complete: true },
  ];
  const card = {
    journalHead: policy.journalHeadId(first), historyCompleteHead: policy.journalHeadId(first),
    historyExhausted: true, allHistoryEntries: entries, detail: { messages: [prompt, reply] },
  };
  assert.ok(policy.historyIsComplete(card));
  assert.ok(policy.timingEvidence({}, card).isPartial);
  card.timingHistory = { head: first, nextBeforeSeq: null, entries };
  assert.ok(!policy.timingEvidence({}, card).isPartial);

  policy.noteJournalHead(card, next);
  // The retained messages still cover the conversation after a metadata-only append.
  card.historyCompleteHead = policy.journalHeadId(next);
  card.historyExhausted = true;
  assert.ok(policy.historyIsComplete(card));
  assert.ok(policy.timingEvidence({}, card).isPartial);
  card.timingHistory = { head: next, nextBeforeSeq: 2, entries };
  assert.ok(policy.timingEvidence({}, card).isPartial);
  card.timingHistory.nextBeforeSeq = null;
  assert.ok(!policy.timingEvidence({}, card).isPartial);
});
