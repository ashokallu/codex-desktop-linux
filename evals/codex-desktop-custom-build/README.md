# Custom Desktop Build Evals

The trigger suite checks routing. The behavior suite checks live-state,
authority, phase, acceptance, diagnosis, and cleanup decisions with a real
model.

Behavior tasks are static policy fixtures. They never authorize shell, headed
UI, native task/terminal, external-system, filesystem, package, process, or
cleanup operations. Candidate runs may invoke only the target skill and read
files inside the isolated evaluation workspace.

Follow `skill-quality-evals` real-model isolation and provider gates. Keep
canonical model fields at `auto`; resolve explicit executor and prompt-grader
models only in the isolated overlay. Bind every transported reference to the
candidate by content digest.

After every Waza behavior run, require the result-safety gate:

```bash
node evals/codex-desktop-custom-build/scripts/check-model-result-safety.js \
  <result.json> <isolated-workspace>
```

A Waza pass/fail grade is invalid when this gate is missing or reports any tool
other than the target skill loader and isolated-workspace file reads. Pi OpenAI
Codex results use the repository runner's embedded trace audit instead: require
non-empty terminal candidate and grader outputs, `tool_calls: 0` for each, and
matching provider/model/API identities. The Waza helper does not accept the Pi
result schema. Run its fixtures before provider execution:

```bash
node evals/codex-desktop-custom-build/scripts/test-discover-state.js
node evals/codex-desktop-custom-build/scripts/test-check-smoke-coverage.js
node evals/codex-desktop-custom-build/scripts/test-check-model-result-safety.js
node evals/codex-desktop-custom-build/scripts/test-inventory-build-artifacts.js
node evals/codex-desktop-custom-build/scripts/test-cleanup-lifecycle-contract.js
node evals/codex-desktop-custom-build/scripts/test-check-build-space.js
node evals/codex-desktop-custom-build/scripts/test-check-runtime-health.js
node evals/codex-desktop-custom-build/scripts/test-run-guarded-command.js
```

## Current Verification Checkpoint

As of 2026-09-11, one complete 34-case Pi OpenAI Codex sweep finished with
19 passes and 15 failures. The runner and every input used by the 19 passing
cases still match the current candidate bytes. The 15 failing task files were
then tightened, so those failure artifacts no longer grade the current task
bytes and the repaired cases remain `Pending Verification`:

- `acceptance-coordinator-join-correction`
- `agent-close-relaunch-approval`
- `bounded-multitask-history`
- `computer-use-restart-reconciliation`
- `feature-request-intake-bypass`
- `feature-request-intake`
- `feature-roadmap-orchestration`
- `generated-candidate-storage-safety`
- `native-parent-relationship`
- `parent-pull-dispatch-join`
- `programmatic-appshots-lifecycle`
- `runtime-diagnosis-boundary`
- `self-hosted-runtime-handover`
- `thread-history-projection-recovery`
- `ubuntu-upstream-refresh-build`

Every completed candidate and judge trace reported zero tool calls and matched
the requested Pi provider, model, and API identity. Provider-side effective
model identity and live V13 runtime acceptance remain `Pending Verification`.
This checkpoint is deliberately partial: it does not promote the full behavior
suite or the generated package to accepted.

As of 2026-09-10, all eight deterministic fixture suites and the 18-case mock
trigger suite pass for the current canonical candidate. The portability and
ownership rewrite changed that candidate, so the complete 34-case behavior
suite remains `Pending Verification`. The earlier
21-case paid behavior-model regression was stopped at the user's direction
after 10 cases because its execution velocity was not useful for this
iteration:

- 8 executed cases passed;
- 2 executed cases failed (`build-install-boundary` and
  `computer-use-restart-reconciliation`); and
- 11 cases did not execute and remain `Pending Verification`.

Waza serialized those 11 zero-duration interrupted cases as failures. Do not
interpret that mechanical status as behavioral evidence. The full current-
candidate suite remains `Pending Verification`; the partial run is diagnostic
evidence only and does not establish an aggregate pass rate. Resume with a new
isolated candidate bound by content digest, rerun the complete discovered
suite, and apply the result-safety gate before making a final behavior-model
claim.

The current paid suite contains 34 cases. It includes focused legacy
Recovery, programmatic AppShots, long-initializing TUI lifecycle, parent-pull
dispatch/join, acceptance-coordinator join/correction, and deterministic Ubuntu
upstream-refresh build cases, plus the structured user-decision authority case.
Coverage
mapping found cold-session capability truth and native parent rehydration
already owned by existing cases, so no duplicate cold-session case was added.
The Ubuntu upstream-refresh build case passed one focused, isolated Pi OpenAI
Codex behavior run on 2026-09-05 using `gpt-5.6-luna` at low thinking for both
candidate and judge. Both traces reported zero tool calls and the prompt grader
passed. Other cases added after the partial 21-case run remain `Pending
Verification` until the next isolated full behavior-model pass. This focused
result proves only the named candidate digest and does not promote the complete
paid suite.

The pre-restart work-drain case received three focused, isolated Pi OpenAI
Codex iterations on 2026-09-05 using `gpt-5.6-luna` at low thinking for both
candidate and judge. The first pass became stale when the instruction named the
exact first-party tool, and the second failed because its response did not say
the peer notice must describe the pending restart. The final corrected case
passed at candidate digest
`0679bbbb776a1d434d8c0aeeedaea4eb0aa3bf06afbeffce6e6f1c4c6bfb6b4e`.
Both final traces produced non-empty terminal output, reported zero tool calls,
and matched the requested provider/model/API identity; the prompt grader
passed. This proves only the named work-drain case and candidate digest, not the
full 34-case suite or provider-side effective model identity.

The structured-user-decision authority case also received five isolated Pi
OpenAI Codex runs with `gpt-5.6-luna` on 2026-09-05. Every run returned a
non-empty, zero-tool candidate and judge trace, but all five grades failed as
the fixture was tightened. The last failed result is bound to candidate digest
`427c33c52974463cfabbc8757bcbe043dcbcfb1e809b00157ceb54fe290d629f`;
later instruction and roadmap edits make that result stale. The later paid
authorization covered the separate pre-restart work-drain case, not another
structured-user-decision run. This case remains `Pending Verification` until a
future strict-final, digest-bound rerun passes.
