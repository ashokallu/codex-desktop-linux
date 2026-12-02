<!-- markdownlint-disable MD013 -->

# Ubuntu Upstream Refresh And Debian Build Journey

```text
Type: journey contract across existing owning lanes
Use when: one request asks to fetch latest origin/main, rebase the custom
          branch, resolve the newest signed ChatGPT package, and create a new
          build for this Ubuntu workstation
Owns: deterministic ordering, one-run pin, Ubuntu-only build boundary,
      artifact budget, run-owned scratch finalization, and completion packet
Does not own: feature repair, installation, restart, broad historical cleanup,
              push, or cross-distribution validation
Outputs: verified Ubuntu .deb plus exact provenance/storage packet, or the
         first terminal blocker with no false success claim
```

This journey coordinates [upstream update](upstream-update.md),
[alpha rebuild preflight](alpha-rebuild-preflight.md), and
[build package](build-package.md). Each phase retains one owner. The journey
adds no parallel build owner and grants no side effect beyond the user's
combined fetch, rebase, and build request.

## Exact Request Interpretation

On this workstation, a request equivalent to "pull latest `origin/main`,
rebase our custom branch, pull the newest upstream ChatGPT, and create a new
build" means:

- mode is `strict-final` unless the user explicitly says the result is another
  rapid-alpha experiment;
- target repository and branch come from live discovery, never memory;
- target package format is Ubuntu/Debian `.deb` only;
- install, app shutdown/restart, cleanup of pre-existing artifacts, commit, and
  push remain separate authorities; and
- Nix, RPM, pacman, AppImage, containerized distro matrices, and a generic
  `all` CI target are out of scope unless the user explicitly requests them.

Do not reinterpret "latest build" as "run every packaging backend". Host OS
and requested deliverable select the smallest current repository-owned path.

For this combined request, the user-facing plan and completion packet must not
compress away any of these checkpoints:

1. baseline storage and artifact inventory, including known external caches;
2. one fetch, inspected delta, at most one necessary rebase, and preserved custom milestones;
3. one signed-upstream pin and exactly one invalidation of evidence bound to
   the old Git or signed-package input;
4. an immediate clean-Git recheck before the provenance-bearing build;
5. one clean app and Debian package chain unless distinct headed lifecycle
   proof actually requires a separate generated candidate;
6. changed-upstream/custom-overlap validation, with enabled drift returning to
   feature repair instead of packaging;
7. package/source/upstream/feature/resource/parity verification;
8. explicit classification of any newly appearing external cache as unresolved
   run-owned state until reconciled;
9. fail-fast finalization of only disposable run-owned scratch, with no later
   success marker or success readback after any nonzero command; and
10. starting, lowest observed, and ending available bytes plus exact created,
   removed, retained, and pre-existing preserved paths.

The combined request does not authorize creating a new commit. Rebase may
rewrite the already committed custom series as requested, but packaging must
use the resulting clean committed head. If drift repair or another source edit
would require a new commit, stop at `commit authority required`; do not include
that commit implicitly in the build request.

These are response requirements as well as execution requirements. A generic
phrase such as "storage high-water" or "verify provenance" is not a lossless
substitute.

Before acting on the combined request, emit this compact block with the live
run ID and paths filled in. Preserve every line; do not paraphrase it away:

```text
Ubuntu refresh-build contract:
- Git: fetch origin/main once, inspect its delta, skip rewriting when already contained, otherwise admit one necessary rebase, then bind one clean committed head
- signed upstream: resolve and hash-pin one stable package; invalidate old-input evidence exactly once
- package scope: Ubuntu .deb only; no all target, Nix, RPM, pacman, AppImage, or distro container matrix
- topology: reports outside Git; one clean app and one Debian package chain unless headed proof requires a distinct candidate
- storage: record starting, lowest, and ending available bytes plus repository and known external cache state
- new external cache: any cache absent at baseline is unresolved run-owned state until reconciled
- failure: any nonzero build or cleanup command ends that attempt; emit no later success marker or success readback
- authority: no implicit commit, install, restart, broad cleanup, or push
```

## Single-Flight Run Record

Before the first fetch or materializing command, create one secret-safe run
record outside the Git checkout. Give it a stable run ID and record:

```text
repository and custom branch:
starting custom head/status:
locally known origin/main:
installed package and running app root:
enabled feature/settings identity:
starting filesystem available bytes:
pre-existing repository artifacts and bytes:
pre-existing known external build caches and bytes:
authorized outputs:
forbidden matrices and side effects:
```

Use report, log, extraction, and verification paths outside the checkout so
they cannot make provenance dirty. Predeclare every run-owned path. Do not use
`path` as a zsh loop variable: zsh treats it as the command-search array. Use
an explicit name such as `artifact` and run multi-step mutation scripts with
`/usr/bin/bash` plus `set -Eeuo pipefail`.

## Deterministic State Machine

### 1. Baseline and runway

1. Run live discovery and the build-artifact inventory.
2. Inventory both repository artifacts and known external build state,
   including `${XDG_CACHE_HOME:-$HOME/.cache}/codex-desktop-linux-ci`.
3. Record filesystem available bytes, current Desktop health, active build
   processes, current installed/rollback identities, and each retained output.
4. Run every materializing command through the exact phase-specific guarded
   runner with a new external log. While Community remains open, include its
   exact app root and `--require-running`. Stop before materialization when the
   declared output plus mandatory byte/inode reserves does not fit. Raw
   commands, snapshots followed by a raw command, and ad hoc polling are not
   equivalent.

