# Docs And Operator Truth

Use this reference when behavior affects comments, README files, runbooks, CLI
help, flags, modes, defaults, logs, diagnostics, release notes, skills, prompts,
or instructions that humans or agents will follow.

Read nearby prose early to inventory consumers, but edit durable docs only
after the runtime path, config, tests, and operator sequence are understood.

## Probes

- Do command names, paths, flags, defaults, allowed values, mode prerequisites,
  state names, exit codes, package formats, and examples match current source?
- Do logs and summaries distinguish complete, partial, skipped, capped,
  deferred, failed, and unknown outcomes without false success?
- Do comments describe a real non-obvious invariant, ownership boundary,
  generated source, workaround, trust check, cleanup rule, or lifecycle?
- Does the next maintainer know what was checked, what was not, how to recover,
  and which workflow owns build, package, install, restart, rollback, or live
  acceptance?
- Does an instruction artifact preserve requested behavior and decision status,
  or silently replace, reverse, defer, or promote it?

## Rules

- Treat misleading docs, help, logs, and comments as implementation defects
  when they can cause wrong code, validation, packaging, install, or operator
  action.
- Verify commands and paths against repository-owned source. Use placeholders
  for credentials and avoid machine-specific absolute paths in durable docs.
- Update or remove stale prose in the same slice. Prefer links to canonical
  owners over copied commands or code that will drift.
- Do not update a `Last verified` claim unless the named behavior or command was
  actually verified at the current target.
- Keep source, generated help, examples, feature documentation, and operator
  wording aligned. A proposal, accepted decision, implementation, package,
  installed state, and live observation are distinct states.
- Mark unverified runtime, package, installed, environment, or provider claims
  `Pending Verification` with the exact consumer and proof needed.

Instruction routing and mirror policy are owned by `skill-quality-evals`.
Custom Desktop build/runbook acceptance is owned by
`codex-desktop-custom-build`. This reference checks truth but does not import
their workflow mechanics.
