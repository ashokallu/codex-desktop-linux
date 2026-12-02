"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

const OLD_RETURN_REPORT = [
  "- Every worker prompt must include a return-report instruction. Tell the worker: \"When you finish or get blocked, send a short message back to this coordinator thread using send_message_to_thread. Include the outcome, current status, and any decision needed from the user.\"",
  "- Treat the return report as part of the worker's task, not optional follow-up.",
].join("\n");
const V1_PARENT_PULL = [
  "- The parent coordinator owns progress collection. Record every created worker task ID, host ID, and latest cursor, then use bounded wait_threads calls for 1-8 targets and drain newly completed results from the returned cursors.",
  "- Worker prompts must not instruct the worker to send unsolicited messages back to the parent. A worker may send to the parent only when the user explicitly requests push delivery for that exact task. Otherwise the parent polls and joins all workers deterministically, including simultaneous completions.",
].join("\n");
const NEW_PARENT_PULL = [
  "- Create tasks sequentially. Resolve and read back each canonical identity before creating the next requested task. An exception, timeout, malformed receipt, or relationship_unresolved reserves that creation slot: creation may have succeeded. Stop all further task mutations in the dispatch sequence, including retry, fork_thread, replacement, rename, prompt send, cancellation, and archive. Reconcile only through the calling parent’s public get_created_threads relationship; a missing listing or failed reconciliation never proves non-creation. If reconciliation fails, stop and report the unknown outcome. A fork creates an additional task and is never a recovery fallback. An explicit owner stop remains binding after reconciliation.",
  "- The parent coordinator owns progress collection. After create_thread, retain its stable threadId or provisional clientThreadId. When a provisional receipt is returned, call get_created_threads once with that exact clientThreadId and one bounded waitMs. The resolver returns the canonical task ID, host ID, first-turn ID, and cursor or terminal relationship_unresolved. Call get_created_threads without a clientThreadId to rehydrate this parent's durable child set after a turn boundary, compaction, or app restart. Then use bounded wait_threads calls for 1-8 canonical targets and drain newly completed results from the returned cursors.",
  "- Worker prompts must not instruct the worker to send unsolicited messages back to the parent. A worker may send to the parent only when the user explicitly requests push delivery for that exact task. Otherwise the parent polls and joins all workers deterministically, including simultaneous completions. Never recover relationship_unresolved by creating a duplicate, adopting a recent task, scanning the sidebar, using Computer Use, inspecting private task storage, or asking the worker to call back.",
].join("\n");
const V1_MARKER = "codexLinuxParentPullOrchestrationV1";
const MARKER = "codexLinuxParentPullOrchestrationV2";

function matchesParentPullOrchestrationContract(source) {
  if (typeof source !== "string") return false;
  const oldCount = source.split(OLD_RETURN_REPORT).length - 1;
  const v1TextCount = source.split(V1_PARENT_PULL).length - 1;
  const newTextCount = source.split(NEW_PARENT_PULL).length - 1;
  const v1Count = source.split(V1_MARKER).length - 1;
  const markerCount = source.split(MARKER).length - 1;
  return (
    (oldCount === 1 && v1TextCount === 0 && newTextCount === 0 &&
      v1Count === 0 && markerCount === 0) ||
    (oldCount === 0 && v1TextCount === 1 && newTextCount === 0 &&
      v1Count === 1 && markerCount === 0) ||
    (oldCount === 0 && v1TextCount === 0 && newTextCount === 1 &&
      v1Count === 0 && markerCount === 1)
  );
}

function applyParentPullOrchestrationPatch(source) {
  if (!matchesParentPullOrchestrationContract(source)) {
    recordStrategy("parent-pull-orchestration", "none");
    return source;
  }
  if (source.includes(MARKER)) {
    recordStrategy("parent-pull-orchestration", "already-applied");
    return source;
  }
  const patched = source.includes(V1_MARKER)
    ? source
      .replace(V1_PARENT_PULL, NEW_PARENT_PULL)
      .replace(V1_MARKER, MARKER)
    : source.replace(OLD_RETURN_REPORT, `${NEW_PARENT_PULL}\n<!--${MARKER}-->`);
  if (!matchesParentPullOrchestrationContract(patched)) {
    recordStrategy("parent-pull-orchestration", "none");
    return source;
  }
  recordStrategy("parent-pull-orchestration", "upstream");
  return patched;
}

module.exports = {
  MARKER,
  OLD_RETURN_REPORT,
  applyParentPullOrchestrationPatch,
  matchesParentPullOrchestrationContract,
};
