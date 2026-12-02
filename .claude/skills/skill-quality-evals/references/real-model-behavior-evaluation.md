# Real-Model Behavior Evaluation

Use these contracts only when actual model selection or instruction behavior
must be measured. Deterministic gates run first. Any provider or paid execution
requires separate current authority for the exact bounded run and uses the
provider mechanics owned by
[`cross-harness-workflow`](../../cross-harness-workflow/SKILL.md).

## Real-Model Admission

- **Contract ID:** `real-model-admission`
- **Type:** gate
- **Use:** A candidate or grader would call a model, contact a provider, consume
  paid capacity, or rely on semantic behavior not established deterministically.
- **Inputs:** Decision-changing claim, completed deterministic evidence, exact
  candidate, proposed focused case, provider effect, authority, and cost ceiling.
- **Owner:** `skill-quality-evals`
- **Does not own:** Provider capability, authentication, session transport, or
  broader run authorization.
- **Effect:** `admit-real-model-run`
- **Exit:** `real-model-admission-record`
- **Re-entry:** Re-enter `real-model-admission` when claim, candidate, provider,
  cost, scope, deterministic evidence, or authority changes.
- **Output:** Admitted focused run or an exact withheld/blocked reason.
- **Tripwire:** A model call is a new external effect, not an implied extension
  of static validation or skill editing.

Admit a run only when its possible outcomes can change the acceptance decision,
the lowest-cost deterministic checks have passed, and current authority covers
the named provider/session/model, focused case, result location, timeout, and
usage ceiling. A request for broad evaluation still begins with one
decision-changing case. Missing capability or authority remains `Pending
Verification`; it is not permission to substitute another surface.

## Model And Session Binding

- **Contract ID:** `model-session-binding`
- **Type:** gate
- **Use:** A real-model run has been admitted and must bind the exact execution
  and grader identities before contact.
- **Inputs:** User-selected or resolved provider, model, session, transport,
  grader models, auth status, candidate visibility, and output boundary.
- **Owner:** `skill-quality-evals`
- **Does not own:** Choosing a substitute for an explicitly selected identity or
  changing provider configuration.
- **Effect:** `bind-model-session`
- **Exit:** `model-session-record`
- **Re-entry:** Re-enter `model-session-binding` after any identity, auth,
  transport, grader, session, or candidate-visibility change.
- **Output:** Explicit requested, configured, routed, and independently observed
  identities, with unresolved effective identity separated.
- **Tripwire:** A configured model name or successful provider response does not
  prove which model executed.

Record candidate source identity and digest, suite/case, exact execution model
and session, every participating grader model, provider and authentication
status, visible instruction paths, allowed writes, result path, usage ceiling,
timeout, and terminal states. Preserve an explicitly supplied model and session;
never create a replacement to satisfy the run. Keep provider-side effective
identity `Pending Verification` unless independent telemetry proves it.

Inspect secret-safe names and status only. Do not print tokens, copy credential
files, dump environments, or weaken authentication to make the run proceed.

## Focused Behavior Evaluation

- **Contract ID:** `focused-behavior-evaluation`
- **Type:** lane
- **Use:** Admission, deterministic gates, candidate identity, and model/session
  binding are complete for one representative case.
- **Inputs:** Immutable run contract, isolated candidate, focused input,
  expected decision, grader contract, timeout, and result location.
- **Owner:** `skill-quality-evals`
- **Does not own:** Canonical candidate fixes, broader execution, or live product
  acceptance.
- **Effect:** `run-focused-behavior-case`
- **Exit:** `focused-behavior-result`
- **Re-entry:** Re-enter `focused-behavior-evaluation` only after a new admitted
  run identity or an evidence-backed changed variable.
- **Output:** Preserved candidate response, provider/terminal state, trace,
  grader evidence, usage, duration, and residual artifacts.
- **Tripwire:** A focused pass is not a full-suite pass and a dispatched call is
  not a terminal result.

Use an agent-owned isolated workspace containing the exact current candidate,
all required linked references, and only explicitly allowed evaluation inputs.
Keep the candidate read-only to the model unless the case authorizes a separate
isolated output directory. Record a digest over every governed input. A plain
descendant directory can inherit repository discovery; prove the isolation
boundary before execution.

Wait for the exact terminal state. Preserve failures and raw evidence in a
secret-safe run-owned location. Do not silently repair canonical instructions,
rotate models, resume a stale session, or start a broader suite inside the run.

## Invocation Attestation

- **Contract ID:** `invocation-attestation`
- **Type:** companion
- **Use:** A real-model result must prove which skill entrypoint and linked
  instructions were actually visible or invoked.
- **Inputs:** Intended canonical path and digest, evaluator discovery roots,
  invocation records, injected instruction bytes, and trace.
