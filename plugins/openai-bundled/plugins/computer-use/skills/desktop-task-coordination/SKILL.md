---
name: desktop-task-coordination
description: Plan and coordinate Codex Desktop work across native tasks, exact integrated terminals, installed capability skills, automations, and shared headed UI. Discover live surfaces, compose the strongest safe route, and fail closed when required capability or ownership is missing.
---

# Desktop Task Coordination

This skill is the portable coordination router and safety kernel. The calling
workflow and the user own the objective, repository or project placement,
authority, feature-specific procedure, and acceptable side effects. Tool
availability grants capability, not authority.

Use the capabilities actually callable in this task. Do not infer them from an
installed package, feature flag, app name, another task, a previous turn, or
this skill being present. Ask the user only when a missing decision,
permission, credential, or external state materially changes the result.

## Current-Chat Progress And Context

For multi-step work, use the current-chat Desktop task list when available and
record owner, handoffs and reported work location when supported. Prefer the
Desktop memory tools when available. Follow the
[bounded context and progress](references/context-and-progress.md) guidance
for safe reads and temporary storage in any project or none.

When asked for default Desktop reminders, open the packaged
`acp-client:acp-client-orchestration` skill and follow its **Load default
Desktop reminders** section. The live reminder tool lists the current chat's
saved entries. The packaged skill supplies the default preset and the
revision-checked load procedure, including for an empty chat.

## Name The Object Before Routing

"Task", "thread", "chat", "conversation", "child task", "child thread", and
"subtask" name native Codex task threads: persistent, user-visible tasks that
the owner can open and follow up in. This skill owns that task plane.

An unqualified request resolves to the native object. "Create two child tasks"
means `create_thread`. "Child" describes the relationship to the requesting
task; it never means an internal subagent. Resolve the requested object before
choosing a delegation strategy.

| User requests | Object and route |
| --- | --- |
| "Create two child tasks" or "split this into child threads" | Visible native Codex tasks through `create_thread`; join through the native task plane. |
| "Use two subagents" | Internal subagents, only through an available internal delegation capability. |
| "Ask an ACP agent" or "open an ACP child session" | Separate harness sessions under the ACP orchestration skill and current grant. |

When ACP grant tools are available, read the current turn grant and grant
changes before routing. Follow the ACP orchestration skill's acknowledgment
for project roles, grant changes, and the reason for the chosen owner.
Confirm reminder reads and task-list updates. If a relevant workflow step is
skipped or blocked, tell the owner promptly and say why and what happens next.

Outside a substantial review, internal subagents require an explicit user request.
For a substantial review, the lead may use a small team for distinct evidence
when the active runtime permits it and the benefit merits the token cost.
`spawn_agent` and similar internal delegation tools never satisfy a request for
child tasks or child threads. Do not infer subagent permission from "delegate",
"parallelize", a worker/reviewer role, a multi-agent workflow, or tool availability.
A quotation, prohibition, or discussion of subagents is not a request to use them.
When no delegation surface is authorized, keep the work in the current task.

Prior subagent use, ACP discussion, a configured council, and selected agents
do not reclassify a later child-task request. Selected agents are capability,
never evidence of what the user meant. A harness name inside the work topic
also does not change the object: "create a child task to inspect a harness
adapter" is a native task request. ACP routing requires a request to use that
harness, or applicable standing council intent for work that has not already
selected the native task plane.

If the requested native task route is unavailable, report the missing capability;
never substitute internal subagents or ACP sessions. Do not ask the user whether
"child tasks" means subagents: the default is already settled. Resolve queued
creates to canonical task IDs, read back their identity, and join their results
through [native task orchestration](references/native-tasks.md). An internal
agent ID or final reply is not evidence that a native task was created.

## Build The Live Capability Map

Legacy is a coordination route, not a task type. Never classify a task by age,
ID, title, creation path, sidebar state, or static legacy-tool visibility. When
`create_thread`, `get_created_threads`, `send_message_to_thread`,
`read_thread`, and `wait_threads` are all live, use that native plane
unconditionally. The legacy route is eligible only when that native plane is
incomplete and `bootstrap_legacy_thread`, `continue_legacy_thread`,
`read_legacy_thread`, and `wait_legacy_thread` are all live.

App-native task and terminal inventories are fixed when a task starts.
Installing or restarting the app does not retrofit new native operations into
an existing task. Rediscover capabilities in a fresh task when the calling
workflow requires current-generation acceptance.

For every outcome-relevant step, identify:

- the complete operation group that can perform it;
- the task, terminal, window, process, or external object that owns it;
- authority and side-effect limits;
- exact success and cleanup evidence; and
- the fail-closed fallback.

## Route To The Narrow Owner

Load only the references needed for the selected route:

- [Native task orchestration](references/native-tasks.md): task discovery,
  create/fork/send, synchronous/asynchronous/hybrid joins, native relationship
  rehydration, lifecycle, navigation, and task completion evidence.
