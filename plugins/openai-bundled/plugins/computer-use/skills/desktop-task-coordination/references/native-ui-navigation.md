# Native Codex UI Navigation

Use this reference when visible Codex navigation is itself required and no
complete structured navigation operation can produce the exact outcome. It
extends [Shared headed UI](headed-ui.md); it does not grant authority to open,
change, or close a product surface.

## Choose the Route

Prefer an exact structured Codex navigation operation when it is live and owns
the destination. Use semantic accessibility only when visible interaction is
required or the structured plane is incomplete. Never substitute pointer
coordinates, global keyboard input, a screenshot, private application state, or
process manipulation for a missing exact route.

A workbench opener's `queued` result is a dispatch status, not proof that the
tab is absent or visible. When needed, bind the visible task through desktop
context and inspect the workbench's public accessibility state, or use the
owner's direct observation. A partial tree cannot prove a tab is absent. Do not
open a duplicate merely because the initial acknowledgement says `queued`.

Screenshots are optional evidence for pixels and layout. They are not a
prerequisite for a semantic product action, and they cannot prove which task
owns an Electron surface.

## Source Checkpoint

Before the first mutation:

1. Discover the exact Codex PID, compositor window, focus state, and current
   request-bound desktop context.
2. Require `status_code=ready`, `matches_caller=true`, and the exact caller task
   as `visible_thread_id`. A focused Codex window alone is insufficient.
3. Record the source route kind/token and context cursor as the return
   checkpoint. Do not treat the cursor as authentication or reuse it after a
   transition.
4. Discover the exact semantic entry element before acquiring the lease. Match
   name, role, showing/enabled or sensitive states, and uniqueness.
5. Keep the final source/tree discovery, lease acquisition, lightweight
   request-bound task/window recheck, and first mutation inside one composed
   invocation when tool composition is available. Acquire only after the final
   broad discovery and invoke the mutation before `expires_at_ms`; do not pause
   for model reasoning, commentary, or another broad tree read after acquire.

## Lease-Window Transaction

Lease ownership is process-bound and time-bound. Acquisition is not a UI
transition, so it does not invalidate the exact semantic tuple discovered
immediately beforehand. A multi-step semantic sequence should compose the
following direct tool operations without an assistant reasoning boundary:

1. read and validate the fresh source context, window and first element;
2. acquire the exact-purpose lease;
3. cheaply recheck request-bound task/window identity, then invoke the first
   action immediately;
4. rebuild the tree only after that UI transition, validate the next exact
   tuple, and invoke it while the same lease remains unexpired; and
5. read the first task-bound destination evidence, then always take exactly one
   additional immediate fresh destination context/tree checkpoint under the
   same lease. Resolve and invoke the exact semantic return control only from
   that second checkpoint. Read restoration once immediately; when that read
   remains the same exact task-bound destination, take exactly one additional
   immediate restoration checkpoint and require the original source there.
   Release in the same bounded invocation. Do not sleep, poll, narrate, cross
   an assistant boundary, acquire another lease, invoke the first-tree object,
   or invoke the return control twice.

Do not acquire first and then spend the lease on broad discovery or narration.
Do not choose a longer TTL merely to cover agent latency. If the runtime cannot
compose the required sequence within the lease window, stop before mutation or
hand the visible sequence to the user; never continue a partial menu or route
under a replacement lease.

## Transition Transaction

- Rebuild the accessibility tree after every action. Element indices and
  objects are ephemeral across menus, routes, modals, renderer changes, and
  focus changes.
- Bind every action to the fresh exact element index, name, role, and states.
  Accessibility action names may be empty; do not invent one when the exact
  semantic tuple is sufficient.
- Duplicate labels can represent different semantic objects. Require the exact
  actionable role; a link and its static-text descendant are not interchangeable.
- An action returning success proves only that its accessibility action was
  invoked. Require the intended menu, route, modal, attachment, or other
  destination state before continuing.
- A task-bound destination can expose a return label before its semantic action
  is ready. Treat the first post-transition tree as destination binding only,
  then always perform exactly one immediate fresh context/tree checkpoint while
  the same lease remains valid. This is the bounded readiness observation, not
  an action retry. Filter by exact actionable role and showing/enabled/sensitive
  states before uniqueness; record static descendants as rejected evidence and
  do not count them. Invoke only the fresh unique control from the second
  checkpoint. Stop if it is absent, duplicated, disabled, or appears after the
  lease transaction has ended.
