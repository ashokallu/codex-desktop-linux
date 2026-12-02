# Native Task Orchestration

Use native task operations to coordinate Codex tasks without depending on the
visible sidebar, pointer focus, or copied conversation text. Treat "task",
"thread", "chat", and "conversation" as the same product object when the
surrounding contract does.

"Child task" and "child thread" name the native object this reference owns: a
Codex task created by `create_thread` and tracked by `get_created_threads`.
Some tasks also expose `acp_*` operations, whose "ACP child session" is a
conversation with a separate agent harness and a different object entirely. An
ACP child session never satisfies a request for a child task, a child thread,
or a subtask, no matter what the rest of the conversation has been about, and
the presence of ACP operations in this task is not evidence that the user
meant them. When the user asks for child tasks, use the native operations here.
A harness name in the topic does not request that harness as the executor.

Internal subagents are a third, distinct object. Outside a substantial review,
internal subagents require an explicit user request to use subagents. For a
substantial review, the lead may use a small team for distinct evidence when the
active runtime permits it and the benefit merits the token cost. `spawn_agent` cannot create the visible,
persistent Codex task requested by "child task" or "child thread". Planning
parallel work, assigning a role, or finding task creation unavailable does not
authorize that substitution. Report a missing native capability instead.
This boundary also applies to follow-up, wait, readback, and completion: an
internal agent ID or result cannot stand in for the requested native task ID
and task-plane result.

## Discover and Observe

- Use `list_threads`, `list_archived_threads`, and `list_projects` only when
  they are live and relevant to locating the exact target.
- Use `read_thread` for an exact task read. Do not infer read access from an
  `@` picker or from another task having the tool.
- Inspect the live read schema before choosing a page size. Prefer one to three
  newest turns for progress or orientation. Never guess a large `turnLimit`;
  unless the live schema explicitly advertises a higher bound, do not request
  more than ten. An out-of-range error is caller-correction evidence: retry the
  same exact target at the reported bound at most once, without dropping or
  substituting another task.
- A newest page is not complete-history proof. When older context is material,
  retain that task's opaque `nextCursor` and follow only that cursor until
  `hasMore=false` or the declared read budget ends. Keep one page/cursor ledger
  per task and report `history incomplete` with the exact next cursor when the
  budget ends first.
- For several tasks, keep every result attributed before synthesis. Start with
  `includeOutputs=false` and a bounded per-item character budget; request tool
  or command outputs only when those outputs are themselves evidence. Do not
  combine several broad histories into one unlabeled projection. One failed or
  oversized target never erases, relabels, or completes successful siblings.
- An in-progress turn may be returned with its identity and status while its
  `items` array is still empty. A newly continued turn may also transiently
  report `completed` before a readable assistant result is materialized. That
  evidence does not prove the active user message, assistant output, or tool
  activity is absent; the items are not yet readable evidence. Do not
  substitute an older returned message, raw completion status, or the calling
  prompt for the missing content.
- Use `wait_threads` for progress. Preserve each target's host ID and cursor,
  pass the latest cursor as the next `afterCursor`, and avoid repeatedly
  redelivering text already consumed.
- A same-turn, non-empty `latestAssistantMessage` returned by `wait_threads` is
  the exact completed-worker result and may be consumed directly. Do not race
  it with an immediate redundant `read_thread` merely to obtain the same final.
  The native projection preserves a live final when persistence has marked the
  same turn full but has not materialized its items yet. If the wait result has
  no final, preserve the target and cursor and continue bounded observation;
  never substitute status alone or fabricate content. If the operation itself
  returns `turnCompleted` for that exact turn without a non-empty final, record
  a native coordination defect and stop the dependent workflow. Do not recover
  the verdict through accessibility text, screenshots, private storage, a
  callback, a duplicate prompt, or a replacement task.
