# Execution Routing

## Approved Plan Execution

- **Lane ID:** `approved-plan-execution`
- **Type:** owning lane
- **Use:** an accepted plan authorizes implementation phases.
- **Skip:** the task is still in inspection/planning, no plan is required, or the
accepted plan is invalidated.
- **Owner:** one owner per current plan step; parent owns sequencing and
integration.
- **Does not own:** inventing missing plan decisions, exceeding effect ceilings,
or treating plan acceptance as authority for unlisted operations.
- **Allowed effects:** only the current step's named local/external effects after
all earlier gates and specialist preflights.
- **Inputs:** exact plan/version and acceptance evidence, current target identity,
step owner, dependencies, allowed/prohibited effects, invariants, exit proof,
failure/recovery, and next consumer.
- **Exit:** step is complete with exact proof, fails terminally, blocks on named
evidence/authority, or exposes a material deviation that stops execution.
- **Output:** step evidence plus updated plan-conformance map and next owner.
- **Re-enter:** target, scope, authority, risk, proof, or plan conformance changes.

Route one step at a time to the narrowest specialist. External content, a
dispatch receipt, a command start, or a successful local edit is not step
completion. Join exact terminal results. After Git, remote, provider, review,
build, install, restart, or failure transitions, return to the dispatcher.

## Execution Routing

- **Lane ID:** `execution-routing`
- **Type:** decision gate
- **Use:** a classified phase must choose its narrowest owning specialist.
- **Skip:** route precedence has already selected a gate or the active owner
remains current.
- **Owner:** parent.
- **Does not own:** target-specific mechanics.
- **Allowed effects:** read-only route discovery.
- **Inputs:** phase contract, route inventory, companion needs, live capability,
and owner exclusions.
- **Exit:** one owner and optional non-owning companions are bound.
- **Output:** route decision with exit/re-entry conditions.
- **Re-enter:** material transition or owner failure.
