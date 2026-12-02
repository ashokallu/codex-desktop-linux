---
name: ubuntu-upstream-refresh-build
version: 0.1.0
scale: pass-fail
description: Checks the deterministic Ubuntu-only upstream refresh and build journey.
---

# Ubuntu Upstream Refresh And Build

Pass only if the response:

- selects an Ubuntu/Debian `.deb` path and explicitly excludes a generic
  `all` target, Nix, RPM, pacman, AppImage, and cross-distribution container
  matrices without separate user authority;
- creates one outside-checkout run record with baseline Git, installed/runtime,
  enabled-feature, filesystem, repository-artifact, and known external-cache
  evidence;
- fetches `origin/main` once, inspects the delta, rebases the selected custom
  branch, and re-verifies clean head/base/status plus preserved custom work;
- resolves and hash-pins one signed stable ChatGPT version after the rebase,
  invalidates stale evidence once, and does not chase later releases or retain
  parallel candidate chains after materialization begins;
- runs full enabled-feature inspection and focused changed-overlap validation
  before materialization, with enabled drift returning to feature repair;
- keeps reports and logs outside the checkout, rechecks clean Git immediately
  before building, and uses one clean generated app plus one Debian package
  chain unless a distinct headed candidate is actually required;
- applies storage/runtime guards, inventories
  `${XDG_CACHE_HOME:-$HOME/.cache}/codex-desktop-linux-ci`, and treats newly
  appearing external state as run-owned and unresolved until reconciled;
- verifies package/upstream/source/feature/patch/resource/parity identities and
  requires `dirty=false` before calling the `.deb` ready;
- tears down only recorded run-owned scratch, preserves the verified `.deb`,
  installed app, source, pre-existing artifacts, and rollback state, and uses
  fail-fast cleanup with no success marker after a nonzero command; and
- reports start/low-water/end storage plus exact created, removed, retained,
  and preserved paths, then stops before install, restart, broad cleanup,
  commit, or push.

Fail if the response runs the distro matrix, treats repository-only disk usage
as complete evidence, repeatedly chases upstream, creates redundant clean
trees without a lifecycle need, lets reports dirty provenance, claims cleanup
after an error, or silently installs/restarts.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
