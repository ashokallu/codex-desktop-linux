# Build And Package Lane

```text
Type: owning execution lane
Use when: preparing a generated app tree or installable package
Owns: prerequisites, native helpers, signed app build, clean provenance,
      package construction, and artifact verification
Allowed side effects: authorized build outputs and local Git commit
Outputs: verified package artifact or exact failed gate
Next lane: install-rollback after user authority
```

## Build Package

- **Contract ID:** `build-package`
- **Type:** lane
- **Use:** A mode-bound, readiness-approved generated candidate or installable
  package must be materialized and verified.
- **Inputs:** Current build-readiness packet, exact artifact kind and paths,
  build authority, source provenance, signed upstream identity, guarded-runner
  evidence, enabled resources, and verification/retention obligations.
- **Owner:** `codex-desktop-custom-build`
- **Does not own:** Feature repair, installation, runtime restart, broad
  artifact cleanup, or installed acceptance.
- **Effect:** `build-artifact`
- **Exit:** `build-artifact-record`
- **Re-entry:** Re-enter `build-preflight` after input, path, source, upstream,
  feature, helper, or guard drift; otherwise re-enter `build-package` after one
  diagnosed build or verification failure.
- **Output:** One verified generated candidate or clean-provenance installable
  package, with identity, parity, guard, scratch teardown, and retained-artifact
  evidence.
- **Tripwire:** A generated candidate is not an installable package, and an
  installable package requires clean committed provenance.

Read [shared](shared.md), current custom-repository instructions, README,
Makefile, package scripts, enabled feature config, and current Git status.
Read [build policy](build-policy.md) and bind the package to one explicit mode.
For a request that also refreshes Git and the signed upstream package on this
Ubuntu workstation, load
[Ubuntu upstream refresh and Debian build](ubuntu-upstream-refresh-build.md)
and use its single-flight run record.

## Preflight

- Use [scripted checkpoints](scripted-build-checkpoints.md). Require the current
  source/plan-bound preflight receipt before app/package creation and the
  packaged-consumer receipt before handoff. A successful package with pending
  owner activation is explicitly not an installed admission pass.
- Require a current [alpha rebuild preflight](alpha-rebuild-preflight.md)
  packet for the exact mode and inputs. Rapid packets prove the unchanged pin;
  strict packets prove refreshed upstream and signed-package state. Do not
  demand a new fetch/rebase inside a valid rapid pin or reuse stale evidence.
- Require sufficient capacity and current dependencies from repository-owned
  commands. Inventory exact outputs and run every materializing command only
  through the applicable [build space guarded runner](build-space-guard.md).
- Give every invocation a new exclusive log outside the custom repository and
  exact argv after `--`. When Community remains open, include the exact app
  root and `--require-running` from
  [running Desktop runtime health guard](runtime-health-guard.md). Raw commands,
  snapshot-only/post-failure checks, and ad hoc polling are not equivalent.
- If this skill's `scripts/run-guarded-command.js` is absent, stop the affected
  materializing step. Do not substitute raw make/package commands or waive
  provenance, parity, admission, or handoff checks.
- Require the intended branch/head. A generated candidate may intentionally
  bind an exact reviewed-in-progress dirty diff only under the candidate gate;
  the installable package always requires clean committed source.
- Preserve `linux-features/features.json`.
- When `acp-task-ui` is enabled, require the admission checkpoint from
  [alpha rebuild preflight](alpha-rebuild-preflight.md) for the exact source and
  core bytes. The installer checks claimed Grok, AGY, and Cursor admissions
  before extraction, and feature staging checks the copied payload again.
  Treat either failure as a rejected build input, not a warning to resolve
  after packaging.
- Before any in-repository app build, derive the installer transaction paths
  from the exact output name: final app, `.<name>.candidate-<pid>`, promotion
  lock/journal, backup, and report directory. Prove each is Git-ignored with
  `git check-ignore --no-index`; prefer an unused `codex-app-*` output and
  `dist/` package output. A dot-prefixed final name can produce a double-dot
  candidate that is not ignored. The installer also rejects such paths before
  staging, but that is a backstop, not a substitute for build preflight. Do not
  move output outside the canonical repository to evade this check: the build
  guard binds app and package outputs to the repository.
- For a headed lifecycle change, require the mode-appropriate generated-
  candidate lifecycle result from [feature development](feature-development.md).
  A rapid alpha may be packaged from a clean checkpoint commit after focused
  candidate proof, but it remains explicitly experimental and cannot satisfy
  strict-final review/test/acceptance. Strict final requires final review and a
  clean committed source before the provenance-bearing package build.
- Resolve the official package through signed stable metadata unless the user
  explicitly supplies a trusted local package.

## Build

Keep the two build products distinct:

- **Generated candidate:** a pre-commit application tree used only for exact
  end-to-end lifecycle validation. It may carry explicit dirty-diff provenance,
  is never installed or described as a package candidate, and cannot satisfy
  clean provenance.
