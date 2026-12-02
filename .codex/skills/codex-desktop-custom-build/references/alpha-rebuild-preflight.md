<!-- markdownlint-disable MD013 -->

# Alpha Rebuild Preflight Lane

```text
Type: owning gate lane
Use when: immediately before every new alpha generated candidate, clean app,
          or installable package rebuild
Owns: last-moment Git and signed-package freshness, drift invalidation,
      enabled native-helper readiness, and alpha-ready evidence
Allowed side effects: authorized fetch/rebase and enabled-helper build only;
                      never install, relaunch, or clean artifacts
Outputs: rapid-alpha-ready packet | strict-final-ready packet |
         drift repair required | exact blocker
Next lane: feature-development for a dirty generated candidate, or
           build-package after candidate acceptance and clean commit
```

## Build Preflight

- **Contract ID:** `build-preflight`
- **Type:** lane
- **Use:** A generated candidate, clean app, or installable package is about
  to be rebuilt.
- **Inputs:** Current discovery packet, selected build mode, exact rapid pin or
  strict baseline, enabled-feature and helper identities, allowed preflight
  effects, and storage/runtime guard evidence.
- **Owner:** `codex-desktop-custom-build`
- **Does not own:** Feature implementation, package construction, install,
  restart, cleanup, or live acceptance.
- **Effect:** `inspect-build-state`
- **Exit:** `build-readiness-record`
- **Re-entry:** Re-enter `build-preflight` when the mode, pin, source/upstream,
  feature selection, helper identity, build path, guard evidence, or authority
  changes.
- **Output:** One mode-aware ready packet or the exact stale input, resource
  stop, or authority blocker.
- **Tripwire:** A previous readiness packet is stale until the exact rapid pin
  or strict baseline is rechecked.

Read [build policy](build-policy.md) first. Run this lane even when earlier
evidence exists, but apply only the selected mode. A prior packet is stale
until this gate rechecks either the exact rapid pin or the strict-final remote
and signed-package baseline.
Read [live test prerequisites](live-test-prerequisites.md) before selecting a
candidate handover or later install/reboot boundary. The ready packet must name
the required transition and every expected user-owned dialog before the user
leaves the system.

## Rapid Alpha Pin

When the user explicitly opens a rapid alpha iteration loop, record the exact
pin required by [build policy](build-policy.md). Subsequent alphas in that loop
do not fetch/rebase or probe for a newer signed package. Re-read and hash-check
the local tuple, record the current source head/diff layered on that base, and
fail closed if a pinned input changed unexpectedly.

The pin is temporary validation policy, never release freshness. Do not add new
tests or run broad/full suites inside it. An explicitly requested diagnostic
exhaustive run may stay pinned, but remains non-stable. Before the final test
authoring/full-regression/clean-package boundary, expire the pin and run the
strict baseline below exactly once.

Before the first materializing guard of every rapid iteration, run the cleanup
inventory and project enough runway for the guarded phase plus the next
candidate transition. Do not wait for a near-miss guard failure. When the
accepted rapid-alpha objective includes iterative generated-artifact cleanup,
route superseded artifacts through the cleanup lane under that standing
authority before returning here; this lane still performs no deletion itself.

For a combined Ubuntu upstream-refresh build, follow the single-flight record
and Ubuntu-only boundary in
[Ubuntu upstream refresh and Debian build](ubuntu-upstream-refresh-build.md).
Inventory known external CI state as well as repository artifacts. A `.deb`
request never selects a generic `all` CI target or another distribution's
packaging lane without separate explicit authority.

## Fresh Git Baseline

1. Run live discovery and identify the exact custom branch, current head,
   working-tree state, enabled-feature config, running app root, and installed
   provenance.
2. Unless an explicit rapid-alpha pin is active, fetch the latest `origin/main`
   immediately before the alpha build. Inspect the new commits and changed
   paths against the current base before rewriting history; do not treat a
   branch name or earlier fetch as freshness proof. With a rapid-alpha pin,
   verify the locally recorded base and skip network refresh.
3. Outside an explicit rapid-alpha pin, first run
   `git merge-base --is-ancestor <fetched-main> HEAD` before any rebase.
   When it succeeds, record that the custom branch already contains fetched
   upstream and skip history rewriting. An unconditional rebase can replay and
   flatten an existing merge history even when upstream has not changed.
   When it fails, bind the complete proposed rewrite range, recovery anchor
   and merge-topology policy before rebasing under the owner's authority.
   Preserve the current diff and unrelated work through a reversible
   repo-sanctioned boundary. After rebase, re-read head/status/relationship and
   prove every intended local milestone and uncommitted change remains. During
   the pinned loop, keep the branch on the recorded base and re-read only local
   head/status/relationship.

