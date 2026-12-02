# Dependencies, CI, Packaging, And Release Inputs

Use this reference for Cargo/npm/Nix dependency changes, lockfiles, actions,
workflows, bootstrap paths, native dependencies, packaging inputs, build
scripts, or release automation.

## Dependencies

Inspect the owning manifest, lockfile, pinned toolchain, build consumers, and
repo-owned install/check commands. Review official release notes for material
updates. Check changed defaults, error behavior, native or lifecycle scripts,
transitive additions, platform support, telemetry, security advisories, and
manifest-lockfile consistency.

Use the existing package manager and sanctioned pin/hash update route. Never
hand-edit generated lock or fixed-output metadata, downgrade around a security
fix, batch unrelated major upgrades, or add a dependency when a small local
implementation is clearer. Record rollback files and unavailable advisory or
platform evidence as `Pending Verification`.

## CI And Automation

Preserve required failure signals. Inspect event triggers, path filters,
untrusted inputs, least-privilege permissions, action pinning, cache keys,
matrices, timeouts, artifacts, runner assumptions, local command parity, and
cost. Do not add blanket retries, `continue-on-error`, `|| true`, skipped
checks, weakened permissions, or suppressed logs merely to make a workflow
green. A removed check needs replacement evidence.

## Packaging And Release Inputs

Trace source artifact, generated feature source, identity and integrity checks,
architectures, formats, wrapper arguments, runtime dependencies, promotion,
rollback, and installed consumer. Keep formats separate: one manifest, Nix
evaluation, archive, or package metadata check does not prove every package,
installation, desktop session, or runtime.

Derive commands from current manifests, workflows, Make targets, and repository
scripts. Build, package, install, restart, cleanup, and live acceptance remain
owned by `codex-desktop-custom-build`; do not run or claim them from this lane.
Report each affected ecosystem and format plus exact remaining proof.
