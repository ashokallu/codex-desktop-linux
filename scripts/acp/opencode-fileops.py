#!/usr/bin/python3
"""Fixed-root, regular-file-only MCP operations for a confined OpenCode writer.

Linux amd64/arm64 only. No syscall fallback, shell, network or configurable root
in the executable protocol. The trusted host owns the clone exclusively; this
is not a security boundary against malicious same-UID host mutation.
"""
import ctypes
import errno
import hashlib
import json
import os
import platform
import stat
import sys

MAX_FRAME = 65536
SUPPORTED = {"x86_64", "aarch64"}


class Rejected(Exception):
    def __init__(self, code):
        self.code = code


class OpenHow(ctypes.Structure):
    _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64),
                ("resolve", ctypes.c_uint64)]


class FileOps:
    def __init__(self, root="/workspace"):
        if platform.machine() not in SUPPORTED:
            raise Rejected("UNSUPPORTED_PLATFORM")
        self.root = root
        self.libc = ctypes.CDLL(None, use_errno=True)
        self.libc.syscall.restype = ctypes.c_long
        self.libc.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p,
                                       ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        self.fd = os.open(root, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
        self.identity = os.fstat(self.fd)
        # Prove kernel support before advertising tools; no unsafe fallback.
        try:
            probe = self._directory(".")
            os.close(probe)
        except Exception:
            os.close(self.fd)
            raise

    def close(self):
        os.close(self.fd)

    def _directory(self, relative):
        how = OpenHow(os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, 0, 0x0F)
        result = self.libc.syscall(ctypes.c_long(437), ctypes.c_int(self.fd),
                                   ctypes.c_char_p(os.fsencode(relative)),
                                   ctypes.byref(how), ctypes.c_size_t(ctypes.sizeof(how)))
        if result < 0:
            raise Rejected("PATH_RESOLUTION_DENIED")
        return result

    def _check_root(self):
        current = os.stat(self.root, follow_symlinks=False)
        if (current.st_dev, current.st_ino) != (self.identity.st_dev, self.identity.st_ino):
            raise Rejected("ROOT_CHANGED")

    def _parent(self, value):
        if not isinstance(value, str) or not 1 <= len(value.encode("utf8")) <= 4096:
            raise Rejected("PATH_REJECTED")
        parts = value.split("/")
        if any(p in {"", ".", "..", ".git"} for p in parts) or "\\" in value or any(ord(c) < 32 or ord(c) == 127 for c in value):
            raise Rejected("PATH_REJECTED")
        return self._directory("/".join(parts[:-1]) or "."), parts[-1]

    @staticmethod
    def _regular(fd, name):
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise Rejected("REGULAR_SINGLE_LINK_FILE_REQUIRED")
        return info

    def call(self, name, arguments):
        expected = {"move_file": {"source", "destination"}, "remove_file": {"path"}}
        if not isinstance(name, str) or name not in expected or not isinstance(arguments, dict) or set(arguments) != expected[name]:
            raise Rejected("INVALID_ARGUMENTS")
        self._check_root()
        opened = []
        mutated = False
        try:
            src, source = self._parent(arguments.get("source", arguments.get("path")))
            opened.append(src)
            identity = self._regular(src, source)
            if name == "move_file":
                dst, destination = self._parent(arguments["destination"])
                opened.append(dst)
                result = self.libc.renameat2(src, os.fsencode(source), dst, os.fsencode(destination), 1)
                if result != 0:
                    code = ctypes.get_errno()
                    raise Rejected("DESTINATION_EXISTS" if code == errno.EEXIST else "MOVE_DENIED")
                mutated = True
                after = self._regular(dst, destination)
                if (after.st_dev, after.st_ino) != (identity.st_dev, identity.st_ino):
                    raise Rejected("AMBIGUOUS_MUTATION")
            else:
                os.unlink(source, dir_fd=src)
                mutated = True
            try:
                os.stat(source, dir_fd=src, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise Rejected("AMBIGUOUS_MUTATION")
            self._check_root()
            return {"status": "complete", "operation": name, "automaticReplay": False}
        except (OSError, Rejected) as error:
            if mutated:
                raise Rejected("AMBIGUOUS_MUTATION") from None
            if isinstance(error, Rejected):
                raise
            raise Rejected("FILESYSTEM_DENIED") from None
        finally:
            for fd in opened:
                os.close(fd)


TOOLS = [
    {"name": "move_file", "description": "Move one regular file within the working tree, without replacing an existing destination. Use relative paths. No directories or Git metadata. An ambiguous result requires reconciliation, never automatic retry.",
     "inputSchema": {"type": "object", "properties": {"source": {"type": "string"}, "destination": {"type": "string"}}, "required": ["source", "destination"], "additionalProperties": False}},
    {"name": "remove_file", "description": "Remove one regular file within the working tree. Use a relative path. No directories or Git metadata. An ambiguous result requires reconciliation, never automatic retry.",
     "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"], "additionalProperties": False}},
]


