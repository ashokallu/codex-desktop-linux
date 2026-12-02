# Environment And Tooling Diagnosis

## Environment Tooling

- **Lane ID:** `environment-tooling`
- **Type:** owning diagnostic lane
- **Use:** a repository command, toolchain, bootstrap, hook, trust, network, auth,
or local setup step fails before product behavior is established.
- **Skip:** a focused check reached the changed behavior and failed its product
assertion, or source proves a product defect.
- **Owner:** parent for classification; the affected environment/source
specialist owns an admitted repair.
- **Does not own:** product fixes, credential decisions, unsupported bypasses, or
calling an unavailable check a pass.
- **Allowed effects:** read-only diagnosis by default; repair only after routing
to the owner and within existing local authority.
- **Inputs:** exact command, working directory, tool/version source, observed
failure, expected prerequisite, previous attempts, current instructions,
manifests/lockfiles/workflows, and hypothesis-falsifying evidence.
- **Exit:** failure is classified, a repository-sanctioned recovery is proven and
completed, or the smallest missing artifact is `Pending Verification`.
- **Output:** classification, evidence, repair owner, changed-variable retry, and
residual state.
- **Re-enter:** repair changes source/environment, failure moves into product
behavior, or the next attempt is ambiguous.

Classify as invocation/config mismatch; missing/stale/unsupported toolchain;
bootstrap/trust/hook/generated-state problem; test/fixture/runner problem;
product defect; external service/auth/network limitation; or `Pending
Verification`.

Check repository instructions, manifests, lockfiles, workflows, and sanctioned
setup paths before improvising. Never answer a credential, login, trust,
password, or approval prompt for the user. Do not disable hooks, signature
verification, integrity checks, repository wrappers, or supported setup merely
to obtain a pass. Avoid broad environment dumps and secret-bearing diagnostics.
