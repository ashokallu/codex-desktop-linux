"""Confirm removal of the shared remote-control key file without reading it."""

import fcntl
import os
import stat
import sys
from contextlib import ExitStack
from pathlib import Path


KEY = "remote-control-device-keys-v1.json"
STORE = "remote-control-device-keys"
SHARED = "codex-desktop"
DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW


def open_fd(stack, name, flags, parent=None):
    fd = os.open(name, flags, 0o600, dir_fd=parent)
    stack.callback(os.close, fd)
    return fd


def check_owned(entry, kind, mode=None):
    if (not kind(entry.st_mode) or entry.st_uid != os.getuid()
            or (mode is not None and stat.S_IMODE(entry.st_mode) != mode)):
        raise ValueError("unexpected store ownership, type or permissions")


def open_store(stack, path):
    # The runtime allows an XDG root alias, but neither owned subdirectory
    # may be a symlink. Pin both directories for the length of confirmation.
    shared = open_fd(stack, path.parent.parent, DIRECTORY)
    check_owned(os.fstat(shared), stat.S_ISDIR)
    store = open_fd(stack, STORE, DIRECTORY, shared)
    check_owned(os.fstat(store), stat.S_ISDIR, 0o700)
    return shared, store


def cleanup(mode, path):
    if mode not in ("confirm", "preview") or not path.is_absolute() or path.parts[-3:] != (SHARED, STORE, KEY):
        raise ValueError("unexpected cleanup target")
    with ExitStack() as stack:
        try:
            shared, store = open_store(stack, path)
            key = open_fd(stack, KEY, os.O_PATH | os.O_NOFOLLOW, store)
        except FileNotFoundError:
            print(f"Cleanup path missing, nothing to delete: {path}")
            return
        confirmed = os.fstat(key)
        check_owned(confirmed, stat.S_ISREG, 0o600)
        if mode == "preview":
            print(f"Would delete: {path}")
            return
        print(f"Type DELETE {path} to delete, or press Enter to skip: ", end="", flush=True)
        if sys.stdin.readline().rstrip("\n") != f"DELETE {path}":
            print(f"Skipped {path}")
            return

        current_shared, current_store = open_store(stack, path)
        if not (os.path.samestat(os.fstat(shared), os.fstat(current_shared))
                and os.path.samestat(os.fstat(store), os.fstat(current_store))):
            raise ValueError("store replaced during confirmation")
        # Serialize the final identity check and unlink with runtime key rotation.
        lock = open_fd(stack, KEY + ".lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, store)
        check_owned(os.fstat(lock), stat.S_ISREG, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not os.path.samestat(os.fstat(lock), os.stat(KEY + ".lock", dir_fd=store, follow_symlinks=False)):
            raise ValueError("store lock replaced")
        current = os.stat(KEY, dir_fd=store, follow_symlinks=False)
        if not os.path.samestat(confirmed, current) or confirmed.st_ctime_ns != current.st_ctime_ns:
            raise ValueError("key file changed during confirmation")
        os.unlink(KEY, dir_fd=store)
        print(f"Deleted {path}")


if __name__ == "__main__":
    try:
        cleanup(sys.argv[1], Path(sys.argv[2]))
    except (OSError, ValueError):
        print("Skipping device key cleanup. The store is busy, changed or could not be verified.", file=sys.stderr)
