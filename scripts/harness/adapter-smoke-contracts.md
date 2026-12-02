<!-- markdownlint-disable MD013 -->

# Harness Adapter Smoke Contracts

This registry defines deterministic and live evidence boundaries for every
repository-owned provider adapter. It is contract coverage, not proof that a
provider, model, session, account, network, or price is currently available.

Each adapter contract includes a positive case, an authority or input
rejection, an interruption or stale-state case, cleanup, and the exact live
proof that remains separate. The checker owns an independent inventory of
required adapters so deleting a wrapper and its row cannot stay green.

```harness-smoke-contracts-json
[
  {
    "id": "claude",
    "entrypoint": "scripts/harness/agent-call-claude.sh",
    "prerequisites": ["installed authenticated Claude Code CLI", "exact profile or model, tool mode, and session binding", "explicit acknowledgement that the post-request threshold is not a hard cap"],
    "sideEffects": ["deterministic help and parse checks are local-only", "a live call may exceed the post-request spend threshold on its final API request and retain wrapper-owned session state"],
    "positive": ["one bounded call returns non-empty output and structured usage without exceeding the selected post-request threshold"],
    "rejection": ["a live call is rejected without post-request budget acknowledgement", "VPN monitoring requires one explicit caller-selected URL", "secret-looking context is rejected without explicit admission"],
    "interruption": ["VPN loss, timeout, or transport loss terminates the owned process and leaves the result incomplete"],
    "proof": ["provider, requested model, observed session, role, requested threshold, observed cost, threshold outcome, terminal output, and tool boundary are recorded"],
    "cleanup": ["release the process and session writer; touch only exact wrapper-owned artifacts"],
    "blocked": ["budget, authentication, session ownership, or terminal output is unknown"],
    "optionalLimitations": ["Enterprise authentication may not expose independent provider-side model identity", "Claude CLI max-budget-usd is a post-request stop threshold, not a hard per-request cap"]
  },
  {
    "id": "codex",
    "entrypoint": "scripts/harness/agent-call-codex.sh",
    "prerequisites": ["installed authenticated Codex CLI", "model support resolved from current local model metadata"],
    "sideEffects": ["read-only sandbox by default", "a live subscription-backed call retains output, events, and optional session state"],
    "positive": ["one bounded read-only call returns a non-empty final message and terminal event"],
    "rejection": ["elevated Sol effort requires explicit user selection", "write mode requires an explicit delegated boundary"],
    "interruption": ["timeout or ambiguous session state blocks a replacement call until the exact writer is reconciled"],
    "proof": ["requested model and effort, observed session, sandbox, events, result, and terminal state are recorded"],
    "cleanup": ["release the exact session writer and retain only explicit wrapper-owned evidence"],
    "blocked": ["model cache, authentication, session, sandbox, or result identity is unknown"],
    "optionalLimitations": ["successful CLI routing does not independently attest provider-side effective model identity"]
  },
  {
    "id": "grok",
    "entrypoint": "scripts/harness/agent-call-grok.sh",
    "prerequisites": ["capability-checked installed Grok CLI with per-run SHA binding", "broker credentials for only Parallel Search and Context7", "Bubblewrap isolation dependencies"],
    "sideEffects": ["reviewer and critic use a read-only sanitized snapshot", "contributor may transfer one bounded patch to one explicit clean registered worktree"],
    "positive": ["a capability-compatible CLI upgrade needs no release repin", "the installed CLI runs in an isolated namespace with exactly the selected MCP servers and returns non-empty output"],
    "rejection": ["prompt text in argv, unsupported model, implicit write, unregistered worktree, and unselected MCP controls are rejected"],
    "interruption": ["timeout terminates the exact provider and broker processes and does not publish partial contributor changes"],
    "proof": ["binary digest and version, requested model, session, sandbox profile, selected MCP set, output, and terminal state are recorded"],
    "cleanup": ["terminate the exact broker and provider, release the worktree lock, and remove only the ephemeral run home"],
    "blocked": ["missing CLI capabilities, within-run binary drift, credential preflight failure, snapshot drift, writer collision, empty output, or ambiguous process release"],
    "optionalLimitations": ["the adapter intentionally has no product-specific language server or service integration"]
  },
  {
    "id": "muse",
    "entrypoint": "scripts/harness/agent-call-muse.sh",
    "prerequisites": ["minimum-version and capability-checked Muse CLI with per-run SHA binding", "role-compatible public or explicitly admitted private context", "guard preflight"],
    "sideEffects": ["reviewer and critic remain read-only", "implementer and workhorse require one explicit isolated registered worktree"],
    "positive": ["one guarded non-interactive turn returns non-empty output, events, and a manifest"],
    "rejection": ["credentials, secrets, unsupported private continuity, unsafe web, and unguarded shell are rejected"],
    "interruption": ["timeout, guard failure, or lost result preserves the run identity and blocks blind retry"],
    "proof": ["requested and observed model, role, session, sandbox, usage, artifacts, terminal state, and writer release are recorded"],
    "cleanup": ["use the exact wrapper-owned run identity and retain evidence until the parent consumes it"],
    "blocked": ["old or malformed version, missing capabilities, within-run binary drift, model or auth uncertainty, failed guard, empty output, worktree collision, or ambiguous cleanup"],
    "optionalLimitations": ["the MSP controller remains a protocol fixture until its credential channel is admitted"]
  },
  {
    "id": "pi",
    "entrypoint": "scripts/harness/agent-call-pi.sh",
    "prerequisites": ["capability-checked installed Pi CLI and companion Node with per-run digest binding", "one policy-listed Luna, Terra, or Sol model", "exact prompt file and read selection"],
    "sideEffects": ["reviewer and critic expose only read, grep, and ls against private read-only snapshots", "contributor may use bounded file and shell tools to return one patch from one explicit registered linked worktree"],
    "positive": ["a capability-compatible CLI upgrade needs no release repin", "the brokered provider call completes inside request, token, byte, process, CPU, and timeout ceilings with non-empty output"],
    "rejection": ["unlisted model, path escape, implicit write, write outside the read selection, and missing worktree admission are rejected"],
    "interruption": ["timeout or broker failure terminates the exact process group, preserves evidence, and blocks unchanged retry"],
    "proof": ["policy revision, Pi and Node digests, requested model, provider, session, snapshot digest, usage, result, and terminal state are recorded"],
    "cleanup": ["release the exact process and session writer; remove only run-owned scratch after evidence is consumed"],
    "blocked": ["missing CLI capabilities, within-run runtime drift, authentication uncertainty, policy ceiling violation, empty result, wrong session, or ambiguous process release"],
    "optionalLimitations": ["post-response max_tokens is an admission threshold rather than a provider billing cap", "provider-side effective model identity may remain Pending Verification"]
  }
]
```

