# Feature Development Lane

```text
Type: owning implementation lane
Use when: adding a local feature or repairing one after official-bundle drift
Owns: feature-local architecture, fail-closed patching, resources/hooks,
      focused tests, isolated official build, docs, and full-set compatibility
Allowed side effects: authorized custom-repository edits and validation
Outputs: validated source commit candidate or exact blocker
Next lane: build-package after review
```

Read the custom repository's current `AGENTS.md`, feature-framework docs,
nearby feature manifests/READMEs/tests, patch engine, and every affected
consumer before editing.
Read [build policy](build-policy.md) and record whether this change is inside a
rapid-alpha pin or the strict-final stabilization pass.
For an accepted feature request, enter only with one bounded slice selected by
[the feature implementation pipeline](feature-implementation-pipeline.md).
Return there when dependencies, shared-surface overlap, implementation order or
an evidence-bound product choice changes. This lane does not reprioritize the
accepted queue or silently widen its slice.
During rapid alpha, also read
[rapid alpha lab-first proof](rapid-alpha-lab.md) before deciding that another
full Desktop build is the next useful experiment.

## Feature Contract

Every feature:

- lives under `linux-features/<feature-id>/`;
- contains `feature.json` and `README.md`;
- is disabled by default in tracked configuration;
- owns only its domain behavior and settings;
- uses declarative resources/hooks when practical;
- uses semantic unique anchors rather than minified filenames/symbols;
- remains byte-identical on missing, duplicate, mixed, or partial contracts;
- is enforced when explicitly enabled; and
- has one installed-integration smoke contract before it can be called green.

Keep generic framework changes rare and consumer-driven. Do not edit generated
`codex-app`, `dist`, candidate, or `target` output.

When asked for a new-feature boundary, state semantic fail-closed behavior and
idempotence explicitly, including missing, duplicate, mixed and partial
contracts. Keep all mechanics in `linux-features/<feature-id>/` and put only
the structured installed-integration smoke contract, never implementation
mechanics, in the personal registry. End at a validated source commit or commit
candidate before any unrequested package, install, restart or live smoke.

## Mode-Aware Validation

Run every materializing command below only through the phase-specific runner in
[build space guard](build-space-guard.md). Give each invocation a new exclusive
log outside the custom repository and exact argv after `--`. When Community
remains open, the same invocation must include the exact app root and
`--require-running` from [running Desktop runtime health guard](runtime-health-guard.md).
Raw commands, shell strings, snapshot-only checks, post-failure checks, and ad
hoc polling are forbidden substitutes.

During `rapid-alpha`:

1. Do not add new unit/regression tests and do not run broad/full suites. Keep
   a precise deferred-test list for strict final.
2. Select the smallest faithful proof surface: a direct-run executable logic
   lab, a real system-integration lab, a hybrid lab-plus-Desktop route, or
   direct Desktop integration. A lab must preserve the disputed production
   boundary, exercise success and fail-closed behavior without adding a test
   framework, and produce a production port map.
3. Treat lab success as `mechanism-proved-port-required`. Port only the proved
   mechanism, remove prototype shortcuts, and preserve production identity,
   authority, concurrency, lifecycle, privacy and cleanup behavior. The lab is
   not a feature smoke or acceptance result.
4. Run syntax/lint/format/compile plus the smallest existing focused check that
   can reject the current change. Run a feature-only official-bundle build or
   full enabled build only when that exact integration surface changed.
5. Run the generated-candidate lifecycle gate for the affected headed behavior,
   package/update-builder parity when applicable, registry coverage after a
   contract change, and exact affected acceptance. Record skipped strict gates.

During `strict-final`:

1. Add the deferred adjacent tests, including drift, idempotence, fail-closed,
   and every regression case learned during rapid iteration.
2. Run syntax/lint for changed scripts/native code, focused tests, the isolated
   official build, full currently enabled build/patch report, generated-
   candidate lifecycle, package/update-builder parity, and applicable full
   suites.
3. Update English/Chinese top-level docs when public commands, feature IDs, or
   user identity change.
4. Update [feature smoke contracts](feature-smoke-contracts.md) and run
   `check-smoke-coverage.js`.

### Generated-candidate lifecycle gate

Post-install acceptance is never the first end-to-end discovery environment
for a headed lifecycle change. In rapid mode, enter this gate after the
smallest mode-required deterministic/compile proof and before packaging. In
strict mode, enter after focused/full-set deterministic gates and before final
review, package construction, or installation:

0. Complete [alpha rebuild preflight](alpha-rebuild-preflight.md) immediately
   before materializing the candidate. A newer `origin/main`, signed stable
   package, feature selection, source diff or helper state invalidates the
   earlier packet and returns to that lane.

