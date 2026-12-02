<!-- markdownlint-disable MD013 -->

# Accepted Feature Contract

This reference preserves the accepted scope, rationale, invariants and proof
requirements extracted from the roadmap. Read the [roadmap index](feature-request-roadmap.md),
[implemented register](feature-roadmap-implemented.md) and
[pending register](feature-roadmap-pending.md) for reconciled status.
Dated observations below are historical evidence, not current runtime authority.
The [implementation pipeline](feature-implementation-pipeline.md) owns scheduling.

## FR-6 Next Increment: Durable Concurrent Cross-Task Inbox

### Problem And Current Evidence

The native task plane supports exact task reads, bounded waits, parent-owned
child joins, and explicit cross-task sends. Those operations are sufficient for
deterministic parent-pull orchestration, including several simultaneous child
completions. They do not yet provide a durable first-class inbox for
user-authorized peer-to-peer push messaging while the destination is already
running a turn.

The alpha113 reproducer used one busy destination and three peers. All three
payloads reached the destination and the agent acknowledged them in arrival
order, so this run does **not** prove transport loss. The payloads were stored
as separate tool-output events inside the destination's active turn. A public
read with tool outputs exposed all three; the ordinary conversation projection
did not expose their payloads as first-class messages. This makes earlier
arrivals appear missing in the UI and provides no public unread/acknowledgement
contract that can safely scale to six or more asynchronous peers.

