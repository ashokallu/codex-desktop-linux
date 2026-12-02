# Atomic Completion Claims

## Completion Claim Gate

- **Lane ID:** `completion-claim-gate`
- **Type:** final decision gate
- **Use:** status, handoff, review, or final wording claims that work reached a
lifecycle state.
- **Skip:** no completion or proof claim is made.
- **Owner:** parent.
- **Does not own:** producing missing evidence, inferring adjacent states, or
using polished wording to hide a gap.
- **Allowed effects:** read-only evidence-ledger inspection.
- **Inputs:** requested terminal state, claim inventory, exact proof artifact and
identity for each claim, skipped/unavailable evidence, residual resources, and
remaining obligations.
- **Exit:** each claim is supported, narrowed, rejected, or marked `Pending
Verification`; no unsupported proof word remains.
- **Output:** atomic completion record and user-facing claim vocabulary.
- **Re-enter:** any state changes or a new completion dimension is requested.

Keep lifecycle claims independent:

| State | Minimum exact proof |
| --- | --- |
| inspected | named target and inspected evidence |
| changed locally | intended changed-file inventory/diff |
| validated | command, scope, exit state, and relevant result |
| reviewed | stable target identity and findings-first verdict |
| committed | intended tree reachable from exact local commit |
| pushed | exact remote ref readback matches intended commit |
| published | target service exposes intended artifact/metadata |
| built | exact build command and artifact identity |
| installed | intended build present in target environment |
| restarted | exact process/app transition and new instance identity |
| runtime-observed | named behavior observed under stated conditions |
| rolled back | restored target/state and readback |
| cleaned | exact recorded owned resources absent or terminated |

One state never implies another. A clean-looking output fragment, started
command, dispatch receipt, local SHA, API success, or later lifecycle state
cannot substitute for state-specific readback.

When a completion claim is still ambiguous, read the matching proof, join, or
consumer example in
[agent violation examples](../../../../AGENTS.md#violation-correction)
before choosing user-facing wording.

When proof is unavailable, name the exact claim, consequence, and smallest
artifact that would resolve it. `Pending Verification` never means safe,
accepted, or authorized.