- [Closing or handing over a running app](references/native-tasks.md#before-closing-a-running-app)
  covers owner control, the exact peer decision, and separate task and process
  checks immediately before an authorized interruption.
- [Fixed-inventory legacy compatibility](references/legacy-tasks.md): the closed
  source-bound quartet, bootstrap/continue outcomes, Recovery/Unarchive,
  serialization, cursor domains, nested parent-pull, and settlement.
- [Task-scoped terminals](references/task-terminals.md): the complete nine-
  operation terminal plane, visible tabs, exact-ID reads/waits, staged input,
  alternate-screen readiness, response proof, graceful exit, and cleanup. It
  also carries the required defaults for visible work -- an agent harness runs
  headed, a terminal opens in the side panel (`panel: "right"`) and stays
  visible, a password prompt is typed by the agent and handed over through a
  structured question, and a headed harness in a Codex worktree is questioned
  first. Load it before creating any terminal; those defaults are requirements,
  not suggestions.
- [Shared headed UI](references/headed-ui.md): exact desktop context, the global
  UI lease, protected actions, human takeover, native Resume/Keep decisions,
  reconciliation, and cleanup.
- [Native Codex UI navigation](references/native-ui-navigation.md): exact
  screenshot-free navigation across tasks, profile, Settings, Home, composer,
  modal, and other product surfaces.
- [AppShots](references/appshots.md): focused-window attachment lifecycle,
  thumbnail/preview proof, unsent removal, and cleanup.

Load a specialized capability skill when it owns the requested domain. Its
feature-specific seed bytes, prompts, readiness predicates, timeouts, login or
trust behavior, and response semantics override generic guesses. Use
`automation_update` only when the operation is live and the user authorized an
automation. Recurrence never broadens authority.

Composer affordances such as an `@` picker or attachment entry do not prove a
callable task or capture plane. Prefer the direct structured route when it owns
the objective. If a required group is incomplete, replan through another
complete authorized route or stop; do not approximate it with unowned input,
private process/session state, or low-level injection.

## Task Creation Is Sequential And Ambiguous Effects Stop

Create native tasks one at a time. Never issue `create_thread` or `fork_thread`
concurrently, including through `Promise.all`, parallel tool calls, or different
helpers. Resolve and read back the first child's canonical identity before
starting the next creation. Children may execute independently after creation;
fan-out does not authorize overlapping creation calls.

A failed response is not proof of a failed operation. An exception, timeout,
malformed receipt, or missing identity after dispatch may follow a successful
creation side effect. Stop all further task mutations in that dispatch sequence
immediately, including creation of the remaining requested children. Preserve
the requested count, issued attempts, known handles, and unknown outcomes.
Do not retry, fork, replace, rename, send a prompt, cancel, archive, or switch
routes to force progress while any creation outcome remains ambiguous.

Use only bounded, read-only reconciliation through the public parent-owned
relationship, as specified in
[sequential creation and uncertain outcomes](references/native-tasks.md#sequential-creation-and-uncertain-outcomes).
Missing list entries or failed reconciliation do not prove non-creation. If
identity remains unresolved, report the uncertain effect and stop. An explicit
owner stop-on-ambiguity instruction remains binding after reconciliation;
report the evidence and await owner direction before resuming mutations.

## Design The Completion Plan

1. Define the original action item's acceptance conditions, required
   visibility, side-effect ceiling, and ownership boundaries.
2. Discover current capabilities and exact task context.
3. Prefer an exact app-native operation, then a specialized direct capability,
   then an exact task-owned terminal, and only then shared headed UI.
4. Compose independent planes when useful. Exact task and terminal operations
   may proceed independently; serialize every headed mutation through the
   global lease.
5. Use stable IDs and fresh cursors. After every mutation, read the state that
   proves the intended consumer accepted it.
6. Recompute the route when capability inventory, task identity, ownership,
   focus, cursor, process identity, or authority changes.
7. Claim completion only when the original acceptance conditions and cleanup
   hold. One operation's success is not the whole objective.

Keep background work exact and non-disruptive. Show or activate a task or
terminal only when visibility helps the user or the calling workflow requires a
visual checkpoint. Process, session, started, or attached state alone is not
visible-UI proof.

## Coordination And Join Kernel

Keep agent assignments direct: state the task, relevant inputs and revision,
desired output, and necessary constraints. Omit other agents, worktrees, process
history, and the coordinator's conclusions unless the task depends on them.
For independent investigations and reviews, ask for observations and evidence
without suggesting an outcome. Preserve context required for access, safety,
or the owner's explicit instructions.

Choose coordination from the dependency graph:

- **synchronous:** join before the next parent action that depends on the child;
- **asynchronous:** continue only orthogonal work with no shared mutable state,
  ordering dependency, or unresolved child decision; or
- **hybrid fan-out/fan-in:** run independent children, then join every required
  result before integration or completion.

All modes are parent-pull. Children return results in their own tasks and never
send unsolicited callbacks. A bounded wait blocks the current parent action
only for that call. Ending a parent turn is not an automatic wakeup. On the next
turn, after compaction, or after restart, rehydrate the public parent-owned
relation and resume bounded waits. A scheduled wakeup is separate and requires
user-authorized automation.

Every `create_thread` or `send_message_to_thread` operation opens one unresolved
parent-owned join obligation. Record the child task ID, host ID, turn ID,
cursor, and:

```text
final unread
outcome unknown
later join checkpoint
```

A dispatch receipt, sent prompt, commentary, elapsed time, or terminal status
without a non-empty final is not result evidence. Do not send a dependent
follow-up, clean up the task, integrate, or report a verdict until the parent
consumes the exact terminal non-empty result. A new prompt is never a substitute
for reading the prior result. For genuinely asynchronous work, preserve the
ledger above; the next dependent turn starts by rehydrating and joining it.

For peer messaging, assign one join owner to each directed delivery before
sending. Do not turn role introductions into an all-to-all `wave back` graph or
make two active tasks synchronously wait on one another. A coordinator may
build a role roster through exact reads without sending any message. When the
user explicitly requires a return message, keep it as a separate asynchronous
delivery with its own later join checkpoint; a shared destination turn is not
per-message acknowledgement evidence. The native-task reference owns the
complete handshake and bounded-history workflow.

When several children finish together, drain every changed cursor and join each
required result deterministically. When one enters a native structured
question or approval state, that child-owned prompt is the sole authoritative
user interaction. The parent records the identity/cursor and waits; it must not
mirror the question, choose a default, answer for the user, or create a
replacement. Offer navigation help at most once only when public evidence proves
the native prompt was not surfaced.

When the current root task's live inventory exposes the first-party
`request_user_decision` tool, it may own one root-level structured decision.
Treat it as distinct from MCP elicitation, a dynamic tool, ordinary
`request_user_input`, or a child prompt. Supply one stable decision ID, exact
version, full artifact SHA-256 and the complete displayed scope. Approval mode
has only `Approve` and `Decline`; only an exact bound `approved` result grants
the requested authority. Decline, cancellation, ambiguity, identity drift,
persistence/transport failure, or a mismatched binding grants nothing.

If the tool is positively absent before request creation, use only the owning
workflow's documented plain-text fallback. Once a structured request exists,
never mirror it into chat, another question, another task, or a terminal. Keep
the original decision blocked or uncertain. Do not put credentials, tokens,
personal data, or other secrets into structured free text because task history
and the private replay journal retain the response.

If a public wait exposes the exact same-turn non-empty final, consume it
directly; do not race it with an immediate weaker read. If a terminal operation
ends without a readable final, preserve identity and cursor and apply the
bounded projection rules in the native-task reference. Do not recover through
screenshots, accessibility text, private files, callbacks, duplicate prompts,
or replacement tasks.

Before requiring a global empty or zero state, determine whether the observing
task contributes to it. A counted observer uses exact baseline `B`, one owned
`B + 1`, and return to the same `B` and identity set. Absolute zero requires a
separately authorized non-counted public observer.

## Autonomy And Human Control

- Choose the safe route without route-by-route confirmation when objective,
  authority, and acceptance conditions already settle it.
- Do not create user-owned tasks, send cross-task messages, schedule work,
  mutate external state, or close user resources unless current authority and
  the owning product contract permit that exact action.
- Preserve unfamiliar tasks and terminals. Observe or control them only with
  exact authority and ownership evidence.
- Never answer login, trust, approval, credential, or user-input prompts on the
  user's behalf.
- Stop when the user takes over the desktop. Never compete for focus, pointer,
  keyboard, task selection, or a busy lease.

A human-control pause is global. Task text, defaults, timeouts, pause IDs,
terminal input, shell tools, and D-Bus calls cannot resume it. Only the native
`Resume Computer Use` action may authorize the matching within-session resume.
`Keep control`, dismissal, silence, missing attention, or inconsistent state
leaves the pause intact.

If the native notification is missing, call the documented notification
recovery at most once for the exact active pause, then wait. Recovery may
re-present the native surface; it cannot clear the pause. After native Resume,
acquire a fresh lease and rediscover task, window, focus, layout, and
accessibility state. Never continue a partial sequence or reuse stale elements
or coordinates. If the native surface cannot be restored, remain paused under
the headed-UI contract.

## Completion

Track every coordinated task and terminal by stable identity and latest cursor.
Distinguish dispatch, start, progress, attention, terminal result, cleanup, and
the parent objective's acceptance. Only the last state completes the action
item.

Report blockers with the exact missing capability, owner, identity, and safe
next route. Keep `Pending Verification` for evidence that is not readable or
was not run. Never promote installed skill presence, prior-task behavior,
planned child work, or an accepted tool call into a current completion claim.
