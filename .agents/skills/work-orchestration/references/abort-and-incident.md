# Abort And Incident

## Abort And Unwind

- **Lane ID:** `abort-and-unwind`
- **Type:** decision gate
- **Use:** a user stops, cancels, undoes, or asks to contain active work.
- **Skip:** no stop signal exists and no active effect needs containment.
- **Owner:** the parent orchestration owner until each active obligation has a
terminal state.
- **Does not own:** product repair, broad cleanup, history rewrite, or external
remediation after containment.
- **Allowed effects:** read-only inventory; cancellation already authorized by
the request; reversible isolation; restoration explicitly covered by current
authority.
- **Inputs:** exact requested stop state; active process, task, file, Git, remote,
and temporary-resource identities; partial-effect risk; cancellation and
restoration paths.
- **Exit:** `stopped`, `cancelled`, `restored`, `partially contained`, or `Pending
Verification`, each with exact evidence and remaining obligations.
- **Output:** an unwind record naming what stopped, what did not, preserved state,
and the next owner if repair remains.
- **Re-enter:** a cancellation is ambiguous, a new effect is discovered, or the
user changes from stop to repair, cleanup, or resume.

Inventory before changing state. Stop new effects first, then cancel or isolate
only exact owned targets. Never interpret stop as permission to delete evidence,
discard unrelated work, or broaden rollback. A destructive or externally
visible rollback crosses its own authority boundary.

## Incident Command

- **Lane ID:** `incident-command`
- **Type:** owning lane for immediate containment
- **Use:** current evidence indicates an ongoing harmful effect and delay would
increase impact.
- **Skip:** the incident is historical, speculative, or already contained.
- **Owner:** one named incident coordinator.
- **Does not own:** durable root-cause repair, release validation, public updates,
or destructive recovery.
- **Allowed effects:** the smallest reversible containment already authorized;
otherwise read-only diagnosis and an explicit authority hold.
- **Inputs:** symptom, first-known time, affected surface, evidence clock, current
blast radius, reversible containment, rollback, observers, and stop rule.
- **Exit:** harm is contained or the lane is blocked on named authority or
capability, with continuing monitoring assigned.
- **Output:** timestamped incident state, containment proof, residual exposure,
and a classified transition to diagnosis, repair, or recovery.
- **Re-enter:** impact resumes, containment proof expires, the target changes, or
a proposed action exceeds the accepted effect ceiling.

Keep observation, hypothesis, containment, and repair separate. Prefer an
action that reduces exposure without destroying evidence. Do not call a likely
cause proven, or containment safe, without exact supporting evidence.
