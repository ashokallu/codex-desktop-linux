# Upstream Update Lane

```text
Type: owning lane
Use when: checking for upstream changes, fetching/rebasing the custom branch,
          inspecting a new official package, or preparing an update candidate
Owns: signed-source freshness, Git relationship, updater boundary, and
      fail-closed compatibility inspection
Allowed side effects: read-only by default; fetch/rebase only when authorized
Outputs: no update | update available | branch ready | drift repair required |
         exact blocker
Next lane: build-package, feature-development, or diagnose-recovery
```

Read [shared](shared.md), run live discovery, then read the custom repository's
current `AGENTS.md`. Read [build policy](build-policy.md). Do not invoke this
lane merely because another rapid alpha is starting: an active rapid pin
deliberately defers fetch/rebase and signed-package freshness until strict final
or an explicit upstream-check request.

When one Ubuntu request combines fetch/rebase, signed ChatGPT refresh, and a
new `.deb`, also load
[Ubuntu upstream refresh and Debian build](ubuntu-upstream-refresh-build.md).
It pins one fetched Git state and one signed package for the run; this lane must
not repeatedly chase a moving `latest` value or create parallel candidate
chains.

## Read-Only Check

1. Inspect `rosterloom-update-manager status --json` and `diagnose --json`.
   `check-now` may download/build and is not a read-only status operation.
2. Inspect the locally known `origin/main`, current branch/head/status, and
   installed build-info.
3. For current remote truth, use an authorized `git fetch` and the repository's
   signed-metadata resolver in metadata-only mode. Do not trust a `latest`
   URL, package filename, or prior task.
4. Compare upstream version/SHA, installed version/SHA, branch relationship,
   enabled feature selection, and local-only commits.

## Branch Preparation

- A build freshness failure naming a new remote head reopens this lane. Publish
  a new classification receipt before the first merge, rebase or conflict edit;
  a build-phase receipt and a progress update do not admit that Git phase.
- Preserve unrelated local work and `linux-features/features.json`.
- Require the current custom branch or an explicitly selected replacement.
- Rebase or merge only under the user's requested history policy.
- After rewriting history, re-read branch/head/status and confirm all custom
  milestones remain present.

## Compatibility Inspection

Run the repository's current inspect flow with every enabled feature. Enabled
feature drift rejects the candidate. If one contract drifts:

- preserve the installed package and rollback;
- inspect the new official bundle and the feature-local README/tests;
- repair only the unique current semantic contract;
- add missing, duplicate, mixed, idempotence, and current-official coverage;
- run the feature alone and then the full enabled set; and
- never bypass the enforcement gate.

Do not describe a downloaded or inspected package as built, installed, or live.

An update check or branch preparation does not remain fresh indefinitely. Any
new candidate, clean app or package build must next enter
[alpha rebuild preflight](alpha-rebuild-preflight.md). That gate verifies the
local pin in rapid mode and performs an immediate remote/signed-package refresh
in strict mode.

When asked whether an update exists or for the inspection completion boundary,
do not stop at generic `Pending Verification`. Explicitly distinguish
read-only `status`/`diagnose` from effectful `check-now`; require an authorized
remote refresh plus the signed-metadata resolver in metadata-only mode; compare
official version/hash, installed provenance, branch relationship, enabled
selection, and local-only commits; and finish at `no update`, `update
available`, `drift repair required`, or an exact blocker without building or
installing.
