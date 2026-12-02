#!/usr/bin/env python3
"""Archive exact build-cache entries, then remove them only after a root audit."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import shutil
import stat
import subprocess
import tarfile

REPO = Path(__file__).resolve().parent.parent


def digest(file):
    with open(file, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def save(file, value, uid, gid):
    fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as stream:
        json.dump(value, stream, indent=2); stream.write('\n'); stream.flush(); os.fsync(stream.fileno())
    if os.geteuid() == 0: os.chown(file, uid, gid)


def load(file):
    p = Path(file); s = p.lstat()
    if p.resolve() != p or not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_mode & 0o077:
        raise ValueError('Request/receipt must be a canonical private regular file')
    return json.loads(p.read_text())


def validate(file):
    request = load(file); owner = pwd.getpwuid(request['uid'])
    root = Path(owner.pw_dir) / '.cache/codex-desktop-dev'
    if request['cacheRoot'] != str(root) or root.resolve() != root:
        raise ValueError('Only the owner build cache is eligible')
    targets = [Path(p) for p in request['targets']]
    if not targets or len(set(targets)) != len(targets) or any(p.parent != root or p.resolve() != p or p.is_symlink() for p in targets):
        raise ValueError('Targets must be distinct canonical direct cache entries')
    if any(p.lstat().st_uid != owner.pw_uid for p in targets):
        raise ValueError('Target owner differs')
    archive = Path(request['archive'])
    if not archive.is_absolute() or archive.parent.resolve() != archive.parent or archive.is_symlink():
        raise ValueError('Archive parent must be canonical')
    if archive.is_relative_to(root) or not os.path.ismount(request['sharedMount']) or not archive.is_relative_to(Path(request['sharedMount'])):
        raise ValueError('Archive must remain on the named mounted shared disk')
    if os.geteuid() not in {0, owner.pw_uid}: raise PermissionError('Wrong owner')
    return request, owner, targets, archive


def inventory(targets):
    result = {}
    def visit(p):
        s = p.lstat(); kind = stat.S_IFMT(s.st_mode)
        if kind not in {stat.S_IFREG, stat.S_IFDIR, stat.S_IFLNK, stat.S_IFSOCK}:
            raise ValueError('Active/special file is not archivable')
        result[str(p)] = dict(device=s.st_dev, inode=s.st_ino, mode=s.st_mode, uid=s.st_uid,
            gid=s.st_gid, size=s.st_size, mtime=s.st_mtime_ns, ctime=s.st_ctime_ns,
            link=os.readlink(p) if kind == stat.S_IFLNK else None)
        if kind == stat.S_IFDIR:
            for child in sorted(p.iterdir()): visit(child)
    for p in targets: visit(p)
    return result


def compare(archive, root):
    subprocess.run(['tar', '--compare', '--gzip', '--numeric-owner', '--acls', '--xattrs',
        '--file', str(archive), '--directory', str(root)], check=True, env=dict(os.environ, TAR_OPTIONS=''))


def stage(file):
    request, owner, targets, archive = validate(file)
    if os.geteuid() != owner.pw_uid: raise PermissionError('Stage as the unprivileged owner')
    receipt = Path(file).with_name('archive-verified.json')
    if archive.exists() or receipt.exists(): raise ValueError('Preservation output already exists; reconcile it')
    before = inventory(targets); archive.parent.mkdir(mode=0o700, exist_ok=True)
    total = sum(v['size'] for v in before.values() if stat.S_ISREG(v['mode']))
    if shutil.disk_usage(archive.parent).free < total + 12 * 1024**3:
        raise ValueError('Shared disk lacks source-size allowance plus reserve')
    partial = archive.with_name(archive.name + '.partial')
    if partial.exists(): raise ValueError('Partial archive already exists')
    sockets = [str(Path(p).relative_to(request['cacheRoot'])) for p,v in before.items() if stat.S_ISSOCK(v['mode'])]
    subprocess.run(['tar', '--create', '--use-compress-program=gzip -1', '--format=pax', '--numeric-owner',
        '--acls', '--xattrs', '--anchored', '--no-wildcards', *['--exclude='+p for p in sockets],
        '--file', str(partial), '--directory', request['cacheRoot'], '--',
        *[p.name for p in targets]], check=True, env=dict(os.environ, TAR_OPTIONS=''))
    compare(partial, request['cacheRoot'])
    expected = {str(Path(p).relative_to(request['cacheRoot'])) for p,v in before.items() if not stat.S_ISSOCK(v['mode'])}
    with tarfile.open(partial, 'r|gz') as stream:
        actual = {member.name.rstrip('/') for member in stream}
    if actual != expected: raise ValueError('Archive member coverage differs from selected persistent files')
    if inventory(targets) != before: raise ValueError('Source changed while archiving; originals retained')
    archive_hash = digest(partial); os.rename(partial, archive)
    save(receipt, dict(state='PRESERVATION_ARCHIVE_VERIFIED', requestSha256=digest(file),
        toolSha256=digest(__file__), auditToolSha256=digest(REPO/'scripts/lib/build_artifacts.py'),
        archive=str(archive), sha256=archive_hash, inventory=before, excludedEphemeralSockets=sockets), owner.pw_uid, owner.pw_gid)
    archive.with_suffix(archive.suffix + '.sha256').write_text(archive_hash + '  ' + archive.name + '\n')
    print(json.dumps(dict(state='PRESERVATION_ARCHIVE_VERIFIED', archive=str(archive),
        sha256=archive_hash, entries=len(before), excludedEphemeralSockets=len(sockets), originalsRemoved=False)))


def assert_no_live_sockets(targets, proc_root=Path('/proc')):
    namespaces = set()
    for process in proc_root.iterdir():
        if not process.name.isdigit(): continue
        try:
            identity = (process/'ns/net').stat().st_ino
            if identity in namespaces: continue
            namespaces.add(identity)
            for line in (process/'net/unix').read_text().splitlines()[1:]:
                fields = line.split(maxsplit=7)
                if len(fields) == 8 and any(fields[7] == str(t) or fields[7].startswith(str(t)+'/') for t in targets):
                    raise ValueError('A live Unix socket references a selected target')
        except (FileNotFoundError, ProcessLookupError):
            continue


def live_audit(targets, owner):
    if os.geteuid() != 0: raise PermissionError('Root visibility is required for the final live-reference audit')
    definition = importlib.util.spec_from_file_location('build_artifacts', REPO/'scripts/lib/build_artifacts.py')
    module = importlib.util.module_from_spec(definition); definition.loader.exec_module(module)
    module.audit(targets)
    assert_no_live_sockets(targets)
    command = ['/usr/sbin/runuser', '-u', owner.pw_name, '--']
    state = json.loads(subprocess.check_output([*command, '/usr/bin/rosterloom-update-manager', 'status', '--json'], text=True))
    if state.get('status') != 'idle' or state.get('install_transaction') or state.get('manual_recovery_required'):
        raise ValueError('Updater is not idle')
    for value in state.get('artifact_paths', {}).values():
        if isinstance(value, str) and any(value == str(t) or value.startswith(str(t)+'/') for t in targets):
            raise ValueError('Updater references a selected target')
    listing = subprocess.check_output([*command, 'git', '-C', str(REPO), 'worktree', 'list', '--porcelain'], text=True)
    for line in listing.splitlines():
        if line.startswith('worktree ') and any(Path(line[9:]).is_relative_to(t) for t in targets):
            raise ValueError('A registered source worktree uses a selected target')


def finalize(file):
    request, owner, targets, archive = validate(file)
    if os.geteuid() != 0: raise PermissionError('Finalize through sudo for the live-reference audit')
    receipt = load(Path(file).with_name('archive-verified.json'))
    if (receipt['requestSha256'] != digest(file) or receipt['toolSha256'] != digest(__file__)
        or receipt['auditToolSha256'] != digest(REPO/'scripts/lib/build_artifacts.py') or receipt['sha256'] != digest(archive)):
        raise ValueError('Request, tool or archive changed')
    live_audit(targets, owner)
    if inventory(targets) != receipt['inventory']: raise ValueError('Source changed; retain originals and restage')
    compare(archive, request['cacheRoot'])
    live_audit(targets, owner)
    if inventory(targets) != receipt['inventory']: raise ValueError('Source changed before removal')
    before = shutil.disk_usage(request['cacheRoot']).free
    for p in targets:
        if p.is_dir(): shutil.rmtree(p)
        else: p.unlink()
    result = dict(state='PRESERVED_ENTRIES_MOVED_TO_SHARED_DISK', removed=[str(p) for p in targets],
        archive=str(archive), sha256=receipt['sha256'], reclaimedBytes=shutil.disk_usage(request['cacheRoot']).free-before,
        archivedEntries=len(receipt['inventory']), liveReferenceAuditPassed=True)
    save(Path(file).with_name('move-completed.json'), result, owner.pw_uid, owner.pw_gid)
    print(json.dumps(result))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['stage', 'finalize']); parser.add_argument('--request', required=True)
    args = parser.parse_args()
    try:
        (stage if args.command == 'stage' else finalize)(Path(args.request))
    except Exception as error:
        print(json.dumps(dict(state='PRESERVATION_STOPPED', reason=str(error)))); raise SystemExit(1)
