<!-- markdownlint-disable MD013 -->

# Accepted Feature Contract

This reference preserves the accepted scope, rationale, invariants and proof
requirements extracted from the roadmap. Read the [roadmap index](feature-request-roadmap.md),
[implemented register](feature-roadmap-implemented.md) and
[pending register](feature-roadmap-pending.md) for reconciled status.
Dated observations below are historical evidence, not current runtime authority.
The [implementation pipeline](feature-implementation-pipeline.md) owns scheduling.

## FR-7 Next Increment: Lossless Result Readback And Bounded History

### Problem And Current Evidence

The native task plane can identify a completed specialist turn while exposing
only a bounded prefix of its canonical final message. Current custom-source
tests project a 20,000-character assistant final as an 8,192-byte UTF-8 prefix
and mark it truncated. The existing completion repair preserves final identity
across materialization races through a transient collector, but it clears that
collector after completion or timeout and supplies no durable within-message
continuation.

The accepted FR-7 contract already says a truncated item is incomplete and
must be resumable. Its current cursor, however, paginates between turns. It
cannot request the omitted suffix of one message, so `hasMore=false` may prove
complete turn history while the selected final remains only partially
projected. A coordinator that settles the join from that prefix can omit a
late verdict, blocker or next action even though the specialist completed the
work.

Classify this as a lossless result-readback correctness gap, not a request for
larger unbounded projections or a specialist response-format policy. One
ordinary specialist final remains the canonical copy. The product task plane
must expose bounded continuation; specialists must not create coordinator
packets, duplicate prompts or filesystem artifacts merely because another
task consumes their result.

The native `read_thread` operation already supports an opaque cursor for older
turns and returns newest-first page metadata including `limit`, `nextCursor`,
and `hasMore`. It is therefore capable of complete single-task pagination when
the caller preserves the exact task identity and drains every page.

The current live contract accepts at most ten turns per call. In the observed
six-task workflow, the agent first requested more than ten and the API rejected
the calls without returning content. After learning the limit from the error,
it repeated the same six exact reads at ten and later narrowed one read to
three turns for a manageable projection. The retry was responsible and no task
was substituted, but the agent needed a failed call to discover a stable bound.

The seven-task audit showed the same discovery failure repeatedly: callers
guessed page sizes such as twelve, twenty, thirty and fifty. Valid broad reads
then produced large interleaved turn/tool projections, so agents narrowed them
again or paged two turns at a time. One coordinator eventually read every
member to `hasMore=false`, proving that complete public pagination works, but
only after avoidable schema failures and projection churn.

Until FR-7 is live, the current safe route is seven independently attributed
single-task reads. Bind every exact task and host, begin with one to three
newest turns, keep `includeOutputs=false` plus a bounded per-item character
budget unless raw tool output is itself evidence, and retain one opaque cursor
and page ledger per task. Follow only that task's cursor to `hasMore=false` for
complete-history proof. Preserve a failed target as its own error or `Pending
Verification` without discarding successful siblings, and use the public wait
surface rather than repeated history reads when the objective is progress.

A successful ten-turn page is also not proof of complete history. Complete
history requires following that task's `nextCursor` until `hasMore=false`.
Today the tool description does not make the numeric bound prominent, no
native batch operation preserves six independent read results in one bounded
call, and the packaged coordination guidance does not state the complete
multi-task pagination algorithm. That second gap is bounded task-read contract
and ergonomics work, not history loss, peer-inbox failure, or a reason to raise
the per-page limit without bounds.

### Phase A: Lossless Single-Result Readback

Status: `accepted`; this is FR-7's first correctness slice. It is not
implemented or dispatched. Its isolated contract and lab may be prepared
before FR-6 completes, but its production port remains serialized behind the
FR-6 shared protocol/projection boundary.

`wait_threads` retains its bounded completion projection and adds an explicit
`resultStatus`. While canonical bytes are still materializing, that status is
`pending` and no result reference is required. Once the canonical final item
identity and bytes have materialized, the completion may expose one opaque
`resultRef`. The reference is metadata, not standalone authority. Every read
revalidates the caller's access to the exact host, task, turn, final item and
content revision. A reader may also return `pending` if materialization or
rehydration becomes temporarily incomplete after a reference was issued.

One additive operation may be shaped conceptually as:

