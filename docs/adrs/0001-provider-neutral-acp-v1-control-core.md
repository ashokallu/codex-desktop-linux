# ADR-0001 — Provider-neutral ACP control

Rosterloom keeps ACP session coordination separate from each agent adapter.
The host owns session lifecycle and workspace/access binding. An adapter
translates the operations its runtime supports and reports unavailable
capabilities. A compatible transport does not establish that every provider
supports the same tools, models or recovery operations.

This boundary lets users select agents and follow their replies in one panel
while keeping execution and sign-in with the installed vendor runtimes.
See [ACP access modes](../acp-access-and-sandbox.md) and
[the ACP feature guide](../../linux-features/acp-task-ui/README.md).