- A successful return action can complete asynchronously after the first
  post-action context read. If that first read is still the same ready,
  caller-matched task-bound destination, take exactly one additional immediate
  context/tree checkpoint under the same lease and require the original source
  route there. Any null, `other`, mismatched, unfocused, expired, paused, or
  still-destination second result fails closed. This is completion observation,
  not another action: never sleep, loop, reacquire, or invoke Back again.
- After each transition, rediscover PID/window/focus, desktop context, and the
  next element. Stop on a lease expiry, pause, focus change, window mismatch,
  ambiguous destination, or missing unique element. Never continue the partial
  sequence under a replacement lease without returning to a freshly verified
  stable checkpoint.

## Multi-Step Entry and Accelerator Labels

A destination control does not have to exist in the source tree. When the
source exposes one unique semantic intermediate control, such as `Open profile
menu`, bind that control by its exact raw name, role, showing/enabled or
sensitive states, and uniqueness. Invoke it once, rebuild the tree, require the
expected menu or container to be showing, and only then resolve the destination.
A missing direct destination match is not evidence that the destination is
unavailable, and an intermediate control is not permission to guess the next
action.

Match accessible names in this order:

1. Prefer an exact case-sensitive raw-name match.
2. When no raw match exists, a comparison label may remove exactly one terminal
   keyboard-accelerator suffix separated from the label by whitespace. The
   suffix must be a closed modifier chord: one or more of `Ctrl`, `Alt`,
   `Shift`, `Super`, `Meta`, `Command`, or `CommandOrControl`, joined with `+`,
   followed by one non-empty key token. For example, `Settings Ctrl+,`
   normalizes to `Settings` for comparison.
3. Require the normalized label to equal the requested label exactly, while
   the raw name, exact actionable role, states, and uniqueness remain evidence.
   Uniqueness is evaluated across every raw and normalized candidate.

Never use substring, prefix, case-folded, edit-distance, or visual similarity.
Reject multiple normalized matches, a malformed or non-terminal shortcut, or a
conflict between raw and normalized candidates. The verified chain `Open
profile menu` -> showing menu -> unique `Settings Ctrl+,` menu item is a
semantic transaction, not an approximate click.

## Task-Bound Secondary Surfaces

Settings and other global or secondary surfaces can remain visibly usable while
ordinary task identity disappears. Before reading or acting on a task-bound
secondary surface, require all of:

- `status_code=ready`;
- the destination's explicit task-bound route kind, when the product defines
  one;
- the original exact task as `visible_thread_id`; and
- `matches_caller=true`.

Do not make these Electron assumptions:

- accessibility visibility does not prove that main-process JavaScript or a
  renderer-global object sees the same node;
- the focused WebContents, IPC sender, outer window contents, hosted renderer,
  and task-context owner need not be the same object;
- a browser location such as `/index.html` need not expose the in-memory route;
  and
- a visible destination, elapsed time, or a later focus/Back transition does
  not retroactively prove that the original navigation carried task identity.

These are product integration boundaries, not permission for a runtime agent
to inspect source, scrape private state, or weaken identity checks. If the live
product does not expose a bound destination, stop and report the exact contract
failure to the calling workflow.

## Literal Task-Reference Picker

Use the task-reference actions only when the caller genuinely needs the visible
composer `@` picker. Native task reads remain the preferred evidence route. The
renderer actions are deliberately narrower than general text entry: they can
insert one literal `@` into one empty, exact caller-bound composer and later
remove only that action-owned trigger. They cannot enter arbitrary text or
submit a message.

1. Require an exact ready current-task checkpoint and one unique empty composer.
2. Discover exactly one showing, enabled, sensitive push button named
   `Codex Linux open task reference picker v1` and exactly one named
   `Codex Linux clear task reference picker v1`. The actions are mounted only
   in a supported task renderer that exposes one composer. If either is absent,
   disabled, or duplicated, stop; never substitute the visible ProseMirror
   node, global typing, clipboard input, pointer coordinates, or a screenshot.
