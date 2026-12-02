# Live Task List

For multi-step orchestration, or when the owner asks for a task list, use the
available first-party TODO tool to show the outcome-relevant work, its current
state, dependencies, and accountable owner. Keep the list small enough to
maintain; it is a shared view of the task record, not another authorization or
an independent verdict.

Update the list promptly when work starts, completes, fails, is blocked,
replanned, cancelled, or superseded; also reconcile it after user corrections,
compaction, and before handoff or final response. A dispatch receipt is pending
work, not a completed reply; unknown or unobserved state stays pending. Mark an
item complete only after its actual exit proof, and make a blocker or changed
owner visible rather than leaving a stale in-progress item.

When the Desktop task-list tool supports ownership metadata, record the current
owner, use takeover or reassignment when ownership changes, and update the
reported work location and completion origin as evidence arrives. Record the
exact commit hash for a reported commit. These entries are reports, not proof
that a commit contains the task's changes. On older tools, include the owner and
handoff in the task text until the structured fields are available.

If no TODO tool is exposed, say so and maintain an updated user-visible checklist
in the current task record. Never claim a tool-backed TODO exists when it does
not. Avoid secret identifiers and conversation content in either form.
