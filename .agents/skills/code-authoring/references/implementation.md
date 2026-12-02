# Implementation

Fix the smallest owning mechanism that produces the requested behavior. Every
changed line must trace to the request, verified defect, accepted plan, or
required proof.

## Rules

- Prefer direct readable code, early returns, explicit state, narrow
  interfaces, and existing helpers over speculative flexibility.
- Reuse canonical constants for values that coordinate packages or languages,
  such as modes, status strings, socket names, marker names, feature IDs, and
  exit codes. Duplicated coordination literals can become correctness defects.
- Name values by role, source, destination, lifecycle, and units. If swapping
  two arguments could corrupt state or operator truth, strengthen the names or
  type boundary.
- Use structured parsers and typed contracts for JSON, TOML, YAML, URLs,
  archives, paths, process messages, and protocol payloads. Do not repair shape
  drift independently in several consumers.
- Keep required values required. Validate or narrow once at the owning
  boundary, then preserve the invariant.
- Catch errors only where code can recover, translate, add context, clean up,
  or protect a boundary. Do not turn failed effects into apparent success.
- Decide empty input and no-op behavior before locks, processes, durable state,
  package changes, or external effects begin.
- For conditional behavior, cover disabled, enabled, absent, invalid, old/new,
  failure, cancellation, and cleanup states that are reachable.
- Preserve public behavior during refactors. Add characterization evidence
  first when existing proof is weak and current policy permits it.
- Add comments only for non-obvious invariants, ownership, generated sources,
  security constraints, or temporary compatibility rules with an exit.

## Generated And Structured Files

Edit the owning source, run the sanctioned generator or transformer, and
inspect generated diffs. Never hand-edit build outputs, packages, unpacked
applications, generated ASAR content, lockfiles, or files marked as generated
when the repo defines an owner. Preserve structured ordering, quoting, and
minimal diff shape. Treat broad formatter churn as an edit defect unless
reformatting is the request.

Update producers, consumers, tests, fixtures, docs, and generated artifacts in
the same coherent slice when a shared contract moves.
