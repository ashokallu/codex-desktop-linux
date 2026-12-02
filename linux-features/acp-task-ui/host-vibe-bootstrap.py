"""Start a retained Vibe entry with only closure-owned Python import paths.

This file is copied into the measured closure by the Vibe source builder. It is
not an admission, a runtime identity check, or a substitute for the sandbox.

The interpreter and every startup import path are verified using only builtin
modules, before any file-backed standard-library module is imported. Python's
own pre-script startup (encodings, io, ...) already ran from whatever standard
library this interpreter resolved, which no script can undo; this bootstrap
only guarantees that no additional module loads before an external path is
reported as VIBE_BOOTSTRAP_STDLIB_PATH.
"""

import posix as _posix
import sys


MAX_PTH_FILES = 128
MAX_PTH_BYTES = 256 * 1024
MAX_PTH_LINES = 4096
MAX_PTH_LINE_BYTES = 4096
MAX_REVIEWED_HOOK_BYTES = 16 * 1024
# Byte-reviewed against uv 0.9.8's source; any other hook stays held until it
# has its own review. The enclosing Vibe tree still requires its own pin.
# https://github.com/astral-sh/uv/blob/0.9.8/crates/uv-virtualenv/src/_virtualenv.py
REVIEWED_UV_HOOK_SHA256 = "6cf30c56faf2a55228914dbbd17f8088ed371ebb08f5e7fa6fd931f913fcaf1d"


def refuse(reason):
    sys.stderr.write(reason + "\n")
    raise SystemExit(78)


def _realpath(path):
    """Resolve like os.path.realpath using only the builtin posix module.

    `os` must not be imported before the closure check, so symlink resolution
    is reimplemented here. Returns None on a symlink loop so callers fail
    closed instead of trusting a partially resolved path.
    """
    if not path.startswith("/"):
        path = _posix.getcwd() + "/" + path
    stack = []
    pending = path.split("/")[1:]
    links = set()
    while pending:
        name = pending.pop(0)
        if name in ("", "."):
            continue
        if name == "..":
            if stack:
                stack.pop()
            continue
        stack.append(name)
        candidate = "/" + "/".join(stack)
        try:
            target = _posix.readlink(candidate)
        except OSError:
            continue
        if candidate in links:
            return None
        links.add(candidate)
        stack.pop()
        if target.startswith("/"):
            stack = []
        pending = target.split("/") + pending
    return "/" + "/".join(stack) if stack else "/"


def within(root, candidate):
    """os.path.commonpath((root, candidate)) == root for resolved paths."""
    if not isinstance(root, str) or not isinstance(candidate, str):
        return False
    if root == "/":
        return candidate.startswith("/")
    return candidate == root or candidate.startswith(root + "/")


def verify_closure_runtime():
    """Refuse unless the interpreter and startup import paths are closure-owned.

    Runs before any file-backed standard-library import (os, stat, hashlib,
    importlib.util) and uses only the builtin sys and posix modules, so an
    external standard library can no longer execute code before this check
    reports VIBE_BOOTSTRAP_STDLIB_PATH.
    """
    if len(sys.argv) < 3 or not (sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode):
        refuse("VIBE_BOOTSTRAP_MODE_INVALID")
    closure = _realpath(__file__ + "/../..")
    runtime = _realpath(closure + "/runtime") if closure is not None else None
    executable = _realpath(runtime + "/bin/python3") if runtime is not None else None
    if (closure is None or runtime is None or executable is None or
            not within(closure, runtime) or not within(runtime, executable) or
            not isinstance(sys.executable, str) or _realpath(sys.executable) != executable):
        refuse("VIBE_BOOTSTRAP_INTERPRETER_INVALID")
    for item in sys.path:
        if not isinstance(item, str) or not item.startswith("/") or not within(runtime, _realpath(item)):
            refuse("VIBE_BOOTSTRAP_STDLIB_PATH")
    encodings = sys.modules.get("encodings")
    encodings_file = getattr(encodings, "__file__", None)
    if (not isinstance(encodings_file, str) or not encodings_file.startswith("/") or
            not within(runtime, _realpath(encodings_file))):
        refuse("VIBE_BOOTSTRAP_STDLIB_PATH")
    return closure, runtime


if __name__ == "__main__":
    # Must run before the file-backed imports directly below.
    verify_closure_runtime()

import hashlib
import importlib.util
import os
import stat


def reviewed_uv_source(site):
    path = os.path.join(site, "_virtualenv.py")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as source:
            before = os.fstat(source.fileno())
            if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid() or
                    before.st_mode & 0o022 or before.st_nlink != 1 or
                    before.st_size > MAX_REVIEWED_HOOK_BYTES):
                refuse("VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED")
            data = source.read(MAX_REVIEWED_HOOK_BYTES + 1)
            after = os.fstat(source.fileno())
    except OSError:
        refuse("VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED")
    fields = ("st_dev", "st_ino", "st_mode", "st_nlink", "st_uid", "st_size", "st_mtime_ns", "st_ctime_ns")
    if (len(data) != before.st_size or any(getattr(before, field) != getattr(after, field) for field in fields) or
            hashlib.sha256(data).hexdigest() != REVIEWED_UV_HOOK_SHA256):
        refuse("VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED")
    return path, data