3. Read the task-bound baseline status. A newly mounted bridge reports `idle`;
   a bridge reused after exact cleanup may instead report the last applied
   `clear-owned-trigger` for the same task. In the latter case independently
   require an empty composer and no visible picker before proceeding. Under one
   `semantic_app_action` lease invoke the exact open button with
   `perform_action`. Do not supply an action name when Chromium exposes only
   unnamed AT-SPI actions for that exact button; the fixed element tuple and
   backend-owned renderer-status acknowledgement remain the identity proof.
4. Read the uniquely named status surface whose accessible name starts with
   `codex-linux-thread-picker-status:v1:`. Decode its base64url JSON and require
   a new canonical request UUID, the exact task ID,
   `operation=open-thread-picker`, `state=applied`, and a null error. This
   proves only that the literal trigger was inserted.
5. Rebuild the accessibility tree and independently require the live unified
   reference picker below one bounded popup ancestor: one actionable
   `Files and folders` item, the `ChatGPT conversations` section, at least one
   actionable result whose exact accessible name ends in a space followed by
   `ChatGPT conversation`, and the current combined `Files and chats` section
   with `Type to search files or chats`. Treat the historical `Files` /
   `Type to search for files` wording as upstream label drift, not a functional
   failure, when the combined section and actionable conversation results are
   present. Bind evidence by role, states, bounds, and
   ancestry; matching transcript, sidebar, or current-task text is not picker
   evidence. The current task may be excluded from its own results, so do not
   require a self-reference. Do not add query text, select a result, or submit
   anything. Native task operations remain the preferred non-interactive route
   for resolving an exact task when that plane is live.
6. Do not select a result or submit anything for a verification-only run. While
   the same task remains exact, invoke the exact clear button once. Require a
   second new canonical request UUID, the exact task ID,
   `operation=clear-owned-trigger`, matching applied status, an empty composer,
   a dismissed picker, lease release, and `pause=null`.

The actions reject a mismatched task, unfocused document, non-empty or
ambiguous composer, mutation rejection, or cleanup of text they did not create.
Any rejection is terminal for that transaction. Do not invoke an action again
unless a concrete rejected predicate has changed.

## Return and Cleanup

On a correctly bound destination:

1. Rediscover the first destination accessibility tree and validate the exact
   task binding, but do not invoke a return object from it. Make exactly one
   immediate fresh destination context/tree read under the same unexpired
   lease. Select the unique semantic product return control only from this
   second tree by exact name, actionable role, showing/enabled/sensitive states
   and current index. Exclude static descendants before uniqueness and retain
   them only as rejected evidence. Do not delay, loop, or continue from a
   control discovered only after release.
2. Invoke it once and immediately rediscover context. Require the original
   canonical task route, exact task ID, and `matches_caller=true`. When that
   first read remains the exact ready caller-bound destination, make exactly one
   additional immediate restoration read under the same lease and require the
   original source there. Do not use a second Back action or a third read.
3. Verify that the operation did not change a setting, submit a draft, retain an
   attachment, or leave a popup unless that side effect was authorized.
4. Release the exact lease immediately and require no active pause.

If release reports that the lease was rejected or already expired, perform one
read-only lease-status check. `available`, not held by this process, and
`pause=null` proves only that no lease or pause remains; it does not turn the
release into a success or rescue a sequence that expired mid-transition.
Report the cleanup anomaly and do not retry release. Any remaining owner or
pause blocks cleanup.

Before calling a missing-lease result an ownership-continuity defect, compare
the action invocation time with the prior `expires_at_ms`. Starting after the
deadline is ordinary fail-closed expiry even when the same helper process is
still alive. Report the expired transaction and repair its composition; do not
weaken caller binding.

If destination identity becomes `other`, null, mismatched, or ambiguous, do not
click Back blindly. Release the lease. Use an exact structured task-navigation
recovery only when it is live and authorized; otherwise the user returns to the
task. Never use approximate cleanup to turn an unbound sequence green.

## Completion Evidence

Report:

- source task, PID/window, route and ready context;
- the fresh semantic element tuple used at each transition;
- the observed destination lifecycle and task binding;
- the fresh semantic return control;
- restored source task/context;
- lease release, pause state, and authorized or absent side effects; and
- any exact structured or user-owned recovery that remained necessary.