## Fresh Signed Package Baseline

1. Resolve the current stable ChatGPT package through the repository's signed
   metadata path. Record exact version, architecture, repository path and
   SHA-256; verify any reused cache file against those values. During an
   explicit rapid-alpha pin, reuse and hash-check the recorded signed package
   without a new network freshness query.
2. Compare the signed package with installed build-info and every earlier
   inspection/candidate input. A user report that an update exists is a trigger
   to verify, not proof of its version or bytes.
3. When either `origin/main`, the signed package, enabled features or source
   diff changed, invalidate prior full-inspection, generated-candidate, parity
   and package evidence plus any review bound to the old target. Run the full
   enabled-feature inspection against the new signed bundle. Repair one exact
   current contract and rerun focused plus full inspection when drift is found;
   never bypass enforcement. After any effective rebase, base, source or signed-
   bundle change, repeat every invalidated deterministic/candidate gate and the
   final own-work review before handoff.

## Native Helper And Resource Readiness

Use [scripted build checkpoints](scripted-build-checkpoints.md) for every
rebuild. Verify the enabled adapters' system-installed runtimes and the selected
access boundaries. Model and reasoning-effort choices do not require separate
read/write campaigns. A source or package check is not installed behavior.

After source/pin verification, inventory every native helper required by the
enabled feature set. Any helper build must use the exact
`native-release-helpers` invocation of the guarded runner, including every
enabled nested target, a new external log, and the exact app root with
`--require-running` while Community remains open. In rapid mode, reuse an exact
hash-matched helper or build only the helpers invalidated by the bounded change.
In strict mode, prepare the complete enabled helper set through the current
repository command behind that runner. The command may reuse prebuilt sources
only when their installed update-builder records an exact source commit, the
current Git object exists, every helper input is byte-unchanged from that commit,
and each selected source is an executable regular file at its expected packaged
path. Pass the corresponding `CODEX_*_SOURCE` variables to the guarded helper,
app, and package phases; a Computer Use reuse requires its backend, COSMIC and
indicator helpers. Structured user decisions additionally retains its independent
candidate digest and source-provenance checks. Otherwise rebuild the affected
helper. Require each executable and staged resource to match its recorded
source; a stale helper, partial pair, missing nested artifact, raw build command,
or snapshot-only guard blocks the candidate.

When the candidate changes GNOME Shell extension assets or their loaded
contract identity, compare the current D-Bus contract with the candidate before
runtime handover. Tell the user explicitly that a safe in-session reload may
leave GNOME executing cached code and therefore quarantine Computer Use until a
logout or reboot. Obtain the normal live handover checkpoint only after that
conditional reboot requirement is visible; do not present a successful app
launch as proof that headed acceptance can proceed without it.

For an install/reboot handoff, also prove the user-scoped extension files are
staged before the reboot that is expected to load them. Package installation
and packaged source parity do not prove this: the launcher may copy them only
after the next Shell process has already loaded the prior generation.

## Mode-Aware Ready Packet

Every packet includes selected mode, exact source head/status/diff, signed
upstream identity, feature/settings snapshot, helper identities, guarded-runner
phase/role/log/app-root evidence, and distinct non-running paths.

For `rapid-alpha`, hand off only with:

- the unchanged local `origin/main`/branch-base pin and current layered source
  head/status;
- the hash-verified pinned upstream package without a freshness query;
- the exact enabled-feature/settings snapshot;
- focused inspection/compile/build evidence required by the change, with broad
  tests explicitly deferred;
- reused or rebuilt helper inventory tied to the current source; and
- green guarded-runner pre/post evidence, enough retained runway for the next
  candidate transition, and running-Desktop health.

For `strict-final`, additionally require:

- fetched `origin/main` commit and inspected delta;
- rebased custom branch head/status/relationship;
- signed upstream version, architecture, path and SHA-256;
- exact enabled-feature/settings snapshot;
- full inspection counts plus every expected disabled descriptor;
- enabled native-helper inventory and hashes;
- green guarded-runner pre/post storage/runtime evidence; and
- focused plus full applicable tests and full enabled-feature inspection; and
- the distinct non-running candidate/final/report paths selected next.

The rapid packet expires when any pin member, enabled selection, helper input,
build path, filesystem reserve, or running-app health changes. The strict
packet also expires when remote or signed metadata changes. Direct handoff to
`build-package` is allowed only while candidate/package inputs remain
byte-current. This lane never authorizes installation, app shutdown, runtime
handover, cleanup, commit, or push.
