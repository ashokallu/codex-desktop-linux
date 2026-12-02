# Preflight And Self-Audit

Use this reference after implementation is stable and before validation or
review handoff.

## Stable Target

1. Recheck HEAD, status, diff, and untracked files. Name the exact base and
   changed-file inventory.
2. Map every changed file and meaningful mechanism to the accepted request or
   plan. Remove or explain unmapped work.
3. Revisit each selected reference against the actual diff, not the original
   proposal. Load any newly triggered reference and repeat affected proof.
4. Inspect callers, consumers, configs, docs, tests, generated owners, error
   paths, cleanup, cancellation, compatibility, and cross-language contracts
   touched by the change.

## Counterexample Pass

For conditional or effectful changes, record:

- one assumption that would make the implementation wrong;
- one valid caller or state absent from the happy path;
- one reachable partial-failure, retry, cancellation, or concurrency order;
- one check that could stay green while the defect exists; and
- the observable acceptance proof.

For changed config or flags, distinguish absent, explicit false/zero, invalid,
positive, repeated, and conflicting modes where meaningful. For cleanup,
processes, sockets, locks, listeners, and detached work, inventory success,
failure, timeout, cancellation, signal, partial acquisition, and re-entry. For
IPC or structured data, cover version skew, malformed/partial payloads, sender
authority, and producer-consumer agreement.

## Preservation And Hygiene

- Confirm source and generated outputs moved together and no build artifact was
  hand-edited.
- Confirm tests or checks can fail for the new behavior, run non-zero relevant
  cases, and comply with the active build policy.
- Confirm no secret, personal data, machine path, private evidence, debug probe,
  transient artifact, unrelated change, or forbidden provenance entered the
  patch.
- Run simplification pressure: remove unnecessary abstraction and duplication
  without weakening invariants, diagnostics, or behavior.
- Reconcile docs/operator truth after the runtime shape is known.
- For instructions, prove every source obligation is retained, explicitly
  rehomed, or excluded with evidence; check canonical ownership, links, route
  reachability, representative positive/negative scenarios, and required
  mirror equality.

Record a compact handoff ledger:

```text
Authoring preflight:
- stable target: <base and changed files>
- request/plan mapping: <files and mechanisms>
- selected references revisited: <references>
- coverage: <reviewed, sampled, uninspected with reason>
- counterexamples: <dispositions or not triggered>
- generated/docs/hygiene: <evidence>
- validation selected: <command or Pending Verification>
- next action allowed: <yes/no and reason>
```

If self-audit changes any byte, behavior, risk, or proof, rerun affected checks
and bind the next review to the new exact target.