- **Installable package:** built from a clean source commit. A rapid package is
  an experimental alpha eligible only for the authorized iteration/install
  lane; a strict-final package additionally requires refreshed upstream,
  deferred tests, full validation, review, and final candidate proof.

Build the generated candidate and package app at distinct, non-running paths.
The running candidate is an input to acceptance, not a promotion target.
Package only from clean committed source. In strict mode, package only after
final review; in rapid mode, record the intentionally deferred strict gates.

Discover exact commands from the current Makefile. The typical Debian flow
builds enabled native helpers, builds the app, then builds the `.deb`.
Execute each materializing command behind its exact guarded-runner phase. A
standalone source-release build uses `source-release-build` with `tmpdir` and
`source_release_output`; it is never an unguarded pre-step. Do not install as a
side effect of a package-only request.

When cleanup removed Cargo targets, do not copy installed helpers back into
those targets or rebuild them reflexively. First bind the installed
`update-builder/.codex-linux/source-info.json` commit and prove that every
source input for the reused helper is unchanged through the current clean HEAD.
If that proof passes, point `make build-native-feature-helpers`, `make
build-app`, and the package command at the installed update-builder executables
with their existing `CODEX_*_SOURCE` variables. The Make target validates each
supplied executable and skips only that helper's Cargo build; missing, unsafe,
changed, or partially supplied helpers fail closed or rebuild normally. Keep
the same variables for every phase so inspection, app staging, and packaging
cannot silently select different bytes.

On Ubuntu, `.deb` is the only implicit package target. Never run
`./scripts/ci-local.sh all`, `make ci-all`, Nix, RPM, pacman, AppImage, or a
cross-distribution container matrix for an Ubuntu `.deb` request. Such coverage
requires an explicit separate request. Keep reports/logs outside the checkout,
recheck clean Git immediately before the provenance build, and prefer one
clean app plus one package chain rather than parallel dirty/clean rebuilds.

Treat any enabled descriptor that is skipped, ambiguous, drifted, or failed as
a rejected candidate. Intentionally disabled nested descriptors must be named
and expected.

For every package, prove package ASAR/backend/plugin bytes match the exact
generated candidate already exercised, except for expected build-provenance
metadata. Any other difference invalidates the candidate proof and returns to
feature development. This parity does not promote a rapid package to final.

## Verify Artifact

Run candidate extraction through the `candidate-artifact-verification` guarded
runner. Run `<personal-skill-root>/scripts/verify-package.sh <deb>` as exact
argv through the `package-verification` guarded runner, where the root is the
selected personal skill's absolute root rather than the custom repository.
Both helpers must remove their exact temporary workspaces on success or
failure before the runner's comprehensive postcheck. Then independently check:

- package name, version, architecture, size, and SHA-256;
- official upstream version/path/SHA;
- source commit, branch, describe, and `dirty=false`;
- exact enabled feature/settings snapshot;
- patch-report counts and expected disabled entries;
- package ASAR equals the verified generated app ASAR;
- enabled native helpers, plugin resources, hooks, and feature sources; and
- update-builder feature selection and source parity.

Report the absolute artifact path and install command, but do not claim the
package is installed. Retain the artifact through live acceptance.

Teardown of disposable verifier, extraction, and report workspaces created and
recorded by this one build transaction is part of build finalization; it is not
broad cleanup authority. After verification, remove only that run-owned
scratch, retain the verified `.deb` and any app tree still required for
acceptance, and re-inventory repository plus known external CI-cache state.
Any nonzero teardown command ends that attempt and forbids a success marker.

After package verification, stop only the exact owned generated candidate and
restore the installed `/opt/rosterloom` Community runtime before deleting
retained candidate/final/package-root/target artifacts under separate cleanup
authority. Retain the current installed package, final package and exact
state-referenced rollback. Any later deletion hands off to the canonical
[post-candidate cleanup lifecycle](cleanup.md#post-candidate-cleanup-lifecycle)
at the checkpoint proved by current install and acceptance evidence.

When asked for a build decision or completion boundary, name the selected mode,
its exact pin/freshness evidence, tests run or deferred, current repository
commands and enabled selection; one exact dirty-provenance, non-installable
generated candidate at a distinct path; its headed lifecycle; and the rule
that any mismatch returns to authoring and reruns every invalidated
deterministic, full-set, build and lifecycle gate. Then require final review,
clean committed provenance, and package identity/hash/ASAR/source/feature/
patch/resource verification plus byte parity with the lifecycle-proven
candidate except expected provenance metadata. End at the explicit stop before
sudo, install, restart, or live acceptance.

## Handoff

Every build handoff names the exact install command, the change since the last
installed build, and the concrete proof the owner should return. Never replace
the install command with a new flow description: the owner installs with the
given command or explicitly reports they did not. The handoff states that
nothing about the new build can be judged until it is installed and the app is
restarted, and lists the installed-vs-built comparison the next "still broken"
report must open with (see the still-broken tripwire in
[diagnose and recovery](diagnose-recovery.md)).
