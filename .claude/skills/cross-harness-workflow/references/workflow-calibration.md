# Workflow Calibration

Use this lane to test cross-harness routing, bridge behavior, capability drift,
session continuity, or result transport. Calibration is evidence collection;
it does not admit a provider for broader work or prove model quality.

## Layered Evidence

Keep these layers separate:

1. deterministic routing and instruction structure;
2. tool or wrapper discovery and current help or schema;
3. provider, model, and session invocation;
4. permitted tool execution and target isolation;
5. non-empty result capture and cancellation; and
6. parent validation of the requested artifact or behavior.

A pass at one layer proves nothing above it. Initialization, configuration, or
a provider label does not prove a live call. A completed turn does not prove
the task objective.

## Required Cases

- Explicit Muse positive: route to Muse orchestration and preserve the owner's
  selected model and any supplied session.
- Explicit Muse negative: when no exact surface is admitted, return
  `UNAVAILABLE` or `Pending Verification`; do not substitute another model or
  call the controller fixture.
- Council positive: use requested members and tuples; otherwise select a
  proportionate set using current installed catalogs.
- Council subset: when the user explicitly names one or more members, select
  exactly that subset, retain each requested model/reasoning tuple, and reject any
  unnamed addition.
- Council partial: report unavailable members and never claim a complete or
  unanimous council. Reject a model substitution, reasoning-effort downgrade,
  silent omission, or unrequested roster change.
- Council write worktree: require the user-supplied source branch, resolve its
  starting commit, create a fresh registered member-specific worktree beneath
  the project's `tmp/worktrees/`, and make changes only there. Reject a missing
  branch, a reused parent checkout, or another member's worktree unless the
  user explicitly overrides this rule.
- Session continuation: resume the exact released session; reject wrong-session
  or concurrent-writer state.
- Write boundary: allow only the exact isolated worktree slice and keep Git,
  external writes, installs, and restarts with the parent.
- Result integrity: reject receipts, empty output, wrong model or target, and
  provider-authored completion without parent readback.

## Calibration Loop

Freeze inputs and expected decisions before the run. Use the cheapest surface
that can test the intended layer. Record exact commands or tools, versions,
provider/model/session, cost, terminal output, artifacts, and failures. Repair
the owning lane rather than weakening expectations to match a bad result.

Paid or external model cases require separate current authority. If they are
not run, report deterministic results separately and keep provider execution
and model behavior `Pending Verification`.