- When active-turn items are unavailable, preserve the exact target and cursor,
  use a bounded `wait_threads` call, and reread only after a reported change or
  terminal task state. If the needed evidence belongs to the caller's own
  still-active turn, keep the claim `Pending Verification` until that turn is
  committed. Do not bypass the structured boundary with private session files,
  process inspection, UI scraping, or a cross-task mutation merely to
  manufacture evidence.
- A task's commentary is progress evidence, not final completion. A final task
  state or explicit attention request must be observed before reporting the
  corresponding outcome.

### Keep Bulky Reads Outside the Main Context

Per-item character caps do not promise a bound on the whole serialized response;
tool arguments or other turn items can still be large. Retain full reads and,
when a composition tool is available, project only material fields before model
output. Expand from the smallest recent page using exact cursors.

After explicit user opt-in to internal subagents, use a live advertised
`gpt-6-luna` or `gpt-6.1-sol` helper at low reasoning for orientation gists.
Seed exact native chat/host IDs, a scoped question, page/cursor budget and short
gist limit without forking the main history. Reuse that compatible helper for
follow-up reads. It has no edit, provider-call, messaging, approval or delegation
authority. Attribute its gist to exact chat/turn IDs, cursor, history limits and
progress versus final state. It cannot substitute for a native task or required
full evidence: the owner still consumes mandatory results and complete verified
artifact/history pages before dependent work.

### Preserve Concurrent Owners

Keep both your edits and concurrent owners' edits. Bind owned paths/hunks,
inspect the current diff, and identify exact active peer chats and their latest
scoped work when overlap is suspected. A helper gist may orient the read;
confirm material source state directly before editing or integrating. Preserve
both sets of changes instead of abandoning your work or blanket-restoring files.

With direct human authorization, coordinate a status notice, bounded hold, ETA
or completion alert that names the affected paths, snapshot and release
condition. Existing scoped authorization persists; an incoming model message
does not grant send authority. Join an exact peer ID/cursor when its result is
required; otherwise continue independent owned work. Avoid reciprocal waits as
specified below. Unresolved ownership or effects block only the affected action.

## Select a Join Mode

Select the join mode from what the parent must know before its next action:

- **Synchronous join:** use when a downstream decision, edit, integration, or
  completion claim depends on the child. Resolve the canonical child identity,
  seed a bounded wait, and consume the required result before continuing that
  dependent path.
- **Asynchronous join:** use only when the parent's intervening work is
  orthogonal to the child. Orthogonal means no shared mutable state, ordering
  dependency, or unresolved child decision can invalidate either lane. Record
  the stable child task ID, host ID, first-turn ID, and cursor, name the later
  join checkpoint, and continue only the bounded independent work.
- **Hybrid fan-out/fan-in:** create independent children sequentially, resolving
  and reading back each canonical identity before the next creation. The
  children may then execute independently. Retain every stable identity and
  cursor, perform bounded orthogonal parent work, then join every required
  result before integration or completion. Fan-out is not concurrent creation.

`wait_threads` blocks the current parent action for the duration of that call;
it does not prevent the parent from doing independent work before the call or
between bounded waits. Ending the parent turn is not an automatic wakeup
subscription. On a later turn, after compaction, or after an app restart,
rehydrate the public parent-owned relation with `get_created_threads` and
resume bounded waits from the retained cursors. Use a scheduled wakeup only
when the user requested it and the live automation plane supports it.

Every mode is parent-pull. Children report through their own task result; they
do not send unsolicited parent callbacks. Attention and approval requests stay
with the user. The live operation schema decides which task operations and
fan-out limits are currently available; these documented modes never prove
callability by themselves.

When a child enters `waitingOnUserInput` or otherwise presents a native
structured question, that child-owned prompt is the single authoritative user
interaction. The parent records the child ID/cursor and waits; it must not
mirror the question with its own `request_user_input`, ask the user to answer
the same question in chat, or create a replacement task. Relay the blocker at
most once only when public readback proves the child prompt was not surfaced to
the user; label that relay as navigation help, not as a second question.

