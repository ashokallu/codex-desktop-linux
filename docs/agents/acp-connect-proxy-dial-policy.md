# ACP confined-egress dial policy

## Rule

Every bridge that dials a **provider authority by hostname** from the host must
resolve to exactly one address family before it connects. Three forms satisfy
this, and the guard test enforces all three:

1. `autoSelectFamily: false` — no family racing; takes the resolver's first record.
2. An explicit `family: 4` or `family: 6`.
3. A literal address the host resolved and pinned itself, in a file that
   demonstrably resolves an address set (`{ all: true }`).

### What `autoSelectFamily: false` does and does not do

It disables Node's happy-eyeballs racing. It does **not** request IPv4: the dial
takes whichever record the resolver returns first. On this host that is IPv4, so
the observed failure disappears — but the flag is not an "IPv4 first" guarantee,
and it does not fix DNS-order dependence. If deterministic family selection is
ever wanted, form 2 is the explicit way to ask for it. Only
`host-pi-api-key-connect-proxy.mjs` retains a fallback that retries every
resolved address after the first attempt fails; the other bridges have no second
chance once the first record is refused.

## Scope

`linux-features/acp-task-ui`, `scripts/acp` and `scripts/harness`. Not every
`.mjs` in the repository.

## Why

A confined provider host is dual-stack. The maintenance host advertises an IPv6
default route but refuses all global IPv6, so the AAAA attempt is refused
immediately with `ECONNREFUSED` while the IPv4 handshake is still in flight.

Node enables happy-eyeballs (`autoSelectFamily`) by default with
`net.getDefaultAutoSelectFamilyAttemptTimeout() === 250`. The refusal hard-fails
the whole socket, aborting the in-flight IPv4 attempt. Wall time to failure is
exactly `N * 250 ms` for `N` resolved addresses, and it lands far inside the
bridges' own `upstream.setTimeout(10_000, ...)` — the 10 s dial timeout is never
reached, so it is not a timeout-budget defect.

Measured on the affected host, three runs each, 100% reproducible:

| CONNECT authority | addresses | default dial | `autoSelectFamily: false` |
| --- | --- | --- | --- |
| `api.anthropic.com:443` | 1 v4 + 1 v6 | `ETIMEDOUT` @ 255 ms | OK @ 286 ms |
| `claude.ai:443` | 1 v4 + 1 v6 | `ETIMEDOUT` @ 254 ms | OK @ 283 ms |
| `platform.claude.com:443` | 1 v4 + 1 v6 | `ETIMEDOUT` @ 253 ms | OK @ 281 ms |
| `api.meta.ai:443` | 1 v4 + 1 v6 | `ETIMEDOUT` @ 253 ms | OK |
| `api.x.ai:443` / `api.openai.com:443` | 2 v4 + 2 v6 | `ETIMEDOUT` @ 503 ms | OK |
| `generativelanguage.googleapis.com` | 8 v4 + 8 v6 | `ETIMEDOUT` @ 2014 ms | OK @ 586 ms |
| `api.deepseek.com:443` | v4 only | OK | OK |

`openrouter.ai` (2 v4 + 1 v6) connected successfully **with the defect
present**, at 536 ms. The fault is a latency race, not a hard failure, so a
single green probe is not evidence either way.

## Observed effect

The bridge answers `CONNECT` with `502 Bad Gateway`. Claude Code surfaces that
as `API Error: Couldn't connect through your proxy (ERR_PROXY_TUNNEL)`; the ACP
agents behind the other bridges surface it as a JSON-RPC `modelError`. Existing
keep-alive tunnels survive, so a turn can complete several model calls and then
die on the next new connection — which is why the failures read as abrupt.

Confinement was never breached: no unpinned authority was dialled
(`deniedByAuthority` stayed empty) and no tunnel was accepted. This is an
availability defect, not an escape.

## Covered sites

