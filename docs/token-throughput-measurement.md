# Measuring token throughput

Measure request timing and token usage together. The method below explains
which counters to use and how to report what was observed.

## The problem with a single number

"Tokens per second" is not a property of a model. It is the output of a
**measurement contract**: a set of choices about *which* tokens, *which*
window, *which* workload, *which* sample size, and *which* overhead. Change
any one of them and the number moves by 40–80 % while the model stays
identical.
The 423 → 156.5 correction in this document came from changing three choices
and nothing else.

Two numbers from the same model, same harness, same day, same agent:

| Reported as | Value | Why it differs |
| --- | --- | --- |
| Answer tokens ÷ post-first-chunk window, native tokenizer, integer-list workload | 423 tok/s | wrong unit, easy workload, tiny sample |
| Answer tokens ÷ post-first-chunk window, reference tokenizer, prose workload | 156.5 tok/s | the defensible number |

The gap is entirely measurement, not model behaviour.

### The six decisions

Every throughput number must answer these before it is worth quoting.

1. **Which tokens?** Provider-native counts, or a reference tokenizer? A
   provider's own tokenizer is the only honest count of what *that* provider
   charged for, but it is not comparable to anyone else's numbers.
2. **Which window?** Time to first token, the post-first-chunk window, or
   the whole round trip? These differ by an order of magnitude.
3. **Which workload?** Output content changes decode speed by up to ~2× on
   the same model. List enumeration and prose are not interchangeable.
4. **Which sample size?** Short answers carry huge run-to-run variance.
5. **Which overhead?** Harness startup is not generation and must be removed
   or reported separately.
6. **Which baseline?** A published figure measured on a different workload is
   a sanity anchor, not a unit-compatible comparison.

---

## The workflow

A harness-agnostic procedure for producing a publishable tokens/second number.
Seven phases, each with an input, an action and an exit condition. A later
phase never repairs a skipped earlier one — that is exactly how the 423
tok/s figure happened.

The phases are written for an agent with shell access to the harness and its
local telemetry store.

### Phase 0 — Frame the claim

**Input:** the question being asked.

**Action:** write down, in one sentence, *which* number is wanted and *for
what*. "How fast does model X emit tokens" (model output speed) and "how fast
does harness H get through a turn" (harness turn rate) are different
questions with different numerators and denominators, and a number that
answers one is not an answer to the other.

**Exit:** a named metric from the list in the six decisions above, and a
declared comparison target if there is one.

### Phase 1 — Locate the telemetry

**Input:** the harness and the question from Phase 0.

**Action:** find where the harness records per-call facts. Typical sources,
in order of preference:

1. A structured store written by the harness itself (a database, a JSONL
   transcript, an API access log).
2. The provider's own response objects, if the harness can log them.
3. A wrapper or proxy in front of the provider that records request and
   response envelopes.

Prefer a store that records **per call** over one that records per
conversation. A conversation-level store forces you to reconstruct
boundaries, and boundary reconstruction is where off-by-one errors enter.

**Exit:** a named file or table, plus the record shape.

### Phase 2 — Extract and validate

**Input:** the store from Phase 1.

**Action:** read the records. If the schema is not published — a closed
binary, an undocumented database — **recover the schema instead of guessing
it**. Extract the embedded schema from the artifact that produced the data
(descriptors, IDL, a type definition, a database schema dump) and read the
field numbers from it. A hex-dump guess that "mostly parses" produces
plausible nonsense.

Then write down **at least two identities** that must hold, and check them
across the chosen records. Examples include:

- `output_tokens == reasoning_tokens + answer_tokens`
- `time_to_first_token == first_visible_timestamp − request_start`
- `streaming_window == last_timestamp − first_visible_timestamp`

An identity that holds on every record is what makes the fields it depends
on trustworthy. Without one, every later number is an interpretation.

**Exit:** two or more verified identities, and the field map with their
source.

### Phase 3 — Normalize

**Input:** the verified field map.

**Action:** convert every record into one common shape, so that records from
different harnesses and different runs can be compared at all. The
normalized record used by the bundled reporter:

| Field | Meaning | Required |
| --- | --- | --- |
| `label` | model and variant, e.g. `model-name (high effort)` | yes |
| `workload` | what the model was asked to produce, e.g. `prose` | yes |
| `answer_ref_tokens` | answer tokens in the reference tokenizer | yes |
| `answer_native_tokens` | answer tokens in the provider's own tokenizer | no |
| `reasoning_tokens` | reasoning/thinking tokens | no |
| `ttft_s` | time to first token | no |
| `post_first_chunk_s` | first chunk to last token | no |
| `round_trip_s` | request start to last token | no |
| `wall_s` | observed wall clock, harness overhead included | no |

Keep **both** token counts. The provider's own count is the only honest
measure of what that provider charged for; the reference count is the only
thing comparable with anyone else's numbers.

**Exit:** a JSONL stream conforming to the table above.

### Phase 4 — Probe

**Input:** the normalized stream, plus a harness that can be driven
non-interactively.

**Action:** run the model at least twice per configuration, and vary the
**workload** as a deliberate second axis. A representative minimum:

| Probe | Purpose |
| --- | --- |
| Trivial ("reply with OK") | measures harness startup overhead |
| One short answer | measures the small-sample failure mode |
| One long answer, ≥ 2,000 reference tokens | measures steady-state decode |
| One prose answer | matches the workload published figures use |

Measure wall clock around each call from the shell. The harness's own
timestamps are useful, but an independent stopwatch is what catches a field
that means something other than what you assumed.

**Exit:** a normalized stream with wall-clock observations for each probe.