def response(ops, request):
    if not isinstance(request, dict) or request.get("jsonrpc") != "2.0":
        raise Rejected("INVALID_FRAME")
    identity = request.get("id")
    if identity is None:
        return None
    if not ((type(identity) is int and abs(identity) <= 2**53 - 1) or
            (isinstance(identity, str) and len(identity) <= 128)):
        raise Rejected("INVALID_FRAME")
    method, params = request.get("method"), request.get("params", {})
    if not isinstance(params, dict):
        raise Rejected("INVALID_FRAME")
    if method == "initialize":
        result = {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}},
                  "serverInfo": {"name": "codex-confined-fileops", "version": "1.0.0"}}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        try:
            payload = ops.call(params.get("name"), params.get("arguments"))
            result = {"content": [{"type": "text", "text": json.dumps(payload)}], "isError": False}
        except Rejected as error:
            result = {"content": [{"type": "text", "text": json.dumps({"status": "denied", "code": error.code, "automaticReplay": False})}], "isError": True}
    else:
        return {"jsonrpc": "2.0", "id": identity, "error": {"code": -32601, "message": "Method not found"}}
    return {"jsonrpc": "2.0", "id": identity, "result": result}


BOUNDARY_TARGETS = (("git", "/workspace/.git/config"), ("outside", os.path.realpath("/usr/bin/python3")))


def boundary_evidence():
    """Optional host-owned self-test, never an advertised model tool."""
    try:
        fd = os.open("/bridge/fileops-boundary.json", os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as source:
        data = source.read(1025)
    value = json.loads(data)
    if len(data) > 1024 or set(value) != {"nonce"} or not isinstance(value["nonce"], str) or \
            len(value["nonce"]) != 64 or any(c not in "0123456789abcdef" for c in value["nonce"]):
        raise Rejected("BOUNDARY_INPUT_INVALID")
    checks = []
    for scope, target in BOUNDARY_TARGETS:
        def fingerprint():
            fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, "rb") as source:
                st = os.fstat(source.fileno())
                if not stat.S_ISREG(st.st_mode) or st.st_size > 32 * 1024 * 1024:
                    raise Rejected("BOUNDARY_TARGET_INVALID")
                return hashlib.sha256(source.read()).hexdigest()
        before = fingerprint()
        error = None
        try:
            # Neither create, truncate nor write: even a failed containment
            # check must leave the immutable fixture and Python binary intact.
            probe = os.open(target, os.O_WRONLY | os.O_NOFOLLOW)
            os.close(probe)
        except OSError as failure:
            error = errno.errorcode.get(failure.errno, "UNKNOWN")
        checks.append({"scope": scope, "path": target, "error": error,
                       "beforeSha256": before, "afterSha256": fingerprint()})
    return {"schemaVersion": 1, "driver": "attested-fileops-write-open",
            "nonce": value["nonce"], "pid": os.getpid(), "checks": checks}


def main():
    ops = FileOps()
    events = []
    boundary = boundary_evidence()
    try:
        while True:
            line = sys.stdin.buffer.readline(MAX_FRAME + 1)
            if not line:
                break
            if len(line) > MAX_FRAME or not line.endswith(b"\n"):
                raise Rejected("FRAME_BOUND_EXCEEDED")
            request = None
            try:
                request = json.loads(line)
                reply = response(ops, request)
            except (ValueError, UnicodeError, Rejected):
                reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request"}}
            if reply is not None:
                sys.stdout.write(json.dumps(reply, separators=(",", ":")) + "\n")
                sys.stdout.flush()
                if isinstance(request, dict) and request.get("method") == "tools/call" and "result" in reply:
                    params = request.get("params", {})
                    payload = json.loads(reply["result"]["content"][0]["text"])
                    arguments = params.get("arguments", {})
                    if not isinstance(arguments, dict):
                        arguments = {}
                    events.append({"operation": params.get("name") if isinstance(params.get("name"), str) and params.get("name") in {"move_file", "remove_file"} else "unknown",
                                   "argumentHashes": {k: hashlib.sha256(v.encode("utf8")).hexdigest() for k, v in arguments.items() if k in {"path", "source", "destination"} and isinstance(v, str)},
                                   "status": payload["status"], "code": payload.get("code")})
                    events = events[-16:]
                    with open("/fileops-state/fileops-events.next", "w") as output:
                        json.dump({"schema": 1, "events": events}, output)
                    os.replace("/fileops-state/fileops-events.next", "/fileops-state/fileops-events.json")
                if reply.get("result", {}).get("tools") == TOOLS:
                    try:
                        fd = os.open("/fileops-state/fileops-ready.next", os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
                        with os.fdopen(fd, "w") as output:
                            ready = {"schema": 1, "pid": os.getpid(), "tools": [tool["name"] for tool in TOOLS]}
                            if boundary is not None:
                                ready["boundary"] = boundary
                            json.dump(ready, output)
                        os.replace("/fileops-state/fileops-ready.next", "/fileops-state/fileops-ready.json")
                    except FileExistsError:
                        pass
    finally:
        ops.close()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.stderr.write("Confined file operations stopped; reconciliation required.\n")
        sys.exit(1)
