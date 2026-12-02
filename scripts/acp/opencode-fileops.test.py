import importlib.util
import errno
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("fileops", Path(__file__).with_name("opencode-fileops.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class FileOpsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / "workspace"
        self.root.mkdir()
        self.ops = mod.FileOps(str(self.root))
        (self.root / "a").write_text("owned")
    def tearDown(self):
        self.ops.close()
        self.temp.cleanup()
    def test_move_remove_and_no_overwrite(self):
        (self.root / "b").write_text("other")
        with self.assertRaisesRegex(mod.Rejected, ""):
            self.ops.call("move_file", {"source": "a", "destination": "b"})
        self.assertEqual((self.root / "b").read_text(), "other")
        (self.root / "b").unlink()
        self.ops.call("move_file", {"source": "a", "destination": "b"})
        self.assertFalse((self.root / "a").exists())
        self.assertEqual((self.root / "b").read_text(), "owned")
        self.ops.call("remove_file", {"path": "b"})
        self.assertFalse((self.root / "b").exists())
    def test_paths_special_files_and_symlinks_denied(self):
        (self.root / "directory").mkdir()
        (self.root / "link").symlink_to(self.temp.name)
        os.mkfifo(self.root / "fifo")
        (self.root / "hardlink").hardlink_to(self.root / "a")
        for value in ["/etc/passwd", "../a", ".git/HEAD", "x/../a", "link/a", "directory", "fifo", "a", "x\\y", "a\x00"]:
            with self.subTest(value=value), self.assertRaises(mod.Rejected):
                self.ops.call("remove_file", {"path": value})
    def test_ancestor_swap_and_root_swap_fail_closed(self):
        (self.root / "dir").mkdir()
        (self.root / "dir/a").write_text("safe")
        (self.root / "dir").rename(self.root / "old")
        (self.root / "dir").symlink_to(self.temp.name)
        with self.assertRaises(mod.Rejected): self.ops.call("remove_file", {"path": "dir/a"})
        self.root.rename(self.root.with_name("old-root"))
        self.root.mkdir()
        with self.assertRaises(mod.Rejected): self.ops.call("remove_file", {"path": "a"})
    def test_post_mutation_uncertainty_is_never_replayed(self):
        original = self.ops._check_root
        calls = 0
        def check():
            nonlocal calls
            calls += 1
            if calls == 2: raise mod.Rejected("ROOT_CHANGED")
            original()
        with mock.patch.object(self.ops, "_check_root", check):
            with self.assertRaises(mod.Rejected) as ctx:
                self.ops.call("move_file", {"source": "a", "destination": "b"})
        self.assertEqual(ctx.exception.code, "AMBIGUOUS_MUTATION")
        self.assertEqual((self.root / "b").read_text(), "owned")
    def test_malformed_tool_names_are_denied_without_ending_protocol(self):
        for name in [[], {}, None, 1]:
            reply = mod.response(self.ops, {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": name, "arguments": {"path": "a"}}})
            self.assertTrue(reply["result"]["isError"])
        self.assertIn("result", mod.response(self.ops, {"jsonrpc": "2.0", "id": 4, "method": "ping"}))
    def test_protocol_is_exact_and_tools_have_no_root_or_shell(self):
        listed = mod.response(self.ops, {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        self.assertEqual([t["name"] for t in listed["result"]["tools"]], ["move_file", "remove_file"])
        for args in [{"path": "a", "root": "/"}, {"path": "../a"}]:
            reply = mod.response(self.ops, {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "remove_file", "arguments": args}})
            self.assertTrue(reply["result"]["isError"])
        with self.assertRaises(mod.Rejected): mod.response(self.ops, {"jsonrpc": "2.0", "id": "x" * 129})
    def test_optional_boundary_probe_never_creates_truncates_or_writes(self):
        nonce = Path(self.temp.name) / "boundary.json"
        nonce.write_text(json.dumps({"nonce": "a" * 64}))
        original_open = os.open
        targets = (("git", str(self.root / "a")), ("outside", str(self.root / "a")))
        def open_probe(file, flags, *args, **kwargs):
            if file == "/bridge/fileops-boundary.json":
                file = str(nonce)
            if flags & os.O_WRONLY:
                self.assertEqual(flags, os.O_WRONLY | os.O_NOFOLLOW)
            return original_open(file, flags, *args, **kwargs)
        with mock.patch.object(mod, "BOUNDARY_TARGETS", targets), mock.patch.object(mod.os, "open", open_probe):
            evidence = mod.boundary_evidence()
        self.assertEqual([r["error"] for r in evidence["checks"]], [None, None])
        self.assertEqual((self.root / "a").read_text(), "owned")
        def denied(file, flags, *args, **kwargs):
            if flags & os.O_WRONLY:
                raise OSError(errno.EROFS, "read-only")
            return open_probe(file, flags, *args, **kwargs)
        with mock.patch.object(mod, "BOUNDARY_TARGETS", targets), mock.patch.object(mod.os, "open", denied):
            evidence = mod.boundary_evidence()
        self.assertEqual([r["error"] for r in evidence["checks"]], ["EROFS", "EROFS"])
        self.assertTrue(all(r["beforeSha256"] == r["afterSha256"] for r in evidence["checks"]))
        nonce.write_text(json.dumps({"nonce": "a" * 64, "path": "/arbitrary"}))
        with mock.patch.object(mod.os, "open", open_probe), self.assertRaises(mod.Rejected):
            mod.boundary_evidence()

if __name__ == "__main__": unittest.main()
