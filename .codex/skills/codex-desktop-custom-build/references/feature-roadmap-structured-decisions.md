<!-- markdownlint-disable MD013 -->

# Accepted Feature Contract

This reference preserves the accepted scope, rationale, invariants and proof
requirements extracted from the roadmap. Read the [roadmap index](feature-request-roadmap.md),
[implemented register](feature-roadmap-implemented.md) and
[pending register](feature-roadmap-pending.md) for reconciled status.
Dated observations below are historical evidence, not current runtime authority.
The [implementation pipeline](feature-implementation-pipeline.md) owns scheduling.

## FR-9 Trusted Structured User Decisions

FR-9 exists because a native-looking form does not by itself establish user
authority. MCP elicitation and ordinary dynamic-tool results remain untrusted
tool output. The accepted implementation therefore adds a first-party Core
control tool and carries each non-feedback native response into Guardian's
trusted user-input evidence instead of trying to promote an MCP response.

`request_user_decision` is the first-party root-task control capability. It is
distinct from MCP elicitation, dynamic tools, ordinary `request_user_input`,
chat and terminal input. Its approval call contract is:

```text
mode=approval
decision_id=<stable envelope ID>
version=<exact vN>
artifact_digest=<full lowercase sha256: digest of the immutable artifact>
prompt=<short friendly question about the exact immediately preceding inline artifact>
options=[]
```

Render the complete lossless card or envelope and its machine metadata inline
with Markdown before this call. The native component is unformatted, so never
duplicate the full artifact there. Keep the question short and friendly, and
keep decision IDs, versions, digests, and other binding metadata out of it.

The decision ID and version are separate fields: for envelope
`deploy-prod@v7`, use `decision_id=deploy-prod` and `version=v7`; never append
the version to the decision ID.

1. The tool is absent unless the local feature's explicit runtime gate and the
   stable Guardian approval feature are both enabled. It is never exposed to a
   non-root agent.
2. `blocking_input` accepts one bounded non-secret free-text answer or one of
   at most three exact caller options. For `approval`, the model passes
   `options=[]`; Core owns fixed native `Approve`, `Decline`, and
   `Give feedback` choices. Choice-bearing `blocking_input` appends the same
   reserved feedback choice. Approval has no default, preselection, Other
   route, timeout, window-close success, or unanswered continuation.
3. `Give feedback` opens a second free-text-only native dialog in the same tool
   invocation. It returns `status=feedback`, preserves that typed disposition
   through journal replay, never enters Guardian approval evidence, and cannot
   authorize even when its literal text is `Approve`, `Decline`, another fixed
   option, or approval-like prose. It steers continued work; any later approval
   requires a fresh version.
4. The model supplies decision ID, version, full artifact SHA-256, prompt and
   options, but never principal, profile, installation, host, thread, turn or
   call identity. Core derives those fields, computes a domain-separated
   request digest over all model-supplied content. Those binding values remain
   internal and are not appended to the native question.
5. The CAS key is global to one app-derived profile/install, host, tool, mode,
   decision ID and version. The stored full binding makes another window,
   transport tuple, request or artifact conflict instead of creating a second
   authorization. A live identical transport waits, and only an already resolved
   identical binding replays.
6. The journal is private same-UID state with symlink refusal, bounded size and
   retention, exclusive locking, process-start/nonce ownership, cancellation
   blocking, owner-loss blocking, atomic file replacement, file and
   parent-directory durability, and corruption quarantine. A quarantine marker
   blocks later calls until operator inspection and repair; it never resets the
   decision space to an empty journal. Resolved and blocked entries are
   immutable; a conflicting replay fails closed. Prompt and artifact contents
   are represented only by digests. Resolved records retain both answers and a
   typed disposition; legacy schema-1 records are migrated conservatively, while
   missing or invalid current dispositions fail closed.
7. Core requires a stable authenticated account identity. It binds the derived
   profile plus exact auth mode and cached-auth revision, checks a stable auth
   snapshot before each presentation, rechecks it immediately before commit and
   again before evidence/output, and invalidates auth-bound Guardian evidence
   after an auth revision change. Cancellation, identity drift,
   malformed/ambiguous response, ownership loss or journal error never grants
   authority. `declined` grants no authority and moves the exact envelope
   version to `BLOCKED`.
8. Only `status=approved` with a returned binding that exactly matches mode,
   decision ID, version, artifact digest and the complete request binding grants
   authority. Preserve the returned profile/install, host, thread, turn and
   call identity evidence. Decline returns `status=declined`; feedback returns
   `status=feedback` and grants no authority.

The local Desktop feature pins both official tag and commit, applies a tracked
source patch, emits a candidate SHA-256 for independent operator capture, and
stages only one no-follow private immutable copy that matches that exact
operator-bound digest and its source receipt before any candidate execution.
It installs those same verified bytes, preserves the official bundled CLI as
its bounded rollback artifact, and enables the runtime gate through one
launcher hook. `attention-alerts` is a required feature dependency so a
still-open native request retains its existing audible lifecycle. The historical September 22
source pin was official tag `rust-v0.155.0-alpha.16.3` at
`ffa06df2317e3e65fc74da977a5884710c5382d5`, with the feature-owned patch.
The patch now keeps machine binding metadata out of the native question and
contains an exact-question regression assertion; removal is no longer an
unimplemented source task. That checkpoint described the older installed CLI and an uninstalled `.16.3`
port. It is superseded as a current-version statement: discover the live pin
and installed bytes before testing; this contract does not select an old CLI.
Earlier approval, feedback and blocking-input smoke is historical evidence,
not fresh acceptance of this CLI pin. Current native question flow, full
regression, security/human review and consequential approval-reliance readiness
remain `Pending Verification` until their exact evidence is recorded.

Fallback is fail-closed. When the structured capability is positively absent
before request creation, show the same complete versioned decision or autonomy
acceptance card as evidence, report the missing capability, and remain blocked;
do not turn chat or a handoff into an approval channel. Once a structured
request exists, any transport, lifecycle, persistence or identity failure
remains blocked or uncertain; never open a second channel and never infer
consent. Structured blocking free text must not contain credentials,
tokens, personal data or other secrets because native task history and the
private replay journal retain the response. Core appends that warning to every
free-text prompt and suppresses this control tool's raw arguments and result
bodies from diagnostic logs and traces. Guardian receives the complete
role-labeled prompt and answer without a prefix/suffix truncation projection.
