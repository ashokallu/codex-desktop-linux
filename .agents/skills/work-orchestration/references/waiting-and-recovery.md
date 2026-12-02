# Waiting And Recovery

## Waiting And Monitoring

- **Lane ID:** `waiting-and-monitoring`
- **Type:** owning observation lane
- **Use:** an external, background, delegated, or asynchronous operation has
started and its terminal state matters.
- **Skip:** no active obligation exists or synchronous execution will return
within the current bounded call.
- **Owner:** the agent that started or inherited the operation until exact
terminal proof or explicit transfer.
- **Does not own:** blind polling, unrelated status checks, or mutation beyond an
already-authorized cancellation.
- **Allowed effects:** bounded observation through the exact operation identity
and cursor; communicate when it outlives an interactive interval.
- **Inputs:** task/process/session/run identity, current state/cursor, terminal and
attention states, wait interval/deadline, cancellation, result readback, and
user notification rule.
- **Exit:** completed, failed, cancelled, needs input/approval, timed out with live
state, or `Pending Verification`, each with exact evidence.
- **Output:** wait record plus joined result or next bounded observation rule.
- **Re-enter:** state/cursor changes, attention is required, deadline passes, or
the operation/controller becomes ambiguous.

Silence, a dispatch receipt, a missing controller, or a disappeared UI is not
completion. Use the platform's wait primitive where available. Do not narrate
unchanged polls or leave an owned operation without a terminal/accounted state.

For structured required input, keep the exact request and its native attention
state open. When the surface permits non-resolving observation, ten minutes is
the maximum interactive observation interval before a blocked status or
handoff; it is not a decision timeout. Never cancel, dismiss, answer, or choose
a default merely to make the wait terminal. Optional questions may use their
declared safe default only when doing so cannot change direction, authority, or
the material amount of rework.

Every owned background operation enters a work ledger at dispatch: exact
operation identity, command, whether it can spend money or call provider APIs,
expected duration, and a hard bound. Prefer a foreground bounded call under
about five minutes; background work always carries an internal timeout guard
so it cannot run forever. A metered or provider-calling operation is checked
first: when it outlives its expected duration, inspect or cancel it before
starting new work — never pile new runs onto an unexamined overdue job. Each
turn with pending background work rechecks the ledger before launching more.
No phase handoff, commit handoff, or final report leaves an owned operation
unaccounted: verify the ledger is empty (live inventory plus process check)
or transfer each survivor with its identity, age, bound, and next observer.

## Loop Control And Escalation

- **Lane ID:** `loop-control-and-escalation`
- **Type:** event gate
- **Use:** two materially identical attempts add no evidence, routing oscillates,
or observation repeats without a meaningful state change.
- **Skip:** the last attempt changed a relevant variable or produced new evidence.
- **Owner:** parent.
- **Does not own:** declaring a hard problem impossible or marking an active wait
blocked merely because it is slow.
- **Allowed effects:** stop new attempts; perform one read-only comparison of
attempts and state.
- **Inputs:** attempt ledger, commands/actions, inputs, outputs, changed variables,
current state, remaining alternatives, and escalation consumer.
- **Exit:** next attempt has a specific changed variable and falsifier; work is
rerouted; or an exact blocker is reported after the governing blocked threshold.
- **Output:** loop-break record and next owner.
- **Re-enter:** the changed attempt completes or new evidence arrives.

Retry is evidence-seeking, not repetition. Back off passive waits rather than
reclassifying expected unchanged state as failure.

Preserve completed progress and change the hypothesis before assigning the
bounded remainder. Do not retry the same strategy in fresh sessions. Stop when acceptance and
required verification are satisfied; preserve results and release completed
helpers only through authorized lifecycle operations. Do not interrupt unrelated
sessions, manufacture follow-ups or keep idle helpers without a concrete purpose.
