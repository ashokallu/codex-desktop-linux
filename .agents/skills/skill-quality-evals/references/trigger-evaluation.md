# Trigger Routing Evidence

## Trigger Evaluation

- **Contract ID:** `trigger-evaluation`
- **Type:** lane
- **Use:** The candidate changes when a skill should or should not be selected,
  its precedence, name mapping, or handoff owner.
- **Inputs:** Canonical skill metadata and body, direct and semantic triggers,
  non-triggers, near-neighbors, collisions, precedence, and next owner.
- **Owner:** `skill-quality-evals`
- **Does not own:** Functional behavior after selection or provider execution.
- **Effect:** `evaluate-trigger-boundary`
- **Exit:** `trigger-evidence`
- **Re-entry:** Re-enter `trigger-evaluation` after trigger metadata, names,
  precedence, cases, or candidate identity changes.
- **Output:** Case-level selected owner, effect ceiling, exit proof, and false
  positive/negative disposition.
- **Tripwire:** Matching a keyword is not proof that the correct owner receives
  the next phase.

Define four sets for every meaningful routing boundary:

- direct requests that name the skill or its owned capability;
- semantic paraphrases that require the same owner without copied vocabulary;
- non-triggers that resemble the domain but belong elsewhere; and
- confusion cases where two skills appear plausible and precedence decides.

Each case records prompt or structured input, expected selected owner, allowed
effect, required exit proof, stop reason, and re-entry. Include requests that
name a tool but ask for a different outcome, change a mirror without changing
behavior, or lack authority for a later effect. Authority can stop execution
after selection; it does not necessarily make the selection itself negative.

Use held-out wording for semantic cases. Diagnose failed positives as missing
or overly narrow discovery language; diagnose failed negatives as overlap or
precedence defects. Fix the owning boundary instead of lowering an acceptance
threshold or teaching the fixture the answer.

### Routing Coverage

Routing coverage is a deterministic property of the metadata, not of case
results. For every work type the repository admits, assert that some skill's
discovery language names it. A work type with no matching discovery language has
no owner and will silently bypass every contract that depends on routing: the
contract text can be present, correct, and never load.

Check coverage before running cases. Enumerate the admitted work types, search
every skill description for each, and fail on any orphan. Repair an orphan by
naming the work type in the owning skill's description, not by widening an
unrelated trigger. A contract that exists but cannot be reached is the same
defect as a contract that does not exist.

Report deterministic routing and model-based selection separately. Passing
declared cases does not prove unseen language, the completeness of the skill
body, or the behavior of the selected workflow.
