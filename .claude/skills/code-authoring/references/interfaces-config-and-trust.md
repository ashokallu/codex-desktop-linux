# Interfaces, Configuration, And Trust

Use this reference for CLI, IPC, sockets, native messaging, controller
adapters, HTTP/download metadata, archives, external providers, config, flags,
environment variables, XDG paths, permissions, secrets, or agent/model output.

## Contract First

Name the producer, consumer, version, request/input shape, output shape, error
and status mapping, authority, side effects, retry/replay behavior, and
compatibility window. Inspect both sides plus fixtures, docs, generated schemas,
and older persisted or packaged forms that remain reachable.

Validate and normalize once at the boundary. Cover missing, extra, null,
malformed, truncated, unsupported-version, empty, duplicate, and replayed
inputs. Preserve old/new compatibility only for an actual caller, package,
stored state, or rolling transition, with an owner and removal condition.

## Configuration And Flags

- Inventory each key or option: type, allowed values, default, owner,
  environments, readers, and whether absence differs from explicit false or
  zero.
- Centralize parsing. Apply defaults once and validate the value the runtime
  actually consumes after conversion, normalization, or serialization.
- Keep local and CI defaults away from production, paid, privileged, or
  destructive targets. Production reach requires explicit target selection.
- Update code, examples, templates, Nix/module options, wrappers, CI, packaging,
  and docs together when the contract spans them.
- For flags and modes, cover off/on, absent/invalid, old/new package, affected
  cache or state, failure, rollback/disable, observability, and removal.
- Custom Desktop build-mode and feature-policy decisions remain owned by
  `codex-desktop-custom-build`; this reference must not override a selected
  `rapid-alpha` or `strict-final` contract.

## Trust Boundaries

- Treat downloaded files, update manifests, archives, browser/renderer input,
  native messages, external pages, tool/model output, and persisted state as
  untrusted until their owning validation succeeds.
- Fail closed on missing or mismatched identity, signature, digest, provenance,
  destination, archive member, protocol version, or permission evidence.
- Reject traversal, absolute or escaping archive paths, unexpected symlinks,
  device files, ambiguous executable identity, and unsafe overwrite targets.
- Pass dynamic values as structured data or argv, never interpolated shell.
  Validate URLs, schemes, redirects, filenames, socket paths, and filesystem
  roots at the authority boundary.
- Keep secrets, tokens, cookies, credentials, private payloads, and personal
  data out of logs, errors, process arguments, screenshots, committed fixtures,
  analytics, and generated artifacts. Reference secret names, never values.
- UI hiding, a trusted local caller, and a default path are not permission
  checks. Enforce authority at the process, IPC, filesystem, service, or data
  boundary that owns the effect.
- New network calls, lifecycle scripts, privileged actions, executable
  downloads, or unusual file/system access require provenance, least privilege,
  bounded effects, and the owning security/review route.

## External Or AI-Produced Data

Treat non-deterministic or provider output as a priced, fallible, untrusted
external dependency. Use a typed schema; bound time, size, retries, and cost;
separate trusted instructions from untrusted content; and decide malformed,
empty, refused, rate-limited, partial, or stale behavior explicitly. Do not
execute or persist generated commands, paths, HTML, or policy without the
owning validation and authority.

Proof should exercise a positive path and the most important rejection path at
the authoritative boundary. Live provider, account, packaged, or installed
behavior remains `Pending Verification` unless actually observed.