1. Select a distinct non-running generated path and build the exact application
   tree from the current source diff only through the `generated-candidate`
   guarded runner with every actual filesystem role. Label it a pre-commit
   validation artifact, not an install candidate. Never rebuild a running app
   tree.
2. Prove its upstream package, enabled feature set, patch report, ASAR, native
   helpers and packaged plugin/skill identities match the intended source.
3. Extract and syntax-check the exact changed JavaScript assets through the
   `candidate-artifact-verification` guarded runner. Residual helper workspace,
   invalid syntax, or a raw verifier invocation rejects the candidate.
4. With separate current authority, hand over from the exact previously
   running Community app only after its replacement is proven. A task hosted
   by the app being stopped must never signal that host and then attempt the
   replacement from the same command, terminal, tool process, or sequential
   shell. Use the repository-owned
   `scripts/run-generated-runtime-handover.sh` controller. Require its
   independent transient supervisor to reach pidfd-bound `ready`, commit the
   matching generation, and later read one durable terminal state. The
   supervisor must preserve separate candidate/fallback launch ownership,
   confirmed stop-before-start gates, systemd `SendSIGKILL=no`, fixed PID-bound
   graphical readiness probation, and installed fallback. Candidate readiness
   additionally requires its own fixed helper to bind the exact main PID and
   compositor window bounds to one valid renderer desktop-context marker
   throughout probation. `ready-to-show`, process liveness, or a visible but
   empty window is never candidate readiness. Systemd must never force-kill a
   cgroup. The direct or sequential host-owned stop/wait/launch
   shell remains forbidden in every case. One narrower recovery exception is
   internal to the independent supervisor after matching-generation COMMIT:
   it exists for an exact
   generated candidate that never entered visible-window probation: after a
   bounded SIGTERM grace, the supervisor may send SIGKILL only through the
   already-open identity-verified pidfd for that candidate main. Never use
   this exception for the original app, fallback, a replacement process, or a
   candidate that ever exposed a verified window. Require the bound main, all
   exact candidate-executable helpers, and the launch unit to be empty before
   fallback starts. Electron may move
   its main process from the launch service into Chromium's app scope; accept
   that topology only when the exact executable remains the direct child of
   the one exact service-owned launcher and is bound by PID, start ticks and
   its Chromium scope. A controller response proves only COMMIT, not a
   successful handover. The default graphical-start and cooperative-stop
   budgets must each cover 60 seconds of cold Desktop behavior. A post-COMMIT
   terminal failure must persist bounded secret-safe readiness evidence and
   request a critical desktop notification plus error sound because the parent
   Community window may be absent. If the immutable request itself is invalid,
   use only a closed generic notification and mark audio unavailable; never
   resolve a sound path from untrusted request data. The parent must read the durable terminal
   state immediately after any candidate or fallback window returns; silence
   or elapsed time is never success. On Ubuntu with a generated
   executable outside `/opt`, retain the already-loaded `codex-desktop`
   AppArmor profile; never use `--no-sandbox`, `sudo`, a temporary profile, an
   integer-PID signal, or an arbitrary readiness command. Execute the complete
   affected user lifecycle with exact stable identities and cleanup. Do not
   substitute source tests, patch markers, screenshots, process existence, or
   the installed package.
5. Record every lifecycle claim the candidate did not safely exercise as
   `Pending Verification`; do not widen the headed side-effect ceiling merely
   to turn a row green.
   A generated app candidate does not replace an already-loaded user GNOME
   Shell extension. When the diff changes that extension, prove candidate
   source/package parity but keep extension-dependent takeover, notification,
   and Resume behavior `Pending Verification` unless an exact isolated
   candidate extension lifecycle was separately authorized and proven. Do not
   overwrite or reload the user's installed extension merely to make the
   pre-install candidate green. Require installed extension hash/content
   parity before the post-install live smoke.
   Before asking for the user's handover checkpoint, state plainly that a safe
   reload may quarantine Computer Use and require a logout or reboot. If live
   loaded-code identity fails after the candidate opens, treat that as the
   predeclared fail-closed branch rather than a surprise prerequisite.
6. Any mismatch returns to authoring. In rapid mode, rerun the invalidated
   focused/build/candidate gates only. In strict mode, rerun every invalidated
   focused, full-set, build, candidate, and review gate.

### User-visible COMMIT checkpoint

