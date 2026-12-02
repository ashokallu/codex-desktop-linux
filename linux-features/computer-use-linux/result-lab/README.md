# FR-7 Phase A result-readback lab (LAB ONLY)

This directory is an isolated, provider-free model of one FR-7 Phase A
behavior: reading one exact canonical final assistant text item in bounded,
UTF-8-safe byte pages. It is a lab, not a production API, not an admission
proof, and not evidence that the native task plane is implemented.

The lab imports no production task-plane code, reads no real task history,
scrapes no UI, calls no provider, and writes no task state. Its only content
owner is the synthetic fixture in `fixture-canonical-owner.mjs`.

## Files

- `result-readback-lab.mjs` — stateless reader, opaque result references and
  continuation cursors, UTF-8 page selection, integrity checks, and the
  lab-only gap-free reconstruction helper.
- `fixture-canonical-owner.mjs` — synthetic canonical owner fixture with exact
  identity, caller grants, lifecycle states, content revision, corruption
  injection, and restart rehydration.
- `result-readback-lab.test.mjs` — focused Node tests for the lab contract.

## Lab contract

The reader accepts:

```js
read({
  callerId,
  resultRef,
  cursor,
  maxBytes,
})
```

`callerId` models an authenticated caller identity that a host would supply,
not a value read from the reference. The fixture does not authenticate it.
The reference and the synthetic owner grant must both match it.

A successful read returns one of:

- `available` — a bounded page is present and the response is not the whole
  result.
- `complete` — either the response contains the entire result, or it is a
  terminal marker reached through the authenticated continuation chain.

Explicit failure states are `pending`, `unavailable`, `expired`,
`unauthorized`, `unsupported_shape`, `cursor_mismatch`, and
`integrity_failure`. A partial page never returns `complete`.

Every successful page carries:

- `bytes` — the exact UTF-8 text for the page.
- `byteRange.start`, `byteRange.endExclusive`, and `byteRange.totalBytes`.
- `nextCursor` — an opaque continuation on every `available` page, including
  the last data page; it is `null` on `complete`.
- `sha256` — the SHA-256 of the whole canonical UTF-8 byte sequence.
- `identity` — the exact host, task, turn, final item, and content revision.

The `resultRef` and cursor are HMAC-authenticated with an injected test-only
key. They are bound to the caller, exact identity, content revision, and
whole-result SHA-256. A cursor also carries its original page bound so replay
is idempotent even when the caller omits `maxBytes`. Supplying a different
`maxBytes` with a cursor is a `cursor_mismatch`.

The reader rechecks the caller's exact grant through the owner on every read.
It does not cache content. Restart is modeled by rehydrating a new fixture
owner from the same fixture state and constructing a fresh reader; the
retained reference and cursor continue to work.

## Completeness semantics

This lab is deliberately conservative. A paginated final data page is
`available`, not `complete`, because its `bytes` field contains only a suffix.
Its continuation returns a replayable, zero-width `complete` marker with no
`bytes` field. That marker is not proof that a caller retained every page. The
caller must reconstruct the data-page set with exact, gap-free ranges. The lab-only
`reconstructLabPages(pages)` helper returns `complete` only when:

- every page starts exactly where the previous page ended;
- every page contributes at least one byte;
- every page reports the same total and whole-result SHA-256;
- the page bytes re-encode to the exact reported byte length;
- each available page has a continuation; a single whole-result page has none;
- no page claims `complete` unless it is the single whole-result page; and
- the concatenated bytes hash to the expected SHA-256.

A production port may choose a different cursor-chain completion signal, but
it must preserve the same rule: a partial response must not claim whole-result
completeness.

## Synthetic canonical-owner mapping

At repository `HEAD c8002029`, the inspected native completion seam
`linux-features/computer-use-linux/native-completion-result-readback.js`
retains a same-turn `agentMessage` from raw completion notifications and can
surface it through the `read_thread` projection. That is a transient
completion/readback path, not a general canonical-final result reader. The
accepted FR-7 contract identifies the canonical persisted final as the sole
content owner; the exact owner, authorization, retention, and restart path in
the signed upstream runtime were not inspected here and remain
`Pending Verification`.

The ACP child-task store and journal under `scripts/acp/` and
`linux-features/acp-task-ui/` are separate ACP child-task persistence. They are
not the native Codex task plane and are not used here.

The synthetic fixture owner therefore models only the boundary the lab needs:
exact identity, authorization, canonical bytes, content revision, lifecycle
state, integrity, and restart rehydration. The real native owner, its
authorization check, retention/expiry behavior, and restart path remain
`Pending Verification` until the production source is mapped. FR-6 owns the
first production port of the shared native task plane; FR-7 Phase A production
work follows that stabilization.

## Remaining production work

A production port still needs to:

- map the actual canonical persisted-final owner and its public access path;
- bind the public result reference to the authenticated caller and exact
  host/task/turn/item/content revision;
- implement retention/expiry and restart rehydration without a second content
  store;
- add the public `read_thread_result` schema and preserve existing
  `read_thread` / `wait_threads` behavior;
- define the production cursor encoding and completion signal;
- prove authorization, missing/pending/expired/unsupported, integrity, large
  Unicode results, replay, and restart against the real native boundary; and
- serialize the shared task-plane changes behind FR-6.

## Focused test

The test uses a per-process random 32-byte test-only key. It does not persist
or print the key. Run it under the repository's guarded command with a private
disk-backed `TMPDIR` and an exclusive log outside the repository:

```bash
node .codex/skills/codex-desktop-custom-build/scripts/run-guarded-command.js \
  --phase js-skill-validation \
  --repo "$PWD" \
  --role "tmpdir=$TMPDIR" \
  --role "eval_workspace=$EVAL_WORKSPACE" \
  --log-file "$GUARD_LOG" \
  -- node --test linux-features/computer-use-linux/result-lab/result-readback-lab.test.mjs
```
