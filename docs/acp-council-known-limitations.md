# ACP council known limitations

These source-level findings remain open for the next build. They describe
specific overlapping-panel and draft-cache cases, not completed live tests.

## Reset across panels

The council draft cache is shared by panels, but its writes do not have a
cross-panel revision check. If two renderers hold the same task and one resets
its council, a later write from the other renderer can restore its older draft.
The reset marker also shares the bounded 16-entry draft cache: after enough
other drafts replace it and the task state is evicted, reopening the task can
adopt an armed new-chat council. If automatic plan approval is enabled for the
task, an unintended restored council could be used on a later Send.

Until this is fixed, use one open panel per task when resetting a council and
verify the visible selection before the next Send. For unattended operation,
uncheck automatic approval before resetting and re-enable it only after
verifying the task's council. A failed reset storage write is reported and the
visible selection is retained.

## Overlapping home and task sends

If a home Send finishes after a returned task independently changes its
**Next turn only** role settings, the home completion can consume that
task-local override even though the home Send used a different draft. Review
the target task's role settings after such an overlap and select the override
again if necessary.

An older successful home receipt may temporarily display an old turn after a
newer turn has become active. The host refuses to report a stale-turn revoke
as a successful revocation of the current turn. Refresh the council's current
access and revoke again if the panel reports that the turn changed.

## Mobile-origin activation

Task-scoped council selections are retained by the host and can be read only
for their exact task. A saved record is never a turn grant and reports that
fresh configuration, roster, admission, access and approval checks are still
required. The current native ACP ingress does not expose a trusted
mobile-versus-desktop marker, and it rejects non-local app-server connections.
Until a first-party origin attestation is available, a mobile-origin turn
cannot activate the record and must not infer task or origin identity from
prompt text.
