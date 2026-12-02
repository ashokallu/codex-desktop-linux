# ACP pidfd group-signalling helper

A tiny native helper that gives the ACP transport a kernel handle for its
process-group cleanup.

## What it does

`acp-pidfd-signal <pid> <expected-start-ticks> <signal-number> [process]`:

1. opens a pidfd for `<pid>`;
2. reads the start time of `<pid>` from `/proc/<pid>/stat` and refuses to act
   when it is not the value the caller verified;
3. without `process`, asks the kernel to signal the process group that process
   leads (`pidfd_send_signal` with `PIDFD_SIGNAL_PROCESS_GROUP`, Linux 6.9 and
   later); with `process`, asks the kernel to signal only that one verified
   process, which every kernel with `pidfd_open` accepts.

Because the kernel resolves every target from the pidfd, a recycled process
group id is never a signal target. The numeric group id is never used.

Exit codes are the transport's contract: `0` signalled, `10` the leader is
gone, `11` this host cannot use the requested pidfd route, `12` the leader is
not the verified process.

## Why it exists

The transport escalates a cleanup by signalling the leader's process group.
A numeric group signal resolves the group at signal time, so a group id that
was recycled in between could name an unrelated group. The transport's
interpreter route already uses a pidfd; this helper gives the same kernel
handle to a host that has no Python interpreter.

## Fallback and limits

- Linux 6.9 and later: one group signal is resolved from the verified leader's
  pidfd.
- A kernel with `pidfd_open` but without the process-group flag (for example
  Ubuntu 24.04 GA on 6.8): the transport signals each current group member
  through that member's own verified pidfd in `process` mode. A member whose
  start time no longer matches is skipped, and the SIGKILL pass re-scans a
  bounded number of times to collect descendants that raced the scan.
- No usable pidfd route at all (kernel before `pidfd_open`, or no verifiable
  helper or interpreter): the transport refuses the numeric group signal and
  reports the remaining members as unproven. It never guesses at a group id,
  so an unusually old kernel gives up cleanup completeness rather than risk
  signalling a recycled group.
- A process group never contains a descendant that calls `setsid`; when systemd
  is available, the trusted-host scope path tracks those in an owned cgroup.

## Building and staging

`build-helper.mjs` compiles `pidfd-signal.c` for the target architecture
(`ARCH`, `TARGET_ARCH`, `CC`, `CROSS_COMPILE`) and verifies the result as an
ELF for that machine. A carried prebuilt under `target/release/` is preferred
when the updater rebuild has one, so a rebuild needs no compiler. The build
output is staged as
`.codex-linux/features/acp-task-ui/acp-pidfd-signal` with mode `0555`.

The generated binary is a build artifact: it is written under the ignored
`target/` directory and is never a tracked file.

## What it is not

The helper establishes no provenance, no signed admission and no isolation
from another process running as the same user. It is a small, auditable
syscall wrapper. The transport verifies the file it runs: a declared helper is
checked against its digest, the staged helper against the ownership of the
staged feature tree.