### Phase 5 — Report

**Input:** the normalized stream from Phase 4.

**Action:** compute the rates and apply the gates. The bundled reporter does
this and refuses to present an untrustworthy rate as if it were fine:

```bash
node scripts/throughput-report.mjs records.jsonl --overhead 9.3
node scripts/throughput-report.mjs records.jsonl --json     # machine-readable
```

It reports, per model-and-workload group: the post-first-chunk rate (the
Output Speed definition), the round-trip rate, the wall-clock rate with
overhead removed, the tokenizer ratio, and a spread figure. It then raises a
warning for every condition that makes the rate unpublishable:

| Warning | Condition | Why it matters |
| --- | --- | --- |
| `single-chunk-delivery` | post-first-chunk window < 0.25 s on an answer of ≥ 64 tokens | the answer arrived in one chunk; the window is not a decode window |
| `small-answer` | answer < 2,000 reference tokens | startup and drain dominate, not steady-state decode |
| `tokenizer-inflation` | native ÷ reference > 1.25 | the native figure is not comparable with reference-unit figures |
| `reasoning-in-window` | reasoning tokens present in the window | the rate is answer-plus-reasoning, not an answer-only rate |
| `run-to-run-spread` | fastest ÷ slowest > 1.2 | the median is not a stable measurement |
| `no-wall-cross-check` | no wall-clock observation | the recorded windows are unverified |

A rate with an open warning is not a result. Fix the condition or report the
number as provisional.

**Exit:** a report where every published rate has no open warning, and every
suppressed rate is labelled with the warning that suppressed it.

### Phase 6 — Cross-check

**Input:** the report from Phase 5, plus any published baseline.

**Action:** predict the observed wall clock from the published figure and
compare. If the published figure is measured on a different workload, or
through a different route, say so and treat the comparison as a sanity
anchor, not an equivalence.

```text
predicted_wall = harness_overhead + ttft + answer_ref_tokens / published_rate
```

**Exit:** the ratio of observed to predicted, stated explicitly, with the
reasons for any deviation.

### When the harness stores nothing

If no telemetry exists, the wall clock around a non-interactive call is the
floor of what can be measured, and it is enough for the harness turn rate but
not for model output speed. In that case, say so and report only the
harness-level rate.

---

## Comparability rules across harnesses

| Comparison | Allowed? | Why |
| --- | --- | --- |
| Same model, same tokenizer, same metric, two harnesses | **Yes** | this is the valid harness comparison |
| Same model, different tokenizer (native vs `o200k_base`) | **No** | normalise first, or report the ratio |
| Model output speed vs harness turn rate | **No** | different numerators and denominators |
| Model output speed vs a published figure on a different workload | **Only as a sanity anchor** | quote both, state the workload difference |
| Answer-only rate vs answer-plus-reasoning rate | **No** | reasoning tokens sit inside the same window |

Two harness-level rates from the same investigation, same metric class
(provider-native tokens ÷ request wall clock), same model
(MiniMax-M3.1-Flash), are directly comparable to each other: the Codex
Desktop thread with the Apps catalog off averaged **138.5 tok/s** per request
(median 131.3, max 177.0), while the mcode session averaged **7.75 tok/s**
per session with a per-call median of **44.0**. They are *not* comparable
with any figure in this document, because the model, the tokenizer and the
metric are all different.

---

## Checklist

Before quoting a tok/s number:

1. Name the **tokenizer** and, if it is not the reference one, give the
   ratio to `o200k_base` for the exact text measured.
2. Name the **window**: time-to-first-token, post-first-chunk, or round trip.
3. State the **workload** (what the model was asked to produce) and confirm
   it is comparable to any baseline you are checking against.
4. Give the **answer size** in reference tokens, and the run-to-run spread
   if there is more than one run. Treat answers under ~2,000 reference
   tokens as unreliable for steady-state decode.
5. Separate **reasoning tokens** from answer tokens, or say explicitly that
   the window contains both.
6. Report **harness overhead** and the wall-clock cross-check.
7. Prefer the **harness's own** token counts for billing questions and the
   reference tokenizer for comparison questions; never mix them silently.

---

## Evidence states

| Claim | State | Where it comes from |
| --- | --- | --- |
| AGY field numbers and semantics | **Source** | descriptors extracted from `~/.local/bin/agy` |
| The three validation identities | **Measured** | `output_tokens` identity on every record; the `time_to_first_token` identity on 13,257 records; the `streaming_duration` identity on 6 live probes |
| Live probe tables | **Measured** | 15 `agy --print` runs on 2026-10-22, 12 reported in the results table |
| Reference-token counts | **Derived** | `o200k_base` over the captured answer text |
| Published 138.1 and 83.2 tok/s | **Source** | Artificial Analysis model pages, read 2026-10-22; the value is a live rolling median and does move (an earlier reading of the same page was 136.6 / 81.7) |
| Wall-clock cross-checks | **Measured** | shell timing around the same calls |
| A published Argon "Output Speed" for a *specific* provider route | **Pending Verification** | the aggregate figure is known; per-route values were not checked |
| Historical corpus decode rates | **Pending Verification** | single-chunk delivery makes them unrecoverable; only end-to-end rates are available |

---

## Related documents

- [`scripts/throughput-report.mjs`](../scripts/throughput-report.mjs) — the
  harness-agnostic reporter used in Phase 5, with tests in
  [`scripts/throughput-report.test.mjs`](../scripts/throughput-report.test.mjs).
- [Codex diagnostics](codex-diagnostics-and-context.md) covers local usage
  records and how to interpret them.
