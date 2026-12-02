#!/usr/bin/env python3
"""Acquire one pinned, official Google Antigravity ACP server without running it.

Run only under the custom Desktop `official-agy-acp-acquisition` guard phase.
The output is user-local and remains unadmitted until separate live checks pass.
"""

import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile
import urllib.request
import zipfile


VERSION = "1.1.1"
URL = (
    "https://dl.google.com/agy-extensions/releases/linux/"
    "agy-acp-server-agy_acp_server_1.1.1-linux-x86_64.zip"
)
ARCHIVE_SHA256 = "38f62d01b32deb0907b3d39a71ec301fd36369f6ffd1cf262d4af385177f79df"
ARCHIVE_SIZE = 681_969_407
MAX_MEMBER_SIZE = 4 * 1024**3
MEMBERS = ("agy_acp_server.par", "localharness_external")


def digest_file(file_path):
    digest = hashlib.sha256()
    with file_path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def ensure_private_parent(parent, home):
    home = home.resolve(strict=True)
    if parent == home or home not in parent.parents:
        raise RuntimeError("server destination must be beneath the exact home directory")
    current = home
    for part in parent.relative_to(home).parts:
        current = current / part
        try:
            current.mkdir(mode=0o700)
        except FileExistsError:
            pass
        info = current.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            raise RuntimeError("server destination has a non-directory or foreign-owned ancestor")


def promote_directory_without_replacement(staging, destination):
    libc = ctypes.CDLL(None, use_errno=True)
    renameat2 = getattr(libc, "renameat2", None)
    if renameat2 is None:
        raise RuntimeError("atomic no-replace directory promotion is unavailable")
    renameat2.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    renameat2.restype = ctypes.c_int
    at_fdcwd = -100
    rename_noreplace = 1
    result = renameat2(at_fdcwd, os.fsencode(staging), at_fdcwd,
                       os.fsencode(destination), rename_noreplace)
    if result != 0:
        raise OSError(ctypes.get_errno(), "atomic AGY ACP promotion failed")


