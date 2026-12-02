# Security And Trust

## Security Trust Review

- **Contract ID:** `security-trust-review`
- **Type:** lens
- **Use:** untrusted input, filesystem paths, downloads, archives, IPC, commands,
  credentials, permissions, or private content are reachable.
- **Inputs:** trust boundaries, validators, normalization, authorization,
  execution, storage, logs, outputs, and cleanup.
- **Owner:** current reviewing agent.
- **Does not own:** live credential use or security claims beyond inspected
  evidence.
- **Effect:** trace attacker-controlled data through each sensitive sink.
- **Exit:** admission, containment, authorization, secrecy, and failure behavior
  are evidenced or produce findings.
- **Re-entry:** a new source, sink, or privilege boundary appears.
- **Output:** security findings and proof gaps.
- **Tripwire:** a checksum without a trusted source, or path normalization
  without containment, is incomplete.

Check signed-source and digest provenance, archive traversal, symlinks, canonical
paths, command argument boundaries, environment inheritance, IPC caller and
payload validation, secret redaction, error disclosure, and cleanup of sensitive
artifacts. One happy path cannot establish universal safety.

## Authorization Boundaries

- **Contract ID:** `authorization-boundaries`
- **Type:** lens
- **Use:** a caller, process, account, permission, or capability gates behavior.
- **Inputs:** identity propagation, caller admission, permission checks, defaults,
  and failure paths.
- **Owner:** current reviewing agent.
- **Does not own:** importing tenant or product authorization policy.
- **Effect:** prove the operation is available only to its intended authority.
- **Exit:** identity and permission checks cover every reachable path.
- **Re-entry:** interface-contracts when authority crosses a boundary.
- **Output:** authorization findings or disposition.
- **Tripwire:** UI visibility or possession of an identifier is not authority.

## Model Trust Review

- **Contract ID:** `model-trust-review`
- **Type:** lens
- **Use:** prompts, providers, model output, tool calls, or AI-generated artifacts
  affect target behavior.
- **Inputs:** prompt construction, untrusted context, output schema, validation,
  tool authority, cost boundary, fallback, and logs.
- **Owner:** current reviewing agent.
- **Does not own:** provider execution or model identity assumptions.
- **Effect:** trace model output as untrusted input through consumers.
- **Exit:** output is bounded, validated, authorized, and failure-visible.
- **Re-entry:** security-trust or interface-contracts when a new sink appears.
- **Output:** model integration findings and `Pending Verification` where needed.
- **Tripwire:** plausible model output is not validated behavior.