```ts
read_thread_result({
  resultRef: string;
  cursor?: string;
  maxBytes?: number;
}): {
  status:
    | "pending"
    | "available"
    | "unavailable"
    | "expired"
    | "unauthorized"
    | "unsupported_shape"
    | "cursor_mismatch"
    | "integrity_failure"
    | "complete";
  bytes?: string;
  byteRange?: { start: number; endExclusive: number; totalBytes: number };
  nextCursor?: string | null;
  sha256?: string;
}
```

Exact names and encoding remain implementation decisions. The behavioral
contract is fixed:

- Read one exact terminal assistant text item. General content-block streaming
  remains outside the first slice.
- Use UTF-8-safe byte boundaries. Never split a code point, silently clamp a
  requested range, or describe bytes as characters.
- Keep the `resultRef` and continuation cursor opaque, access-bound,
  result-bound and content-revision-bound. A message ID may be returned as
  metadata but never becomes standalone read authority.
- Every incomplete available read returns the exact byte range, total bytes
  and a continuation cursor. Replaying the same valid cursor is idempotent and
  returns the same bytes and range.
- `complete` means every canonical byte is reconstructable exactly once. An
  optional SHA-256 covers the specified canonical UTF-8 bytes and proves only
  transport equality, never model understanding or correct downstream use.
- Missing, empty, unsupported, unauthorized, expired, mismatched or
  integrity-failed results return the explicit state and never settle the
  join. An item still materializing returns `pending`, not an ambiguous empty
  final.
- Rehydrate the result reference and continuation after coordinator
  compaction or Community restart for as long as canonical task history retains
  that final. Expiry follows canonical history retention and is explicit; do
  not create a second result-content store or manual cleanup obligation.
- Reads are bounded, read-only and side-effect-free. They do not mark task or
  inbox content read, acknowledge a delivery, advance a wait, wake a model,
  alter archive state or mutate unread UI state.
- Preserve old clients and existing `read_thread` and `wait_threads` behavior.
  A client that does not request result continuation keeps its current bounded
  projection and truncation metadata.

Until Phase A is live, a truncated required final remains `final unread;
outcome unknown`. A concise follow-up restatement is a failure fallback only,
not lossless proof or normal specialist behavior.

### Phase B: Bounded Batched Task-History Reads

Status: `accepted`, not implemented or dispatched. It follows Phase A and the
FR-6 shared-boundary production port.

Preserve `read_thread` and make its existing boundary discoverable:

```text
turnLimit:
  type: integer
  minimum: 1
  maximum: 10
```

Omitting `turnLimit` retains current backward-compatible behavior. Packaged
guidance should prefer an initial window of one to three turns for progress and
use ten only when broader recent context is required. A value outside the
advertised range fails before the backend read and returns a structured
caller-correction error containing the accepted minimum and maximum. Never
silently clamp: truncation could make the caller falsely claim it received the
requested history.

Add a bounded native batch operation conceptually shaped as:

```ts
read_threads({
  targets: Array<{
    threadId: string;
    hostId?: string;
    cursor?: string;
    turnLimit?: number;
  }>;
  includeOutputs?: boolean;
  maxOutputCharsPerItem?: number;
  maxTotalChars?: number;
  projection?: "conversation" | "coordination" | "full";
}): {
  results: Array<{
    threadId: string;
    hostId?: string;
    page?: {
      order: "newest_first";
      limit: number;
      returnedTurns: number;
      nextCursor: string | null;
      hasMore: boolean;
      historyComplete: boolean;
    };
    turns?: unknown[];
    error?: { code: string };
  }>;
}
```

Exact field names remain implementation decisions. The invariants are not:

- Accept one to eight exact targets, matching the current bounded fan-in scale
  of `wait_threads`; preserve request order in the result array.
- Validate each target and cursor independently. One unavailable, archived,
  unauthorized, malformed, or stale target returns an error in that target's
  result and never erases, retries, or relabels successful sibling results.
- Every page repeats exact task and host binding. Cursors are opaque,
  task-bound, direction-bound, and never shared between targets.
- `historyComplete=true` only when `hasMore=false`. Finding a desired turn,
  reaching ten results, exhausting an output budget, or receiving a truncated
  item is not complete-history proof.
- Enforce aggregate output and per-item character ceilings. Report history
  pagination and item truncation separately: a page cursor resumes between
  turns, while a truncated supported final exposes its Phase A result reference
  and content status. Never imply that a page cursor can recover an item suffix.
- Expose a bounded projection mode. `conversation` returns turn identity,
  status and user/assistant messages without reasoning, commands or tool
  payloads. `coordination` adds task-operation name, target, status and bounded
  correlation metadata without raw outputs. `full` preserves the existing
  detailed surface. Every result reports which projection was applied.