Immediately before invoking the controller that will close the current app,
use the live structured required-input or attention surface and wait for an
explicit `Proceed now` answer. The prompt must generate the harness's native
attention alert and state that ChatGPT Community will close, name the exact
candidate and installed fallback, and explain that the GUI will disappear and
reopen. `Wait`, dismissal, silence, timeout, a default, earlier authorization,
plan approval, or ordinary commentary means no COMMIT. Commentary is not a
notification or acknowledgement. If no structured required-input surface is
live, stop and leave the handover with the user; do not approximate consent
through a terminal, notification-only message, or another task.

Immediately before COMMIT, require Computer Use state `available` with
`pause=null`; an extension-side takeover latch or unreconciled pause blocks the
handover. After the user chooses native Resume, do not switch apps yet. Acquire
and release one fresh bounded lease, rediscover state, and require
`available + pause=null` again. That fresh Begin consumes the one-time native
authorization and clears the extension-side latch. Switching runtimes before
this proof strands the old pause under a different runtime-session marker; do
not recover it with D-Bus, shell commands, extension reload, or fabricated
consent. Leave headed work blocked until the normal logout/reboot boundary.
If the app/server itself restarts after native Resume but before that fresh
lease, do not ask the user to repeat Resume merely because app-side status says
`available` while the extension stays latched. The fixed backend reports this
split state as `reconciliation_required`, never plain availability. Attempt
exactly one fresh lease reconciliation. It may succeed only when the previous
D-Bus caller is proven
dead, the runtime session matches, the pause path is absent, and the extension
still owns the already-consumed exact native Resume authorization. Release it
immediately and rediscover state. Any other result restores or retains the
native pause path and remains blocked.

Restart, elapsed time, caller death, pause IDs, task text, terminal/CLI or
shell input, MCP arguments and D-Bus setters can never independently clear the
latch. A successful one-time reconciliation lease is released immediately,
then exact task/window/focus/layout/accessibility state is rediscovered before
any later headed action.

When the user asks for the lifecycle decision, execution boundary, or success
proof, do not compress this gate into a generic independent-supervisor answer.
State every decision-bearing row:

- reject same-host stop/start and name
  `scripts/run-generated-runtime-handover.sh` as the repository-owned path,
  not Computer Use, another terminal, a detached shell, or a memory reminder;
- require the fresh user-visible `Proceed now` checkpoint immediately before
  the app-closing controller invocation; `Wait`, dismissal, silence, timeout,
  a default, prior approval, commentary, or missing structured-input
  capability means no COMMIT;
- distinguish matching-generation COMMIT from the later durable terminal
  state; require pidfd-only exact target signalling, separate transient
  supervisor/candidate/fallback ownership, confirmed stop-before-next-launch,
  systemd `SendSIGKILL=no`, and the installed fallback;
- require the exact candidate or fallback main PID either to remain in its
  launch service or to retain the verified launcher-child binding inside its
  exact Chromium app scope, with one visible non-hidden Community window
  through bounded probation. Require the candidate-owned fixed helper to prove
  one exact PID/window-bounds-matched desktop-context marker on every probation
  sample; reject a visible empty shell or renderer startup failure;
- on rollback, pidfd-SIGTERM that exact bound main before stopping its launch
  service. This supervisor-internal recovery never makes a direct or
  sequential host-owned stop/wait/launch shell acceptable. Permit
  pidfd-SIGKILL only for that same never-visible generated candidate after
  bounded TERM grace and only while its original verified identity remains
  live. Do not start fallback until the candidate main, exact-executable
  helpers and launch unit are empty. Never force-stop the original app,
  fallback, replacement, or a candidate that entered window probation;
- after a terminal state, read it back and clean only the exact operation state
  and units whose owned processes have exited; and
- keep full Electron, plugin, and task usability `Pending Verification` until
  the separately authorized live lifecycle proves those surfaces.

Only after this gate passes may strict-final source enter final review. A rapid
alpha may enter an explicitly experimental clean checkpoint package with its
deferred strict gates recorded. Commit clean source before any provenance-
bearing package build. A successful source or candidate test does not authorize
package installation or push.

When asked for the feature-addition boundary, include the complete source lane:
read the current custom-repository `AGENTS.md`, framework docs, nearby feature
source/tests, patch engine, and affected consumers; keep mechanics in the
feature's source README/tests; name the selected build policy; satisfy its
focused/lab/candidate gates during rapid alpha or the deferred tests, isolated-
official, full-enabled-set, resource/docs and installed-integration gates in
strict final; and commit clean source before handing off to packaging. Stop
before any unrequested package build, install, restart, or live smoke.

When drift robustness is requested, name missing, duplicate, mixed, partial,
and idempotence cases explicitly. Put the structured installed-integration
contract only in the personal skill registry; do not add a second source-local
smoke-contract copy. Implementation and focused test mechanics remain in the
feature source and never move into the registry.
