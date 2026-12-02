# Codex diagnostics, context usage, and repeated compaction

Use this guide to investigate a Codex issue, inspect prompt-cache usage or
understand repeated compaction. Start with the affected chat and collect only
the records needed for the symptom. Local state layouts vary by app version.

## 1. Know which layer you are investigating

<!-- markdownlint-disable MD013 -->
| Layer | What it owns | Where to start |
| --- | --- | --- |
| Codex desktop app | Windows, composer, rendered chat, browser profile, and integration with the local engine | Exact native chat identity, installed app provenance, and the appropriate app/feature logs |
| Codex CLI | Terminal client, command-line options, and engine configuration | `command -v codex`, `codex --version`, and `codex --help` |
| Codex app-server / local engine | Thread and turn execution, model/tool events, persistence, and usage notifications | The existing task plane, session JSONL, and scoped diagnostic records |
| Rosterloom packaging | Launcher, optional Linux features, package/update behavior, and ACP integration | [Repository guide](../repo.md), [troubleshooting](troubleshooting.md), and the owning feature |
| ACP provider sessions | Separate external-agent conversations and their provider-specific activity | Exact owned ACP child/session records; native Codex usage does not measure every provider |
<!-- markdownlint-enable MD013 -->

The CLI found on `PATH` can differ from the binary bundled with the running
desktop app. Record identities separately. In this distribution the bundled
CLI normally lives at `/opt/rosterloom/resources/codex`; test its existence
before inspecting it. A CLI version alone does not establish the app version.

### Idle CLI/Desktop writer handoff

An idle thread can remain loaded in a persistent app-server after the CLI
unsubscribes. Codex 0.163.0 defaults to a 1,800-second unload grace; the bundled
0.159.2 defaults to 60 seconds. Neither an unsubscribe acknowledgement nor a
closed terminal is a writer-release barrier.

For sequential CLI/Desktop use, the supported top-level user configuration is:

```toml
# Before any table in the engine's config.toml.
thread_unload_delay_secs = 0
```

This removes idle retention only. The engine must still have no subscribers and
no active work before unloading; it must refuse another live writer. The setting
is captured at server startup. A configuration edit does not update running
servers or authorize their restart. After owner-controlled task/process drain,
the external CLI supports `codex app-server daemon stop` followed by
`codex app-server daemon start`; restart Desktop separately when safe.
`codex --no-daemon resume <thread-id>` avoids daemon reuse for that launch but
cannot evict a writer already held by another server. Never delete writer locks
or terminate an unidentified client to make resume succeed.

The no-provider two-server check must exercise both sides: resume is refused
while the first server subscribes, then succeeds after its idle unsubscribe
with zero grace. This does not prove recovery from a wedged server or establish
the historical owner of an error observed before reboot.

Use the existing first-party task tools to identify and read a native chat.
For example, `read_thread` with the exact host/chat ID is a read; sending a
message is a separate effect. Project only title, turn IDs, status, and relevant
final messages from a large tool result. Per-item caps can still leave enormous
command arguments in the returned history. Do not print the whole `turns` array.

Do not start another app-server, resume a chat, send a provider prompt, reinstall,
or restart the app merely to inspect existing evidence. A bug report authorizes
investigation; follow the repository's effect boundaries before changing state.

## 2. Find official documentation before guessing

Use the installed **OpenAI Docs** skill when available. Search the precise
topic with the official documentation tools (`search_openai_docs`, then
`fetch_openai_doc`) and actually read the matching page. If those tools are
unavailable, search/open official OpenAI sites through the available web tool.
Useful searches include `Codex CODEX_HOME`, `Codex compaction configuration`,
`Codex app-server token usage`, and `OpenAI prompt caching`.

Primary starting points:

- [Config and state locations](https://learn.chatgpt.com/docs/config-file/config-advanced#config-and-state-locations)
- [Environment variables and core locations](https://learn.chatgpt.com/docs/config-file/environment-variables#core-locations)
- [Configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
- [App-server API](https://learn.chatgpt.com/docs/app-server)
- [Observability and telemetry](https://learn.chatgpt.com/docs/config-file/config-advanced#observability-and-telemetry)
- [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
- [Output token counts](https://developers.openai.com/api/docs/guides/token-counting#understand-output-token-counts)

Use official docs to establish supported semantics/configuration. Use actual
local records to establish what happened on this installation. Training
knowledge, a remembered filename, or a search snippet is a discovery clue,
not proof of the installed schema or a particular chat's usage.

## 3. Distinguish the state directories

`CODEX_HOME` defaults to `$HOME/.codex`. It is the engine's per-user state root,
not the repository's `.codex/` directory. Resolve the environment/profile used
by the affected process: your diagnostic shell can have a different environment.

<!-- markdownlint-disable MD013 -->
| Location | Typical contents and diagnostic use |
| --- | --- |
| `$CODEX_HOME/config.toml` | User configuration. Inspect only relevant keys; selected profiles and managed requirements can change effective values. |
| `$CODEX_HOME/AGENTS.md` | User-level agent instructions, when present. These can contribute to the prompt. |
| `$CODEX_HOME/sessions/YYYY/MM/DD/*.jsonl` | Per-chat rollout logs: usage records, messages, tool calls/results, and compaction records. Locate by exact chat ID, not today's date. |
| `$CODEX_HOME/archived_sessions/` | Archived rollout candidates, when present. |
| `$CODEX_HOME/session_index.jsonl` | A local index, when present; a discovery aid, not a substitute for verifying the selected rollout. |
| `$CODEX_HOME/history.jsonl` | Persisted CLI history when enabled. Do not assume it contains the detailed turn/usage data in a rollout. |
| SQLite state root: `state_*.sqlite` | Thread metadata and rollout locations. The observed file was `state_5.sqlite`. |
| SQLite state root: `logs_*.sqlite` | Operational/diagnostic records. The observed file was `logs_2.sqlite`. |
| SQLite state root: `thread_history_*.sqlite` | Persisted turns/items and timing metadata. The observed file was `thread_history_1.sqlite`. |
| `$CODEX_HOME/log/` or configured `log_dir` | Version/client-specific text logs. On the inspected machine `log/` contained `codex-login.log`; it was not the token-usage source. |
| `$CODEX_HOME/skills/`, `plugins/`, `rules/` | Skills, plugin installation/cache state, and rules. Inspect the specific owner; do not dump or modify the whole tree. |
| `$CODEX_HOME/memories/` | Prior notes, when this runtime provides them. Use them to locate evidence, then verify drift-prone facts. |
| `$CODEX_HOME/automations/`, `packages/`, `app-server-daemon/` | Scheduling and runtime/package state, when present; not a universal transcript format. |
| `$CODEX_HOME/shell_snapshots/`, `attachments/`, `visualizations/` | Supporting artifacts, when present. They can contain private material. |
| `$CODEX_HOME/auth.json` or OS credential store | Authentication secrets. Never dump credentials into diagnostic output. |
| `<repository>/.codex/` | Project skills/configuration. It is not the user's session-log root. |
| `${XDG_CONFIG_HOME:-$HOME/.config}/Codex/` | The normal Linux Electron profile: browser/cache/storage/preferences/crash state. It is distinct from `CODEX_HOME`. |
| `${XDG_STATE_HOME:-$HOME/.local/state}/codex-desktop/acp-child-tasks/` | Default Community ACP durable state; resolve the configured child-task root before relying on this path. |
<!-- markdownlint-enable MD013 -->

SQLite files may instead be under `CODEX_SQLITE_HOME`, and the effective
`sqlite_home` configuration takes precedence over that variable. Relative paths
need their actual process working directory. Inspect these overrides before
assuming that a database must be next to `config.toml`.

The optional [Community profile isolation feature](../linux-features/community-profile-isolation/README.md)
uses `$HOME/.codex-community` and `$HOME/.config/Codex-Community`. Do not assume
it is enabled. The normal profile names above are Linux examples; remote/cloud
chats and other operating systems need their own advertised state locations.

An existing `$CODEX_HOME/worktrees/` directory is not authorization to create
worktrees there. This repository requires authorized worktrees under its own
`tmp/worktrees/`. Runtime caches, database WAL files, and profile locks are not
cleanup targets during this workflow.

## 4. Identify the exact chat and capture a baseline

Record the host, exact chat ID, current turn ID if relevant, model/effort,
installed/source identity if relevant, and the time range. Inspect metadata
before broad source reads or provider smoke tests: the investigation itself
adds context and can distort the baseline.

First resolve a home and locate candidates. Replace the placeholder with the
chat ID obtained from the task plane. These variables describe the diagnostic
shell; they do not reconfigure Codex.

```bash
export CODEX_DIAG_HOME="${CODEX_HOME:-$HOME/.codex}"
export CODEX_DIAG_THREAD='replace-with-exact-chat-id'
command -v codex
codex --version
rg --files "$CODEX_DIAG_HOME/sessions" -g "*${CODEX_DIAG_THREAD}*.jsonl"
if [ -d "$CODEX_DIAG_HOME/archived_sessions" ]; then
  rg --files "$CODEX_DIAG_HOME/archived_sessions" -g "*${CODEX_DIAG_THREAD}*.jsonl"
fi
```

A missing directory or no match is a diagnostic result. Check the affected
process's state root/profile, archival, and available retention rather than
claiming the chat used zero tokens. The filename date is normally the session's
creation date, not the date of its latest message. Verify `session_meta.payload.id`
against the exact chat ID before consuming records. Forks and ACP sessions are
different conversations even when their titles look similar.
If several files match, use the current task metadata/database rollout location
and verify their provenance; do not pick the first filename arbitrarily.

### Database discovery and a scoped rollout lookup

If the filename lookup is inconclusive, inspect the database schema before
querying it. Replace the path below with an existing database under the resolved
SQLite root. This example prints schema metadata and, for the observed thread
table shape, only the selected chat's identity/rollout metadata.

```bash
python3 - /path/to/existing/state_N.sqlite "$CODEX_DIAG_THREAD" <<'PY'
import json, sqlite3, sys
from pathlib import Path

path = Path(sys.argv[1]).expanduser().resolve(strict=True)
thread_id = sys.argv[2]
db = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=2)
db.execute('PRAGMA query_only=ON')
tables = [r[0] for r in db.execute(
    "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
print(json.dumps({'database':path.name, 'tables':tables}))
for table in ('threads', 'logs', 'thread_turns', 'thread_items'):
    if table not in tables:
        continue
    columns = [r[1] for r in db.execute('PRAGMA table_info("' + table + '")')]
    print(json.dumps({'table':table, 'columns':columns}))
    if table == 'threads' and {'id', 'rollout_path'} <= set(columns):
        row = db.execute('SELECT id, rollout_path FROM threads WHERE id = ?',
                         (thread_id,)).fetchone()
        print(json.dumps({'selected_thread':row}))
db.close()
PY
```

Use `mode=ro`, `PRAGMA query_only=ON`, parameterized chat/turn filters, and a
small `LIMIT` for content queries. On the observed schemas:

- `logs`: `thread_id`, `ts`, `level`, `target`, and `feedback_log_body`.
- `thread_turns`: `thread_id`, `turn_id`, `status`, and `duration_ms`.
- `thread_items`: `thread_id`, `turn_id`, `item_type`, `item_json`, and item
  timestamps. Tool items may also retain `durationMs` inside their JSON.

Timestamp units differ by column; inspect names/schema and sample metadata.
Whole-turn duration includes work beyond model generation. The `threads.tokens_used`
field is not sufficient to reconstruct a request's cache percentage.
Database suffix numbers are internal versions, not permanent filenames. Do not
run migrations, checkpoint/vacuum the live databases, or copy an active SQLite
file alone and assume its WAL-backed contents were captured consistently.

## 5. Extract usage and compaction metadata from one rollout

Select the verified file explicitly. Do not concatenate all sessions into the
conversation. The following reader prints metadata only, preserves missing
counts as `null`, and deduplicates modern request records by response ID.
Set `CODEX_DIAG_TURN` to an exact turn ID for a request-specific sample, or
leave it unset for the selected chat's retained records.

```bash
python3 - /path/to/verified/rollout.jsonl "$CODEX_DIAG_THREAD" <<'PY'
import json, os, sys
from pathlib import Path

path = Path(sys.argv[1]).expanduser().resolve(strict=True)
expected = sys.argv[2]
turn_filter = os.environ.get('CODEX_DIAG_TURN') or None
requests, legacy, compactions = {}, [], []
session_id, current_turn, window, latest_input = None, None, None, None
invalid_lines = 0

def count(value):
    valid = (isinstance(value, int) and not isinstance(value, bool)
             and value >= 0)
    return value if valid else None

def sample(row, usage, turn_id):
    keys = ('input_tokens', 'cached_input_tokens', 'output_tokens',
            'reasoning_output_tokens', 'total_tokens')
    out = {'at':row.get('timestamp'), 'turn_id':turn_id,
           **{key:count(usage.get(key)) for key in keys}}
    inp, cached = out['input_tokens'], out['cached_input_tokens']
    valid_cache = inp and cached is not None and cached <= inp
    out['cached_percent'] = round(100 * cached / inp, 2) if valid_cache else None
    return out

with path.open(encoding='utf-8') as stream:
    for line_number, line in enumerate(stream, 1):
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            invalid_lines += 1
            continue
        payload = row.get('payload') or {}
        kind = row.get('type')
        if kind == 'session_meta':
            session_id = payload.get('id')
        elif kind == 'turn_context':
            current_turn = payload.get('turn_id')
        elif kind == 'token_usage_record':
            owner = payload.get('thread_id')
            if owner not in (None, expected):
                continue
            turn_id = payload.get('turn_id')
            if turn_filter and turn_id != turn_filter:
                continue
            out = sample(row, payload.get('usage') or {}, turn_id)
            out['response_id'] = payload.get('response_id')
            out['line'] = line_number
            turn_usage = payload.get('turn_token_usage')
            out['reported_turn_usage'] = ({
                key:count(turn_usage.get(key)) for key in
                ('input_tokens', 'cached_input_tokens', 'output_tokens',
                 'reasoning_output_tokens', 'total_tokens')
            } if isinstance(turn_usage, dict) else None)
            key = out['response_id'] or ('line', line_number)
            requests[key] = out
        elif kind == 'event_msg' and payload.get('type') == 'token_count':
            info = payload.get('info') or {}
            window = count(info.get('model_context_window'))
            usage = info.get('last_token_usage') or {}
            latest_input = count(usage.get('input_tokens'))
            if not turn_filter or current_turn == turn_filter:
                legacy.append(sample(row, usage, current_turn))
        event_compacted = (kind == 'event_msg' and
                           payload.get('type') == 'context_compacted')
        if kind == 'compacted' or event_compacted:
            compactions.append({'at':row.get('timestamp'), 'line':line_number,
                                'preceding_recorded_input':latest_input})

if session_id != expected:
    raise SystemExit(
        'Session identity missing or mismatched; verify the selected rollout.')
modern = sorted(requests.values(), key=lambda item: item['line'])
chosen = modern if modern else legacy
complete = [r for r in modern if r['input_tokens'] is not None
            and r['cached_input_tokens'] is not None
            and r['cached_input_tokens'] <= r['input_tokens']]
inp = sum(r['input_tokens'] for r in complete)
cached = sum(r['cached_input_tokens'] for r in complete)
print(json.dumps({
    'thread_id':session_id, 'turn_filter':turn_filter,
    'usage_source':'token_usage_record' if modern else 'token_count fallback',
    'modern_requests_observed':len(modern), 'legacy_samples_observed':len(legacy),
    'latest_reported_context_window':window,
    'last_samples':chosen[-6:],
    'weighted_cached_percent_for_complete_modern_records':(
        round(100 * cached / inp, 2) if inp else None),
    'records_used_for_weighted_cache':len(complete),
    'chat_compaction_records_observed':len(compactions),
    'last_compactions':compactions[-6:],
    'invalid_json_lines':invalid_lines,
}, indent=2))
PY
```

The script reads the selected rollout once. A trailing partially written JSON
line can occur during a live run; any invalid lines make coverage incomplete
and must be reported. An older format may have only `token_count`. A mixed-format
file's modern records need not cover its entire history. The weighted result
above covers only the explicitly counted modern records, not assumed missing
calls. Compaction marker counts/window are chat-wide even when usage is
turn-filtered. If a version records both marker shapes for one compaction,
reconcile them before reporting a distinct event count.

If neither record type provides usage, report **not recorded / unavailable**.
Do not invent zero counts, infer a tokenizer from character length, or interpret
an empty sample as proof that a model request never happened. Other versions may
need a parser adapted to their observed record shapes.

### Interpret the numbers correctly

<!-- markdownlint-disable MD013 -->
| Question | Calculation / evidence | Important limit |
| --- | --- | --- |
| How large was the latest model input? | That request's `usage.input_tokens`, or the matching `last_token_usage.input_tokens` | It includes carried instructions/history/tool data, not just the user's new words. |
| Rough input utilization? | Latest input divided by the matching reported context window | A snapshot proxy, not exact UI remaining capacity; output reservation and compaction policy matter. |
| Cache hit for one request? | `100 * cached_input_tokens / input_tokens` | Use counts from the same request. Missing counts and zero input give an unavailable ratio. |
| Input not served from cache? | `input_tokens - cached_input_tokens` | This is a count, not a billing estimate; cache-write reporting can add a separate category. |
| Cache hit across requests? | `100 * sum(cached_input_tokens) / sum(input_tokens)` | Label time/turn scope and coverage. It is different from an arithmetic mean or median of percentages. |
| Tokens processed across a turn/chat? | Request counts or the corresponding explicitly reported cumulative scope | Input context is processed repeatedly. Cumulative usage is not current context occupancy. |
| How much output was generated? | `output_tokens`; inspect `reasoning_output_tokens` separately | Reasoning is included in output, not added again; generated structure/tool arguments can also be invisible. |
| How often did it compact? | Actual compaction records and surrounding usage/configuration | Verify record semantics before counting multiple representations of the same event. |
<!-- markdownlint-enable MD013 -->

Cached tokens **still occupy context**. A high cache percentage means input was
reused; it does not make a large prompt small. Stable prefixes support caching,
and changed instructions/history or compaction can change reuse. A cache hit
does not guarantee the next request's hit or a particular monetary saving.

Check relevant effective configuration rather than assuming a fixed threshold:
`model_context_window`, `model_auto_compact_token_limit`, and, where supported,
`model_auto_compact_token_limit_scope` (`total` or `body_after_prefix`). Model
defaults, selected profiles, and requirements can matter. Do not raise limits
as a substitute for diagnosing excessive payloads, or compare a whole prompt
to a growth-only threshold as though they were the same quantity.

## 6. Find what is filling the context

Correlate the usage timeline with instruction reads and tool results. Large
serialized outputs identify candidates; bytes/characters are not exact model
tokens or proof of causality. Read the actual owning source after narrowing the
candidate, and inspect the model-facing result rather than only its UI card.

This reader ranks canonical tool-result records without printing their content.
It handles string and structured/list outputs; it does not count the mirrored
`event_msg:item_completed` representation a second time.

```bash
python3 - /path/to/verified/rollout.jsonl "$CODEX_DIAG_THREAD" <<'PY'
import heapq, json, sys
from pathlib import Path

path = Path(sys.argv[1]).expanduser().resolve(strict=True)
expected = sys.argv[2]
calls, largest, session_id = {}, [], None
invalid_lines, result_records, unavailable_outputs = 0, 0, 0
with path.open(encoding='utf-8') as stream:
    for line_number, line in enumerate(stream, 1):
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            invalid_lines += 1
            continue
        payload = row.get('payload') or {}
        if row.get('type') == 'session_meta':
            session_id = payload.get('id')
        if row.get('type') != 'response_item':
            continue
        kind, call_id = payload.get('type'), payload.get('call_id')
        if kind in ('function_call', 'custom_tool_call'):
            calls[call_id] = payload.get('name')
        elif kind in ('function_call_output', 'custom_tool_call_output'):
            if payload.get('output') is None:
                unavailable_outputs += 1
                continue
            value = payload.get('output')
            encoded = (value if isinstance(value, str) else
                       json.dumps(value, ensure_ascii=False))
            size = len(encoded.encode('utf-8'))
            item = (size, line_number, row.get('timestamp'),
                    calls.get(call_id), call_id)
            heapq.heappush(largest, item)
            if len(largest) > 10:
                heapq.heappop(largest)
            result_records += 1
if session_id != expected:
    raise SystemExit(
        'Session identity missing or mismatched; verify the selected rollout.')
print(json.dumps({'tool_result_records':result_records,
                  'unavailable_tool_outputs':unavailable_outputs,
                  'invalid_json_lines':invalid_lines,
                  'largest_serialized_results':[
    {'utf8_bytes':size, 'line':line, 'at':at, 'tool':tool, 'call_id':call_id}
    for size, line, at, tool, call_id in sorted(largest, reverse=True)
]}, indent=2))
PY
```

These are comparative sizes of retained serialized outputs, not a measurement
of all transport framing or exact tokens delivered to the model. An `exec`
orchestration call can contain several nested tool results; inspect the one
selected call's relevant fields next instead of dumping every nested response.

Look for:

- Repeated full skill/reference loads after compaction or on every phase.
- Large command arguments as well as large command output.
- ACP reply text repeated in reports, display data, messages, and recovery
  projections, especially repeated reads while a child is still running.
- Accessibility snapshots containing the whole accumulated conversation.
- Repeated unchanged UI snapshots and broad native chat-history reads.

Keep required instructions and complete evidence accessible. The reduction is
in default model-facing payloads, not silent loss of authoritative records.
Use focused excerpts, compact projections, cursored observation, and explicit
history/artifact pages. Read required final evidence completely and verify its
length/digest when that interface requires it. A brief delivery receipt is not
a completed reply or a substitute for required evidence.

## 7. Investigate other Codex bugs with the same method

<!-- markdownlint-disable MD013 -->
| User's question or symptom | Smallest useful next evidence |
| --- | --- |
| Prompt cache for a chat | Exact rollout, matching request usage, denominator, and time/turn scope |
| Repeated compaction | Baseline, compaction timeline, effective threshold/scope, and largest prompt additions |
| A tool stalls or fails | Exact chat/turn/call, scoped log target/error, tool item duration/status, and relevant source owner |
| Desktop display differs from stored result | Exact app/build/chat, persisted item/child result, and separately authorized headed UI evidence |
| CLI behavior differs from desktop | CLI path/version, desktop bundled binary/provenance, home/profile/config differences |
| No local record exists | Correct host/home/archive/retention and actual available telemetry; report unknown rather than zero |
| ACP cost/cache differs from native Codex | Exact provider/session-reported fields; native parent counters do not establish child-provider usage |
<!-- markdownlint-enable MD013 -->

For Rosterloom launcher and updater issues, see [troubleshooting](troubleshooting.md).
For Codex behavior, start with the official documentation in section 2.


### TTFT and tokens per second

Usage counts alone do not provide generation speed. Whole-turn time includes
tools, waits, reasoning, and transport; overlapping tool durations cannot simply
be subtracted to recover model time. SSE-event processing duration is not
time-between-generated-tokens, and streamed chunks are not one token each.

Where available, collect request-matched model timing and actual usage. Label
request-average output throughput, decode speed, and estimated visible-text
speed separately. Output usage includes hidden generated content. A live text
estimate is provisional; a final reported token count does not retroactively
make its live visible-text estimate exact. Do not promise a 90% accuracy level
without a defined reference, scope, and error measurement.

The existing app-server exposes `thread/tokenUsage/updated`; it is a better
live accounting route than rescanning entire JSONL/SQLite files every few
milliseconds. Timing telemetry availability must be checked separately. OTel
export is opt-in and defaults to disabled; do not change export destinations
or prompt logging merely to answer a usage question.

## 8. Validate a fix and report honestly

For a causal before/after test, use the same starting history, model, effort,
instructions/tool inventory, and scripted actions, with known source/installed
identities. Record cold/warm cache conditions and run boundaries. Compare input
growth per action, serialized payload bounds, compaction events, completeness
of retrieved evidence, and behavioral correctness. Do not infer percentage
savings by comparing a fresh chat with a long retained conversation.

Keep the investigation small: one selected rollout read, small schema/content
queries, compact native history projections, and focused source reads. Preserve
raw evidence locally when needed. Report the observed fields and counts.
Keep identifiers, authentication data and private conversations out of
public reports.

An agent's final diagnostic report should identify:

1. Exact target and observation time/model/source or app identity.
2. Primary files/record fields and the calculation's scope/coverage.
3. Observed values and supported explanation; assumptions labeled separately.
4. Missing data, incomplete records, and the smallest resolving check.
5. Proposed/implemented changes and distinct source/test/installed proof.

Keep diagnostic files in a private local directory and remove them when no
longer needed.
