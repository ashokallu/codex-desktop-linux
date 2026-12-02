# Incremental Alpha Acceptance Lane

```text
Type: owning intermediate validation lane
Use when: iterating on a generated or installed alpha after an exact baseline
          acceptance result identifies failed or unproved feature rows
Owns: affected-set derivation, dependency ordering, selected live execution,
      selected-resource cleanup, and the non-terminal affected-green handoff
Does not own: root-cause diagnosis, feature smoke mechanics, package
              construction, or the final exhaustive installed verdict
Allowed side effects: only the exact temporary resources authorized by the
                      selected feature contracts
Outputs: affected rows plus AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED, or an
         exact failed/Pending Verification row and cleanup state
Next lane: diagnose-recovery on a failed row; strict-final preflight/build after
           affected rows are green; post-install-acceptance after final install
```

Use this lane to shorten alpha iteration without turning prior-build evidence
into current-build proof. It is an ordering and cost-control lane, not another
acceptance authority.

This lane implements the `rapid-alpha` acceptance policy from
[build policy](build-policy.md). Keep the recorded pin, do not fetch/rebase or
add new tests inside it, and expire it only at the strict-final transition.
An explicitly requested diagnostic exhaustive run may remain pinned and
non-stable.

Read [acceptance coordination](acceptance-coordination.md) before any task
dispatch, message, wait, question observation, or coordinator verdict. It is
the canonical owner of role topology, probe prompts, join obligations, and
procedural-failure quarantine; this lane owns only affected-set ordering.

## Ownership

- [Diagnose and recover](diagnose-recovery.md) owns symptom classification,
  cause, repair location, and retry decisions.
- [Feature smoke contracts](feature-smoke-contracts.md) owns each feature's
  installed operation, proof, cleanup, blocker, and optional limitations.
- This lane owns only which open/currently affected rows run first, their
  dependency order, selected-resource cleanup, and the intermediate result.
- [Post-install acceptance](post-install-acceptance.md) remains the sole owner
  of the final one-row-per-enabled-feature installed verdict.

Never use an incremental result as `PASS`, `accepted`, `live-accepted`,
`regression-free`, or package promotion proof.

## Inputs

Require all of the following before selecting rows:

- one exact prior exhaustive baseline with package, upstream, source, enabled
  feature set, registry result, task identities, final cursor, every feature
  row, cleanup, and residual state;
- the current source/package semantic delta with feature-local or shared-owner
  provenance;
- current enabled IDs and registry identity;
- current package/runtime/task capability identity; and
- the bounded [acceptance defect ledger](acceptance-defect-ledger.md).

The ledger schedules work but cannot prove behavior. Missing or stale baseline
evidence forces the conservative broader path.

## Result Vocabulary

Use these states exactly:

- `CURRENT_PASS`: the row passed through current-build live execution and exact
  cleanup.
- `CURRENT_FAIL`: current-build execution proved a feature failure.
- `CURRENT_PENDING_VERIFICATION`: current-build proof is missing or blocked.
- `PRIOR_PASS_NOT_RERUN`: an exact baseline row may be deferred for ordering;
  it is not current proof and never contributes to a current PASS count.
- `AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED`: every selected affected row is
  currently green and cleaned, but exhaustive final regression is still
  mandatory.

No other aggregate green state is allowed.

## Three Invalidation Classes

Keep these decisions separate.

### 1. Evidence namespace

A new generated app, package, install, or source commit invalidates every prior
PASS as current proof. It does **not** automatically broaden the intermediate
test set. Deferred rows remain `PRIOR_PASS_NOT_RERUN` only.

### 2. Coordinator and worker reuse

Reuse both the exact persistent coordinator and exact fresh acceptance worker
while package identity, runtime session, capability inventory, project/host,
and ownership remain unchanged. Moving from incremental testing to final
regression is not an invalidation.

Before replacing either identity, report:

- the invalidated task ID and role;
- the package/runtime/capability/ownership field that changed;
- why reuse is unsafe; and
- the exact new title and ownership boundary.

A package install, app restart, runtime-session change, fixed task inventory,
lost binding, wrong project/host, or ambiguous ownership can require a fresh
worker. A phase-name change cannot.

Instruction-only memory is not ownership. A valid parent must be able to
rediscover the same public child ID, host and cursor after a turn boundary,
compaction, or app restart. Losing a created child is a coordination defect and
does not authorize callbacks, adoption, or a duplicate worker.

In a static workflow answer, keep that relationship atomic: the parent durably
rehydrates every child ID, host and cursor from public task state and observes
zero unsolicited callbacks. Do not leave either half implicit.

A `client-new-thread:*` value or equivalent asynchronous create receipt is only
a queued setup handle. It cannot be read, waited, messaged, navigated, archived,
or counted as the durable relation. Resolve it through one bounded public start
window. Reobserve only after a named state transition or changed variable;
repeatedly listing an unchanged task inventory is not progress. If no canonical
child ID, host, first-turn identity and cursor materialize, record
`relationship_unresolved`, retain the one possible worker, and return to
diagnosis. Do not create a duplicate, infer the sidebar task, inspect private
state, or ask the worker to call back.

### 3. Test-scope breadth

Start with:

1. every open `FAIL` or `Pending Verification` ledger row;
2. every feature directly changed by current source;
3. every feature with a proven dependency on those changes; and
4. any cleanup/indexing row needed to trust selected-resource lifecycle.

The affected-first scope remains the changed features plus proven dependents
and open blocking rows. It does not automatically broaden merely because a new
alpha/package identity invalidates earlier current-proof claims; broaden only
when one of the explicit conditions below is present.

Broaden to all enabled features when any of these is true:

