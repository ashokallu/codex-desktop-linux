<!-- markdownlint-disable MD013 -->

# Thread-History Projection Recovery

```text
Type: companion recovery contract
Use when: bounded current evidence proves that a task's durable rollout exists
          but its Desktop history projection is missing, truncated or stale
Skip when: the source rollout is missing/corrupt, the symptom is ordinary UI
           loading/filtering, task tools are merely unavailable, or no exact
           raw-versus-projected divergence has been proved
Owns: forensic evidence separation, quiescent snapshot requirements, offline
      projection candidate proof, guarded activation, rollback readiness and
      recovery-artifact retention
Does not own: routine task reads/polling, orchestration, child adoption,
              acceptance, app shutdown authority or generic database repair
Allowed side effects: read-only diagnosis by default; exact recovery workspace
                      creation and live activation only under separate current
                      authority for each mutation
Inputs: exact task/segment identity, current rollout files, current projection
        store/schema, current app-server behavior, filesystem capacity and
        explicit activation/rollback authority
Terminal states: source-loss-reroute | projection-candidate-proven |
                 activated-and-verified | rolled-back | blocked
Outputs: secret-safe evidence packet, two verified rollback snapshots, one
         isolated candidate, guarded activation/rollback procedures, exact
         post-launch proof and residual-artifact inventory
Re-enter when: a source file, projection tuple/schema, target-row digest,
               process/open-descriptor state, app-server version or authority
               changes
```

This is a forensic recovery path for user-owned local history. It is not a
fallback for missing task tools and never authorizes agents to poll private
session storage, infer parent-child relationships or repair task coordination.

## Prove The Failure Class

1. Bind the exact source task, durable rollout segment and current projection
   store from live source/runtime evidence. Do not guess by title, recency or a
   nearby database filename.
2. Compare a bounded recent tail, normally the latest ten relevant records, in
   descending order across the durable rollout and projected task data. Keep
   task text private; use secret-safe identities, record types, offsets,
   ordinals, timestamps, counts or local digests in durable logs.
3. Separate three evidence planes:

   - durable rollout: source events that still exist;
   - materialized projection: turns/items and the next rollout cursor; and
   - rendered UI: what the user can currently see.

4. Prove the first divergent record boundary and the projection tuple that
   stopped there. A UI report alone, a large file, or a stale warning is not
   enough.
5. Raw rollout message/event IDs and canonical projected item IDs are different
   identity domains. Resolve the current app-server's canonical projection and
   require that canonical item exactly once; never compare the raw ID directly
   with the projected item ID as the success assertion.

If the durable source is absent or corrupt, stop with `source-loss-reroute`.
Cursor repair cannot reconstruct missing source history.

## Quiescent Preparation

Before copying or changing anything:

- Tell the user exactly which Desktop/CLI processes must close, what will
  happen next and how they will restart or roll back. Never silently terminate
  the running app or rely on a notification that may appear after every Codex
  client is closed.
- Require all official, Community and generated-candidate writers for the
  selected profile to be absent. Require zero open descriptors for every
  selected rollout, projection database and database companion file.
- Reject a missing, non-regular, non-canonical or symlinked live source.
- Run the current database integrity check before copying. Capture stable file
  identity/size/mtime evidence twice across a bounded quiet interval and stop
  on any change.
- Calculate the allocated bytes for two snapshots plus one candidate and
  temporary overhead on every writable filesystem. Require the projected peak
  and the non-configurable 12 GiB post-phase reserve before materializing.
  Unknown capacity or arithmetic blocks the recovery.
- Create the recovery workspace with private permissions. It contains task
  history and must never be uploaded, committed, broadly logged or exposed
  through environment/command-line dumps.

## Two Snapshots And One Candidate

Create two rollback snapshots through separate copy operations from the same
quiescent source. Include every selected rollout file, the projection database
and any present durability companions. Then:

1. Hash each regular file in a deterministic relative-path order.
2. Require both manifests to match and require at least one snapshot to match
   the still-quiescent live source byte-for-byte.
3. Build a third, isolated candidate from a verified snapshot. Never run the
   repair experiment against the live profile.
4. Discover the current projection schema and app-server protocol from the
   running package/source. Do not freeze table layouts or replay an old repair
   script after schema or app-server drift.
5. Find a complete record boundary that skips only the proved duplicate or
   invalid projection input. Never choose an arbitrary byte offset or change an
   ordinal merely to make the projector advance.
6. Prefer the smallest state repair, normally a compare-and-swap update to one
   projection cursor. A whole-database replacement or bulk turn/item rewrite
   requires a separately proved root cause and a new recovery design.

## Offline Proof

Run the current bundled app-server against only the isolated home/candidate.
No sandbox bypass, live profile, network upload or headed substitution is
allowed. Candidate proof requires all of the following:

- the intended task resumes with the exact task identity;
- paginated history terminates without repeated cursors;
- the projection reaches current rollout EOF and the expected next ordinal;
- turns/items increase only as the source tail predicts;
- the latest canonical projected user item exists exactly once;
- no duplicate-ordinal or durable-projection error is emitted;
- database integrity is `ok`; and
- the candidate run does not change its source rollout.

`projection-candidate-proven` authorizes neither live activation nor app
shutdown. Preserve the candidate evidence and ask for the next exact authority
when it was not already granted.

## Guarded Activation

Activation is one fail-closed transaction while every relevant client and
descriptor remains absent:

1. Revalidate the snapshot manifests and prove the earlier rollout is an exact
   prefix of any append-only growth observed since candidate proof.
2. Re-scan the current rollout and recompute EOF/next-ordinal evidence.
3. Re-run database integrity and compare the exact projection tuple plus a
   deterministic digest of every target row with the candidate-proof inputs.
4. Stop on any unaccounted source, schema, target-row or process change. Do not
   regenerate expected values inside the activation step to hide drift.
5. Apply only the proved state transition in one synchronous transaction with
   an old-value predicate. Exactly one row must change; zero or multiple rows
   is terminal failure.
6. Read back the new tuple, re-run integrity, durably flush the database and
   preserve the rollback procedure before relaunch.

A desktop notification is optional convenience, not synchronization or proof.
The user-facing handoff must state the exact next launch/verification step in
the conversation before the app-closing boundary.

## Post-Launch Acceptance And Rollback

After relaunch, require both user-visible and storage evidence:

- the user confirms the previously missing history is visible;
- the projection cursor equals current rollout EOF;
- the next ordinal is consistent with the live stream;
- database integrity remains `ok`; and
- no new duplicate-ordinal or durable-projection error appears after
  activation.

Prepare rollback before activation from the verified snapshot and current
schema. Validate it against an offline copy. Rollback also requires every
client/descriptor closed, exact target identity, a synchronous transaction,
readback, integrity and durable flush. Never replay incident-specific SQL after
schema drift.

## Retention And Cleanup

Keep both snapshots, candidate, scripts and evidence until post-launch proof is
green. After that:

- retain at least one verified rollback snapshot through several successful
  restarts by default;
- if the user confirms a separately held complete backup, cleanup may remove
  the exact local recovery root under fresh explicit authority;
- inventory real path, allocated bytes, symlinks, open descriptors, cwd
  holders and mounts before deletion; never follow symlink targets; and
- report the exact path and bytes removed, filesystem space reclaimed,
  remaining recovery source and irrecoverable boundary.

Cleanup never expands to other task histories, build artifacts, caches,
profiles, installed applications or updater rollback state.
