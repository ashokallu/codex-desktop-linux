#!/usr/bin/env python3
"""Run an approved command in a dedicated owner-visible xterm, without recording credentials."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shlex
import stat
import subprocess
import threading
import time

XTERM = '/usr/bin/xterm'
SUDO = '/usr/bin/sudo'


def digest(path):
    with open(path, 'rb') as stream: return hashlib.file_digest(stream, 'sha256').hexdigest()


def record(root, name, value):
    fd=os.open(root/name, os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd,'w') as stream:
        json.dump(value,stream);stream.write('\n');stream.flush();os.fsync(stream.fileno())


def request(file):
    file=Path(file);info=file.lstat();root=file.parent
    state=Path(os.environ.get('XDG_STATE_HOME',str(Path.home()/'.local/state')))/'codex-desktop/owner-terminals'
    if (not file.is_absolute() or file.resolve()!=file or not stat.S_ISREG(info.st_mode)
        or info.st_nlink!=1 or info.st_uid!=os.geteuid() or info.st_mode&0o077
        or root.stat().st_uid!=os.geteuid() or root.stat().st_mode&0o077 or not root.is_relative_to(state)):
        raise ValueError('Use an owner-private canonical request and directory')
    value=json.loads(file.read_text())
    if set(value)!={'schemaVersion','title','cwd','argv','sudo','keepAlive','holdSeconds'} or value['schemaVersion']!=1:
        raise ValueError('Unsupported terminal request schema')
    if (not isinstance(value['title'],str) or not 1<=len(value['title'])<=100
        or any(ord(c)<32 or ord(c)==127 for c in value['title'])):
        raise ValueError('Title must be nonempty and contain no terminal control characters')
    cwd=Path(value['cwd'])
    if not cwd.is_absolute() or cwd.resolve()!=cwd or not cwd.is_dir():raise ValueError('Use the exact canonical checkout')
    argv=value['argv']
    if (not isinstance(argv,list) or not argv or not all(isinstance(x,str) and '\0' not in x for x in argv)
        or not Path(argv[0]).is_absolute()):raise ValueError('Command requires exact argv and an absolute executable')
    if type(value['sudo']) is not bool or type(value['keepAlive']) is not bool or (value['keepAlive'] and not value['sudo']):
        raise ValueError('Keepalive is limited to explicitly requested sudo work')
    if type(value['holdSeconds']) is not int or not 0<=value['holdSeconds']<=300:raise ValueError('Invalid hold duration')
    return value,root


def process_identity(pid):
    try:return dict(pid=pid,startTicks=int(Path('/proc',str(pid),'stat').read_text().rsplit(')',1)[1].split()[19]))
    except (OSError,ValueError,IndexError):return dict(pid=pid,startTicks=None)


PR_SET_CHILD_SUBREAPER = 36


def become_subreaper():
    """Adopt orphaned descendants here instead of leaving them to the terminal.

    xterm only waits for its own direct child. Without this, a grandchild that
    outlives the command is reparented to xterm, exits there, and stays an
    unreaped zombie holding the terminal's process group and session. A group
    scan counts a zombie exactly like a live process, so that group never proves
    empty. Adopting the orphans here keeps them attributable and reapable.
    """
    try:
        import ctypes
        libc=ctypes.CDLL(None,use_errno=True)
        return libc.prctl(PR_SET_CHILD_SUBREAPER,1,0,0,0)==0
    except Exception:
        return False


def live_children():
    """Bounded identity of this process's remaining children, for the receipt."""
    children=[]
    try:names=os.listdir('/proc')
    except OSError:return children
    for name in names:
        if not name.isdigit():continue
        try:
            fields=Path('/proc',name,'stat').read_text().rsplit(')',1)[1].split()
            if int(fields[1])!=os.getpid():continue
            # Start ticks are recorded with the pid so a later reconciliation
            # can tell this survivor from a reused pid.
            children.append(dict(pid=int(name),state=fields[0],startTicks=int(fields[19])))
        except (OSError,ValueError,IndexError):continue
    return sorted(children,key=lambda row:row['pid'])


def reap_descendants(grace=2.0,waitpid=None,children=None):
    """Reap every exited descendant this process adopted, bounded in time.

    Returns the reaped count and any child still alive after the grace. A
    survivor is recorded rather than waited on forever: the receipt must say
    what remained, not hide it behind an unbounded wait.
    """
    waitpid=waitpid or os.waitpid;children=children or live_children
    reaped=0;deadline=time.monotonic()+grace
    while True:
        try:pid,_=waitpid(-1,os.WNOHANG)
        except ChildProcessError:return reaped,[]
        if pid:
            reaped+=1;continue
        if time.monotonic()>=deadline:return reaped,children()
        time.sleep(0.02)


def session_identity():
    try:return dict(sid=os.getsid(0),pgid=os.getpgid(0))
    except OSError:return dict(sid=None,pgid=None)


