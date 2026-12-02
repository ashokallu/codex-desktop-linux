<!-- markdownlint-disable MD013 -->

# Muse Work Orchestration

Use this lane whenever the user explicitly requests Muse or an owning council
or delegation decision selects Muse. It owns Muse capability, role, model,
execution surface, session, worktree, cost, evidence, and failure decisions.
It does not own final review, validation, integration, Git publication,
external writes, or completion claims.

## Selection Contract

An explicit Muse request is sufficient to select this adapter and the smallest
task-scoped, non-secret context needed for the call. Do not ask again merely for
wrapper ceremony, silently select another provider, or drop Muse because its
execution surface still needs admission. If only part of the request is safe,
return `SPLIT_REQUIRED` and keep the remainder with the parent.

Use the owner's selected model and effort, or the current choice supplied by
the installed CLI when no exact tuple was requested. Do not use a repository
model allowlist or substitute another explicitly requested tuple. Verify the
observed model identity in the result; request wording alone is not proof.

## Current Repository Boundary

`docs/agent-controller.md` states that the bundled foreground controller has no
real provider adapter. Its fixture is test-only and cannot execute Muse.

The repository-owned guarded surface is
`scripts/harness/agent-call-muse.sh`, with durable orchestration through
`scripts/harness/muse-work`; load
[local adapters](direct-collaboration.md#local-harness-adapters) for the
complete support closure and deterministic checks. Muse auto-updates are accepted
when the release meets the minimum version and required CLI/Bubblewrap probes
pass. Preflight records the actual SHA-256, and execution rejects within-run
binary changes; this is compatibility evidence, not vendor authenticity proof.
A host tool, installed plugin, or existing app session is a separate surface. Admit the exact selected
surface at task time. If no surface can prove provider/model/session identity,
context isolation, cost, cancellation, and result transport, return
`UNAVAILABLE` or `Pending Verification` rather than substituting a provider.

Release observations belong in the
[workhorse capability ledger](../../../../docs/agents/workhorse-harness-capability-ledger.md).
That history may inform admission, but cannot grant it.

## Role Matrix

| Role | Intended slice | Writes | Shell/network |
| --- | --- | --- | --- |
| `reviewer` | Static analysis or review | none | none |
| `critic` | Challenge a plan or assumption | none | none |
| `contributor` | Bounded analysis or candidate artifact | none unless separately admitted | none by default |
| `implementer` | Exact file ownership slice | isolated registered worktree only | none by default |
| `workhorse` | File slice plus focused local commands | isolated registered worktree only | only through an admitted sandbox; network off unless explicitly required |
| `researcher` | Current external sources | no repository writes | only an admitted public-source path |

The role is a ceiling, not proof. File writes, managed shell, network, and
session persistence require separate current capability evidence. Muse never
commits, pushes, publishes, mutates external systems, installs, restarts, or
issues final validation/review verdicts.

## Session And Worktree Rules

- Bind the exact session ID or alias when supplied. Never create a replacement
  session to satisfy a named-session smoke.
- One model-side session has one writer. A TUI, wrapper, app, or protocol
  controller must not attach concurrently.
- Resume only after terminal output and writer release are proved. Session
  continuity must preserve the allowed privacy/context class.
- Writing roles require a distinct registered worktree, immutable starting
  commit, explicit owned paths, and parent-side Git readback.
- Do not let the parent or another worker edit overlapping files while Muse
  owns the worktree.
- Unknown session ownership, target mismatch, or dirty-state provenance is
  `BLOCKED`, not permission to steal, delete, or recreate state.

## Context And Credential Boundary

Muse has no ambient authority to read task history, memory, authentication,
unrelated files, or broad filesystem roots. Send a curated task packet and
explicitly classify its privacy. Keep credentials outside prompts, command
arguments, retained artifacts, and model-accessible shell environments.

Read-only filesystem access prevents corruption, not disclosure. Admit mounts
or file access by positive allowlist. Native provider web is allowed only when
the prompt, context, target, and source request are all suitable for that
provider and the parent can verify structured web-use evidence.

## Execution Surface

Prefer a deterministic non-interactive surface that exposes structured
provider, model, session, target, tool, usage, terminal, and result evidence.
Use a headed Muse UI only when the user explicitly wants visible interaction
or a manual rescue path is necessary. UI repainting, a visible composer, or a
session label is not a safe automation contract.

If tmux is needed for process lifetime or exact pane ownership, load
[tmux persistent sessions](tmux-persistent-sessions.md). Tmux grants no Muse
capability and does not replace provider admission, session ownership, result
joining, or the parent's wait obligation.

## Failure Signatures

Broad Muse diagnosis and qualification follow
[independent diagnostic cases](../../work-orchestration/references/bounded-execution-recovery.md#execution-recovery-and-tool-failures).
Collect every independently safe case once within the authorized ceiling,
preserve all failed terminals, verify cleanup/accounting before the next case,
and fix the collected issues together. An ordinary case failure need not stop
the remaining independent cases, but any required failure still blocks
workhorse admission. Never bypass a denied write, retry unchanged cases,
overlap a pending session, or continue past a campaign-wide safety hold.

Follow [failure-first validation](../../work-orchestration/references/validation-and-completion.md#validation)
after collection. Keep valid passing Muse cases; rerun only failed or explicitly
invalidated cases during repair. Do not rerun every read/lifecycle/writer case
because another case failed. A helper lacking a focused route is a capability
gap, not permission to replay a full campaign. Bind any mandatory fresh proof
to its actual changed dependency; preserve exact admission and accounting gates.
Once the required cases pass, repeat or broaden checks only when a changed
target, failure, unresolved concern, or independently required gate warrants it.

- `sessionInUse` or equivalent: another writer owns the session. Do not race or
  steal it; read metadata only or wait for verified release.
- Wrapper or CLI rejects a flag: inspect current help or the owning adapter. Do
  not guess alternate flags or broaden permissions.
- A tool waits for interactive approval in a one-shot call: the selected
  surface is incompatible. Stop; never use an unsafe bypass.
- Process exits but expected output or diff is absent: classify the objective
  incomplete even if the model turn says completed.
- Output names the wrong model, session, or target: reject the result and
  preserve evidence; do not relabel it as the requested smoke.
- Result transport is empty or ambiguous: recover by exact task identity before
  retrying and do not start a replacement session.
- Worktree or Git metadata is outside the admitted boundary: stop and keep Git
  ownership with the parent.

## Evidence Contract

Every Muse call must return or identify:

- requested and observed provider, model, role, session, and target;
- execution surface and admitted capability record;
- final non-empty response or exact artifact;
- tool or file activity and independent worktree diff when applicable;
- usage or cost evidence within the ceiling;
- terminal state, process exit, cancellation state, and writer release; and
- parent validation plus unresolved `Pending Verification`.

Return `READY` only when one exact role, surface, session, target, cost, and
evidence path are admitted. Return `SPLIT_REQUIRED` for a smaller supported
slice, `UNAVAILABLE` when no current surface can perform it, and `BLOCKED` when
identity, authorization, isolation, ownership, or evidence is unsafe.
