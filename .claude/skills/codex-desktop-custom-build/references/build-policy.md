<!-- markdownlint-disable MD013 -->

# Build Policy Contract

This contract selects the evidence and validation policy for every custom
Desktop iteration. It has two modes. Do not combine their gates implicitly.

## Mode Selection

- `strict-final` is the default when no exact rapid-alpha pin is active.
- `rapid-alpha` is active only after the user explicitly opens a rapid
  fix/build/affected-acceptance loop and the parent records its pin.
- A user-authorized `local-only` rapid alpha may be built, installed, and
  exercised on the current workstation before deferred hardening, security
  review, or durable regression-test work. It is never distribution,
  deployment, or authority to rely on an approval for shared or consequential
  actions.
- A diagnostic exhaustive run during `rapid-alpha` updates the defect ledger,
  but does not silently expire the pin or promote the build to stable.
- Switch to `strict-final` when the user asks to stabilize/finalize the build,
  write the deferred tests, refresh/rebase upstream, run the full suite, or
  produce the final package. Also switch when any pinned input changes.
- Never fetch, rebase, install, restart, clean, commit, or push merely because
  a mode is selected. The owning lane and current user authority still apply.
- Explicitly obtain user authorization for a rebuild, restart, or full test
  suite, each as a separate effect. Running one without permission is a major
  workflow violation. A requested local Debian build uses the guarded
  checkpoints and can use focused validation. Independent full-suite and
  installed acceptance remain separate from package verification.
- A no-build instruction excludes commands that compile code unless the user
  expressly authorizes a narrower compilation check. Check the effects of
  validation commands and wrappers before running them. For example,
  `cargo check`, `cargo test`, and `cargo clippy` can compile code. Use
  non-compiling checks when the requested limits require them.

## Rapid Alpha

Record one immutable pin containing:

- local `origin/main` commit;
- custom branch, base and starting head;
- signed upstream version, architecture, path and SHA-256 already selected;
- enabled feature/settings snapshot; and
- enabled native-helper/resource identities.

Refreshing an ACP harness does not by itself request an upstream Desktop
package refresh. If a newer signed package is observed during a local alpha,
report the distinction and retain the alpha pin unless the owner requests an
upstream refresh or the work enters strict final. Never call the pinned package
the current stable release without fresh proof.

Inside that pin:

1. Do not fetch/rebase `origin/main` or query for a newer signed package on
   every iteration. Re-read and hash-check the local pinned inputs and fail
   closed on unexpected drift.
2. Diagnose one current cause, make one bounded repair, build one alpha, and
   run the affected rows plus proven dependents first.
3. Apply [rapid alpha lab-first proof](rapid-alpha-lab.md) before another full
   Desktop build. Use a small executable logic or real system-integration lab
   when it preserves the disputed boundary, use a hybrid lab-plus-Desktop path
   when product wiring still decides the outcome, and go directly to Desktop
   proof when app identity, Electron wiring, packaging, loaded resources, or
   the real rendered surface is decisive. Lab success is only
   `mechanism-proved-port-required`.
4. Do not add new unit/regression tests and do not run broad/full unit suites
   during the loop. Run only the smallest syntax, format, compile, focused
   existing check, build, package-verification, and affected live proof needed
   to reject a broken hypothesis safely. Every materializing command still
   uses the exact phase-specific guarded runner; rapid mode never permits a raw
   source-release, helper, candidate, package, or verifier command.
5. Storage/runtime guards, signature and source-integrity checks, enabled
   feature enforcement, candidate/package identity, exact cleanup, and
   authority boundaries remain mandatory. Rapid does not mean unchecked.
6. Label deferred baseline rows `PRIOR_PASS_NOT_RERUN`. They are scheduling
   evidence only. The only successful terminal result is
   `AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED`.
7. In a local-only loop, do not make advisory security review, hardening, new
   tests, or broad regression coverage a prerequisite to the first working
   install. Record each concrete finding or omitted check in the roadmap,
   pipeline, or defect ledger with an owner and strict-final re-entry trigger.
   Stop only for a mandatory integrity/runtime guard, an unrecoverable local
   transition, or current evidence of an immediate credential, data-loss, or
   host-compromise path.

An alpha may fail. Preserve the exact defect, resource cleanup, and next
operation in the acceptance defect ledger, then return to diagnosis. Do not
declare a rapid build stable, regression-free, accepted, or release-ready.

## Strict Final

Before the final stable package:

1. Expire the rapid pin.
2. Fetch and inspect the latest `origin/main`, then apply the
   [no-op alignment guard](alpha-rebuild-preflight.md#fresh-git-baseline).
   Rebase only when fetched upstream is not already contained, under the
   established branch policy while preserving unrelated work.
3. Resolve and hash the current signed stable upstream package; invalidate old
   inspection, candidate, review and package evidence when inputs changed.
4. Write the missing focused unit/regression tests accumulated during rapid
   iteration, then run focused and full applicable suites, full enabled-feature
   inspection, helper/resource checks, and generated-candidate lifecycle. Run
   every materializing step through its exact guarded-runner phase.
5. Review the stable diff, commit clean source, build and verify the final
   package, prove candidate/package parity, install under separate authority,
   and run exhaustive installed acceptance across every enabled feature.
6. Require every feature row and exact cleanup to pass before calling the
   package accepted.

If upstream refresh/rebase, test authoring, install, or other strict-final work
lacks authority, stop with that exact blocker. Do not quietly remain pinned and
call the result final.

Distribution, shared deployment, security-sensitive reliance, or a claim that
the feature is hardened also enters strict final even when the local alpha is
working.

## Required Reporting

Every preflight/build/acceptance handoff names:

```text
mode: rapid-alpha | strict-final
pin: exact tuple or none
source/upstream evidence refreshed or deliberately pinned:
lab: none | logic | system-integration | hybrid | direct Desktop
lab hypothesis, inputs, observables, bounded direct command and restart need:
lab result, production port map, forbidden prototype shortcuts and remaining Desktop proof:
live transition and user-owned dialogs/actions per affected row:
tests added/run/deferred:
exact deferred-test list:
candidate/package/installed identity:
selected acceptance scope and proven dependents:
result vocabulary:
next lane and authority boundary:
```