- enabled IDs or the structured registry changed;
- baseline identity/evidence is missing or cannot be joined;
- semantic delta provenance is unknown or unattributed;
- dependency reach is uncertain;
- shared ASAR patching, feature framework, launcher, packaging, coordination,
  task/terminal dispatch, or another shared owner changed with unbounded
  consumers; or
- current evidence contradicts the ledger's dependency classification.

A new package or ASAR containing a provenance-bounded feature-local change may
remain affected-first. Record the source files, feature owner, consumers
searched, and why unchanged rows are not reachable. Ambiguity broadens.

Do not add speculative machine-readable dependency metadata. Add it only when
a concrete conservative selection cannot be represented from current source
ownership and the smoke contracts.

## Task Topology

Use the exact roles, titles, reuse/invalidation fields, route boundary, and
dispatch ledger in [acceptance coordination](acceptance-coordination.md).
Fresh acceptance coordinators select the complete native plane and record zero
legacy calls. Static visibility of the legacy quartet is not invocation.

A legacy Continue is delivered only when it returns the exact safe new turn ID
from the underlying native send result. Elapsed time, cursor change, a later
unrelated turn, or `threadId` echo is not delivery proof. `dispatch_unknown`,
`binding_uncertain`, or an uncertain continuation journal is terminal for that
source: do not retry, clear private state, rebind, create a replacement, or
switch to headed UI. Return to diagnose-recovery with the existing topology
retained. Do not convert the blocker into manual user task creation; that
fallback applies only when both structured planes were absent before any
binding or dispatch attempt and the user chooses it.

Every create or send opens the join obligation defined by the coordination
contract. The parent proves and rehydrates public IDs/hosts/cursors, pulls
bounded progress, and consumes the exact non-empty final before a dependent
follow-up or verdict. Children never send unsolicited callbacks.

Account for acceptance observer effects. A coordinator or worker that appears
in the product's active-task count cannot remain active and prove an absolute
zero baseline. For an in-task count smoke, record the exact baseline count and
Running identity set as `B`, add one owned probe, prove `B + 1`, and require the
same `B` and identity set after the probe settles and cleanup completes.
Absolute `0 -> 1 -> 0` proof requires a separately authorized public observer
that is not counted as a task. Never put an impossible zero gate before child
creation or predict that ending an unjoined parent will make the child run.

Seed the parent's first `wait_threads` call immediately after the canonical
identity and cursor appear. A worker cannot wait on itself to make the parent
join it. When an owned probe is archived, require `archived=true`, absence from
active inventory, and exactly one archived entry; never repair an index mismatch
by removing a product-managed directory.

## Execution Order

1. Reconcile live baseline/delta/ledger evidence, then apply
   [live test prerequisites](live-test-prerequisites.md) to every selected row.
   Declare app restart, logout/reboot, password/policy dialog, portal, native
   consent, harness trust and manual UI requirements before starting.
2. Run the deepest shared prerequisite first, such as clearing and reconciling
   a Computer Use pause before AppShots, Tray, or Settings.
3. Within that dependency chain, stop at the first repair-blocking failure and
   return to diagnosis.
4. Continue independent affected non-headed rows only when their ownership and
   cleanup remain exact; a headed pause never suppresses unrelated native,
   terminal, automation, attention, or read-only proof.
5. Track every selected task, probe, terminal, automation, attachment, process,
   file, and lease by stable identity.
6. Clean only selected owned resources and verify cleanup before recording the
   row state.
7. Update the bounded ledger from the current result.

## User-Waiting Helper Contract

Any helper that may pause for native human-control consent or another user
action must run as one persistent, immediately yielded process:

1. start it with an initial yield of at most one second;
2. surface its `native-resume-required` or equivalent waiting milestone while
   the same process is still alive;
3. ask the user to act only after that milestone is observable;
4. after the user reports the action, signal the same waiting process to
   consume the exact native decision; and
5. collect its terminal result and exact cleanup from that same process.

Never use a long initial wait that prevents the parent from communicating while
the helper is blocked. Never ask for an action after the helper has already
finished, poll ordinary lease status while it waits, restart it, create a
replacement helper, or treat elapsed time as consent. If the user acted before
the milestone was surfaced, acknowledge that action and signal the same live
helper without asking them to repeat it.

## Handoff

Return to diagnosis when any selected row is `CURRENT_FAIL` or remains
`CURRENT_PENDING_VERIFICATION` in a way that blocks its dependency chain.

Return `AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED` only when:

- every selected affected row is `CURRENT_PASS`;
- a contract-declared optional environment limitation may remain explicitly
  `Pending Verification` without keeping the feature row open when all
  feature-owned prerequisites and behavior that are available in the current
  runtime passed; never promote an unavailable optional subcheck into product
  proof;
- selected-resource cleanup is exact;
- no test-scope broadening condition is unresolved; and
- every deferred baseline row is visibly labeled `PRIOR_PASS_NOT_RERUN`.

Then reuse the same valid coordinator and worker for final exhaustive
post-install acceptance after entering `strict-final`. That transition expires
the pin, refreshes upstream, adds deferred tests, and may produce another final
package before the exhaustive installed run. A diagnostic exhaustive run that
the user explicitly requests while still rapid does not perform that promotion.

## Output

```text
Incremental alpha acceptance:
- baseline identity and final cursor:
- current package/source/runtime identity:
- coordinator/worker/probe identities:
- semantic delta provenance:
- selected affected rows and dependencies:
- deferred PRIOR_PASS_NOT_RERUN rows:
- current operation/evidence/cleanup/verdict per selected row:
- broadening checks:
- residual resources:
- result: CURRENT_FAIL | CURRENT_PENDING_VERIFICATION |
          AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED
- required next lane:
```