def authenticate(root, run=subprocess.run):
    quiet=dict(stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    if run([SUDO,'-n','-v'],**quiet).returncode==0:return True
    record(root,'auth-required.json',dict(state='OWNER_AUTHENTICATION_REQUIRED'))
    print('Enter your sudo password in THIS terminal. Do not put it in chat.',flush=True)
    # Inherit the visible TTY. No -S, stdin pipe, transcript, credential value or log capture.
    if run([SUDO,'-v']).returncode!=0:return False
    return run([SUDO,'-n','-v'],**quiet).returncode==0


def keepalive(stop,root,tty):
    while not stop.wait(45):
        try:
            if os.ttyname(0)!=tty:raise ValueError('TTY changed')
            result=subprocess.run([SUDO,'-n','-v'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,timeout=10)
            if result.returncode:raise ValueError('Authorization expired')
        except Exception:
            record(root,'auth-refresh-stopped.json',dict(state='AUTH_MAINTENANCE_STOPPED'))
            return


def launch(file):
    value,root=request(file)
    if os.geteuid()==0:raise PermissionError('Launch the terminal as the ordinary owner')
    image=Path(XTERM);info=image.stat()
    if image.resolve()!=image or info.st_uid!=0 or info.st_mode&0o022 or not os.access(image,os.X_OK):
        raise ValueError('Use the root-owned system xterm executable')
    lock=os.open(root/'launch.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
    try:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if (root/'launch.json').exists():raise ValueError('Already launched; reconcile this exact terminal instead of duplicating it')
        record(root,'launch.json',dict(state='OWNER_TERMINAL_LAUNCHING',requestSha256=digest(file),
            toolSha256=digest(__file__),xtermSha256=digest(image),title=value['title']))
        child=subprocess.Popen([XTERM,'-title',value['title'],'-geometry','110x18','-e',
            '/usr/bin/python3','-B',str(Path(__file__).resolve()),'_run','--request',str(file)],
            cwd=value['cwd'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
        record(root,'process.json',dict(**process_identity(child.pid),title=value['title']))
        print(json.dumps(dict(state='OWNER_TERMINAL_STARTED',pid=child.pid,title=value['title'],
            resultDirectory=str(root),visibleUiVerified=False)))
    finally:os.close(lock)


def execute(file):
    value,root=request(file);launch=json.loads((root/'launch.json').read_text())
    if launch['requestSha256']!=digest(file) or launch['toolSha256']!=digest(__file__):raise ValueError('Frozen terminal input changed')
    if not os.isatty(0) or not os.isatty(1):raise ValueError('The command must run in its visible terminal TTY')
    tty=os.ttyname(0);record(root,'ready.json',dict(state='OWNER_TERMINAL_READY',tty=tty,pid=os.getpid(),cwd=os.getcwd(),
        **session_identity()))
    print(value['title']+'\nCommand: '+shlex.join(value['argv']),flush=True)
    if value['sudo'] and not authenticate(root):
        record(root,'result.json',dict(state='OWNER_AUTHENTICATION_NOT_COMPLETED',exitCode=1,commandStarted=False,tty=tty))
        return 1
    if value['sudo']:record(root,'auth-ready.json',dict(state='OWNER_AUTHENTICATION_READY',tty=tty))
    if digest(file)!=launch['requestSha256']:raise ValueError('Frozen terminal input changed while awaiting authentication')
    stop=threading.Event();thread=None
    if value['keepAlive']:
        thread=threading.Thread(target=keepalive,args=(stop,root,tty));thread.start()
    argv=[SUDO,'-n','--',*value['argv']] if value['sudo'] else value['argv']
    # Adopt orphans before the command can create any, so a surviving grandchild
    # is reparented here rather than to xterm where nothing would reap it.
    subreaper=become_subreaper()
    try:
        command=subprocess.Popen(argv,cwd=value['cwd'])
        record(root,'command-started.json',dict(**process_identity(command.pid),requestSha256=launch['requestSha256'],tty=tty))
        code=command.wait()
    finally:
        stop.set()
        if thread:thread.join(timeout=12)
    reaped,survivors=reap_descendants()
    result=dict(state='OWNER_COMMAND_COMPLETED' if code==0 else 'OWNER_COMMAND_FAILED',exitCode=code,
        commandStarted=True,requestSha256=launch['requestSha256'],tty=tty,subreaper=subreaper,
        reapedDescendants=reaped,survivingDescendants=survivors)
    record(root,'result.json',result);print(json.dumps(result),flush=True)
    if value['holdSeconds']:time.sleep(value['holdSeconds'])
    return code


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command',choices=['launch','_run']);parser.add_argument('--request',required=True)
    args=parser.parse_args()
    try:
        if args.command=='launch':launch(Path(args.request))
        else:raise SystemExit(execute(Path(args.request)))
    except Exception as error:
        print(json.dumps(dict(state='OWNER_TERMINAL_STOPPED',reason=str(error))));raise SystemExit(1)