def acquire(tmpdir, server_output, helper_output, home):
    expected_dir = home / ".local/share/codex-desktop/acp-agents/antigravity-acp" / VERSION
    if server_output != expected_dir / MEMBERS[0] or helper_output != expected_dir / MEMBERS[1]:
        raise RuntimeError("output paths do not match the versioned user-local layout")
    if not tmpdir.is_absolute() or tmpdir.parent != Path("/tmp") or tmpdir.exists() or tmpdir.is_symlink():
        raise RuntimeError("temporary acquisition directory must be new and exact")
    if expected_dir.exists() or expected_dir.is_symlink():
        raise RuntimeError("the versioned AGY ACP installation already exists; refusing replacement")

    tmpdir.mkdir(mode=0o700)
    archive = tmpdir / f"agy-acp-server-{VERSION}-linux-x86_64.zip"
    try:
        request = urllib.request.Request(URL, headers={"User-Agent": "codex-desktop-agy-acp-acquisition/1"})
        digest = hashlib.sha256()
        size = 0
        with urllib.request.urlopen(request, timeout=60) as response:
            if response.geturl() != URL:
                raise RuntimeError("official AGY ACP download redirected unexpectedly")
            with archive.open("xb") as output:
                for chunk in iter(lambda: response.read(1024 * 1024), b""):
                    size += len(chunk)
                    if size > ARCHIVE_SIZE:
                        raise RuntimeError("official AGY ACP archive exceeded its pinned size")
                    digest.update(chunk)
                    output.write(chunk)
        if size != ARCHIVE_SIZE or digest.hexdigest() != ARCHIVE_SHA256:
            raise RuntimeError("official AGY ACP archive size or SHA-256 mismatch")

        with zipfile.ZipFile(archive, "r") as bundle:
            members = bundle.infolist()
            if len(members) != 2 or {entry.filename for entry in members} != set(MEMBERS) or any(entry.is_dir() for entry in members):
                summary = [(entry.filename[:160], entry.file_size) for entry in members[:12]]
                raise RuntimeError(f"official AGY ACP archive has unexpected members: {summary}")
            extracted_hashes = {}
            for name in MEMBERS:
                entry = bundle.getinfo(name)
                file_mode = (entry.external_attr >> 16) & 0xFFFF
                if entry.flag_bits & 1 or (file_mode and not stat.S_ISREG(file_mode)):
                    raise RuntimeError(f"official AGY ACP member {name} is encrypted or not a regular file")
                if entry.file_size <= 0 or entry.file_size > MAX_MEMBER_SIZE:
                    raise RuntimeError(f"official AGY ACP member {name} has an unsafe size")
                extracted = tmpdir / name
                with bundle.open(entry, "r") as source, extracted.open("xb") as output:
                    copied = 0
                    for chunk in iter(lambda: source.read(1024 * 1024), b""):
                        copied += len(chunk)
                        if copied > entry.file_size:
                            raise RuntimeError(f"official AGY ACP member {name} exceeded declared size")
                        output.write(chunk)
                if copied != entry.file_size or not extracted.is_file() or extracted.is_symlink():
                    raise RuntimeError(f"official AGY ACP member {name} extraction was incomplete")
                with extracted.open("rb") as stream:
                    magic = stream.read(4)
                if magic[:2] != b"#!" and magic != b"\x7fELF":
                    raise RuntimeError(f"official AGY ACP member {name} has an unsupported executable format")
                extracted_hashes[name] = digest_file(extracted)
                extracted.chmod(0o700)

        version_dir = expected_dir
        ensure_private_parent(version_dir.parent, home)
        staging = Path(tempfile.mkdtemp(prefix=".agy-acp-1.1.1-", dir=version_dir.parent))
        try:
            provenance = {
                "schemaVersion": 1,
                "registryId": "antigravity-acp",
                "version": VERSION,
                "platform": "linux-x86_64",
                "sourceUrl": URL,
                "archiveSize": ARCHIVE_SIZE,
                "archiveSha256": ARCHIVE_SHA256,
                "serverSha256": extracted_hashes[MEMBERS[0]],
                "helperSha256": extracted_hashes[MEMBERS[1]],
            }
            receipt = staging / "provenance.json"
            with receipt.open("x", encoding="utf-8") as output:
                json.dump(provenance, output, sort_keys=True)
                output.write("\n")
            receipt.chmod(0o600)
            for name in MEMBERS:
                target = staging / name
                os.link(tmpdir / name, target, follow_symlinks=False)
                if digest_file(target) != extracted_hashes[name] or not os.access(target, os.X_OK):
                    raise RuntimeError(f"promoted AGY ACP member {name} failed readback")
            promote_directory_without_replacement(staging, version_dir)
        finally:
            if staging.exists():
                shutil.rmtree(staging)
        if digest_file(server_output) != extracted_hashes[MEMBERS[0]] or \
                digest_file(helper_output) != extracted_hashes[MEMBERS[1]]:
            raise RuntimeError("versioned AGY ACP installation failed post-promotion readback")
        print(json.dumps({"version": VERSION, "archiveSha256": ARCHIVE_SHA256,
            "serverSha256": extracted_hashes[MEMBERS[0]], "serverPath": str(server_output),
            "helperSha256": extracted_hashes[MEMBERS[1]], "helperPath": str(helper_output),
            "providerSessionStarted": False}, sort_keys=True))
    finally:
        shutil.rmtree(tmpdir)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--tmpdir", type=Path, required=True)
    parser.add_argument("--server-output", type=Path, required=True)
    parser.add_argument("--helper-output", type=Path, required=True)
    options = parser.parse_args()
    home = Path.home().resolve(strict=True)
    try:
        acquire(options.tmpdir, options.server_output, options.helper_output, home)
    except Exception as error:
        print(f"AGY ACP acquisition failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