- **Owner:** `skill-quality-evals`
- **Does not own:** Selecting the skill, grading its behavior, or inferring
  provider-side model identity.
- **Effect:** `attest-invoked-candidate`
- **Exit:** `invocation-attestation-record`
- **Re-entry:** Re-enter `invocation-attestation` after candidate, path,
  discovery-root, overlay, invocation, or trace changes.
- **Output:** Exact path/digest match, additional invoked skills, and ambiguity.
- **Tripwire:** An evaluator can report success while an ignored, installed, or
  cached same-name skill supplied the instructions.

Require the observed invocation path or injected instruction bytes to match the
intended isolated candidate. Attest required linked references separately when
the entrypoint does not eagerly expose them. A configured path, prompt mention,
or grader success is not attestation. A mismatch invalidates the behavior
result and returns to canonical resolution and isolation.

## Grader Integrity

- **Contract ID:** `grader-integrity`
- **Type:** gate
- **Use:** A candidate result is judged by a program, rubric, model, score, or
  pass/fail transport.
- **Inputs:** Grader definition and identity, exact candidate output bytes,
  rubric/contract, structured result, prose, exit state, and error evidence.
- **Owner:** `skill-quality-evals`
- **Does not own:** Rewriting the intended behavior or accepting a provider call
  as a passing grade.
- **Effect:** `verify-grader-integrity`
- **Exit:** `grader-integrity-record`
- **Re-entry:** Re-enter `grader-integrity` after grader, rubric, transport,
  candidate output, result schema, or judge identity changes.
- **Output:** Coherent structured grade or an invalid/contradictory grader state.
- **Tripwire:** Pass-sounding prose can coexist with a failing structured score
  or missing grading action.

Prefer deterministic graders for structure, exact fields, paths, state
transitions, and other machine-verifiable contracts. Use a semantic grader only
for genuine judgment. Keep it independent unless the contract requires shared
session context and records that loss of independence.

Compare grader input identity, structured score/pass, detailed reasons, prose,
process exit, and terminal state. Contradiction or missing required structure
invalidates the grader, not the candidate. Repair the grader under evaluation
maintenance, then regrade saved output deterministically when valid; a fresh
provider call needs separate remaining authority.

## Cost Expansion

- **Contract ID:** `cost-expansion`
- **Type:** gate
- **Use:** More cases, trials, turns, models, graders, or provider calls are
  proposed after the focused result.
- **Inputs:** Focused evidence and observed usage, remaining cases/trials,
  provider subcalls, decision value, current authority, and budget ceiling.
- **Owner:** `skill-quality-evals`
- **Does not own:** Increasing the user's budget, changing provider, or spending
  remaining capacity merely because it exists.
- **Effect:** `decide-evaluation-expansion`
- **Exit:** `cost-expansion-record`
- **Re-entry:** Re-enter `cost-expansion` after focused evidence, projected
  shape, acceptance decision, or authority changes.
- **Output:** Expand to an exact bounded set, return to authoring, or withhold.
- **Tripwire:** A ceiling is a maximum, not a target, and a focused pass does not
  authorize a broader run.

Report observed focused usage and the multiplication factors rather than an
invented precise forecast. Count every new provider-backed execution against
the authorized run budget, including reruns after candidate or grader repair.
Saved-output inspection and deterministic regrading are not new provider calls.

Expand only when candidate identity, invocation attestation, provider terminal
state, and grader integrity hold; the broader result can still change the
decision; and current authority covers the exact additional scope. Otherwise
stop with broader execution deliberately withheld.

## Evaluation Recovery

- **Contract ID:** `evaluation-recovery`
- **Type:** event
- **Use:** Provider, auth, model, session, transport, timeout, candidate,
  isolation, invocation, grader, or result state failed or is ambiguous.
- **Inputs:** Exact run identity, last durable evidence, terminal/ambiguous
  state, attempt count, owned resources, and proposed changed variable.
- **Owner:** `skill-quality-evals`
- **Does not own:** Blind retries, ad hoc credential changes, canonical fixes,
  or expanding the run.
- **Effect:** `reconcile-evaluation-failure`
- **Exit:** `evaluation-recovery-record`
- **Re-entry:** Re-enter `evaluation-recovery` while state is ambiguous; return
  to the exact failed gate only after terminal proof and a changed variable.
- **Output:** Classified partial state, preserved evidence, cleanup owner, and
  next admissible owner or stop.
- **Tripwire:** Repeating an unchanged failed call adds cost without adding
  evidence.

Inventory the operation before retrying. Provider/auth/session failures route
to `cross-harness-workflow`; candidate behavior returns to authoring with a new
digest; path mismatch returns to canonical resolution; grader defects return to
grader maintenance; exhausted authority or non-decision-relevant scope stops.
Never attribute a transport or grader failure to candidate behavior.
