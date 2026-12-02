#!/usr/bin/env python3
"""Focused security and lifecycle tests for the model-free Muse controller."""

from __future__ import annotations

import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import uuid


MODULE_PATH = Path(__file__).with_name("muse_work.py")
SPEC = importlib.util.spec_from_file_location("muse_work", MODULE_PATH)
assert SPEC and SPEC.loader
muse_work = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = muse_work
SPEC.loader.exec_module(muse_work)


FAKE_READINESS = r'''#!/usr/bin/env python3
import os
from pathlib import Path
import sys
if os.environ.get("FAKE_READINESS_FAIL") == "1":
    print("readiness failed", file=sys.stderr)
    raise SystemExit(9)
log = Path(os.environ["FAKE_LOG_ROOT"]) / "readiness.jsonl"
with log.open("a", encoding="utf-8") as handle:
    handle.write(__import__("json").dumps({"worktree": sys.argv[1]}) + "\n")
'''


FAKE_CLEANER = r'''#!/usr/bin/env python3
import os
from pathlib import Path
import shutil
import sys
if os.environ.get("FAKE_CLEANER_FAIL") == "1":
    print("cleaner failed", file=sys.stderr)
    raise SystemExit(8)
target = Path(sys.argv[sys.argv.index("--run") + 1])
shutil.rmtree(target)
print(f"removed {target.name}")
'''


FAKE_WRAPPER = r'''#!/usr/bin/env python3
import json
import os
from pathlib import Path
import subprocess
import sys

args = sys.argv[1:]
def option(name):
    return args[args.index(name) + 1]

root = Path(os.environ["FAKE_REPO_ROOT"])
role = option("--role")
worktree = Path(option("--worktree-existing") if role == "workhorse" else option("--target-existing"))
prompt = Path(option("--prompt-file")).read_text(encoding="utf-8")
contexts = [Path(args[index + 1]) for index, value in enumerate(args) if value == "--context-file"]
pre_head = subprocess.check_output(["git", "-C", str(worktree), "rev-parse", "HEAD"], text=True).strip()
if role == "workhorse" and os.environ.get("FAKE_WRAPPER_EDIT") == "1":
    (worktree / "muse-change.txt").write_text("created by fake Muse\n", encoding="utf-8")
post_head = subprocess.check_output(["git", "-C", str(worktree), "rev-parse", "HEAD"], text=True).strip()
status = subprocess.check_output(
    ["git", "-C", str(worktree), "status", "--porcelain=v1", "--untracked-files=all"],
    text=True,
)
run_dir = root / "tmp/codex-claude/calls" / f"20260903T140000Z-muse-{option('--title')}-{os.getpid()}"
run_dir.mkdir(parents=True, mode=0o700)
result = os.environ.get("FAKE_RESULT", "Muse fake result\n")
(run_dir / "final.md").write_text(result, encoding="utf-8")
(run_dir / "events.jsonl").write_text('{"private":"raw-event"}\n', encoding="utf-8")
(run_dir / "final.stderr.log").write_text("", encoding="utf-8")
mode = os.environ.get("FAKE_WRAPPER_MODE", "success")
returncode = 7 if mode == "failure" else 0
outcome = "failed" if returncode else "completed"
manifest = {
    "outcome": outcome,
    "exit_code": returncode,
    "muse_exit_code": returncode,
    "role": role,
    "read_only": role != "workhorse",
    "shell_enabled": role == "workhorse",
    "model_requested": option("--model"),
    "model_observed": option("--model"),
    "provider_observed": "meta",
    "pre_head": pre_head,
    "post_head": post_head,
    "pre_changed_file_count": 0,
    "post_changed_file_count": len(status.splitlines()),
    "terminal": "completed" if not returncode else "failed",
    "validation_error": "" if not returncode else "fake failure",
    "writer_release": {"kind": "atomic_worktree_lease", "released": True},
    "sandbox": {"version": "fake"},
    "telemetry": {"event_count": 1},
    "worktree_observed_matches_expected": os.environ.get("FAKE_WORKTREE_OBSERVED", "1") == "1",
    "artifacts": {
        "output": "final.md",
        "events": "events.jsonl",
        "stderr": "final.stderr.log",
        "manifest": "run.json",
    },
}
(run_dir / "run.json").write_text(json.dumps(manifest), encoding="utf-8")
leaked = [key for key in ("GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT_TOKEN", "COPILOT_GITHUB_TOKEN", "META_API_KEY") if key in os.environ]
log = Path(os.environ["FAKE_LOG_ROOT"]) / "wrapper.jsonl"
with log.open("a", encoding="utf-8") as handle:
    handle.write(json.dumps({
        "args": args,
        "role": role,
        "worktree": str(worktree),
        "leaked": leaked,
        "fresh_turn": "fresh private Muse turn" in prompt,
        "followup": "second instruction" in prompt,
        "context_count": len(contexts),
        "context_bytes": sum(path.stat().st_size for path in contexts),
    }) + "\n")
if mode == "malformed":
    print("not-an-artifact-path")
    raise SystemExit(0)
if returncode:
    print(f"Muse call failed (exit 7). Run manifest: {run_dir / 'run.json'}; events: {run_dir / 'events.jsonl'}; stderr: {run_dir / 'final.stderr.log'}", file=sys.stderr)
    raise SystemExit(returncode)
print(run_dir / "final.md")
'''


