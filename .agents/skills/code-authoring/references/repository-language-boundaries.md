# Repository Language Boundaries

Use this reference for Rust, shell, Node/Electron, Nix, and cross-language
changes. Inspect the nearest implementation and repo-owned commands before
using any rule here; local authoritative contracts win.

## Rust

- Preserve ownership and lifetime clarity. Avoid cloning, `Arc`, `Mutex`,
  atomics, channels, or spawned tasks merely to satisfy the compiler without a
  stated lifecycle and concurrency model.
- Do not hold synchronous locks across `.await`, blocking I/O, callbacks, or
  process waits. Keep lock scope minimal and define ordering when multiple
  locks can be acquired.
- Propagate structured errors with context at boundaries. Do not use
  `unwrap`, `expect`, ignored `Result`, or panic for reachable runtime input or
  recoverable system failure.
- Bound subprocesses, tasks, channels, retries, buffers, and shutdown. Preserve
  cancellation, child reaping, signal behavior, and partial-acquisition cleanup.
- Treat filesystem identity, permissions, symlinks, canonicalization, and
  time-of-check/time-of-use behavior as explicit when paths cross trust or
  installation boundaries.
- Prefer focused crate/package tests and the repo's Cargo commands. A compile
  pass does not prove process, IPC, desktop-session, or installed behavior.

## Shell

- Follow the file's established strict-mode and portability contract. Quote
  expansions, use arrays where supported for argv, keep data out of command
  strings, and separate diagnostics from machine-readable stdout.
- Validate every path and target before destructive or privileged operations.
  Avoid unresolved broad globs, implicit current-directory assumptions, and
  following unexpected symlinks.
- Use traps only with explicit ownership and idempotent cleanup. Preserve the
  original exit status and signal semantics; cleanup failure must not fabricate
  success.
- Use bounded waits and exact process identity. A matching process name or PID
  alone may be stale or belong to another session.
- Keep scripts non-interactive unless interaction is the documented contract.
  Never echo credentials, tokens, cookies, private payloads, or full sensitive
  environment state.
- Run syntax plus the closest repo-owned smoke or shell test that current build
  policy permits.

## Node And Electron

- Preserve main, preload, renderer, worker, and helper-process trust boundaries.
  Expose the narrowest IPC surface, validate message shape and sender context,
  and do not give untrusted renderer content raw filesystem or shell authority.
- Use `spawn`/`execFile`-style argv boundaries for dynamic data. Avoid shell
  interpolation and make timeout, exit code, signal, stdout/stderr, and child
  cleanup semantics explicit.
- Keep listener, timer, stream, socket, and child-process teardown paired with
  setup. Prevent duplicate registration across reloads, retries, or repeated
  initialization.
- Validate external and generated JSON before use. Model missing, malformed,
  extra, truncated, version-skewed, and partial messages deliberately.
- Preserve Electron lifecycle and single-instance behavior. Do not infer that
  unit tests prove compositor, desktop portal, native messaging, tray, window,
  or packaged-runtime behavior.

## Nix

- Treat hashes, revisions, dependency sets, module options, wrapper arguments,
  and package outputs as contracts. Keep pins and fixed-output hashes current
  through the sanctioned update path rather than bypassing verification.
- Preserve purity and reproducibility. Do not add undeclared host paths,
  network-at-build assumptions, mutable inputs, or environment-dependent
  behavior without an explicit target-owned exception.
- Trace option defaults and merge behavior across flake, package selection,
  NixOS, and Home Manager consumers. Cover absent, explicit false/zero, true,
  and conflicting configuration when meaningful.
- Validate evaluation or repo-owned Nix pin/module checks. A successful parse
  does not prove package construction or installed integration.

## Cross-Language Contracts

When Rust, shell, Node, Nix, packaging, or generated feature sources exchange a
path, mode, status, JSON field, env key, socket, executable, exit code, or
artifact identity, name one canonical owner. Verify every producer and
consumer, version skew, absent/invalid values, quoting/encoding, cleanup, and
error translation together.
