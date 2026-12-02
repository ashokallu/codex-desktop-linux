# Debugging, Tests, And Resilience

Use this reference for bug repair, runtime symptoms, regression coverage,
fixtures, error handling, retries, cancellation, timeouts, fallbacks, partial
work, cleanup, or failure-visible behavior.

## Reproduction And Root Cause

Reproduce at the narrowest stable seam before fixing. A static reproduction
skip is allowed only when current source proves the defect, runtime state is
unnecessary, the correction is bounded, and an allowed focused check can fail
for the old behavior. After three failed reproduction attempts, stop, record
the evidence and missing input, and do not code around an unproved symptom.

Rank a small set of hypotheses, test the strongest one, and correct the owning
failure rather than the nearest symptom. For UI or installed-runtime defects,
keep exact route/surface, environment, state, actual/expected result, and
before/after evidence or mark that proof `Pending Verification`.

## Tests And Proof

- Use [failure-first validation](../../work-orchestration/references/validation-and-completion.md#validation):
  preserve valid passes, rerun failed or explicitly invalidated cases during
  repair, and require two full final acceptance rounds after all failures clear.
- Test observable behavior through the most stable public seam. Keep mocks at
  real process, network, filesystem, clock, IPC, or provider boundaries.
- Make fixtures match actual producers, including malformed, missing, empty,
  partial, duplicate, stale, version-skewed, and failure shapes that matter.
- Reproduce protocol shapes with synthetic identities. Never commit a real
  local approval journal, profile/host identity or session/call identifiers; keep
  relationships consistent and bind digests to the displayed synthetic artifact.
- Verify the selected filter runs non-zero relevant tests. Read the failure;
  compile, setup, environment, and unrelated failures are not the expected red.
- Before running a suite under restricted build, account, or provider authority,
  inspect the selected tests and their environment-conditional branches for
  effects outside that authority. A provider-free test can still build a
  candidate or read owner state; exclude such cases when they are not permitted.
- Desktop, accessibility, browser, microphone, and screen-recording tests must
  use synthetic evidence and isolated test sessions. Check every fallback and
  subprocess before execution; a temporary output directory does not isolate
  the live desktop. Never capture the owner's active screen or other session
  content in an automated test without explicit authorization.
- When feasible, observe the check fail before the fix or fail when the fix is
  reverted. If not, state the source-level proof and limitation.
- Do not copy production logic into assertions, weaken expectations, broaden
  snapshots, add sleeps, suppress errors, or change tests merely to get green.
- Keep generated coverage, traces, screenshots, temporary fixtures, and other
  evidence artifacts out of the committed patch.

The active `codex-desktop-custom-build` policy takes precedence: during an
explicit `rapid-alpha` pin, do not add new unit/regression tests or run broad
suites when that contract defers them. Record the exact deferred test and use
the permitted lab, focused compile/build, existing check, or affected smoke.
`strict-final` restores the deferred tests and broader proof required by that
workflow. Code authoring must not silently choose or change build mode.

## Failure Semantics

Classify caller error, invalid state, permission denial, missing dependency,
timeout, cancellation, retryable failure, permanent failure, partial success,
and unknown outcome. Decide fail-open, fail-closed, retry, compensate, no-op,
surface, or operator intervention before editing.

Bound retries and nested timeout budgets. Preserve cancellation and cleanup.
Detached work needs an explicit owner, narrow deadline, terminal visibility,
and re-entry behavior. Fallbacks must preserve authority and semantics; stale,
public, cross-profile, cross-session, wrong-version, or fabricated output is
not a safe fallback. Do not let success status, logs, or UI hide failed
best-effort work when that failure matters to the next decision.

Before handoff, remove debug prints, temporary probes, bypasses, verbose or
sensitive logging, and transient test scaffolding. Record reproduction status,
root cause, failure classes, focused proof, cleanup, deferred tests, and exact
`Pending Verification`.