An external cache that is absent at baseline but appears during the run is
run-owned state and must be reconciled before completion. If a chosen command
would create root-owned build state, stop before running it unless that state,
its bounded size, its exact cleanup command, and the required user interaction
were declared. The Ubuntu path should not need such a command.

### 2. Fetch once and align the branch

1. Fetch the configured upstream remote once and record the fetched
   `origin/main` commit.
2. Inspect commits and changed paths between the prior base and fetched main;
   identify overlaps with local feature and packaging changes.
3. Apply the no-op alignment guard in
   [Fresh Git Baseline](alpha-rebuild-preflight.md#fresh-git-baseline).
   If fetched main is already contained, retain the exact head and do not run
   rebase. Otherwise admit the complete rewrite range and merge-topology policy
   before the one necessary rebase.
4. Resolve conflicts from current source and preserved custom intent. After
   resolution, re-read head, base, status, enabled selection, and local-only
   commits. Stop if any custom milestone or unrelated work is lost.

Do not stack extra worktrees or clean app trees to compensate for uncertain
Git state. Resolve the one branch state first.

### 3. Pin the signed upstream once

Resolve the newest stable ChatGPT package through signed metadata after the
rebase. Record version, architecture, repository path, byte size, and SHA-256,
then verify the cached package against that tuple. This tuple is the immutable
signed-upstream pin for the rest of the run.

Do not repeatedly query `latest` during the same build. If signed metadata is
explicitly refreshed and changes before materialization, invalidate the old
inspection and restart from this step using the new tuple. Never retain two
parallel candidate chains. Once materialization begins, a later upstream
release belongs to the next run unless the user explicitly changes the target.

### 4. Inspect before building

Run the full enabled-feature inspection against the pinned official bundle.
Treat enabled drift as a feature-development blocker; do not build through it.
Build or reuse native helpers only when their current source/hash contract
requires it. Validate the changed upstream/custom overlap with focused current
repository checks.

For an Ubuntu `.deb` request, explicitly reject:

```text
./scripts/ci-local.sh all
make ci-all
any Nix, RPM, pacman, AppImage, or cross-distro container matrix
```

Those commands consume unrelated time, storage, network, and root-owned cache
without proving the requested Debian artifact. A broad matrix is a separate,
explicitly authorized validation phase.

### 5. One clean build topology

Keep reports and logs outside the checkout, then prove Git status is clean
immediately before the provenance-bearing build. Use one generated clean app
tree and one package root/output chain. Do not create a dirty candidate plus
multiple clean rebuilds unless a changed headed lifecycle actually requires a
separate candidate proof.

Build with the current repository-owned Ubuntu/Debian commands discovered from
the live Makefile and README, with each materializing command passed as exact
argv to the guarded runner. Any standalone source-release build uses
`source-release-build` with absolute `tmpdir` and `source_release_output` roles
and its new log outside Git; it is not an unguarded precursor to the clean app
or package phases. Never write into the running app tree. Package only from the
exact clean source commit and pinned official package.

### 6. Verify before finalizing

Require the canonical package verifier plus independent readback of:

- package name, version, architecture, size, and SHA-256;
- fetched `origin/main`, rebased custom head, branch, and `dirty=false`;
- signed upstream version/path/SHA-256;
- enabled feature/settings identity and patch-report expectations;
- app ASAR, native helpers, packaged skill, hooks, and updater parity; and
- generated-app/package byte parity except declared provenance metadata.

No package is "ready" while any verifier workspace remains, provenance is
dirty, or the output is not the one verified artifact.

### 7. Transactional run finalization

The build phase owns teardown only for scratch paths it created and recorded in
this run. It does not own broad cleanup of pre-existing candidates, caches,
targets, packages, or rollback state.

After successful package verification, retain the verified `.deb`, any app
tree still required for acceptance, and every exact rollback/install artifact
required by current state. Remove only run-owned disposable report,
extraction, and verification workspaces. Retained generated apps, package
roots, targets, pre-existing artifacts, and caches remain under the cleanup
lane. On failure, retain the minimum diagnostic evidence named in the blocker
and remove other disposable run-owned scratch when doing so cannot destroy
recovery evidence.

Every multi-step cleanup is fail-fast. A nonzero helper or deletion is the
terminal result for that attempt. Never print a success marker or run a success
readback after an error. Re-inventory repository artifacts, the known external
CI cache, active processes, and filesystem bytes before claiming completion.

## Completion Packet

Report one bounded packet:

```text
mode and Ubuntu-only scope:
origin/main old -> fetched commit and inspected delta:
custom branch old -> rebased clean head:
signed ChatGPT version/path/SHA-256:
enabled feature/settings identity and inspection result:
focused validation and explicitly skipped cross-distro checks:
verified .deb absolute path/size/SHA-256:
starting, lowest observed, and ending available bytes:
run-owned paths created/removed/retained:
pre-existing artifacts and external caches preserved:
new external cache state: absent | unresolved run-owned until reconciled | reconciled with exact proof
installed/running app state unchanged:
next authority boundary: commit, install, restart, cleanup, and push remain separate
```

The terminal results are `verified .deb ready`, `drift repair required`, or an
exact blocker. A build-only request stops before sudo, installation, restart,
live acceptance, broad cleanup, commit, or push.