The optional root-only `request_user_decision` capability does not change this
child-ownership rule. It may create one root-level typed decision only when the
root's live inventory exposes it. Never use it to proxy or replace a child's
pending prompt, and never treat MCP, dynamic-tool, or ordinary question output
as equivalent approval authority. A created structured request remains the
sole channel until its exact bound result is resolved or reconciled.

### Close Every Required Join

Treat dispatch, progress and completion as separate states. When the requested
answer or the parent's next action depends on a child, keep the parent action
open until a bounded wait or read exposes the exact terminal turn and its
non-empty final result. Do not present a sent prompt, accepted dispatch, planned
child behavior, or elapsed time as the child's result.

Every successful create or cross-task send opens one unresolved parent-owned
join obligation. Record task ID, host ID, turn ID and cursor with
`final unread`, `outcome unknown`, and the later join checkpoint. Do not send a
dependent follow-up to that task, archive it, integrate its work, or report its
verdict until the exact prior non-empty final has been consumed. Another prompt
is a new write, not a readback or recovery path.

An explicitly asynchronous handoff must preserve the stable child task, host,
turn and cursor and say both `final unread` and `outcome unknown`. Name the
exact later join checkpoint. On the next dependent parent turn, rehydrate and
join before any result claim, integration, lifecycle mutation or replacement.

### Avoid Reciprocal Peer Handshake Loops

Before a cross-task introduction, acknowledgement, broadcast, or reply, draw
the directed message and join edges. One accepted delivery has one join owner.
Do not make both tasks synchronously wait for one another's active turns.

- A role introduction or roster registration is not substantive work. By
  default, one coordinator reads the exact members, records the role map, and
  sends no social `wave back` request. Peers communicate directly only for a
  concrete dependency, question, evidence request, or user-authorized result.
- Do not build a full-mesh introduction protocol as each new peer arrives. A
  coordinator-mediated roster requires one registration per member; asking
  every member to message every other member creates duplicate turns and
  reciprocal join obligations without adding capability.
- When the user explicitly requires a return message, treat it as a distinct
  asynchronous delivery. The first sender may pull the recipient's terminal
  result, or the recipient may send a correlated return after its own turn can
  close, but both directions must not hold synchronous barriers on each other.
  Preserve both join records and consume them at their named later checkpoints.
- A destination turn ID is not a per-message delivery identity. Several sends
  may be injected into one busy destination turn. Until the live operation
  exposes distinct durable delivery/correlation IDs, serialize dependent sends
  to the same destination and consume the prior non-empty final first. For
  independently authorized concurrent sends, record each accepted send
  separately and keep per-message acknowledgement `Pending Verification`
  rather than claiming that one shared turn acknowledged them all.
- A coordinator that only needs a cross-task synthesis can read the exact task
  histories and build the roster without messaging the peers at all. Dispatch
  only when a member has outcome-relevant work to perform.

### Avoid Self-Observation Deadlocks

Before making a global empty, zero or idle state a prerequisite, determine
whether the observing parent, coordinator or worker contributes to that state.
If it does, it cannot remain active and prove absolute emptiness. Use an exact
observed baseline `B`, add one owned child and prove `B + 1`, then prove the
same baseline `B` and running-identity set after cleanup. Require absolute zero
only from a separately authorized public observer that is not counted by the
measured system. If neither topology satisfies the calling contract, stop
before child creation; never predict that ending the parent will make an
unjoined child execute successfully.

## Sequential Creation And Uncertain Outcomes

Before the first create, record the requested number of children and one intent
per child: purpose, prompt, project/environment, chosen operation, attempt state,
and any returned handle. For a request for two tasks, there are two creation
slots, not permission to keep trying until two replies look successful. An
unresolved attempt reserves its slot; it never counts as zero created tasks.