Run deterministic coverage and focused wrapper checks with:

```bash
node scripts/harness/check-adapter-smoke-coverage.js
node --test scripts/harness/test-adapter-smoke-coverage.mjs
node --test scripts/harness/evals/test-pi-luna-session-eval.mjs
scripts/harness/check-agent-call-claude.sh
scripts/harness/check-agent-call-pi.sh
scripts/harness/check-agent-call-grok.sh
scripts/harness/check-agent-call-muse.sh
```

These checks prove local structure, rejection behavior, isolation contracts,
fixtures, and cleanup logic only. A live provider case must be separately
admitted and report its exact model, session, terminal output, usage, and
remaining attestation gaps.

## Muse outer sandbox selection

Muse CLI defaults to `muse-wonder-1.0`; `--effort low`, `high`,
`xhigh`, and `max` are passed through unchanged. The wrapper rejects a reported
reasoning downgrade.

`check-muse-linux-sandbox.sh --json` probes both outer namespace launchers.
Automatic selection prefers Muse's bundled Bubblewrap when its namespace probe
passes, otherwise `/usr/bin/bwrap` when its probe passes. This handles hosts
where AppArmor denies the bundled launcher's UID mapping. Set
`MUSE_OUTER_BWRAP_SYSTEM=0` to require bundled, `1` to require system, or `auto`
(the default) to select by probe results. An explicit unavailable choice fails
before credentials, proxy startup, or a provider session; it never retries a
model call with a different backend. Each admitted run retains
`sandbox-preflight.json` and records the selected outer backend in `run.json`.

Both paths use the same outer guard mounts, clean environment, and Git write
protection. Muse's inner managed-shell backend remains bundled. Outer namespace
readiness and a completed read-only model call do not establish workhorse shell
readiness. No host policy change or sandbox bypass is performed.

`check-agent-call-muse.sh` runs the selection and rejection regressions and,
when a namespace is available, launches the real guarded CLI with its local
`echo` provider. The echo check has no credentials or model-provider calls.