class ReviewedUvLoader:
    def __init__(self, site):
        self.site = site

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        path, data = reviewed_uv_source(self.site)
        module.__file__ = path
        try:
            exec(compile(data, path, "exec"), module.__dict__)
        except BaseException:
            refuse("VIBE_BOOTSTRAP_PTH_HOOK_FAILED")


class ReviewedUvFinder:
    def __init__(self, site, loader):
        self.path = os.path.join(site, "_virtualenv.py")
        self.loader = loader

    def find_spec(self, fullname, path=None, target=None):
        if fullname != "_virtualenv":
            return None
        return importlib.util.spec_from_file_location(fullname, self.path, loader=self.loader)


def reviewed_uv_hook(site):
    if "_virtualenv" in sys.modules:
        refuse("VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED")
    # Compile the verified bytes themselves. Normal import may accept a .pyc
    # with matching source metadata, even with bytecode writing disabled. Keep
    # a finder for reloads so they also re-read and validate the source bytes.
    loader = ReviewedUvLoader(site)
    spec = importlib.util.spec_from_file_location("_virtualenv", os.path.join(site, "_virtualenv.py"), loader=loader)
    if spec is None or spec.loader is None:
        refuse("VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED")
    module = importlib.util.module_from_spec(spec)
    sys.modules["_virtualenv"] = module
    try:
        loader.exec_module(module)
    except BaseException:
        sys.modules.pop("_virtualenv", None)
        raise
    sys.meta_path.insert(0, ReviewedUvFinder(site, loader))


def pth_paths(site, closure):
    names = []
    try:
        with os.scandir(site) as entries:
            for entry in entries:
                if entry.name.endswith(".pth"):
                    if len(names) >= MAX_PTH_FILES:
                        refuse("VIBE_BOOTSTRAP_PTH_LIMIT")
                    names.append(entry.name)
    except OSError:
        refuse("VIBE_BOOTSTRAP_SITE_UNREADABLE")
    names.sort()
    result = []
    for name in names:
        try:
            fd = os.open(os.path.join(site, name), os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
            with os.fdopen(fd, "rb") as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode):
                    refuse("VIBE_BOOTSTRAP_PTH_INVALID")
                data = source.read(MAX_PTH_BYTES + 1)
        except OSError:
            refuse("VIBE_BOOTSTRAP_PTH_INVALID")
        if len(data) > MAX_PTH_BYTES:
            refuse("VIBE_BOOTSTRAP_PTH_LIMIT")
        if name == "_virtualenv.pth" and data == b"import _virtualenv":
            if info.st_uid != os.getuid() or info.st_mode & 0o022 or info.st_nlink != 1:
                refuse("VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED")
            reviewed_uv_hook(site)
            continue
        try:
            lines = data.decode("utf-8").splitlines()
        except UnicodeDecodeError:
            refuse("VIBE_BOOTSTRAP_PTH_INVALID")
        if len(lines) > MAX_PTH_LINES:
            refuse("VIBE_BOOTSTRAP_PTH_LIMIT")
        for line in lines:
            value = line.strip()
            if not value or value.startswith("#"):
                continue
            if value == "import" or value.startswith(("import ", "import\t")):
                refuse("VIBE_BOOTSTRAP_PTH_EXECUTABLE")
            if (len(value.encode("utf-8")) > MAX_PTH_LINE_BYTES or "\\" in value or
                    any(ord(char) < 32 or ord(char) == 127 for char in value) or
                    os.path.isabs(value) or any(part in ("", ".", "..") for part in value.split("/"))):
                refuse("VIBE_BOOTSTRAP_PTH_PATH")
            target = _realpath(os.path.join(site, value))
            if not within(closure, target) or not (os.path.isdir(target) or os.path.isfile(target)):
                refuse("VIBE_BOOTSTRAP_PTH_PATH")
            if target not in result:
                result.append(target)
    return result


def main():
    # Isolated mode ignored these at interpreter startup; remove them before
    # application code or any subprocess can inherit ambient Python settings.
    for name in tuple(os.environ):
        if name.startswith("PYTHON"):
            os.environ.pop(name, None)
    closure = _realpath(__file__ + "/../..")
    if closure is None:
        refuse("VIBE_BOOTSTRAP_INTERPRETER_INVALID")
    version = "python%d.%d" % sys.version_info[:2]
    expected_site = _realpath(os.path.join(closure, "lib", version, "site-packages"))
    site = _realpath(sys.argv[1])
    if (site is None or expected_site is None or site != expected_site or
            not within(closure, site) or not os.path.isdir(site)):
        refuse("VIBE_BOOTSTRAP_SITE_INVALID")
    libexec = _realpath(os.path.join(closure, "libexec"))
    entry = _realpath(sys.argv[2])
    if (libexec is None or entry is None or not within(closure, libexec) or
            not within(libexec, entry) or not os.path.isfile(entry)):
        refuse("VIBE_BOOTSTRAP_ENTRY_INVALID")
    paths = pth_paths(site, closure)
    sys.path.append(site)
    sys.path.extend(item for item in paths if item not in sys.path)
    sys.argv = [entry, *sys.argv[3:]]
    import runpy
    runpy.run_path(entry, run_name="__main__")


if __name__ == "__main__":
    main()
