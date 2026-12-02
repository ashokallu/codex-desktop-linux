# Packaging, Release, And Updater

## Packaging Release Review

- **Contract ID:** `packaging-release-review`
- **Type:** lens
- **Use:** package formats, release inputs, updater metadata, artifact promotion,
  installer behavior, or release scripts change.
- **Inputs:** source identity, build inputs, package metadata, architectures,
  formats, signatures/digests, promotion, rollback, and compatibility.
- **Owner:** current reviewing agent.
- **Does not own:** building, publishing, installing, restarting, or claiming
  runtime acceptance.
- **Effect:** verify artifact identity and delivery boundaries remain coherent.
- **Exit:** source, build, package, install, restart, and live states are
  separately evidenced and rollback remains bounded.
- **Re-entry:** dependency, security, or state-transition review.
- **Output:** packaging/release findings and atomic proof gaps.
- **Tripwire:** source inspection or a built artifact does not prove a package,
  install, restart, or live behavior.

Check version and package identity, architecture/format parity, generated and
minimal-builder inputs, transactional promotion, partial replacement, prior
artifact preservation, release-channel selection, and consumer compatibility.

## Updater Lifecycle Review

- **Contract ID:** `updater-lifecycle-review`
- **Type:** lens
- **Use:** discovery, download, verification, extraction, staging, promotion,
  relaunch, rollback, or update-controller behavior changes.
- **Inputs:** update state machine, signed source, artifact identity, temporary
  paths, controller/child lifecycle, failure recovery, and readback.
- **Owner:** current reviewing agent.
- **Does not own:** running an update or mutating an installation.
- **Effect:** trace one update through success, interruption, cancellation,
  stale metadata, and rollback.
- **Exit:** no ambiguous success, orphan process, unsafe extraction, or
  unrecoverable partial promotion remains.
- **Re-entry:** security-trust, process-job, state-transition, or packaging.
- **Output:** updater findings and recovery gaps.
- **Tripwire:** controller exit or downloaded bytes cannot prove verified,
  promoted, installed, or running state.
