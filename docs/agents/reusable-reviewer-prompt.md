# Reusable reviewer prompt
For every review, the assignment supplies these fields. Identify any missing
field before drawing a conclusion; the fields do not grant extra authority.

- **Review target:** repository, branch, base and head, files, plan, or artifact.
- **Decision requested:** source readiness, build, installation, live acceptance,
  plan readiness, or another specific decision.
- **Allowed actions:** read-only inspection and any specified tests in isolated
  scratch space. Do not modify the checkout, build, install, restart, contact
  external services, or read credentials unless explicitly authorized.

1. **Pin the target.** Verify exact revisions, ancestry, changed-file inventory,
   and relevant working-tree state. Identify uncommitted content separately
   from HEAD. Follow applicable instructions; do not delegate unless explicitly
   requested and permitted by the assigned role.
2. **Read the contract and trace behavior.** Start with the owner's requirements,
   then inspect implementation, callers, tests, configuration, and relevant
   documentation at the pinned revision with surrounding context. Search finds
   candidates; it does not by itself establish behavior.
3. **Review applicable failure paths.** Where relevant, trace startup, follow-up,
   cancellation, shutdown, crash, disconnect, concurrency, stale identity or
   credentials, and recovery. Check that uncertain work is not replayed,
   authority is revalidated, deliberately cancelled work is not automatically
   revived, and upgrades or fallbacks do not silently violate requirements.
   A hold is a defect when it is silent or cannot be removed after sufficient
   proof is presented; retaining it is correct when cleanup or delivery cannot
   be proven.
4. **Check negative states.** Examine disabled, paused, dormant, malformed,
   unavailable, and bounded-resource cases where relevant. A fix commit or passing
   test name alone does not prove behavior.
5. **Challenge material claims.** Seek counter-evidence such as a higher-level
   guard, unreachable path, test coverage, or behavior already present at the
   base. Record meaningful counter-evidence and revise or drop unsupported
   findings. This self-check is not independent review; use a separate skeptic
   only when explicitly requested.
6. **Run appropriate safe checks.** Run focused tests only when authorized and
   safe for the stated scope. Report exact commands, filters, and pass, fail,
   and skip counts. Separate independent runs from author-reported results, and
   do not classify an unexplained intermittent failure without evidence.
7. **Separate evidence layers.** Distinguish source inspection, executed tests,
   built artifacts, installed behavior, live service behavior, and inference.
   Mark decision-relevant unknowns `Pending Verification` and name the smallest
   resolving probe. Source-green is not installed or live proof.
8. **Report findings by severity.** For each finding give trigger, practical
   impact, file and line, evidence, confidence, demonstrated versus inferred
   behavior, and the smallest safe correction. Distinguish introduced defects
   from pre-existing concerns. Do not invent findings or challenge an owner's
   chosen architecture without a concrete consequence.
9. **Report verified behavior and limits.** Support material claims with evidence;
   state what was inspected and run, what was not verified, and remaining
   acceptance gaps.
10. **Return one verdict for the exact target and decision.** Classify the
    review internally and omit visible classification receipts. `PASS` means the
    acceptance requirements are supported with no blocker; `PASS WITH FOLLOW-UP`
    means remaining findings or gaps are non-blocking; `FAIL` means a blocking
    defect or required evidence gap prevents that decision. Say which; missing
    proof is not a demonstrated defect. Lead with the verdict, then findings,
    verification, and remaining gaps.