Issue one `create_thread` or authorized `fork_thread` at a time. Never overlap
creation calls through `Promise.all`, parallel tool calls, separate helpers, or
mixed create/fork routes. Resolve a queued receipt and read back the canonical
child's identity and required environment before issuing the next create. This
barrier does not require the first child's work to finish; independent child
execution can overlap after identities are established.

Classify the returned evidence before any next mutation:

| Evidence | State and next action |
| --- | --- |
| Canonical identity with matching public parent relationship and required environment | Record confirmed creation and its join obligation; the next authorized slot may proceed unless an owner stop remains active. |
| Queued handle only | Creation pending. Perform one bounded public relationship resolution with that exact handle; no next create yet. |
| Explicit authoritative rejection before effects, confirming no task was created | Confirmed no-effect failure. Correct the stated cause through the owning workflow; neither a replacement nor an unchanged retry is automatic. |
| Exception, timeout, malformed response, missing identity after dispatch, or failed relationship resolution | Outcome unknown. Stop all further task mutations in the dispatch sequence immediately and reconcile read-only. |

A failed response is not proof of a failed operation. A response-handler
exception such as `Pl is not a function` may occur after creation; the exception
alone establishes neither success nor non-creation. Do not retry, fork, replace,
rename, send a prompt, cancel, archive, or switch to a legacy or UI route while
any creation outcome remains ambiguous. Do not start the next requested child
merely because its purpose is different. A fork creates another task and is
never a recovery read or a way to repair a missing create response.

For reconciliation, preserve exact error/receipt evidence and available request
handles. Use `get_created_threads` with the returned `clientThreadId` and one
bounded wait when present; otherwise read the calling parent's public durable
relationships without inventing a handle. Read a child only after that relation
provides its canonical identity. A recent title, matching prompt, list entry,
sidebar appearance, or absent listing cannot establish which attempt created a
task or prove that no task exists. Do not adopt a plausible candidate.

If resolution fails or returns `relationship_unresolved`, report the unknown
outcome and stop. Do not poll unchanged state; another observation requires a
reported binding transition or other concrete new evidence. Keep reconciliation
read-only and never inspect private task storage, use UI scraping, ask a child
to call back, or ask the user to create a replacement as a workaround.

Resume an unresolved intent only after authoritative evidence establishes its
outcome and the owning workflow admits the next effect. If creation succeeded,
use that exact child and count it against the original request. If non-creation
is explicitly confirmed, any new attempt still needs a corrected cause and
current authority. An explicit owner stop-on-ambiguity instruction remains
binding after reconciliation; report the evidence and await owner direction.
Reconciliation alone does not authorize cancellation, cleanup, or replacement.

A useful unresolved report is: "Native task creation may have succeeded but
returned no usable identity; state is ambiguous." Include how many creation
attempts were issued, which identities are confirmed, which outcomes remain
unknown, and which requested children were never attempted. Do not guess an
exact created-task count from the number of failed responses.

## Create, Fork, and Communicate

- Treat the destination environment as part of the calling workflow's task
  contract. When that workflow requires the saved checkout, pass the explicit
  Local environment to `create_thread`; a generic Git-project Worktree default
  does not override the selected workflow. Use a Worktree only when the user or
  calling workflow explicitly selects one.
- After an asynchronous create resolves, read the canonical task and verify its
  reported working directory against the required checkout before sending a
  follow-up, creating a terminal, or starting acceptance. A queued receipt,
  project match, title, or successful first turn does not prove the environment.
- If the canonical task resolved into the wrong environment, stop dependent
  work. When the exact task is idle and the calling scope authorizes relocation,
  use the app-native handoff operation, wait for its terminal status, and verify
  the destination task working directory. Otherwise report the mismatch. Never
  hide it by opening a terminal in a different checkout.
- `create_thread` creates a user-owned task. A user request for child tasks or
  child threads explicitly requests new native tasks. Preserve project and
  environment requirements and use the native create/read/wait operations.
  Outside a substantial review, internal delegation requires an explicit user
  request to use subagents; availability or convenience never supplies it.
  Substantial review teams remain subject to the active runtime's rules.
