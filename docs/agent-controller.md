# Foreground agent controller

`scripts/controller/run.mjs` is a provider-neutral foreground controller. It
can turn one curated JSON work item into one isolated detached Git worktree and
one immutable local result bundle, or join a batch of two to four disjoint work
items run concurrently in distinct worktrees.

Only the exact bundled `fixture.mjs` and `opencode-acp.mjs` adapter paths are
admitted. The fixture refuses to run unless `CODEX_CONTROLLER_FIXTURE=1` and is
for deterministic tests only. Adapter arguments are explicit controller
inputs; the controller appends them after its owned `--worktree` and
`--prompt-file` arguments and records their digest. For OpenCode it also owns
the `--launch-file`, `--runtime-file`, `--runtime-root`, and
`--supervision-file` arguments. It does not forward the ambient parent
environment to the OpenCode adapter.

## Work item

```json
{
  "id": "bounded-task-id",
  "repository": "/absolute/path/to/this-checkout",
  "baseRef": "immutable-ref-or-commit",
  "prompt": "Curated task text without credentials",
  "allowedPaths": ["relative/path"],
  "requestedCapabilities": ["read", "write", "test"],
  "timeoutMs": 300000
}
```

A batch file is a JSON array containing two to four work item objects. Every ID
must be unique. Every allowed path must be disjoint across the batch: equal
paths and ancestor-descendant pairs are rejected before a run root, result
bundle, or worktree is created. Path comparison uses normalized
repository-relative names.

Only `read`, `write`, and `test` are admissible. Both admitted adapters receive
the controller-owned allowed-path list rather than an ambient environment. The
OpenCode `worktree-contributor` role requires exactly `read` and `write`. The
role rejects every readable-worktree symlink and denies the `glob` and `grep`
search tools; it does not provide normal repository-search compatibility. The
fixture additionally receives its explicit test gate and rejects allowed paths
that resolve through symlinks outside the worktree. `commit`, `push`, `network`,
`provider`, `desktop`, `install`, and `remote-write` are rejected before a
worktree is created. A work item for any repository other than this checkout is
also rejected before run artifacts are created. The controller never uses a
shell to launch an adapter. The repository, run root, and worktree root must be
pairwise disjoint after canonical resolution. Storage roots must already be
canonical symlink-free directories or have an existing canonical symlink-free
owner directory; new roots are created non-recursively and bound by device and
inode before artifacts are admitted.

## Result and ownership

The repository's common Git directory receives one durable ownership lock per
work item ID. Each record binds the controller parent and, after spawn, its
direct adapter child by PID, Linux process start ticks, and executable path.
Distinct IDs may run concurrently, while the same ID is excluded even when
another caller chooses different artifact and worktree roots. Malformed or
unprovable records fail closed. A stale record is reclaimed only when both its
recorded parent and child are proved gone or identity-mismatched. A batch
acquires all of its ID locks in stable order before creating artifacts. The run
root receives a state journal, prompt digest,
base-relative binary patch including untracked content, status inventory, and
`result.json`. Once an artifact directory is admitted, setup, Git, evidence,
runtime-record, adapter-loss, and collection exceptions also produce a bounded
durable `FAILED` result rather than only an in-memory batch entry. Each adapter
stream is retained up to 1 MiB by default; exceeding
either ceiling terminates that worker and records `ADAPTER_OUTPUT_LIMIT` plus
the observed byte counts and overflowed stream names. Adapter-created commits
fail closed while retaining their patch for review. Terminal states are
`SUCCEEDED`, `FAILED`, `CANCELLED`, and `BLOCKED`. A successful worktree remains
for parent review; the controller does not commit, integrate, push, or delete
it. Cleanup is a later exact, authorized Git-worktree action.

The batch API starts every admitted worker concurrently and uses an all-settled
join, preserving request order and one attributable result entry per work item.
One failed, timed-out, or individually cancelled worker does not cancel its
siblings. A process signal to the CLI cancels the whole batch, and the CLI does
not return until every worker has reached a terminal result. The aggregate is
`SUCCEEDED` only when all items succeed, `CANCELLED` when all items are
cancelled, and otherwise `FAILED` with `BATCH_INCOMPLETE`.

The parent validates the patch and result digests, reviews every changed path,
and decides whether to apply or reject the work. An adapter result is evidence,
not authority or completion.

Before an admitted OpenCode adapter can read credentials or start its provider
transport, it verifies a controller-published `adapter-launch.json`. The
bounded, atomically published record binds the work-item ID and the exact
parent and child process identities already durably recorded in the ID lock.
The controller supplies the same parent identity through its minimal child
environment. A missing, malformed, late, or mismatched launch record prevents
provider startup.