The later seven-task section audit exposed the coordination consequence. New
repo tasks introduced themselves to every earlier peer and requested a direct
wave-back. Multiple sends into one busy destination were associated with the
same destination turn, so the turn identity could not prove which delivery was
acknowledged. Recipients then sent return messages while both sides waited on
one another's active turns, producing repeated `final unread`, `outcome
unknown` and mutual-wait handoffs. The messages eventually arrived, but the
full-mesh handshake created quadratic traffic and correlation ambiguity.

Classify this as an inbox/projection feature gap, not a regression in
parent-pull joins. The current safe route for coordinated workers remains a
single parent that retains every child identity/cursor and drains every changed
cursor with bounded waits. That route is not a substitute for the accepted
peer-messaging outcome.

### Accepted Semantics

The public task plane must provide a durable inbound-message record with these
semantics:

- Every accepted peer send returns an immutable delivery identity bound to the
  source task, destination task, dispatch turn, and creation time.
- Delivery identity is distinct from destination turn identity. Several
  deliveries may target or steer the same active turn without becoming one
  message, one acknowledgement or one correlation record.
- A busy destination queues every delivery. It never replaces an earlier
  delivery, folds several payloads into a last-writer-wins slot, or requires an
  active model turn to remain alive for persistence.
- Preserve per-source send order. For concurrent sources, expose one stable
  broker arrival order without claiming wall-clock simultaneity.
- Delivery is at-least-once internally and effectively once to the agent and
  user through immutable identity, deduplication, and idempotent acknowledgement.
- Public read/wait operations expose pending and newly acknowledged delivery
  identities without requiring raw tool outputs, screenshots, accessibility
  scraping, private rollout files, or sidebar inference.
- The conversation UI renders every inbound peer message distinctly and keeps
  unread state until that exact delivery is consumed or explicitly acknowledged.
- Compaction, destination-turn completion, Community restart, and task
  rehydration preserve every unacknowledged delivery and its ordering.
- A sender can observe secret-safe delivery and acknowledgement state for its
  own message. It cannot enumerate another sender's content or another task's
  inbox.
- User authorization remains message- and destination-specific. A task never
  starts peer callbacks merely because it can send messages, saw another task
  ID, or lacks parent-pull tools.

Exact operation and field names remain feature-development decisions. An
additive `inbox` projection or dedicated list/read/ack operations are both
eligible when they preserve the semantics above and keep existing task APIs
backward compatible.

### Non-Blocking Concurrency Contract

Task execution state and mailbox acceptance state are independent. A task may
inspect whether another task is active, idle, waiting, completed, archived, or
attention-blocked for planning and UI purposes. That observation is advisory;
it is never send authorization and never proof that the state will remain
unchanged. Do not implement client-side `wait until idle, then send`: the
recipient can become busy between the observation and the write.

The broker owns the race-free boundary:

- An authorized sender atomically enqueues without waiting for the recipient's
  model turn to become idle. If delivery should wait for an idle turn, express
  that as a broker-owned queue policy, not a client polling loop.
- A task that is running, waiting on another delivery, processing a different
  message, or awaiting user input continues accepting inbox records. Those
  states may delay consumption; they do not lock the mailbox.
- Waiting on one exact dependency acquires no sender, recipient, task, or inbox
  lock. If task X waits for task Z, task Y can still enqueue to X, and X retains
  Y's message as an independent unread record.
- Every reply carries an `in_reply_to` or equivalent correlation identity. A
  wait filters by the expected delivery or correlation identity and returns all
  matching changes after its cursor without consuming, hiding, or
  acknowledging unrelated inbox records.
- Inbox ingestion and model scheduling remain separate. Enqueue completion
  means the durable record exists; it does not claim that the recipient has
  read, acted on, or replied to it.
- Backpressure is explicit and terminal for that attempt. Authorization denial,
  an archived or deleted destination, and capacity exhaustion return a concrete
  rejection without waiting indefinitely, silently dropping, or replacing a
  prior record.

For the canonical X/Y/Z scenario, X enqueues delivery `DX` for Z and waits for
a response correlated with `DX`. While that wait is pending, Y enqueues `DY`
for X. The broker accepts `DY`; X's dependency wait neither consumes nor hides
it. Z's reply wakes the `DX` wait, while `DY` remains independently unread
until X reads or acknowledges that exact delivery.

### Architecture And Ownership Boundary

Keep two coordination planes distinct:

1. **Parent-owned orchestration:** `create_thread`, relationship rehydration,
   `read_thread`, and `wait_threads` retain their current pull-based join and
   cursor semantics. Workers do not send unsolicited callbacks.
2. **User-authorized peer messaging:** `send_message_to_thread` writes one
   durable destination-owned delivery record. Active-turn steering may notify
   the recipient, but a transient tool-output injection is never the sole copy
   or acknowledgement authority.

The broker/persistence owner supplies atomic enqueue, sequence assignment,
deduplication, and restart recovery. The public protocol supplies secret-safe
list/read/wait/ack state. The Desktop projection supplies distinct conversation
items and unread indicators. The packaged coordination skill explains how to
drain and acknowledge the live public contract only after implementation; it
must not advertise the accepted design as a current capability.

Do not solve FR-6 by restoring generic child callbacks, asking every peer to
acknowledge every other peer, duplicating messages into task prompts, adopting
private task storage, or making a central coordinator relay payload content.
Those approaches create callback storms, circular waits, duplicate model work,
or a new single point of message loss.

### Rapid Lab-First Plan

1. Build a bounded broker/projection lab with tasks X, Y, and Z plus at least
   four additional senders. Hold Z active, enqueue `DX` from X to Z, and make X
   wait only for a response correlated with `DX`.
2. While X waits, enqueue `DY` from Y to X and concurrent unique harmless
   payloads from the remaining senders. Change a recipient's execution state
   between one advisory read and enqueue to prove correctness does not depend
   on an idle-state observation.
3. Prove atomic enqueue, stable broker sequence, per-source ordering,
   correlation-filtered waits, unrelated unread preservation, deduplication,
   idempotent acknowledgement, explicit rejection, and exact post-ack absence
   without running another Desktop build.
4. Route at least three deliveries into the same active destination turn and
   prove that every delivery keeps a distinct identity and acknowledgement.
   Then run a coordinator-mediated roster bootstrap with zero peer callbacks
   and prove that no all-to-all handshake is needed for role discovery.
5. Restart the lab between enqueue and acknowledgement and prove that the same
   delivery identities and order rehydrate with no payload loss or duplication.
6. Port only the proved persistence/protocol/projection boundary into the native
   task plane. Preserve existing parent-pull and completion-readback behavior.
7. Build one affected rapid alpha and rerun `IAA-A113-INBOX-001` in a fresh
   destination task. Defer broad regression tests until strict-final
   convergence, but run focused native task and relationship checks on every
   affected alpha.

### Acceptance Criteria

- One destination remains in an active turn while at least six exact source
  tasks concurrently send unique sentinels. All sends return distinct delivery
  identities and a non-terminal queued/delivered state.
- At least three of those sends share one destination turn. Their distinct
  delivery IDs, unread records, correlations and acknowledgements remain
  independently provable; the shared turn never collapses them into one result.
- A sender observes an advisory recipient state, the recipient changes state
  before enqueue, and the atomic enqueue still returns a durable delivery or
  one explicit terminal rejection. No client waits for an idle state.
- X waits for a response correlated with `DX` from Z while Y sends `DY` to X.
  `DY` is accepted within the bounded enqueue call, increases X's unread count,
  and remains independently readable while the `DX` wait is pending.
- Z's correlated reply wakes the `DX` wait without consuming, hiding, or
  acknowledging `DY` or any other unrelated delivery to X.
- The destination's public inbox exposes all six identities and payloads
  exactly once, with exact source binding, stable broker order, preserved
  per-source order, and unread count `6`.
- Ordinary public task readback and the visible conversation surface show all
  six messages distinctly. Proof does not depend on `includeOutputs=true` or a
  raw tool-output card.
- A second source message sent while the first six remain unread becomes a
  seventh record; it does not replace or merge any prior delivery.
- The destination acknowledges the six original identities in a different
  order. Every acknowledgement is idempotent, unread count becomes `1`, and
  the seventh delivery remains independently readable.
- Restart or compaction after enqueue and before acknowledgement preserves the
  same identities, payloads, order, and unread state.
- The sender can read its own delivery/acknowledgement state, while unrelated
  tasks cannot read the inbox or payload.
- A bounded capacity or unavailable-destination case returns a concrete
  rejection and leaves the existing inbox byte-for-byte unchanged. It never
  waits indefinitely, drops silently, or overwrites an earlier delivery.
- Existing parent-pull fan-out/fan-in still joins simultaneous child results by
  cursor with zero unsolicited callbacks. Native relationship rehydration,
  completed-result projection, structured questions, and archive behavior do
  not regress.
- Group roster discovery sends zero peer messages by default. An explicitly
  requested two-way introduction uses directed asynchronous deliveries and
  never creates reciprocal synchronous waits or an implicit all-to-all mesh.
- No duplicate task, callback loop, private storage read, Computer Use action,
  screenshot, accessibility scrape, or replacement message participates in
  proof or recovery.

### Current Decision And Next Owner

FR-6 is `accepted`. It is not implemented, dispatched, candidate-ready,
packaged, installed, or live-accepted. The current alpha113 observation is
`CURRENT_FAIL` only against this newly accepted inbox contract; it does not
reopen the previously accepted parent-pull relationship rows. The next owner is
[the feature implementation pipeline](feature-implementation-pipeline.md),
which may schedule the bounded six-sender broker/projection lab as the
separately authorized priority-2 slice. A material change to durable per-message
identity, destination ownership, acknowledgement, restart recovery, public UI
projection, or parent-pull separation returns to this roadmap.
