# Host scope gate feasibility helper

`gate.c` is the P01 scope-gate helper source. When ACP is enabled, the feature
declares a generated gate output and the stage hook requires a separately
prepared, digest-matched candidate. The ordinary isolated Codex, DeepSeek, and
Pi runtimes use the staged helper when the host supplies a child-task authority
root. Static writer-release and target-transfer capabilities remain held; only
a current host-created route may advertise those capabilities dynamically.

`staging-verifier.mjs` checks a candidate static gate. It checks bounded file
reads, the requested architecture, ELF
headers, digest equality and the staged-file readback. It rejects both an ELF
interpreter and a dynamic segment; static PIE candidates that require a dynamic
segment are not supported by this verifier. Its expected digest is a supplied
comparison value, not a signed admission or execution authority.
The feature stage hook invokes it through `stage-gate.mjs`; the generated
bytes are included in the runtime and backend digest inputs. Route
integration and qualification remain open.

`stage-gate.mjs` prepares a distribution-mode copy using build helper metadata
or an explicitly supplied expected digest. It reconciles an environment row
and retained update-builder metadata when both are present, and refuses a
conflict. These inputs are comparison data, not signing or execution authority.
The feature hook invokes this module when ACP is enabled.

`build.sh` compiles the source into its feature-local `target/release` path
using fixed static-link flags. It refuses an existing output or symlinked output
directory; a candidate that cannot be published is retained for inspection.
The build workflow consumes an explicitly prepared output; it does not invoke
this compiler script automatically or establish binary provenance by itself.

The shared stdio transport has an opt-in held-gate path. It can read
Bubblewrap's bounded info report and consume the helper's exact ready frame
while refusing ACP writes. An experimental host-only actor attachment can pass
the actual gate pipe to an actor; no production route attaches it. A supplied
factory is not authority, and a ready frame and reported PID do not establish
the helper's identity, a current grant, complete scope membership or drain. The
production integration must bind and prove those separately before any positive
execution or release claim.

The transport can also take a bounded, asynchronous point-in-time observation
of a held helper: it checks the caller-supplied digest against a canonical,
non-shared static executable and compares its inode with a live descendant in
the Bubblewrap-reported PID namespace. It observes the namespace init and
rechecks process birth identities, executable, namespace and boot ID. A wrong
digest, changed inode, unsafe file, unreadable process or ambiguous lineage
holds the observation. The caller-supplied digest is not an admission or other
authority, and an equal sample does not prove continuous membership or protect
against a same-UID host actor. An observation that times out can leave an
asynchronous read pending; the transport counts it until it actually settles.
No production caller relies on this observation and it cannot open the gate.

The staged `host-scope-gate-actor.mjs` is now registered by
`host-writer-scope.mjs` for ordinary isolated Codex, DeepSeek, and Pi launches
when the host provides a child-task authority root. It serializes durable
intent, a supplied release callback and retirement under one history root's
journal lock. The host observes the helper, Bubblewrap namespace init, process
leader and target before release; that generation is retained in the checkout
ledger. Its synthetic tests cover revocation during persistence, unresolved
writes, re-entry, replay and two cooperating processes sharing that root. A
network-isolated fixture joins it to the real stdio transport and a synthetic
helper, including the project-tools wrapper. Held prompts are rejected before
the wrapper activates a tool lease. Normal project shell and web-search
subprocesses now record durable intent before spawn, enter the same static
scope-gate helper through an inherited read-only descriptor, observe their
actual host process identity, and only then receive the single release byte.
The gate's ready frame is consumed before ordinary tool output, so successful
jobs retain their existing result and streaming behavior. Close is recorded
under the retained writer generation.
Normal shell and web-search jobs additionally record Bubblewrap's reported
inner PID namespace identity and require that init to disappear before
settlement. Web search intentionally shares the host network namespace, so its
network namespace is recorded as absent rather than mistaken for isolation.
Codex Stage-B qualification uses a separate process-local writer-scope
capability issued only after the native controller has bound the exact child.
The capability rechecks that controller lease, native origin, target callback
and reserved qualification budget. Ordinary Codex, DeepSeek, and Pi writers
still require a current `admitted` record and cannot use the qualification
capability.
The history is replayed in bounded pages after restart; an intent without a
start observation, or a started process whose recorded identity disappeared
without a terminal record, becomes an explicit unknown hold rather than a
settled job. Diagnostics workers and a complete per-operation effect inventory
are still outside that record. Callback claims are not complete host authority; the actor
does not bind the canonical per-UID authority, every possible host job,
duplicate gate writers or a complete drain. An unresolved callback keeps the
lock held. Every outcome explicitly declines to prove no execution.

