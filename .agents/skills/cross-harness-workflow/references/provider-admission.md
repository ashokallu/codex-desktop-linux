# Provider Admission

Before dispatch, bind the exact provider, model or role, execution surface,
installed capability, authentication state, repository visibility, tool
permissions, filesystem and shell reach, context transport, result transport,
cancellation behavior, and pricing or usage boundary.

Classify each requested capability as `READY`, `SPLIT_REQUIRED`, `UNAVAILABLE`,
or `BLOCKED`. Configuration, a visible UI, a binary on `PATH`, initialization,
or a previous successful model is not proof that the current exact call can
run. Recheck after provider, wrapper, model, session, sandbox, worktree, or
authentication changes.

Do not substitute a different provider, model, session, wrapper, or transport
for an explicit request. Do not infer that a base model and contributor model
have the same privacy, tool, cost, or persistence behavior. Unproved dimensions
remain `Pending Verification`.

The repository's foreground controller is provider-neutral but currently has
no real provider adapter. Its fixture does not admit Muse or any other live
provider. A host-level provider surface is separate and must pass this admission
contract before use.

Admission grants only the bounded effects explicitly accepted for the task. It
never grants credentials, ambient histories, broad filesystem access, external
writes, Git writes, builds, installs, restarts, or parent-owned integration.
