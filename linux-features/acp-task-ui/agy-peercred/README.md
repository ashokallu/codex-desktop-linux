# Native AGY Unix peer gate

`verify.c` is a Linux-only, source-only verifier used by the native AGY CONNECT
listener. `host-identity.c` is a source-only host-PID receipt issuer for the
actual inner server. None is wired into packaging or the AGY controller yet. They must be built
as a trusted, feature-local executable before integration; never compile a
replacement from the connecting peer's input. The production build omits
`AGY_PEERCRED_TEST`:

```sh
cc -std=c11 -O2 -Wall -Wextra -Werror verify.c -o agy-peercred-verify
```

Call it for each accepted `agy-connect.sock` AF_UNIX stream, before DNS or a
Google dial, with **that accepted socket** duplicated as child fd 3. Arguments
are, in order: exact absolute listener path, expected host AGY PID, AGY
`/proc/<pid>/stat` start ticks, AGY network namespace inode (decimal without
`net:[]`), expected host bwrap PID, bwrap start ticks, and the exact pinned
AGY server executable path. These expected
values must come from a trusted, owner-bound launcher, not from an HTTP
header, the connecting peer, or filesystem permission alone. The helper never
reads tunnel data. It exits 0 with one small JSON identity line only after a
match, or exits 1 with a generic denial. The caller must treat spawn failure,
timeout, nonzero exit, malformed output, and missing fd 3 as denial and keep
the accepted socket closed to upstream traffic until it has checked the result.
If the accepted socket can be held while the original connector exits, run
the check again immediately before the first dial. `SO_PEERCRED` identifies
the original connector, not every later holder of a transferred stream fd.

The verifier checks the accepted socket's kernel local path and `SO_PEERCRED`,
opens a pidfd for the credential PID before any procfs identity read, compares
PID/start ticks/net namespace/executable, and follows real parent PIDs with pidfds to the
exact bwrap PID/start ticks and `/usr/bin/bwrap` executable. It rechecks the
pidfds, immutable stat fields, and peer executable before success. A same-UID host connector,
recycled PID, vanished process, wrong namespace, or unrelated ancestry fails.
Socket ownership and mode are separate setup controls, not credential proof.

`SO_PEERCRED` reports host PIDs when the listener is in the host PID namespace.
The currently isolated supervisor records its AGY child PID inside bwrap's
PID namespace; that numeric PID is **not** a verified host PID for this gate.
The owner must establish and retain an exact host-PID-to-sandbox-PID binding
before supplying expectations. Whether the current bwrap launch topology
leaves a persistent `/usr/bin/bwrap` process as the observed ancestor is also
Pending Verification against the live launched sandbox. Do not weaken the
ancestor check if that proof is missing.

`host-identity.c` scans host `/proc` under pidfd-before-procfs reads and emits
`agy-host-pidfd-lineage-v1` only when exactly one process runs the pinned
`agy_acp_server.par` executable, lives in another network namespace, and has
the exact live `/usr/bin/bwrap` PID/start-ticks ancestor. Its issuer result is
rechecked immediately, but it is not a persistent pidfd supervisor or a
network grant. The CONNECT listener must verify the actual connecting peer
again on every accepted socket and before each dial. The production issuer
accepts only the pinned 1.1.1 server path; a dynamic-version or namespace
fallback would need a separate source-bound admission.

The bundled personal OAuth source names `accounts.google.com` for browser
authorization and `oauth2.googleapis.com` for token exchange and refresh.
Those are static 1.1.1 source endpoints, not a live egress-authority trace.
The server uses `google.auth.transport.requests.Request` for refresh and an
installed-app OAuth flow for token exchange; this inspection did not prove an
AF_UNIX HTTP proxy transport. A TCP-to-Unix forwarder changes `SO_PEERCRED`
to the forwarder's PID, so it cannot satisfy this direct AGY peer gate.

`host-identity.test.mjs` tests one exact host PID, stale bwrap ticks, wrong
executables, duplicate candidates, and exit using real child processes.
`verify.test.mjs` compiles the separate `verify-test-driver.c` in an ephemeral
directory so a real Node parent can stand in for the ancestor executable;
the production `verify.c` cannot select another ancestor. It uses actual AF_UNIX
connections, kernel credentials, procfs identities, and pidfds; it does not
fake the credential or namespace result. This does not prove the production
bwrap topology or packaged helper availability. Its fd-3 handoff uses Node's
private `net.Socket._handle.fd`; that is a real descriptor in the tested
runtime but not a stable public Node API. A production Node integration route
that passes the exact accepted descriptor without this private field is
Pending Verification. Do not treat this source-only gate as callable admission
from the existing proxy until that route and its lifecycle are proven.
