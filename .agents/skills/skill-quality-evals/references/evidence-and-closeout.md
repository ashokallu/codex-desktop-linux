# Evidence And Closeout

## Evaluation Closeout

- **Contract ID:** `evaluation-closeout`
- **Type:** gate
- **Use:** The selected evaluation layers reached terminal states and evidence
  must be admitted to authoring, review, Git readiness, or a user decision.
- **Inputs:** Exact candidate identity, selected layer plan, result artifacts,
  invalidations, failures, residual resources, and next-consumer acceptance.
- **Owner:** `skill-quality-evals`
- **Does not own:** Review verdict, publication, build/runtime acceptance, or
  claims for unrun layers.
- **Effect:** `close-evaluation-evidence`
- **Exit:** `evaluation-closeout-record`
- **Re-entry:** Re-enter `evaluation-closeout` after any candidate byte, selected
  result, invalidation, residual artifact, or consumer requirement changes.
- **Output:** One atomic evidence record and exact next owner.
- **Tripwire:** One passed layer must never imply adjacent structural,
  semantic, provider, grader, mirror, or runtime states.

Use this shape:

```text
Evaluation closeout:
- candidate path, source identity, and governed digest:
- selected layers and why each could change the decision:
- deterministic structure and policy:
- trigger selection:
- functional decisions:
- runtime mirrors and intentional divergence:
- provider execution and terminal state:
- requested/configured/observed model and session:
- invocation attestation:
- grader integrity and result:
- focused scope, broader scope, usage, and duration:
- invalidated or superseded evidence:
- residual artifacts and cleanup owner:
- Pending Verification and verdict impact:
- next consumer, acceptance rule, and exact owner:
```

Name each layer `passed`, `failed`, `invalid`, `not selected`, `withheld`, or
`Pending Verification` only from its exact evidence. A changed candidate digest
invalidates trigger, functional, mirror, and model evidence derived from the old
bytes unless the artifact proves it did not consume the changed surface.

The next consumer must be able to read the evidence and reproduce its identity.
Review receives the stable target and honest proof boundary. Git readiness may
consume deterministic and review evidence but cannot infer provider or runtime
acceptance. Preserve run-owned artifacts until the consumer accepts them;
cleanup needs its own exact ownership and scope.