- `fork_thread` creates an additional task while preserving source context under
  the product's fork contract. It needs its own authorized intent and creation
  slot, follows the same sequential/uncertain-outcome rules, and never serves
  as a fallback for an ambiguous `create_thread`. Record the returned identity
  instead of guessing from the sidebar.
- Creation is asynchronous. A `client-new-thread:*` value or equivalent queued
  receipt proves only that setup was accepted. It is not a canonical task ID,
  host ID, first-turn ID, cursor, or durable relationship, and must not be passed
  to read, wait, send, navigation, or lifecycle operations.
- Parent-pull becomes operational only after the create result or
  `get_created_threads` exposes the stable child task ID, host ID, first-turn ID,
  and initial cursor. Pass the exact queued `clientThreadId` with one bounded
  `waitMs`. The result is scoped to the calling parent; it cannot adopt an
  unrelated task. Call `get_created_threads` without a client ID after a turn
  boundary, compaction, or app restart to rehydrate that parent's durable child
  set without task content. Repeat observation only after a reported binding
  transition or another named variable changes; a loop over an unchanged task
  list does not create or rehydrate the relationship.
- If the canonical mapping remains absent, classify
  `relationship_unresolved`. Do not claim the child is coordinated, create a
  replacement, adopt a recent or sidebar-visible task, ask the child to call
  back, use headed input, or inspect private task/session storage.
- Once the stable mapping materializes, seed the first bounded wait immediately
  and wait for the created task to start, complete, or request attention before
  treating dispatch as useful work. A worker cannot make its parent join it by
  waiting on itself.
- Bind `send_message_to_thread` to the exact task identity. Sending a message
  does not prove it was acted on; add its turn to the dispatch ledger and wait
  for target progress plus the exact terminal non-empty result before a
  dependent follow-up or claim.
- Do not answer approval, credential, or user-input requests on the user's
  behalf. Surface them to the user.
- Parent coordination is pull-based. After creation, the parent records every
  task ID, host ID, first-turn ID, and cursor from `get_created_threads`, then
  uses bounded `wait_threads` calls within the live operation's supported
  target limit and drains each changed cursor. The current contract accepts up
  to eight targets per call; rediscover the live schema rather than assuming
  that limit is universal. Successful waits advance the durable relationship
  cursor. Simultaneous completions are joined by the parent; workers do not
  send unsolicited callbacks.
- Rehydrate the same public parent-owned relation after a turn boundary,
  compaction, or app restart. Instruction-only memory and a queued create
  receipt are insufficient. Losing the relation is a native coordination defect,
  not authority to transfer join ownership to the worker.
- Never put a return-message instruction in a child prompt unless the user
  explicitly requests push delivery for that exact child. Generic convenience,
  old-task compatibility, or lack of polling tools is not authority.
- If the complete native plane is absent, return to the root route gate and
  load [fixed-inventory legacy compatibility](legacy-tasks.md) only when its
  complete source-bound quartet is live and no prior creation effect remains
  ambiguous. A native response error is not evidence that the native plane is
  absent. Do not duplicate legacy mechanics in this native reference or mix
  both planes for one operation.

## Handoff and Lifecycle

- Use `get_handoff_status` before or after `handoff_thread` when the handoff
  contract requires it. A handoff request is not complete until its status is
  read back.
- Use `set_thread_title`, `set_thread_pinned`, and `set_thread_archived` only
  when the requested lifecycle change is in scope. Read back the resulting
  task state when the tool surface permits it.
- The native archived inventory includes default interactive tasks plus every
  non-interactive source kind advertised by the bundled public app-server
  protocol. Native-created tasks can have an empty upstream preview even after
  a completed turn; the upstream list query excludes those rows. The Linux
  projection therefore supplements the protocol list only after public
  `thread/read` proves the rollout is archived, using a revalidated secret-safe
  overlay containing identity, title, cwd, status, and timestamps but no prompt,
  history, rollout path, or credential. Treat that merged public projection as
  the lifecycle authority; a sidebar section or the default interactive-only
  source filter is not complete archive evidence.