FAKE_GH = r'''#!/usr/bin/env python3
from pathlib import Path
import os
print(Path(os.environ["FAKE_GH_METADATA"]).read_text(encoding="utf-8"), end="")
'''


class MuseWorkTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.base = Path(self.temporary.name)
        self.root = self.base / "repo"
        self.origin = self.base / "origin.git"
        self.root.mkdir()
        self.run_cmd(["git", "init", "-q", "-b", "main", str(self.root)], cwd=self.base)
        self.run_cmd(["git", "config", "user.email", "muse-test@example.invalid"])
        self.run_cmd(["git", "config", "user.name", "Muse test"])
        (self.root / "README.md").write_text("base\n", encoding="utf-8")
        self.run_cmd(["git", "add", "README.md"])
        self.run_cmd(["git", "commit", "-qm", "base"])
        self.base_sha = self.git_text("rev-parse", "HEAD")
        self.run_cmd(["git", "init", "-q", "--bare", str(self.origin)], cwd=self.base)
        self.run_cmd(["git", "remote", "add", "origin", str(self.origin)])
        self.run_cmd(["git", "push", "-q", "-u", "origin", "main"])
        self.run_cmd(["git", "switch", "-qc", "feature"])
        (self.root / "feature.txt").write_text("feature\n", encoding="utf-8")
        self.run_cmd(["git", "add", "feature.txt"])
        self.run_cmd(["git", "commit", "-qm", "feature"])
        self.head_sha = self.git_text("rev-parse", "HEAD")
        self.run_cmd(["git", "push", "-q", "origin", "feature"])
        self.run_cmd(
            ["git", "update-ref", "refs/pull/7/head", self.head_sha], cwd=self.origin
        )
        self.run_cmd(["git", "switch", "-q", "main"])
        scripts = self.root / "scripts/harness"
        scripts.mkdir(parents=True)
        self.wrapper = scripts / "agent-call-muse.sh"
        self.readiness = scripts / "prepare-worktree-readiness.sh"
        self.cleaner = scripts / "clean-agent-call-muse.sh"
        self.gh = scripts / "fake-gh"
        for path, body in (
            (self.wrapper, FAKE_WRAPPER),
            (self.readiness, FAKE_READINESS),
            (self.cleaner, FAKE_CLEANER),
            (self.gh, FAKE_GH),
        ):
            path.write_text(body, encoding="utf-8")
            path.chmod(0o700)
        self.log_root = self.root / "tmp/fake-log"
        self.log_root.mkdir(parents=True)
        self.metadata_path = self.log_root / "gh.json"
        self.write_metadata()
        self.environment = mock.patch.dict(
            os.environ,
            {
                "FAKE_REPO_ROOT": str(self.root),
                "FAKE_LOG_ROOT": str(self.log_root),
                "FAKE_GH_METADATA": str(self.metadata_path),
            },
            clear=False,
        )
        self.environment.start()
        self.controller = muse_work.MuseWorkController(
            self.root,
            wrapper=self.wrapper,
            readiness=self.readiness,
            cleaner=self.cleaner,
            gh_bin=str(self.gh),
        )

    def tearDown(self) -> None:
        self.environment.stop()
        self.temporary.cleanup()

    def run_cmd(self, argv: list[str], *, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            argv,
            cwd=cwd or self.root,
            check=True,
            text=True,
            capture_output=True,
        )

    def git_text(self, *args: str) -> str:
        return self.run_cmd(["git", *args]).stdout.strip()

    def write_metadata(self) -> None:
        self.metadata_path.write_text(
            json.dumps(
                {
                    "number": 7,
                    "url": "https://example.invalid/pull/7",
                    "title": "Untrusted PR title",
                    "state": "OPEN",
                    "headRefName": "feature",
                    "headRefOid": self.head_sha,
                    "baseRefName": "main",
                    "baseRefOid": self.base_sha,
                }
            ),
            encoding="utf-8",
        )

    def wrapper_log(self) -> list[dict[str, object]]:
        path = self.log_root / "wrapper.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]

    def only_run_id(self) -> str:
        runs = list((self.root / "tmp/muse-work/runs").iterdir())
        self.assertEqual(len(runs), 1)
        return runs[0].name

    def test_task_binds_exact_worktree_and_strips_credentials(self) -> None:
        with mock.patch.dict(
            os.environ,
            {"FAKE_WRAPPER_EDIT": "1", "GH_TOKEN": "do-not-leak", "META_API_KEY": "no"},
            clear=False,
        ):
            manifest = self.controller.task("make one file", base="HEAD", wrapper_options=self.options())
        self.assertEqual(manifest["state"], "muse_completed")
        self.assertEqual(manifest["target_sha"], self.base_sha)
        self.assertEqual(manifest["expected_target"]["dirty"]["changed_files"], ["muse-change.txt"])
        invocation = self.wrapper_log()[0]
        self.assertEqual(invocation["leaked"], [])
        self.assertNotIn("make one file", invocation["args"])
        self.assertFalse(any((self.root / "tmp/codex-claude/calls").iterdir()))

    def test_resume_is_exact_fresh_private_turn_without_session_flags(self) -> None:
        manifest = self.controller.task("first instruction", base="HEAD", wrapper_options=self.options())
        resumed = self.controller.resume(
            manifest["run_id"], "second instruction", wrapper_options=self.options()
        )
        self.assertEqual(resumed["run_id"], manifest["run_id"])
        self.assertEqual(len(resumed["attempts"]), 2)
        invocation = self.wrapper_log()[-1]
        self.assertTrue(invocation["fresh_turn"])
        self.assertTrue(invocation["followup"])
        for forbidden in ("--resume", "--session-alias", "--lane", "--allow-unsafe-latest"):
            self.assertNotIn(forbidden, invocation["args"])

    def test_concurrent_resume_fails_without_stealing_the_lease(self) -> None:
        manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        directory = self.controller.run_dir(manifest["run_id"])
        with muse_work.FileLease(directory / "lease.lock", "Muse run"):
            with self.assertRaisesRegex(muse_work.MuseWorkError, "already owned"):
                self.controller.resume(
                    manifest["run_id"], "second instruction", wrapper_options=self.options()
                )

    def test_resume_recovers_persisted_running_state_after_target_check(self) -> None:
        manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        directory = self.controller.run_dir(manifest["run_id"])
        manifest["state"] = "running"
        manifest["attempts"][-1]["state"] = "running"
        self.controller.save_manifest(directory, manifest)
        resumed = self.controller.resume(
            manifest["run_id"], "second instruction", wrapper_options=self.options()
        )
        self.assertEqual(resumed["attempts"][0]["state"], "interrupted")
        self.assertEqual(resumed["attempts"][1]["state"], "completed")

    def test_resume_refuses_a_still_running_exact_wrapper(self) -> None:
        manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        directory = self.controller.run_dir(manifest["run_id"])
        manifest["state"] = "running"
        manifest["attempts"][-1]["state"] = "running"
        self.controller.save_manifest(directory, manifest)
        with mock.patch.object(
            self.controller, "exact_wrapper_process_is_alive", return_value=True
        ):
            with self.assertRaisesRegex(muse_work.MuseWorkError, "refusing to steal"):
                self.controller.resume(
                    manifest["run_id"], "second instruction", wrapper_options=self.options()
                )

    def test_resume_refuses_content_sensitive_target_drift(self) -> None:
        manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        worktree = Path(manifest["worktree"])
        (worktree / "unexpected.txt").write_text("drift\n", encoding="utf-8")
        with self.assertRaisesRegex(muse_work.MuseWorkError, "drifted"):
            self.controller.resume(
                manifest["run_id"], "second instruction", wrapper_options=self.options()
            )

    def test_resume_refuses_retained_objective_content_drift(self) -> None:
        manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        directory = self.controller.run_dir(manifest["run_id"])
        (directory / "objective.md").write_text("changed\n", encoding="utf-8")
        with self.assertRaisesRegex(muse_work.MuseWorkError, "recorded content"):
            self.controller.resume(
                manifest["run_id"], "second instruction", wrapper_options=self.options()
            )

    def test_resume_refuses_retained_result_content_drift(self) -> None:
        manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        directory = self.controller.run_dir(manifest["run_id"])
        (directory / "result.md").write_text("changed\n", encoding="utf-8")
        with self.assertRaisesRegex(muse_work.MuseWorkError, "recorded content"):
            self.controller.resume(
                manifest["run_id"], "second instruction", wrapper_options=self.options()
            )

    def test_cleanup_removes_clean_owned_worktree_and_exact_state(self) -> None:
        manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        worktree = Path(manifest["worktree"])
        directory = self.controller.run_dir(manifest["run_id"])
        self.controller.cleanup(manifest["run_id"])
        self.assertFalse(worktree.exists())
        self.assertFalse(directory.exists())

    def test_cleanup_refuses_dirty_worktree(self) -> None:
        with mock.patch.dict(os.environ, {"FAKE_WRAPPER_EDIT": "1"}, clear=False):
            manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        with self.assertRaisesRegex(muse_work.MuseWorkError, "dirty worktree"):
            self.controller.cleanup(manifest["run_id"])
        self.assertTrue(self.controller.run_dir(manifest["run_id"]).exists())

    def test_cleanup_handles_a_clean_worktree_whose_readiness_failed(self) -> None:
        with mock.patch.dict(os.environ, {"FAKE_READINESS_FAIL": "1"}, clear=False):
            with self.assertRaises(muse_work.MuseWorkError):
                self.controller.task("first", base="HEAD", wrapper_options=self.options())
        run_id = self.only_run_id()
        _, manifest = self.controller.load_manifest(run_id)
        worktree = Path(manifest["worktree"])
        self.controller.cleanup(run_id)
        self.assertFalse(worktree.exists())
        self.assertFalse(self.controller.run_dir(run_id).exists())

    def test_pr_uses_complete_packet_and_discards_raw_evidence(self) -> None:
        manifest = self.controller.pr(7, "review it", wrapper_options=self.options())
        invocation = self.wrapper_log()[0]
        self.assertEqual(invocation["role"], "reviewer")
        self.assertGreaterEqual(invocation["context_count"], 2)
        self.assertGreater(invocation["context_bytes"], 0)
        self.assertEqual(list((self.root / "tmp/muse-work/transient").iterdir()), [])
        run_files = {path.name for path in self.controller.run_dir(manifest["run_id"]).iterdir()}
        self.assertNotIn("events.jsonl", run_files)
        self.assertFalse(any((self.root / "tmp/codex-claude/calls").iterdir()))

    def test_cleanup_does_not_remove_a_reused_canonical_pr_worktree(self) -> None:
        first = self.controller.pr(7, "first review", wrapper_options=self.options())
        second = self.controller.pr(7, "second review", wrapper_options=self.options())
        self.assertTrue(first["owned_worktree"])
        self.assertFalse(second["owned_worktree"])
        worktree = Path(second["worktree"])
        self.controller.cleanup(second["run_id"])
        self.assertTrue(worktree.exists())
        self.controller.cleanup(first["run_id"])
        self.assertFalse(worktree.exists())

    def test_cleanup_owner_refuses_while_reused_run_references_worktree(self) -> None:
        first = self.controller.pr(7, "first review", wrapper_options=self.options())
        second = self.controller.pr(7, "second review", wrapper_options=self.options())
        with self.assertRaisesRegex(muse_work.MuseWorkError, "still referenced"):
            self.controller.cleanup(first["run_id"])
        self.controller.cleanup(second["run_id"])
        self.controller.cleanup(first["run_id"])
        self.assertFalse(Path(first["worktree"]).exists())

    def test_pr_fails_before_muse_when_complete_packet_is_oversized(self) -> None:
        self.run_cmd(["git", "switch", "-q", "feature"])
        (self.root / "large.txt").write_text("x" * (muse_work.MAX_CONTEXT_BYTES + 1024), encoding="utf-8")
        self.run_cmd(["git", "add", "large.txt"])
        self.run_cmd(["git", "commit", "-qm", "large PR"])
        self.head_sha = self.git_text("rev-parse", "HEAD")
        self.run_cmd(["git", "push", "-q", "--force", "origin", "feature"])
        self.run_cmd(["git", "update-ref", "refs/pull/7/head", self.head_sha], cwd=self.origin)
        self.run_cmd(["git", "switch", "-q", "main"])
        self.write_metadata()
        with self.assertRaisesRegex(muse_work.MuseWorkError, "4 MiB context limit"):
            self.controller.pr(7, "review it", wrapper_options=self.options())
        self.assertEqual(self.wrapper_log(), [])
        self.assertEqual(list((self.root / "tmp/muse-work/transient").iterdir()), [])

    def test_malformed_wrapper_output_is_not_discovered_by_recency(self) -> None:
        with mock.patch.dict(os.environ, {"FAKE_WRAPPER_MODE": "malformed"}, clear=False):
            with self.assertRaisesRegex(muse_work.MuseWorkError, "wrapper artifact"):
                self.controller.task("first", base="HEAD", wrapper_options=self.options())
        directory = self.controller.run_dir(self.only_run_id())
        manifest = json.loads((directory / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["state"], "failed")
        self.assertIsNone(manifest["pending_wrapper_run"])
        self.assertFalse(any((self.root / "tmp/codex-claude/calls").iterdir()))

    def test_wrapper_failure_retains_bounded_diagnostic_not_success_assertion(self) -> None:
        with mock.patch.dict(
            os.environ,
            {
                "FAKE_WRAPPER_MODE": "failure",
                "FAKE_WORKTREE_OBSERVED": "0",
                "FAKE_RESULT": "",
            },
            clear=False,
        ):
            with self.assertRaisesRegex(
                muse_work.MuseWorkError,
                "guarded Muse wrapper exited 7: fake failure",
            ):
                self.controller.task("first", base="HEAD", wrapper_options=self.options())
        directory, manifest = self.controller.load_manifest(self.only_run_id())
        self.assertEqual(manifest["state"], "failed")
        self.assertEqual(manifest["failure"]["stage"], "muse")
        self.assertFalse(manifest["attempts"][0]["wrapper"]["worktree_observed_matches_expected"])
        self.assertNotIn("result", manifest["attempts"][0])
        self.assertFalse((directory / "result.md").exists())
        self.assertFalse(any((self.root / "tmp/codex-claude/calls").iterdir()))

    def test_cleanup_failure_is_persisted_and_recovered_exactly(self) -> None:
        with mock.patch.dict(os.environ, {"FAKE_CLEANER_FAIL": "1"}, clear=False):
            with self.assertRaises(muse_work.MuseWorkError):
                self.controller.task("first", base="HEAD", wrapper_options=self.options())
        run_id = self.only_run_id()
        directory, manifest = self.controller.load_manifest(run_id)
        self.assertEqual(manifest["state"], "cleanup_failed")
        self.assertTrue(manifest["pending_wrapper_run"])
        resumed = self.controller.resume(run_id, "second instruction", wrapper_options=self.options())
        self.assertEqual(resumed["state"], "muse_completed")
        self.assertIsNone(resumed["pending_wrapper_run"])
        self.assertTrue((directory / "result.md").exists())

    def test_resume_clears_already_removed_pending_wrapper_identity(self) -> None:
        manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        directory = self.controller.run_dir(manifest["run_id"])
        attempt = manifest["attempts"][-1]
        missing = self.root / "tmp/codex-claude/calls" / (
            f"20260903T140001Z-muse-{attempt['wrapper_slug']}-{attempt['wrapper_pid']}"
        )
        manifest["pending_wrapper_run"] = {
            "path": str(missing),
            "pid": attempt["wrapper_pid"],
            "slug": attempt["wrapper_slug"],
        }
        self.controller.save_manifest(directory, manifest)
        resumed = self.controller.resume(
            manifest["run_id"], "second instruction", wrapper_options=self.options()
        )
        self.assertEqual(resumed["state"], "muse_completed")
        self.assertIsNone(resumed["pending_wrapper_run"])

    def test_manifest_worktree_path_traversal_is_rejected(self) -> None:
        manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        directory = self.controller.run_dir(manifest["run_id"])
        manifest["worktree"] = str(self.root / "tmp/worktrees/../outside")
        self.controller.save_manifest(directory, manifest)
        with self.assertRaisesRegex(muse_work.MuseWorkError, "escaped"):
            self.controller.load_manifest(manifest["run_id"])

    def test_symlink_run_directory_is_rejected(self) -> None:
        self.controller.initialize()
        run_id = str(uuid.uuid4())
        target = self.base / "outside"
        target.mkdir()
        (self.controller.runs_root / run_id).symlink_to(target, target_is_directory=True)
        with self.assertRaisesRegex(muse_work.MuseWorkError, "not a real directory"):
            self.controller.load_manifest(run_id)

    def test_prompt_file_private_data_names_are_rejected_before_copy(self) -> None:
        secret = self.base / ".envrc"
        secret.write_text("not actually secret\n", encoding="utf-8")
        with self.assertRaisesRegex(muse_work.MuseWorkError, "forbidden"):
            muse_work.read_prompt(str(secret), io.TextIOWrapper(io.BytesIO()))

    def test_retained_result_symlink_is_rejected(self) -> None:
        manifest = self.controller.task("first", base="HEAD", wrapper_options=self.options())
        directory = self.controller.run_dir(manifest["run_id"])
        result = directory / "result.md"
        result.unlink()
        result.symlink_to(self.root / "README.md")
        with self.assertRaisesRegex(muse_work.MuseWorkError, "not a regular file"):
            self.controller.resume(
                manifest["run_id"], "second instruction", wrapper_options=self.options()
            )

    @staticmethod
    def options() -> list[str]:
        return [
            "--model",
            "muse-wonder-full-1.0",
            "--effort",
            "high",
            "--timeout-sec",
            "30",
            "--max-model-steps",
            "2",
        ]


class MuseDefaultTests(unittest.TestCase):
    def test_entrypoints_forward_default_and_explicit_effort(self):
        for command in (["task"], ["pr", "123"], ["resume", "example"]):
            for override in ([], ["--effort", "max"], ["--effort", "high"]):
                with self.subTest(command=command, override=override):
                    args = muse_work.parser().parse_args(command + override)
                    options = muse_work.wrapper_options(args)
                    self.assertEqual(options[options.index("--model") + 1],
                                     "muse-wonder-1.0")
                    self.assertEqual(options[options.index("--effort") + 1],
                                     override[-1] if override else "max")


if __name__ == "__main__":
    unittest.main()