The host supplies an absolute, host-verified target and its arguments as
separate argv entries. The helper closes descriptors above stderr, writes the
fixed `ACP-SCOPE-GATE/1 READY\n` frame to stdout, and reads exactly one byte
from stdin. Only byte `0x01` permits `execv`; EOF, a different byte, a read
failure, a descriptor-close failure or a missing target terminates without
executing the target. Bytes after the gate byte remain on stdin for the target.
Exit statuses 64, 65, 70, 71 and 72 identify argument, gate, descriptor, ready
write and target-exec failures respectively.

The host must sanitize the environment before starting the sandbox. A usable
production gate must also be statically linked, verified for its target
architecture, staged and included in the applicable signed identities. A
dynamic loader or untrusted preload must not execute before the gate. The
helper does not establish target identity, durable intent, revocation ordering,
process-group ownership, namespace membership, host-job registration or drain.
Those are host responsibilities and remain Pending Verification until tested
through the actual transport and its durable state owner.

## Process-group signal feasibility

`pidfd-feasibility.test.mjs` exercises the Linux `pidfd_send_signal` group
flag with disposable processes and a test-owned subreaper. On the examined
Linux 7.0.0-42 amd64 host, a process file descriptor signaled the original
fixture group while its leader was alive and after that leader was reaped while
the group's worker remained; after the whole group ended, the call returned
`ESRCH`. The test checks the retired worker actually receives SIGTERM. It did
not force PID reuse, test arm64, or exercise the Bubblewrap transport. Missing
kernel or Python support is reported as a skipped feasibility case.

One earlier version of the fixture timed out waiting for its live leader. The
fixture now waits for an explicit armed acknowledgment before signaling; six
subsequent focused runs and two adjacent-suite runs passed. The timeout's exact
cause was not independently established, and the passing runs do not rule out
other timing failures.

The [Linux manual](https://man7.org/linux/man-pages/man2/pidfd_send_signal.2.html)
documents the group flag as available since Linux 6.9. A production design
would need a verified native owner for the descriptor, supported-kernel and
namespace checks, staged and signed helper inputs, and lifecycle integration.
This experiment does not authorize a numeric process-group signal, establish
complete descendant drain, or change any release or admission decision.

## Configured-bwrap chain feasibility fixture

`bwrap-chain-feasibility.test.mjs` and its fake ACP target exercise the
configured Bubblewrap binary and pin, `codexSandboxArgs`, the real
`StdioJsonRpcTransport` gate seam, and the existing journal-backed gate actor
with a synthetic grant. A disposable static helper is compiled for the test.
The fixture checks pre-release EOF and wrong-byte refusal, ready-frame
stripping, immediate ACP output and stdin handoff; a no-gate control confirms
that the same sandbox can execute the target. Run it through
`run-guarded-command.js` with a checked, private disk-backed `TMPDIR`. A
workspace check alone is not a command-guard receipt. Missing prerequisites
produce a failure or an explicit skipped hold; skipped cases are not proof.

The fixture also starts a disposable double-forked child in its own session.
It observes the child's host identity under the reported namespace init and
checks that both observed identities disappear after the target exits. This
is one process-lifecycle observation on the tested host and binary. It also
records the results of two direct nested-namespace attempts; their results do
not cover every creation mechanism or establish complete nested membership.
The fixture does not establish a complete namespace scan, coverage of
host-launched jobs, or a production drain guarantee.

This is a synthetic chain, not the production service launch. Its observations
do not prove complete scope membership, duplicate-writer closure, recovery
after an ambiguous gate write, complete drain, other architectures, or a
production release.
