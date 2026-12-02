# Bounded Context And Progress

This guidance is portable across projects and project-free chats. Discover the
tools available in the current chat; do not assume a repository helper exists.

- For multi-step work, use the current-chat `desktop_task_list_read` and
  `desktop_task_list_update` tools when available. Create or refresh the row
  before work starts. Record verified starts, ownership changes, blockers,
  failures, and completion as they happen, before a routine wait or progress
  report. Use Active only for verified work currently being executed. Keep
  a queued or unconfirmed start pending. Move paused or blocked work out of
  Active and mark completed work only after verifying its outcome. Reconcile
  the rows before waiting, handing off, or finishing. Record the current
  owner and work location. After a revision conflict, reread and apply only
  the change still needed. If a write is uncertain, check the row before
  retrying. If the update is unavailable, say the list is stale and keep
  the status in chat until it can be reconciled. A task status or commit
  field is a report, not independent proof of completion or integration.
- Prefer `desktop_memory_search` and `desktop_memory_read` for saved memory
  when available. Granted ACP agents can use `memory_search` and `memory_read`.
  Follow bounded continuation and treat memory as evidence, not authority.
- Check file byte and line counts before reading. Display at most 1 KiB per
  file window and allocate at least 4,096 output tokens at each tool layer.
  Inspect truncation metadata before forwarding results; suppress and narrow a
  truncated result. Read mandatory instructions in successive windows.
- For web searches and other structured tool responses, select the needed
  fields inside the wrapper and measure the UTF-8 output before displaying it.
  Suppress and narrow output over 1 KiB or any truncated result; do not print
  a serialized raw response.
- Filter nested tool output and diagnostics before display. Redact session IDs
  and private paths, including synthetic IDs in test failures; never print raw
  child records or private stack traces.
- Redact identifier values by their field and context, not just familiar
  prefixes: synthetic test labels can be arbitrary strings. Suppress output
  when the identifiers cannot be reliably separated from the evidence.
- Treat preview fixture source as test evidence, regardless of file extension.
  Do not display raw test or preview fixture source; extract only necessary
  allowlisted fields. Identifiers may also occur as unquoted keys.
- For large test scratch, verify free space and use disk-backed storage. Prefer
  narrow fixtures or read-only mounts to recursive copies of system trees.
  Keep reusable caches and verify disposable targets are unused before cleanup.
