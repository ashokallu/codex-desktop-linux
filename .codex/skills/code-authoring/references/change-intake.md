# Change Intake

Bind the requested outcome in repository terms before editing:

- exact target, accepted behavior, non-goals, and current source authority;
- local read/write, validation, Git, remote, installed-system, and external
  side-effect ceilings;
- central failure and the next consumer of the produced artifact or state;
- likely files plus authoritative owners, callers, tests, configs, docs, and
  generated outputs;
- proof that can fail for the changed behavior, and exact unavailable proof;
  and
- risk triggers: process lifecycle, concurrency, persisted state, IPC, shell,
  paths/symlinks, downloads/signatures/archives, permissions, secrets, config,
  UI/accessibility, performance, dependencies, workflows, packaging, release,
  or instruction-policy drift.

For non-trivial work, keep a short routing ledger:

```text
Code authoring intake:
- target and outcome: <surface and behavior>
- accepted constraints: <plan, authority, non-goals>
- side-effect ceiling: <allowed and forbidden effects>
- central failure: <failure that invalidates a happy-path fix>
- next consumer: <consumer and acceptance rules>
- references selected: <reference plus concrete surface>
- proof: <focused check or Pending Verification>
```

Exit with a bounded change surface. Return to `work-orchestration` before
editing if discovery materially changes the target, accepted behavior,
architecture boundary, side-effect ceiling, dependency set, or protected
invariant. Route build-mode, package, installation, restart, and live-runtime
decisions to `codex-desktop-custom-build`; do not infer them from an
implementation request.
