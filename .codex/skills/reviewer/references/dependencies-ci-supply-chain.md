# Dependencies, CI, And Supply Chain

## Dependency Supply Chain Review

- **Contract ID:** `dependency-supply-chain-review`
- **Type:** lens
- **Use:** Cargo, npm, Nix, native package, action, lockfile, downloaded tool, or
  generated dependency changes.
- **Inputs:** manifests, lockfiles, release notes, provenance, integrity checks,
  transitive consumers, platform constraints, and packaged surfaces.
- **Owner:** current reviewing agent.
- **Does not own:** network access or vulnerability claims not supported by
  supplied evidence.
- **Effect:** trace changed dependency semantics and artifact trust.
- **Exit:** manifest/lock agreement, compatibility, provenance, defaults, and
  embedded copies are accounted for.
- **Re-entry:** security-trust or packaging-release when trust or delivery
  boundaries change.
- **Output:** dependency findings and external-proof gaps.
- **Tripwire:** a version bump is behavioral until changed defaults and direct
  consumers are checked.

Check lifecycle/native scripts, action pinning, checksums and signing, platform
architectures, Nix hashes, minimal builders, generated artifacts, licenses when
relevant, and removed dependencies that remain embedded in packages.

## CI Workflow Review

- **Contract ID:** `ci-workflow-review`
- **Type:** lens
- **Use:** GitHub Actions, build automation, matrices, caches, artifacts, or
  validation orchestration changes.
- **Inputs:** events, permissions, checkout ref, untrusted inputs, secrets,
  matrix, filters, caches, timeouts, artifacts, and external effects.
- **Owner:** current reviewing agent.
- **Does not own:** dispatching workflows or treating remote status as local
  proof.
- **Effect:** trace execution and trust boundaries for every reachable event.
- **Exit:** intended events run against the intended bytes with least necessary
  authority and truthful failure behavior.
- **Re-entry:** security-trust, validation-evidence, or packaging-release.
- **Output:** workflow findings and CI `Pending Verification`.
- **Tripwire:** fork input, cache write authority, secret reachability, and
  checkout source must be evaluated together.

Check path filters, required job reachability, matrix exclusions, fail-fast,
timeouts, cancellation, failure suppression, cache poisoning, artifact
provenance/retention, generated output, and triggered external effects.