- Batch reads are read-only snapshots. They do not mark task content read,
  acknowledge FR-6 inbox deliveries, advance relationship waits, wake a model
  turn, or mutate archive/unread state.
- Preserve existing single-task `read_thread` callers, response order, cursor
  behavior, and current history projection unless they opt into the new batch
  operation.

### Deterministic Agent Workflow

1. Bind every exact task and host identity before reading. Never replace an
   unreadable target with a title match, recent task, cached summary, or peer's
   account of its contents.
2. Use `wait_threads` for current progress and completion. When a required
   completed final is truncated, retain its exact result reference and drain
   only that result through its own continuation cursor until `complete`.
   Until Phase A is live, keep the join `final unread; outcome unknown`.
3. Verify exact byte-range continuity and total bytes before settling the join.
   A hash, when present, proves reconstructed transport equality only. It does
   not replace coordinator reasoning over the completed result.
4. For recent history, request the newest one to three turns. Use
   `wait_threads` and its per-target cursors for ongoing completion; do not poll
   historical reads as a progress mechanism.
5. When older context is material, retain one history cursor per task and pass
   only that task's `nextCursor` to its next read. Keep page content attributed
   to the exact task before combining or summarizing it.
6. Continue only while `hasMore=true`, the requested evidence is still absent,
   and the declared page/turn/character budget remains. If the budget ends
   first, report the exact task/cursor and `history incomplete`; do not infer the
   missing history.
7. Claim complete history only after `hasMore=false` for that exact task and
   complete content only after every required truncated final is drained.
   Preserve independent completeness and errors for every target.
8. An out-of-range limit is caller-correction evidence. Inspect the advertised
   bound and retry the same exact targets once with a valid value; never drop a
   target or use inferred context to make the batch appear complete.

### Architecture And Ownership Boundary

The canonical persisted final remains the sole Phase A content owner. The
result reader resolves that item through the existing authorization and
retention boundary; it must not promote the transient completion collector
into a second content store. The existing native task-history reader remains
the Phase B source of page content and opaque cursors. A bounded aggregator
validates targets, calls that same reader, and returns independently attributed
results. Neither phase parses private rollout files, scrapes the UI or
concatenates several tasks into one unstructured text blob.

The public task-tool schema owns result-reference authority, continuation,
numeric bounds, batch inputs, result identity and structured errors. The
packaged coordination skill owns deterministic result drain, recent-read,
progress-wait and complete-history workflows only after the operations are
live. FR-6 may reuse task identities and secret-safe result conventions, but
its inbox persistence/acknowledgement contract remains separate. The isolated
FR-7 Phase A lab may be specified before FR-6 completes; FR-6 remains the first
shared task-plane production port. Shared native task protocol or projection
edits are parent-owned and FR-6 and FR-7 must not mutate them concurrently
without an explicit integration order.

### Rapid Lab-First Plan

1. Map the current canonical persisted-final owner, authorization check,
   retention/expiry behavior and restart rehydration path. Stop before a
   production patch if canonical bytes cannot be accessed without a duplicate
   content store or private task/session read.
2. Build an isolated single-result lab. Cover long ASCII and multibyte Unicode
   finals, UTF-8-safe boundaries, exact reconstruction, same-cursor replay,
   delayed materialization, simultaneous completions, restart, expiry,
   unauthorized and mismatched references, unsupported shapes, integrity
   failure and old clients.
3. Prove every incomplete available read carries an exact byte range and next
   cursor, and only exact gap-free reconstruction reaches `complete`. Keep a
   truncated or terminal-error result `final unread; outcome unknown`.
4. Preserve the proved Phase A lab and source map, but do not port it into the
   shared production task plane before FR-6 stabilizes that boundary.
5. Build the Phase B read-projection lab with six exact task identities: one
   history longer than twenty turns, one short history, one archived but
   readable target, one unavailable target, and two ordinary readable histories.
   Use deterministic content and cursors; do not read private live task storage.
6. Prove schema rejection for `turnLimit=11` with the exact `1..10` bound and no
   backend read. Prove valid limits `1`, `3`, and `10` retain the same task/page
   identity and newest-first order.
7. Read all six targets in one batch. Prove request-order result identity,
   successful sibling retention, independent target errors, per-item and total
   output ceilings, all three projection modes, and no task/archive/unread
   mutation.
8. Drain the long history page by page with its own cursor until
   `hasMore=false`. Prove every expected turn appears exactly once with no skip,
   duplication, cross-target cursor, or false completeness. Interrupt and resume
   once from the retained cursor.