| File | Route |
| --- | --- |
| `linux-features/acp-task-ui/host-claude-connect-proxy.mjs` | claude-code |
| `linux-features/acp-task-ui/host-codex-connect-proxy.mjs` | codex-acp |
| `linux-features/acp-task-ui/host-cursor-connect-proxy.mjs` | cursor |
| `scripts/acp/meta-connect-proxy.mjs` | muse, pi-meta, grok-build, cursor-oauth, xiaomi, xai, deepseek, openrouter, zai |
| `scripts/acp/opencode-credential-proxy.mjs` | confined OpenCode provider routes |
| `scripts/acp/grok-connect-proxy.mjs` | grok-build |
| `scripts/harness/muse-meta-connect-proxy.mjs` | muse harness |
| `linux-features/acp-task-ui/host-pi-meta-connect-proxy.mjs` | pi/meta |
| `linux-features/acp-task-ui/host-pi-xai-connect-proxy.mjs` | pi/xai |
| `linux-features/acp-task-ui/host-pi-api-key-connect-proxy.mjs` | pi api-key routes |

`linux-features/acp-task-ui/host-agy-connect-proxy.mjs` already resolves with
`{ all: true, verbatim: true }` and dials `addresses[0].address`, so it is
unaffected and is deliberately left unchanged.

`host-pi-api-key-connect-proxy.mjs` already recovered via a resolve-and-retry
fallback; the flag is added so the first attempt succeeds directly instead of
spending a 254 ms doomed dial. Behaviour under fallback is unchanged.

## Rejected alternatives

- **Raise the 10 s upstream dial timeout.** Unrelated. The failure lands at
  ~254 ms and never reaches that timer.
- **Raise `autoSelectFamilyAttemptTimeout`.** Masks the race instead of removing
  it; correctness would still depend on measured latency.
- **Resolve-then-pin a literal address everywhere (the AGY pattern).** Race-free
  by construction and strictly better, but it changes the dial shape inside a
  confinement boundary. Any change must preserve the SNI and authority
  checks and be validated on the affected route.

## Regression proof

`connect-proxy-dial-policy.test.mjs` scans `linux-features/acp-task-ui`,
`scripts/acp` and `scripts/harness` for dial-shaped calls and fails on any that
names no single family. It parses call arguments with a balanced-brace scan, so
nested option literals are read whole, and it strips comments first so prose
cannot create a site. String and template literals are preserved.

A call site is recognised by its context, not by its shape. An earlier version
inferred "this is a parameter binding" from a colon-less `{ host, port }`, which
is wrong: at a call site `attemptDial({ host, port })` is a real dial that
rebuilds its options and can silently drop what the caller passed. That
inference hid exactly such a site in `host-pi-meta-connect-proxy.mjs` and made a
broken fix look guarded — the shipped bytes passed the guard while the route
still raced. Definitions are now excluded by the `function` keyword or an
assignment immediately before the name.

What the guard does **not** cover, stated plainly:

- A dial built by a helper the scanner cannot resolve. It finds
  `connect`, `createConnection`, `dial`, `connectUpstream`, `dialUpstream` and
  `attemptDial`; a dial hidden behind another name is invisible to it.
- A positional dial whose arguments do not mention `443` or `family`. Those are
  treated as unix-socket IPC, which is what every current positional call is.
- `FORWARDING_SITES`, a reviewed one-entry list for a literal that only forwards
  its arguments into a guarded terminal dial. An entry must name the site it
  exempts and the terminal dial that is actually guarded.
- A **new** bridge is not required by `REQUIRED_BRIDGES`; that list stops the ten
  known bridges from silently losing their sites. A new bridge is caught only
  when its dial is scanner-visible and unguarded.

Each of those escapes was verified by planting it and confirming the guard fails:
an `.address` host in a file that never resolves, a nested option literal, a
positional `dial(host, 443)`, the original unguarded `{ host, port: 443 }`, and
the `attemptDial({ host, port })` wrapper that dropped a caller's family flag.

The pre-existing bridge tests inject a zero-argument `dial` stub and therefore
cannot observe the options object at all — which is why this defect reached a
signed stable runtime unnoticed. One behavioural assertion in
`host-claude-connect-proxy.test.mjs` proves the option reaches the socket
factory.

## Running it

The ACP suites are not wired into `ci-local.sh` or the `AGENTS.md` command list,
so this guard fails *when run*, not automatically. Run it with the feature:

```bash
node --test $(ls linux-features/acp-task-ui/*connect-proxy*.test.mjs \
  linux-features/acp-task-ui/host-claude-connect-proxy.test.mjs \
  linux-features/acp-task-ui/host-pi-*-connect-proxy.test.mjs)
```

`docs/agents/validation-playbook.md` records this as the ACP suite entry point.
