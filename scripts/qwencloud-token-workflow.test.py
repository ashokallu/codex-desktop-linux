#!/usr/bin/env python3
"""Offline checks for credential handling and answer-only stream timing."""
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

SCRIPT = Path(__file__).with_name("qwencloud-token-workflow.py")
SPEC = importlib.util.spec_from_file_location("qwencloud_workflow", SCRIPT)
workflow = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(workflow)


def observed(*, status="completed", final="Hello!", total=8, interleaved=False):
    events = [
        {"type": "response.created"},
        {"type": "response.reasoning_text.delta", "delta": "Plan"},
        {"type": "response.output_text.delta", "delta": "Hello"},
    ]
    if interleaved:
        events.append({"type": "response.reasoning_text.delta", "delta": "More"})
    events += [
        {"type": "response.output_text.delta", "delta": "!"},
        {"type": "response.output_text.done", "text": "Hello!"},
        {"type": "response." + status, "response": {
            "status": status, "model": "qwen3.8-max",
            "output": [{"type": "message", "content": [{"type": "output_text", "text": final}]}],
            "usage": {"input_tokens": 3, "output_tokens": 5, "total_tokens": total,
                      "output_tokens_details": {"reasoning_tokens": 3}},
        }},
    ]
    source = io.BytesIO(b"".join(b"data: " + json.dumps(e).encode() + b"\n\n" for e in events))
    now = [0.0]
    def elapsed():
        now[0] += 0.1
        return now[0]
    return workflow.observe_stream(source, elapsed, 30)


class WorkflowTests(unittest.TestCase):
    def test_complete_dotted_key_is_not_truncated(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "key"
            path.write_text("sk-sp-v1.example.segment-with_underscores\n")
            path.chmod(0o600)
            self.assertEqual(workflow.read_key(path), "sk-sp-v1.example.segment-with_underscores")

    def test_unsafe_key_file_and_symlink_fail_without_echoing_secret(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "key"
            path.write_text("sk-sp-private-canary")
            path.chmod(0o644)
            with self.assertRaises(ValueError) as raised:
                workflow.read_key(path)
            self.assertNotIn("private-canary", str(raised.exception))
            path.chmod(0o600)
            link = Path(directory) / "link"
            link.symlink_to(path)
            with self.assertRaises(ValueError):
                workflow.read_key(link)

    def test_timing_starts_at_answer_text_and_keeps_reasoning_separate(self):
        data, answer = observed()
        self.assertTrue(data["valid"])
        self.assertEqual(answer, "Hello!")
        self.assertEqual(data["answer_native_tokens"], 2)
        self.assertEqual(data["reasoning_tokens"], 3)
        reason_time = next(e["t_s"] for e in data["events"] if e["type"] == "response.reasoning_text.delta")
        self.assertGreater(data["first_text_s"], reason_time)
        self.assertGreater(data["post_first_chunk_s"], 0)

    def test_mismatched_completion_and_bad_usage_are_rejected(self):
        self.assertFalse(observed(final="Different answer")[0]["valid"])
        self.assertFalse(observed(total=999)[0]["valid"])

    def test_incomplete_and_interleaved_reasoning_are_rejected(self):
        self.assertFalse(observed(status="incomplete")[0]["valid"])
        self.assertFalse(observed(interleaved=True)[0]["valid"])

    def test_plan_needs_no_credential_or_tokenizer_and_has_no_region_override(self):
        result = subprocess.run([sys.executable, str(SCRIPT), "--plan", "--key-file", "/absent/key"],
                                capture_output=True, text=True, check=True)
        plan = json.loads(result.stdout)
        self.assertEqual(plan["planned_calls"], 24)
        self.assertEqual(plan["profile"]["endpoint"],
                         "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/responses")
        self.assertEqual(plan["profile"]["effort"], "low")
        maximum = subprocess.run([sys.executable, str(SCRIPT), "--plan", "--effort", "max", "--key-file", "/absent/key"],
                                 capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(maximum.stdout)["profile"]["effort"], "max")

    def test_probe_sends_complete_key_to_fixed_host_and_keeps_artifacts_secret_free(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            key = "sk-sp-v1.private.canary"
            key_path = base / "key"
            key_path.write_text(key)
            key_path.chmod(0o600)
            spec = base / "request.json"
            workflow.write_json(spec, {"id": "fixture", "timeout_s": 30,
                                      "payload": {"model": "qwen3.8-max", "input": "Say OK", "stream": True}})
            terminal = {"status": "completed", "model": "qwen3.8-max",
                        "output": [{"type": "message", "content": [{"type": "output_text", "text": "OK"}]}],
                        "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}}
            events = [{"type": "response.output_text.delta", "delta": "OK"},
                      {"type": "response.output_text.done", "text": "OK"},
                      {"type": "response.completed", "response": terminal}]
            response = io.BytesIO(b"".join(b"data: " + json.dumps(e).encode() + b"\n" for e in events))
            response.status = 200
            response.getheader = lambda name: "text/event-stream"
            connection = Mock()
            connection.getresponse.return_value = response
            tokenizer = types.SimpleNamespace(get_encoding=lambda name: types.SimpleNamespace(encode=lambda text, **kw: list(text)))
            with patch.dict(sys.modules, {"tiktoken": tokenizer}), patch.object(
                    workflow.http.client, "HTTPSConnection", return_value=connection) as factory:
                workflow.probe(spec, key_path)
            self.assertEqual(factory.call_args.args[0], "token-plan.maas.qwencloudapi.com")
            self.assertEqual(connection.request.call_args.args[:2], ("POST", "/compatible-mode/v1/responses"))
            self.assertEqual(connection.request.call_args.kwargs["headers"]["Authorization"], "Bearer " + key)
            result = json.loads((base / "result.json").read_text())
            self.assertTrue(result["valid"])
            self.assertNotIn(key, (base / "result.json").read_text())
            self.assertEqual((base / "answer.txt").read_text(), "OK")

    def test_resume_skips_completed_calls_and_rejects_a_different_plan(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            key_path = base / "key"
            key_path.write_text("sk-sp-v1.private.canary")
            key_path.chmod(0o600)
            args = types.SimpleNamespace(output=base, resume=True, key_file=key_path,
                                         effort="low", repeats=2, timeout=180)
            planned = workflow.profile(args)
            workflow.write_json(base / "method.json", {"profile": planned})
            records = [{"probe_id": f"{w}-{m}-{r}"} for w in workflow.PROMPTS
                       for m in workflow.MODELS for r in (1, 2)]
            (base / "records.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
            tokenizer = types.SimpleNamespace(get_encoding=lambda name: types.SimpleNamespace(encode=lambda text: []))
            with patch.dict(sys.modules, {"tiktoken": tokenizer}), patch.object(
                    workflow.subprocess, "run", side_effect=AssertionError("Must not repeat provider calls")), patch.object(
                    workflow, "summarize") as summary:
                workflow.run(args)
                summary.assert_called_once_with(base)
                args.effort = "medium"
                with self.assertRaisesRegex(ValueError, "same model, effort"):
                    workflow.run(args)


if __name__ == "__main__":
    unittest.main()