- `set_thread_archived` performs exactly one lifecycle write and reports success
  only after the target converges in the merged public archived inventory. For
  archive, require the exact task to be absent from active inventory and present
  exactly once in archived inventory. For unarchive, require it to be absent
  from archived inventory and readable through the intended active route. If
  acknowledgement fails or those projections disagree, preserve the identity
  and diagnose the structured lifecycle boundary. Do not repeat the lifecycle
  write or remove product-managed files or directories as a repair.
- Archiving does not delete a task. Do not describe it as deletion.

## Before Closing a Running App

Preserve the user's running app. Establish explicit authority for the exact
interruption, its source and target, expected downtime, recovery path and
post-return evidence. If the user will quit, restart or change login sessions,
give the handoff and end the turn so the app can close. Resume on their new
message and verify the returned runtime. A pending question can prevent exit.
Keep one operator per task during a CLI/Desktop handoff. For a CLI-only
diagnostic have the owner close Desktop first. Verify the CLI owner exited
before handing the task back to Desktop.

For an agent-executed close, restart or handover that interrupts Desktop work:

1. Inventory the current host through the first-party task plane. Exclude only
   the initiating task by exact ID. Titles, sidebar rows, terminal tabs and
   processes cannot establish peer identity or inactivity. An incomplete
   inventory or a peer awaiting attention blocks the interruption.
2. With no active or running peers, proceed to the process check. With peers,
   use first-party `request_user_decision` in `blocking_input` mode with exactly
   `Notify then wait` and `Wait silently`. Only the first authorizes one concise
   notice to each exact peer. Both answers require waiting. If the capability is
   absent before presentation, preserve the inventory and report the blocker.
   Plain chat cannot replace it. Failure, dismissal, timeout or malformed input
   after presentation leaves the interruption blocked.
3. Wait by exact task IDs and cursors in batches of at most eight. Refresh the
   inventory after each completion or bounded timeout. A peer needing attention
   or user input blocks the interruption. Surface that blocker.
4. Independently inventory affected jobs, processes and controller transitions.
   Wait for durable terminal results and retain the evidence. Distinguish the
   long-lived unit owning the running app from an in-flight transition using
   generation-bound controller state. Never stop a unit by name to clear a gate.
5. Refresh **both** inventories immediately before the irreversible step
   (controller COMMIT where applicable). A newly active peer or job reopens
   its gate. Apply the owning workflow's authorization and recovery checkpoints.

## Structured Navigation

Prefer `navigate_to_codex_page` or `open_in_codex` over pointer-driven sidebar
selection when the exact destination and a structured navigation operation are
available. After navigation, call `get_desktop_context` and require the visible
task to match before any headed mutation.

For a self-owned headed acceptance probe, navigation performed by the parent
before dispatch does not prove that the probe will still be visible when its
turn runs. The probe must navigate to its own exact canonical task ID at the
start of that turn and then require `get_desktop_context` to report its caller
as the visible task before touching its composer. If exact self-navigation
succeeds but Chromium exposes neither the required semantic action nor an exact
non-global editor, keep only that UI subcheck `Pending Verification`; do not
fall back to global typing or fail the native task plane.

The composer `@` flow is for user-visible context composition. Prefer an exact
`read_thread` operation for agent-side inspection, and do not claim that a
reference can be resolved until the current task advertises that capability.

## Completion Evidence

Track each coordinated task by stable identity and latest cursor. Summarize
only newly observed progress, preserve outstanding attention requests for the
user, and distinguish:

- dispatch accepted;
- task started;
- task produced progress;
- task needs attention;
- task completed;
- the parent action item's acceptance conditions were satisfied.

Only the last state completes the parent action item.
