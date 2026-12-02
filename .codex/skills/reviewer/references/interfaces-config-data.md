# Interfaces, Configuration, And Telemetry

## Interface Contracts

- **Contract ID:** `interface-contracts`
- **Type:** lens
- **Use:** CLI, IPC, native-helper, file-format, download, updater, callback, or
  other producer/consumer interface changes.
- **Inputs:** producers, consumers, schemas, versioning, defaults, error
  envelopes, ordering, cancellation, and compatibility.
- **Owner:** current reviewing agent.
- **Does not own:** inferring consumer acceptance from producer compilation.
- **Effect:** trace contract changes across every reachable boundary.
- **Exit:** old/new consumers, errors, optional fields, and version skew are
  explicitly compatible or corrected.
- **Re-entry:** language, state, security, or packaging review.
- **Output:** interface findings and compatibility gaps.
- **Tripwire:** one updated side of an interface is not an end-to-end change.

## Configuration Contracts

- **Contract ID:** `configuration-contracts`
- **Type:** lens
- **Use:** environment variables, config files, defaults, flags, settings,
  capabilities, feature modes, or secrets change.
- **Inputs:** definition, parsing, validation, default, persistence, precedence,
  environment targeting, disabled behavior, fallback, help, and tests.
- **Owner:** current reviewing agent.
- **Does not own:** rollout machinery outside the local target.
- **Effect:** verify configuration semantics from declaration to consumer.
- **Exit:** accepted values, defaults, persistence, invalid input, and user-facing
  descriptions agree.
- **Re-entry:** interface, security, documentation, or state review.
- **Output:** configuration findings.
- **Tripwire:** an inert or disabled mode must remain inert on every error and
  fallback path.

## Telemetry Contracts

- **Contract ID:** `telemetry-contracts`
- **Type:** lens
- **Use:** local diagnostics, usage counters, event emission, correlation IDs,
  or telemetry changes.
- **Inputs:** event identity, firing point, deduplication, consent, properties,
  private data, failure behavior, and downstream consumer.
- **Owner:** current reviewing agent.
- **Does not own:** importing product analytics taxonomies or claiming backend
  receipt without evidence.
- **Effect:** verify emitted data is truthful, bounded, and privacy-preserving.
- **Exit:** event timing, multiplicity, fields, and consumer contract are
  source-supported; delivery stays `Pending Verification` when unobserved.
- **Re-entry:** security, diagnostics, or interface review.
- **Output:** telemetry findings and external-proof gaps.
- **Tripwire:** logging or enqueueing an event does not prove downstream receipt.
