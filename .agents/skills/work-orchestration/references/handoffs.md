# Handoffs

## Handoffs

- **Lane ID:** `handoffs`
- **Type:** owning transfer lane
- **Use:** work, evidence, or responsibility transfers to another agent, task,
session, phase, or human consumer.
- **Skip:** the same owner continues immediately with complete current context.
- **Owner:** outgoing owner until transfer is accepted or its exact terminal state
is observed.
- **Does not own:** declaring the receiving phase complete, hiding failed work,
or smuggling new authority into a next-step suggestion.
- **Allowed effects:** package current evidence; send/route only through an
authorized exact surface; no mutation of the target merely to simplify handoff.
- **Inputs:** objective, latest request, exact target/state/identity, accepted
plan/version, changed inventory, decisions, evidence, active operations,
resource ledger, residual risks, `Pending Verification`, forbidden effects,
consumer contract, and single resume point.
- **Exit:** consumer can act without guessing and transfer/readback is exact, or
handoff remains blocked with a named transport gap.
- **Output:** consumer-ready handoff record and transfer evidence.
- **Re-enter:** target/state changes, transport is ambiguous, receiver requests
input, or a required terminal result is still outstanding.

A handoff is a cold-resume state package, not a progress summary. Preserve exact
task, process, artifact, commit, and evidence identities needed downstream,
while keeping secrets and machine-private paths out of portable/public
artifacts.

A handoff never carries a plain-text question that the user must answer. Ask
through the eligible first-party structured surface before transfer. If that
surface is unavailable, state the missing capability and the blocked decision
without interrogative wording; if a structured request is already open,
preserve its exact identity and attention state as the sole answer channel.

Do not call work complete when review, validation, commit/readback, active
operation, cleanup obligation, or other requested terminal state remains.
Use atomic completion vocabulary so the consumer can distinguish inspected,
edited, validated, reviewed, committed, pushed, built, installed, restarted,
runtime-observed, rolled back, and cleaned.

## Document And Resource Handoffs

Carry resource ownership, path mapping and cleanup responsibility in each
handoff. A resource inventory neither authorizes deletion nor proves staleness.