9. After FR-6 production stabilization, port only the proved Phase A result
   reader and Phase B schema/aggregator/projection boundaries into the native
   task plane, then add generic packaged guidance. Preserve existing
   `read_thread` and `wait_threads` behavior.
10. Build one affected rapid alpha and rerun the FR-7 result and history rows in
   a fresh task.
   Run focused native task/read/wait/relationship compatibility on every
   affected alpha; defer exhaustive regression to strict-final convergence.

### Acceptance Criteria

- A completed terminal assistant text item longer than the ordinary projection
  limit returns one opaque access-bound result reference, exact total UTF-8
  bytes and `pending` or `available`; its bounded preview is never treated as
  the complete final.
- Long ASCII and multibyte Unicode finals drain through independent
  result-bound cursors and reconstruct the canonical UTF-8 bytes exactly once,
  with no gaps, overlaps or split code points. Only then does the result report
  `complete`.
- Replaying the same valid cursor is idempotent. Reusing a cursor or reference
  with another task, turn, item, content revision or caller returns an explicit
  mismatch or authorization state and exposes no content.
- Delayed materialization returns `pending`; an unsupported final shape,
  expiry, missing canonical content or integrity failure returns its explicit
  terminal state. None settles the join or becomes an empty successful result.
- Coordinator compaction and Community restart rehydrate the same reference and
  continuation while canonical history retains the final. Expiry follows that
  retention and requires no duplicate result store or manual cleanup.
- At least six simultaneous completed finals keep independent references,
  cursors, byte ranges, terminal states and content. One failure never erases,
  relabels or truncates a successful sibling.
- Existing clients that do not request continuation preserve their bounded
  previews and truncation metadata. Result reads cause no archive, unread,
  acknowledgement, wait, model-wake or lifecycle side effect.
- Live schemas advertise `turnLimit` minimum `1` and maximum `10`. Values `0`
  and `11` fail before history access with one structured caller-correction
  result; no silent clamp, target mutation, or history read occurs.
- One batch accepts six exact targets and returns six results in request order.
  Every result repeats its task/host identity and contains either one page or
  one target-scoped error, never an unlabeled or substituted result.
- The unavailable target does not suppress, retry, duplicate, or reorder five
  successful sibling results. The archived readable target remains distinctly
  identified and does not mutate archive state.
- A history exceeding twenty turns is drained through opaque task-bound cursors
  until `hasMore=false`. Expected turn identities appear exactly once in
  newest-first page order, and only then is `historyComplete=true`.
- Reusing a cursor with another task or direction returns an explicit cursor
  error and leaves every task unchanged. A retained valid cursor can resume the
  interrupted exact read without starting over or losing a page.
- A declared page, turn, or character budget stops safely with the exact next
  cursor, truncation metadata, and `history incomplete`; it never promotes a
  partial page to complete history.
- A recent-context workflow reads one to three turns and then uses
  `wait_threads` for progress without repeatedly rereading history. A
  complete-history workflow follows only the selected task's history cursor.
- Conversation projection excludes command, reasoning and raw tool noise while
  retaining exact turn/message attribution. Coordination projection exposes
  bounded task-operation metadata without payloads. Neither projection changes
  page completeness, cursor identity or task state.
- Existing `read_thread`, `wait_threads`, native relationship rehydration,
  completed-result projection, FR-6 inbox state, archive state, and unread UI
  state do not regress or change as side effects of a batch read.
- Proof uses only public task operations and lab fixtures. It creates no task,
  sends no callback, reads no private rollout/session store, uses no Computer
  Use or screenshot, and substitutes no cached or inferred content.

### Current Decision And Next Owner

FR-7 is `accepted`. It is not implemented, dispatched, candidate-ready,
packaged, installed, or live-accepted. Current custom-source tests prove the
Phase A truncation gap; alpha113 already supports useful single-task
pagination, and its `CURRENT_FAIL` still applies only to the newly accepted
Phase B explicit-bound and batched-history contract. The next owner is
[the feature implementation pipeline](feature-implementation-pipeline.md),
beginning with Phase A source mapping and the isolated lossless-result lab.
FR-6 remains the first shared task-plane production port; Phase A production
porting follows that stabilization, and Phase B follows Phase A. A material
change to result-reference authority, canonical retention, supported content
shape, byte completeness, page size, cursor ownership, target count, failure
isolation, output budget, read-only behavior or FR-6 separation returns to this
roadmap.
