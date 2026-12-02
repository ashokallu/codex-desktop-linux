// Source-only P01 experiment: no Desktop runtime or provider is launched.
// A pidfd may provide a race-resistant signal target, but it does not prove a
// complete descendant scope or authorize release.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const PYTHON = '/usr/bin/python3';
const experiment = String.raw`
import ctypes, errno, json, os, signal, subprocess, sys, time

def deadline(_signal, _frame):
    raise TimeoutError('pidfd fixture deadline expired')
signal.signal(signal.SIGALRM, deadline)
signal.alarm(10)

# Become a subreaper so that even the orphan fixture remains our child and can
# be reaped before this process exits. Failure holds the experiment.
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), 'PR_SET_CHILD_SUBREAPER failed')
if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
    unavailable = {'supported': False, 'reason': 'python-pidfd-api-unavailable'}
    print(json.dumps({'live': unavailable, 'retired': unavailable, 'ended': unavailable}))
    sys.exit(0)

worker_source = "import signal; signal.alarm(8); print('worker-ready', flush=True); signal.pause()"
leader_source = r'''
import json, signal, subprocess, sys
signal.alarm(8)
worker = subprocess.Popen([sys.executable, '-I', '-S', '-c', sys.argv[1]],
                          stdout=subprocess.PIPE, text=True)
if worker.stdout.readline().strip() != 'worker-ready':
    raise RuntimeError('worker did not become ready')
def stop(_signal, _frame):
    worker.wait(timeout=3)
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
print(json.dumps({'worker': worker.pid}), flush=True)
if sys.stdin.readline().strip() != 'go':
    raise RuntimeError('missing fixture barrier')
if sys.argv[2] == 'retire':
    sys.exit(0)
if sys.argv[2] == 'ended':
    worker.terminate()
    worker.wait(timeout=3)
    sys.exit(0)
print('armed', flush=True)
signal.pause()
'''

def run(mode):
    proc = subprocess.Popen([sys.executable, '-I', '-S', '-c', leader_source, worker_source, mode],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                            start_new_session=True)
    worker = None
    handle = None
    try:
        line = proc.stdout.readline()
        if not line:
            raise RuntimeError('leader did not announce a worker')
        worker = json.loads(line)['worker']
        if os.getpgid(worker) != proc.pid or os.getsid(worker) != proc.pid:
            raise RuntimeError('fixture worker is outside the intended group or session')
        try:
            handle = os.pidfd_open(proc.pid, 0)
        except OSError as error:
            if error.errno in (errno.ENOSYS, errno.EINVAL, errno.EPERM, errno.EOPNOTSUPP):
                return {'supported': False, 'reason': errno.errorcode.get(error.errno, 'UNKNOWN')}
            raise
        proc.stdin.write('go\n')
        proc.stdin.flush()
        if mode in ('retire', 'ended'):
            proc.wait(timeout=3)
        elif proc.stdout.readline().strip() != 'armed':
            raise RuntimeError('live fixture did not acknowledge the signal barrier')
        try:
            # PIDFD_SIGNAL_PROCESS_GROUP, Linux uapi pidfd.h: 1 << 2.
            signal.pidfd_send_signal(handle, signal.SIGTERM, None, 1 << 2)
            outcome = 'signaled'
        except OSError as error:
            if error.errno in (errno.ENOSYS, errno.EINVAL, errno.EPERM, errno.EOPNOTSUPP):
                return {'supported': False, 'reason': errno.errorcode.get(error.errno, 'UNKNOWN')}
            if mode in ('retire', 'ended') and error.errno == errno.ESRCH:
                outcome = 'stale-handle-refused'
            else:
                raise
        if mode == 'live':
            if outcome != 'signaled' or proc.wait(timeout=3) != 0:
                raise RuntimeError('live fixture group did not stop and reap')
        elif mode == 'retire' and outcome == 'signaled':
            deadline = time.monotonic() + 3
            while True:
                reaped, status = os.waitpid(worker, os.WNOHANG)
                if reaped == worker:
                    if not os.WIFSIGNALED(status) or os.WTERMSIG(status) != signal.SIGTERM:
                        raise RuntimeError('retired group worker did not receive SIGTERM')
                    worker = None
                    break
                if time.monotonic() >= deadline:
                    raise RuntimeError('retired group worker did not stop')
                time.sleep(0.01)
        elif mode == 'ended' and outcome != 'stale-handle-refused':
            raise RuntimeError('ended fixture group accepted a stale handle')
        return {'supported': True, 'outcome': outcome}
    finally:
        if handle is not None:
            os.close(handle)
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=3)
        if worker is not None:
            try:
                reaped, _ = os.waitpid(worker, os.WNOHANG)
                if reaped == 0:
                    os.kill(worker, signal.SIGKILL)
                    os.waitpid(worker, 0)
            except ChildProcessError:
                # The leader already reaped it; never signal an unowned PID.
                pass
        proc.stdin.close()
        proc.stdout.close()
        proc.stderr.close()

print(json.dumps({'live': run('live'), 'retired': run('retire'), 'ended': run('ended')}))
`;

test('pidfd group signaling is measured against disposable live and retired leaders', t => {
  const result = spawnSync(PYTHON, ['-I', '-S', '-c', experiment], { encoding: 'utf8', timeout: 12_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const observed = JSON.parse(result.stdout);
  if (!observed.live.supported || !observed.retired.supported || !observed.ended.supported) {
    t.skip(`pidfd process-group signaling unsupported: ${observed.live.reason ?? observed.retired.reason ?? observed.ended.reason}`);
    return;
  }
  assert.equal(observed.live.outcome, 'signaled');
  assert.ok(['signaled', 'stale-handle-refused'].includes(observed.retired.outcome));
  assert.equal(observed.ended.outcome, 'stale-handle-refused');
  t.diagnostic(`retired leader handle: ${observed.retired.outcome}; PID reuse was not forced`);
});
