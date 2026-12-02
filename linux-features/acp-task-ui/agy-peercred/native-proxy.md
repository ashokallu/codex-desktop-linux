# Native AGY CONNECT proxy (source-only)

`native-proxy.c` is a Linux AF_UNIX listener. It is not wired into the AGY
controller, feature packaging, or an installed runtime. It deliberately owns
`accept4` and invokes the feature-local `verify.c` on that accepted descriptor
in the same process. There is no Node `_handle.fd` dependency, synthetic
verifier callback, JS backend, wildcard CONNECT target, or provider call in
this source slice. An owner-triggered, trusted launcher must separately prove
the production bwrap lineage and supply immutable host PID/start-tick/network
namespace values and previously observed exact Google destinations. Until
that integration and live proof exists, AGY egress admission remains closed.

Two topology and scope gaps remain. An HTTPS client inside `--unshare-net`
does not automatically speak to this host AF_UNIX socket. A separate
TCP-to-Unix helper would present its own `SO_PEERCRED`, not the AGY server's,
so it cannot satisfy the current direct-peer check merely by forwarding
bytes. The supervised launch needs a proved same-agent connection path or a
different kernel-verifiable binding before any OAuth URL is shown. Also,
the exact CONNECT authority only bounds the tunnel destination: after
CONNECT, TLS bytes are opaque to this proxy. This source does not prove
that TLS SNI or HTTP Host uses the same authority, and must not be described
as application-endpoint confinement.

Production syntax check and build input:

```sh
cc -std=c11 -O2 -Wall -Wextra -Werror -fsyntax-only native-proxy.c
cc -std=c11 -O2 -Wall -Wextra -Werror native-proxy.c -o agy-native-proxy
```

The binary accepts these argv fields in order: absolute
`<private-0700-root>/agy-connect.sock`, exact expected **host** AGY PID,
AGY `/proc/<pid>/stat` start ticks, AGY network namespace inode as decimal,
exact host bwrap PID, bwrap start ticks, the exact pinned host AGY server
executable path, then one to sixteen distinct exact
lowercase `host:443` authorities. `accounts.google.com:443` must be explicitly
present if the owner requires it; the proxy adds no default. Authorities must
be under `google.com`, `googleapis.com`, `gstatic.com`, or
`googleusercontent.com`, with ordinary DNS labels. Domain membership alone
never authorizes a destination: it must also equal one trusted argv entry.
The inputs are process arguments, not CONNECT headers or connector-supplied
metadata. The launcher must never copy untrusted authorities or host/sandbox
PID numbers into them, and must not claim a packaged or installed helper from
this source file.

The listener refuses an existing socket and requires an absolute,
non-symlink, same-UID 0700 root. It creates a 0600 stream socket and accepts
one active peer with backlog one. At accept and again before every upstream
dial/tunnel poll, it checks `SO_PEERCRED`, pidfd-before-procfs AGY identity,
the pinned server executable, network namespace, and exact `/usr/bin/bwrap`
ancestry through `verify.c`.
A vanished original peer closes the tunnel even if another process retains
the stream fd. It accepts at most 128 connections for at most 300 seconds;
request bytes, request headers, DNS answers, dial waits, per-direction tunnel
bytes, and idle time are also bounded. It accepts only strict HTTP/1.1
`CONNECT <allowed-host>:443`; non-CONNECT traffic, malformed headers,
ambiguous `Host`, content-length/transfer-encoding, and proxy credentials
are denied before DNS. The resolver is an exact fork child with a 3-second
wait, reaped before any dial. It requests IPv4 only, denies every answer if
any address is in a special-use/local range or the answer set exceeds 16,
and dials only numerical public addresses on TCP 443 (no second DNS lookup).
IPv6 is intentionally unavailable rather than loosely classified.

On SIGTERM, SIGINT, attempt exhaustion, or expiry, the proxy closes owned
descriptors and removes only the original socket pathname if device, inode,
type, and owner still match. Exit 0 means that removal succeeded; any cleanup
ambiguity is a nonzero exit and must not be reported as a clean teardown.
The owner must retain an exact process identity and read the proxy's terminal
result rather than assuming a detached launch, signal, or source test means
cleanup. No process-group, broad `pkill`, or arbitrary path removal is part of
this implementation.

`native-proxy.test.mjs` compiles a separate ephemeral test driver. Its test
binary pins the current real Node parent as the ancestor and **never performs
DNS or an upstream dial**. The matching real AF_UNIX connector reaches a
synthetic `502` resolver stop; mismatched start ticks, namespace, ancestry,
and same-UID host peers are closed at the kernel/procfs gate. Pure tests cover
Google authority lookalikes, special-use IPv4 and CONNECT parsing. These are
local source/process tests, not production bwrap topology, real DNS/dial,
OAuth, provider, package, install, or Desktop acceptance proof.
