#!/usr/bin/env python3
"""Measure QwenCloud Singapore Token Plan streams without exposing credentials."""
import argparse
import datetime
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import ssl
import stat
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
HOST = "token-plan.maas.qwencloudapi.com"
API_PATH = "/compatible-mode/v1/responses"
MODELS = ("qwen3.8-max", "qwen3.8-flash", "deepseek-v4.1-flash-1017", "glm-5.3")
PROMPTS = {
    "trivial": "Reply with exactly OK and nothing else.",
    "short-prose": "In 150 to 180 words of ordinary English prose, explain why a task queue needs retry limits and idempotent workers. Answer directly, without a list or code.",
    "long-prose": "Write a detailed technical article in ordinary English prose about designing a reliable background task queue for a web application. Write 2400 to 2600 words, in 28 substantial paragraphs. Cover delivery guarantees, idempotency keys, database transactions, retry limits, exponential backoff, dead-letter queues, visibility timeouts, worker crashes, cancellation, scheduling, observability, testing, capacity planning, security, and recovery. Explain concrete tradeoffs and examples. Do not use code, tables, numbered lists, repetitive filler, or a prefatory outline. Start the article immediately and finish the full article in this response. Do not stop at a summary or ask to continue.",
}


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def read_key(path):
    """Read the complete token, including dots; never include it in errors."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) not in (0o400, 0o600):
                raise ValueError()
            raw = source.read(4097)
        key = raw.decode("ascii").strip()
        if len(raw) > 4096 or not key.startswith("sk-sp-") or any(c.isspace() for c in key):
            raise ValueError()
        return key
    except (OSError, ValueError, UnicodeError):
        raise ValueError("Use an owned, regular, nonsymlink 0600/0400 file containing one complete Token Plan key") from None


def text_of(response):
    return "".join(part.get("text", "") for item in response.get("output", [])
                   if item.get("type") == "message" for part in item.get("content", [])
                   if part.get("type") == "output_text")


def observe_stream(response, elapsed, timeout_s):
    parts, events = [], []
    terminal, done_text = {}, None
    first_text = last_text = last_reason = None
    size = 0
    while True:
        line = response.readline(131073)
        if not line:
            break
        size += len(line)
        if elapsed() > timeout_s or size > 4 * 1024 * 1024 or len(line) > 131072:
            raise ValueError("Stream exceeded its time or size bound")
        if not line.startswith(b"data:"):
            continue
        data = line[5:].strip()
        if not data or data == b"[DONE]":
            continue
        event = json.loads(data)
        kind, now = event.get("type", "unknown"), elapsed()
        events.append({"type": kind, "t_s": now, "delta_chars": len(event.get("delta", ""))})
        if kind == "response.output_text.delta" and event.get("delta"):
            first_text = now if first_text is None else first_text
            last_text = now
            parts.append(event["delta"])
        elif kind == "response.reasoning_text.delta" and event.get("delta"):
            last_reason = now
        elif kind == "response.output_text.done":
            done_text = event.get("text")
        elif kind in ("response.completed", "response.failed", "response.incomplete"):
            terminal = event.get("response", {})
            break
        elif kind == "error":
            raise ValueError("Provider returned a stream error")
    answer = "".join(parts)
    usage = terminal.get("usage", {})
    reasoning = usage.get("output_tokens_details", {}).get("reasoning_tokens", 0)
    total_output = usage.get("output_tokens", 0)
    identities = {
        "stream_equals_completed_text": bool(answer) and answer == text_of(terminal),
        "stream_equals_output_text_done": bool(answer) and answer == done_text,
        "usage_total_equals_input_plus_output": bool(usage) and usage.get("total_tokens") == usage.get("input_tokens", 0) + total_output,
        "valid_token_partition": isinstance(reasoning, int) and isinstance(total_output, int) and 0 <= reasoning <= total_output,
        "reasoning_before_answer": last_reason is None or (first_text is not None and last_reason <= first_text),
        "timing_order": first_text is not None and first_text <= last_text <= events[-1]["t_s"],
    }
    return {
        "status": terminal.get("status"), "response_model": terminal.get("model"),
        "usage": usage, "reasoning_tokens": reasoning,
        "answer_native_tokens": total_output - reasoning,
        "first_text_s": first_text, "last_text_s": last_text,
        "post_first_chunk_s": last_text - first_text if first_text is not None else None,
        "identities": identities, "events": events,
        "valid": terminal.get("status") == "completed" and all(identities.values()),
    }, answer


def probe(spec_path, key_path):
    import tiktoken
    encoder = tiktoken.get_encoding("o200k_base")
    spec = json.loads(spec_path.read_text())
    key = read_key(key_path)
    result, answer = {"id": spec["id"], "http": None, "valid": False}, ""
    wire = json.dumps(spec["payload"], separators=(",", ":")).encode()
    result["request_sha256"] = hashlib.sha256(wire).hexdigest()
    started = time.perf_counter()
    conn = http.client.HTTPSConnection(HOST, timeout=45, context=ssl.create_default_context())
    try:
        conn.request("POST", API_PATH, body=wire, headers={"Authorization": "Bearer " + key,
                     "Content-Type": "application/json", "Accept": "text/event-stream"})
        response = conn.getresponse()
        result["http"] = response.status
        if response.status != 200 or "text/event-stream" not in (response.getheader("Content-Type") or ""):
            # Retain classification only; provider error bodies can echo request credentials.
            result["error"] = "Expected HTTP 200 and a streaming response"
        else:
            observed, answer = observe_stream(response, lambda: time.perf_counter() - started, spec["timeout_s"])
            result.update(observed)
    except Exception as error:
        result["error"] = type(error).__name__ + ": request or stream validation failed"
    finally:
        conn.close()
        result["client_total_s"] = time.perf_counter() - started
    result["answer_ref_tokens"] = len(encoder.encode(answer, disallowed_special=()))
    result["answer_sha256"] = hashlib.sha256(answer.encode()).hexdigest()
    destination = spec_path.parent
    if key in answer or key in json.dumps(result):
        raise ValueError("Credential detected in response; artifact withheld")
    (destination / "answer.txt").write_text(answer)
    write_json(destination / "result.json", result)


def profile(args):
    return {"version": 1, "endpoint": "https://" + HOST + API_PATH, "models": list(MODELS),
            "effort": args.effort, "repeats": args.repeats, "timeout_s": args.timeout,
            "tokenizer": "o200k_base", "prompts": PROMPTS,
            "budgets": {"trivial": 256, "short-prose": 2048, "long-prose": 6000,
                        "deepseek_long_prose": 12000}}


def summarize(output):
    records = [json.loads(line) for line in (output / "records.jsonl").read_text().splitlines() if line.strip()]
    long_records = [r for r in records if r["workload"] == "long-prose"]
    selected = output / "long-prose.records.jsonl"
    selected.write_text("".join(json.dumps(r) + "\n" for r in long_records))
    if not long_records:
        raise ValueError("No complete long-prose probes are available")
    reporter = ROOT / "scripts/throughput-report.mjs"
    for name, flags in (("report.txt", []), ("report.json", ["--json"])):
        completed = subprocess.run(["node", str(reporter), str(selected), *flags], capture_output=True, text=True, check=True)
        (output / name).write_text(completed.stdout)
    print((output / "report.txt").read_text(), end="")
    method = json.loads((output / "method.json").read_text())
    expected = len(MODELS) * len(PROMPTS) * method["profile"]["repeats"]
    if len(records) != expected or any(r["answer_ref_tokens"] < 2000 for r in long_records):
        raise ValueError("Matrix incomplete or long answers below 2000 reference tokens; rates remain provisional")


def run(args):
    import tiktoken
    planned = profile(args)
    output = args.output.resolve()
    if args.resume:
        method = json.loads((output / "method.json").read_text())
        if method["profile"] != planned:
            raise ValueError("Resume requires the same model, effort, workload, budgets and repeat plan")
    else:
        output.mkdir(parents=True, mode=0o700, exist_ok=False)
        method = {"created_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                  "profile": planned, "tiktoken_version": tiktoken.__version__,
                  "reporter_sha256": hashlib.sha256((ROOT / "scripts/throughput-report.mjs").read_bytes()).hexdigest()}
        write_json(output / "method.json", method)
    read_key(args.key_file)
    tiktoken.get_encoding("o200k_base").encode("Tokenizer readiness check")
    records_path = output / "records.jsonl"
    records = [json.loads(line) for line in records_path.read_text().splitlines() if line.strip()] if records_path.exists() else []
    done = {r["probe_id"] for r in records}
    for workload, prompt in PROMPTS.items():
        for repeat in range(1, args.repeats + 1):
            for model in (MODELS if repeat % 2 else reversed(MODELS)):
                ident = f"{workload}-{model}-{repeat}"
                if ident in done:
                    continue
                attempt = 1
                while (output / f"{ident}.attempt-{attempt}").exists():
                    attempt += 1
                destination = output / f"{ident}.attempt-{attempt}"
                destination.mkdir(mode=0o700)
                budget = planned["budgets"][workload]
                if workload == "long-prose" and model == "deepseek-v4.1-flash-1017":
                    budget = planned["budgets"]["deepseek_long_prose"]
                spec = {"id": ident, "timeout_s": args.timeout, "payload": {
                    "model": model, "input": prompt, "stream": True,
                    "reasoning": {"effort": args.effort}, "max_output_tokens": budget}}
                spec_path = destination / "request.json"
                write_json(spec_path, spec)
                started = time.perf_counter()
                child = subprocess.run([sys.executable, __file__, "--_probe", str(spec_path), str(args.key_file.resolve())],
                                       capture_output=True, timeout=args.timeout + 60)
                wall = time.perf_counter() - started
                result_path = destination / "result.json"
                if child.returncode or not result_path.exists():
                    raise ValueError("Probe failed; inspect the retained attempt before resuming: " + ident)
                data = json.loads(result_path.read_text())
                data["wall_s"] = wall
                write_json(result_path, data)
                if not data["valid"] or wall < data["client_total_s"]:
                    raise ValueError("Incomplete or invalid probe retained; no further calls sent: " + ident)
                record = {"label": f"{model} ({args.effort})", "workload": workload, "probe_id": ident,
                          "attempt_dir": destination.name, "answer_ref_tokens": data["answer_ref_tokens"],
                          "answer_native_tokens": data["answer_native_tokens"], "reasoning_tokens": data["reasoning_tokens"],
                          "ttft_s": data["first_text_s"], "post_first_chunk_s": data["post_first_chunk_s"],
                          "round_trip_s": data["last_text_s"], "wall_s": wall}
                records.append(record)
                records_path.write_text("".join(json.dumps(r) + "\n" for r in records))
                print(json.dumps({"complete": ident, "answer_ref_tokens": record["answer_ref_tokens"],
                                  "first_text_s": round(record["ttft_s"], 3)}), flush=True)
    summarize(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="New private results directory; existing directories require --resume or --summarize")
    parser.add_argument("--key-file", type=Path, help="Defaults to QWENCLOUD_API_KEY in the selected app's provider-key directory")
    parser.add_argument("--effort", choices=("low", "medium", "xhigh", "max"), default="low")
    parser.add_argument("--repeats", type=int, choices=range(2, 11), default=2)
    parser.add_argument("--timeout", type=int, default=180, help="Per-request elapsed ceiling in seconds, 30–900")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--plan", action="store_true", help="Print the bounded plan without reading credentials or contacting the API")
    mode.add_argument("--resume", action="store_true", help="Skip completed probes in an existing matching run")
    mode.add_argument("--summarize", action="store_true", help="Recompute local reports without reading credentials or contacting the API")
    args = parser.parse_args()
    if not 30 <= args.timeout <= 900:
        parser.error("--timeout must be between 30 and 900")
    if args.plan:
        print(json.dumps({"profile": profile(args), "planned_calls": len(MODELS) * len(PROMPTS) * args.repeats}, indent=2))
        return
    if args.output is None:
        parser.error("--output is required")
    if args.summarize:
        summarize(args.output)
    else:
        if args.key_file is None:
            app_id = os.environ.get("CODEX_LINUX_APP_ID") or "rosterloom"
            if not re.fullmatch(r"[A-Za-z0-9._-]+", app_id) or app_id in {".", ".."}:
                parser.error("Invalid Desktop application ID")
            config_home = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
            args.key_file = config_home / app_id / "provider-keys" / "QWENCLOUD_API_KEY"
        run(args)


if __name__ == "__main__":
    try:
        if len(sys.argv) == 4 and sys.argv[1] == "--_probe":
            probe(Path(sys.argv[2]), Path(sys.argv[3]))
        else:
            main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