The controller creates an exact empty private
`<artifact-dir>/adapter-runtime` directory before OpenCode starts and owns the
adjacent `adapter-runtime.json` identity path. Before any provider request is
admitted, the adapter durably binds the work item, controller and adapter
identities, exact process group, runtime root and `bridge/meta.sock`, worktree
identity, chained Phase B/Phase C admission digests, admitted executable,
provider, model, role, and containment contract. The controller independently
hashes the supplied OpenCode executable before launch.

If normal supervision is missing or the adapter is forcibly lost, the
controller accepts only that exact bounded runtime record. It rechecks the
recorded process group through Linux `/proc`, guards live-leader and
leader-gone membership against PID/PGID reuse, signals only the validated
group, proves the group empty, and removes only the bound socket and runtime
root. The terminal remains `FAILED` even when fallback cleanup succeeds. An
unproved identity or incomplete reap remains explicitly incomplete; it is
never converted to cancellation. The per-ID lock is released after the durable
failure result so later stale-lock recovery is not stranded.

OpenCode terminal reconciliation additionally requires a bounded, regular
`adapter-supervision.json`. Normal success requires mode `run`, complete
`END_TURN` success, wire release, at least one accepted provider connection,
and confirmed process, proxy, socket, and run-root cleanup. Parent cancellation
requires mode `external-cancel`, observed provider activity, a requested
`CANCEL_REQUESTED` stop, complete `CANCELLED_BY_PARENT` with
`admissible=false`, wire release, and the same cleanup proof. A prompt timeout
can be confirmed only as `FAILED` when it retains the exact `REQUEST_TIMEOUT`
`session/prompt` primary failure, incomplete deadline-expired terminal,
connection-fault release, and cleanup proof. It can never become success or
cancellation. The controller allows 135 seconds after termination for the
adapter's declared 30-second default request timeout, 90-second prompt timeout,
30-second release timeout, 6-second process cleanup, and 2-second proxy
cleanup. It validates that the longest active request plus release and cleanup
fits inside that grace window. Missing, malformed, out-of-bound, or
inconsistent supervision is `FAILED` with `ADAPTER_SUPERVISION_INCOMPLETE`.
Supervision is also bound to the exact launch and
runtime-record digests, controller/adapter identities, worktree, admission
chain, admitted binary/provider/model/role, containment attestation, and
per-turn cost observation. The containment proof includes the isolated payload
PID, process group, start ticks, absolute executable, and exact admitted binary
digest. Success requires a valid bounded USD observation; external cancellation
and a confirmed prompt-timeout failure may use `null` only when no usage update
arrived. A missing observation never proves zero cost.

## CLI

Use exactly one input mode:

```bash
node scripts/controller/run.mjs \
  --work-item work-item.json \
  --adapter scripts/controller/adapters/fixture.mjs \
  --run-root /tmp/controller-runs \
  --worktree-root /tmp/controller-worktrees

node scripts/controller/run.mjs \
  --work-items work-items.json \
  --adapter scripts/controller/adapters/opencode-acp.mjs \
  --adapter-arg=--opencode-bin \
  --adapter-arg=/absolute/path/to/system/opencode \
  --adapter-arg=--model \
  --adapter-arg=meta/your-model \
  --adapter-arg=--auth-file \
  --adapter-arg=/absolute/path/to/private-auth.json \
  --run-root /tmp/controller-runs \
  --worktree-root /tmp/controller-worktrees
```

When an admitted adapter has additional non-secret inputs, repeat
`--adapter-arg=<value>` to preserve their exact order. Values are passed directly
to the admitted adapter without a shell. Missing, empty, control-byte,
oversized, or excessive arguments fail closed. Pass paths or non-secret settings
only; command-line arguments are visible in the local process table. The
controller rejects `--worktree`, `--prompt-file`, `--launch-file`,
`--runtime-file`, `--runtime-root`, and `--supervision-file` overrides because
those paths remain controller-owned.

The controller records the current system executable's SHA-256 and rechecks it
before launch. This binds the run to the selected file without pinning a
particular installed OpenCode version.

OpenCode is a paid external provider path. Its post-request USD threshold is
observational and is not a provider-enforced hard pre-request cap. Deterministic
controller tests do not contact a provider. Provider costs depend on the
selected runtime and account.

## Local verification

```bash
node --test scripts/controller/*.test.mjs scripts/controller/adapters/*.test.mjs
```

The test creates a temporary repository with a synthetic fixture commit. It
exercises single-item compatibility, concurrent detached worktrees, duplicate
and same-ID exclusion, equal and ancestor path conflicts before artifacts,
complete ordered joins, sibling failure and cancellation isolation, prohibited
authority, bounded timeout and output, staged/committed/untracked evidence,
environment isolation, symlink escape, and out-of-scope writes, then removes
only its own fixture. It also covers live, stale, and malformed ownership
records, the exact OpenCode launch handshake without provider startup, and
strict OpenCode supervision validation. A forced-loss case uses a real detached
leader-gone process group and Unix socket, proves fallback reaping and runtime
removal, and retains a test-harness kill fallback to prevent leaked descendants.
