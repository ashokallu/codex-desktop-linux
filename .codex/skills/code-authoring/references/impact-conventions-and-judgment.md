# Impact, Conventions, And Engineering Judgment

Use this reference for every non-trivial change and for unfamiliar, shared,
cross-language, issue-derived, or external-fact-dependent code.

## Source And Impact Map

1. Verify the current definition, pinned version, config, or generated owner
   before relying on memory, issue text, logs, copied prompts, or old artifacts.
2. Map the definition, three to ten representative uses when available,
   upstream inputs, downstream consumers, nearby tests, generated outputs,
   docs, and operator entrypoints. Widen only when the risk requires it.
   For source pin declarations, include tooling that parses source text, and
   run its pin-extraction or staging tests when the declaration shape changes.
3. Reconcile intended behavior, implemented capability, effective
   configuration, and observed behavior before declaring code missing.
   Disabled, misconfigured, or transformed behavior is not automatically an
   implementation gap.
4. Stop when the map can make the next edit honest. Record unsearched surfaces,
   deployed drift, unavailable versions, or runtime evidence as `Pending
   Verification`.

## Existing Convention

Search the closest authoritative owner and same-class sibling first. Extract
only relevant placement, naming, ownership, error, logging, test, config,
generated, and validation patterns. One authoritative owner is enough after a
bounded search finds no competing pattern. If current precedent is unsafe or
does not fit the accepted requirement, state the evidence-backed divergence
and avoid leaving two accidental owners.

## Judgment Pressure

- Prefer the minimum reversible change that satisfies the requirement.
- Run the deletion test before adding a helper, wrapper, interface, mode, or
  file: if deleting it removes only indirection, it does not earn ownership.
- Extract duplication only when it repeats an invariant, coordination value,
  trust check, or behavior likely to drift. Local repetition may be clearer.
- Do not introduce a public seam solely for a test fake or hypothetical future
  implementation. Name the current variation that requires it.
- Prefer strengthening an invariant over adding impossible-state defenses. If
  the state is reachable, fix the owning path.
- Treat plausible APIs, flags, paths, commands, config keys, and dependency
  behavior as unverified until checked in current source or official pinned
  documentation.
- Security and performance claims require reachable-path or measured evidence.
- Choose the design that is easier to delete when two options are otherwise
  close.

Before handoff, record the source map, convention selected or divergence,
surfaces sampled, and remaining `Pending Verification`.
