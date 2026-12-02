# ACP session recovery

Use the Rosterloom agent panel to reopen or resume an eligible session. The
panel uses the persisted adapter, workspace and access binding. A new terminal
session can use another working directory or profile and does not inherit
the desktop's confined session environment.

## Recover a session

1. Read the last delivery state in session activity. A completed turn waits
   for a new request.
2. Preserve the assigned workspace and any pending changes. An unexpected
   disconnect leaves delivery uncertain until the host can reconcile it.
3. Follow the panel's recovery action when available. Recovery depends on
   adapter support, the existing binding and confirmed cleanup. Keep a
   deliberately cancelled session closed.
4. Check the reply or terminal state before sending the same request again.

The provider's own terminal resume command applies to sessions and state that
the vendor CLI can access. In a confined desktop session that state may live
in a separate session home. Preserve it while investigating. Use the
[ACP troubleshooting guide](agents/acp-troubleshooting.md) for local checks.

## Checkout custody

Record the source checkout and its owner as the **custody identity** for a
cross-seat responsibility transfer. A clone has a separate custody identity.
Use the cross-seat write ladder for transfers between seats. Follow the
[workhorse recovery contract](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/workhorse-recovery.md)
for same-checkout writer recovery.

Reused mount authority is observed at the final send boundary before spawning
the child. The shared guard has source coverage.
Package and installed behavior require independent verification and remain
Pending Verification.
