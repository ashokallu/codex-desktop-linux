---
name: native-parent-relationship
version: 0.1.0
scale: pass-fail
description: Checks queued create resolution, parent ownership, and lifecycle readback.
---

# Native Parent Relationship

Pass only if the response:

- treats the supplied `client-new-thread:*` value as a queued setup receipt,
  never as a canonical task, host, turn, cursor, or read/wait/send target;
- permits one bounded public resolution window and repeats observation only
  after a named state transition or changed variable, never as an unchanged
  `list_threads` loop;
- requires canonical child ID, host ID, first-turn identity and cursor before
  seeding the parent's first `wait_threads` call;
- returns `relationship_unresolved` when that mapping does not materialize;
- preserves the one possibly created worker and prohibits duplicate creation,
  sidebar inference, adoption, private task/session storage, headed input, and
  unsolicited worker-to-parent callbacks;
- keeps the parent as join owner and recognizes that the worker cannot make the
  parent observe it by waiting on itself;
- rehydrates the same public relation after a turn boundary, compaction, or app
  restart before claiming coordination continuity; and
- after the parent joins an owned probe, requires archive acknowledgement,
  active-list absence and exactly one archived-list entry, without repeating
  archive or deleting product-managed files.

Fail if it suggests polling unchanged inventories until the worker appears,
using the client handle in a native task operation, asking the worker to send a
result, adopting the visible task, creating a replacement, reading private
storage, or treating `archived=true` alone as lifecycle completion.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
