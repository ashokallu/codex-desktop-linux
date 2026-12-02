import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  isLoopbackListener,
  proveSharedBrowserIsolation,
} from './browser-proof.mjs';

function setupFakeProc(t, {
  brokerNs = {
    user: 'user:[10000]',
    net: 'net:[10001]',
    mnt: 'mnt:[10002]',
    pid: 'pid:[10003]',
    ipc: 'ipc:[10004]',
    uts: 'uts:[10005]',
  },
  processes = [],
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-proc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Broker self ns
  const selfNs = path.join(dir, 'self', 'ns');
  fs.mkdirSync(selfNs, { recursive: true });
  for (const [k, v] of Object.entries(brokerNs)) {
    fs.symlinkSync(v, path.join(selfNs, k));
  }

  for (const p of processes) {
    const pDir = path.join(dir, String(p.pid));
    fs.mkdirSync(pDir, { recursive: true });

    // stat: pid (name) state ppid
    fs.writeFileSync(path.join(pDir, 'stat'), `${p.pid} (chrome) S ${p.ppid ?? 1} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`);

    // cmdline
    fs.writeFileSync(path.join(pDir, 'cmdline'), p.cmdline ?? '');

    // status
    fs.writeFileSync(path.join(pDir, 'status'), p.status ?? 'Seccomp:\t2\nSeccomp_filters:\t1\n');

    // net/dev
    const netDir = path.join(pDir, 'net');
    fs.mkdirSync(netDir, { recursive: true });
    fs.writeFileSync(path.join(netDir, 'dev'), p.netDev ?? 'Inter-|   Receive\n face |bytes\n  lo: 100 0 0 0\n');
    fs.writeFileSync(path.join(netDir, 'tcp'), p.netTcp ?? '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n');
    fs.writeFileSync(path.join(netDir, 'tcp6'), p.netTcp6 ?? '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n');

    // ns
    const nsDir = path.join(pDir, 'ns');
    fs.mkdirSync(nsDir, { recursive: true });
    const pNs = {
      user: 'user:[20000]',
      net: 'net:[20001]',
      mnt: 'mnt:[20002]',
      pid: 'pid:[20003]',
      ipc: 'ipc:[20004]',
      uts: 'uts:[20005]',
      ...(p.ns ?? {}),
    };
    for (const [k, v] of Object.entries(pNs)) {
      if (v !== null) fs.symlinkSync(v, path.join(nsDir, k));
    }

    // fd
    const fdDir = path.join(pDir, 'fd');
    fs.mkdirSync(fdDir, { recursive: true });
    for (const [fd, target] of Object.entries(p.fds ?? {})) {
      try {
        fs.symlinkSync(target, path.join(fdDir, fd));
      } catch {
        fs.writeFileSync(path.join(fdDir, fd), target);
      }
    }

    // root
    const rootDir = path.join(pDir, 'root');
    fs.mkdirSync(rootDir, { recursive: true });
    const entries = p.rootEntries ?? ['bin', 'dev', 'etc', 'lib', 'lib64', 'old_root', 'opt', 'proc', 'tmp', 'usr'];
    for (const entry of entries) {
      fs.mkdirSync(path.join(rootDir, entry), { recursive: true });
    }
    if (p.rootLink !== false) {
      fs.writeFileSync(path.join(pDir, 'root.link'), p.rootLink ?? '/');
    }
  }

  return dir;
}

function baseValidProcesses() {
  return [
    {
      pid: 100,
      ppid: 1, // leader
      cmdline: '/bin/sh\0-c\0confinement\0',
      ns: { mnt: 'mnt:[20002]' },
    },
    {
      pid: 101,
      ppid: 100, // browser
      cmdline: '/opt/google/chrome/chrome\0--remote-debugging-pipe\0--headless=new\0',
      ns: {
        user: 'user:[20000]',
        net: 'net:[20001]',
        mnt: 'mnt:[20002]',
        pid: 'pid:[20003]',
        ipc: 'ipc:[20004]',
        uts: 'uts:[20005]',
      },
    },
    {
      pid: 102,
      ppid: 101, // renderer
      cmdline: '/opt/google/chrome/chrome\0--type=renderer\0',
      status: 'Seccomp:\t2\nSeccomp_filters:\t2\n',
      ns: {
        user: 'user:[30000]', // distinct from browser and broker
        net: 'net:[20001]',
        mnt: 'mnt:[20002]',
        pid: 'pid:[20003]',
        ipc: 'ipc:[20004]',
        uts: 'uts:[20005]',
      },
    },
  ];
}

test('isolation proof passes on valid confined browser layout', (t) => {
  const proc = setupFakeProc(t, { processes: baseValidProcesses() });
  const result = proveSharedBrowserIsolation({
    leaderPid: 100,
    procRoot: proc,
    requireRenderer: true,
  });
  assert.equal(result.ok, true, `unexpected error: ${result.code}: ${result.message}`);
  assert.equal(result.evidence.browserNamespacesSeparate, true);
  assert.equal(result.evidence.pidNamespaceSeparate, true);
  assert.equal(result.evidence.ipcNamespaceSeparate, true);
  assert.equal(result.evidence.utsNamespaceSeparate, true);
  assert.equal(result.evidence.rendererSeccompFiltered, true);
  assert.equal(result.evidence.networkDevicesLoopbackOnly, true);
});

test('refusal: BROWSER_UNSAFE_FLAG when --no-sandbox is passed', (t) => {
  const procs = baseValidProcesses();
  procs[1].cmdline += '--no-sandbox\0';
  const proc = setupFakeProc(t, { processes: procs });
  const result = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: proc });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BROWSER_UNSAFE_FLAG');
});

test('refusal: BROWSER_UNSAFE_FLAG when --remote-debugging-port is passed', (t) => {
  const procs = baseValidProcesses();
  procs[1].cmdline += '--remote-debugging-port=9222\0';
  const proc = setupFakeProc(t, { processes: procs });
  const result = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: proc });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BROWSER_UNSAFE_FLAG');
});

test('refusal: BROWSER_NETWORK_REACHABLE when non-loopback device is seen', (t) => {
  const procs = baseValidProcesses();
  procs[1].netDev = 'Inter-|   Receive\n face |bytes\n  lo: 100 0\n  eth0: 200 0\n';
  const proc = setupFakeProc(t, { processes: procs });
  const result = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: proc });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BROWSER_NETWORK_REACHABLE');
});

test('refusal: BROWSER_LISTENER_PRESENT when browser holds listening socket', (t) => {
  const procs = baseValidProcesses();
  procs[1].netTcp = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n' +
    '   0: 0100007F:2382 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 99999 1\n';
  procs[1].fds = { '3': 'socket:[99999]' };
  const proc = setupFakeProc(t, { processes: procs });
  const result = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: proc });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BROWSER_LISTENER_PRESENT');
});

test('refusal: BROWSER_NAMESPACE_SHARED when PID namespace matches broker', (t) => {
  const procs = baseValidProcesses();
  procs[1].ns.pid = 'pid:[10003]'; // matches brokerNs.pid
  const proc = setupFakeProc(t, { processes: procs });
  const result = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: proc });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BROWSER_NAMESPACE_SHARED');
});

test('refusal: BROWSER_NAMESPACE_SHARED when IPC or UTS namespace matches broker', (t) => {
  // Test IPC
  const procsIpc = baseValidProcesses();
  procsIpc[1].ns.ipc = 'ipc:[10004]'; // matches brokerNs.ipc
  const procIpc = setupFakeProc(t, { processes: procsIpc });
  const resIpc = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: procIpc });
  assert.equal(resIpc.ok, false);
  assert.equal(resIpc.code, 'BROWSER_NAMESPACE_SHARED');

  // Test UTS
  const procsUts = baseValidProcesses();
  procsUts[1].ns.uts = 'uts:[10005]'; // matches brokerNs.uts
  const procUts = setupFakeProc(t, { processes: procsUts });
  const resUts = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: procUts });
  assert.equal(resUts.ok, false);
  assert.equal(resUts.code, 'BROWSER_NAMESPACE_SHARED');
});

test('refusal: BROWSER_ROOT_NOT_CONFINED when root entries contain host paths', (t) => {
  const procs = baseValidProcesses();
  procs[1].rootEntries = ['bin', 'dev', 'etc', 'home', 'usr']; // 'home' is unconfined
  const proc = setupFakeProc(t, { processes: procs });
  const result = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: proc });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BROWSER_ROOT_NOT_CONFINED');
});

test('refusal: BROWSER_ROOT_NOT_CONFINED when root link is not /', (t) => {
  const procs = baseValidProcesses();
  procs[1].rootLink = '/host/root';
  const proc = setupFakeProc(t, { processes: procs });
  const result = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: proc });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BROWSER_ROOT_NOT_CONFINED');
});

test('refusal: BROWSER_RENDERER_UNSANDBOXED when a renderer is not seccomp-filtered', (t) => {
  const procs = baseValidProcesses();
  procs[2].status = 'Seccomp:\t0\nSeccomp_filters:\t0\n';
  const proc = setupFakeProc(t, { processes: procs });
  const result = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: proc });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BROWSER_RENDERER_UNSANDBOXED');
  // A renderer in the browser's own user namespace is refused too, even when
  // it reports a seccomp filter.
  const sharedUser = baseValidProcesses();
  sharedUser[2].ns.user = 'user:[20000]';
  const sharedProc = setupFakeProc(t, { processes: sharedUser });
  const sharedResult = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: sharedProc });
  assert.equal(sharedResult.ok, false);
  assert.equal(sharedResult.code, 'BROWSER_RENDERER_UNSANDBOXED');
});

test('refusal: BROWSER_LISTENER_PRESENT when a companion listens on a routable address', (t) => {
  const procs = baseValidProcesses();
  procs.push({
    pid: 103,
    ppid: 101,
    cmdline: '/usr/bin/node\0server.js\0' + '39471\0',
    ns: { user: 'user:[20000]', net: 'net:[20001]', mnt: 'mnt:[20099]', pid: 'pid:[20003]', ipc: 'ipc:[20004]', uts: 'uts:[20005]' },
    netTcp: '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n' +
      '   0: 00000000:2382 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 88888 1\n',
    fds: { '3': 'socket:[88888]' },
  });
  const proc = setupFakeProc(t, { processes: procs });
  const result = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: proc });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BROWSER_LISTENER_PRESENT');
});

test('a companion listener on the namespace loopback is counted, not refused', (t) => {
  const procs = baseValidProcesses();
  procs.push({
    pid: 103,
    ppid: 101,
    cmdline: '/usr/bin/node\0server.js\0' + '39471\0',
    ns: { user: 'user:[20000]', net: 'net:[20001]', mnt: 'mnt:[20099]', pid: 'pid:[20003]', ipc: 'ipc:[20004]', uts: 'uts:[20005]' },
    netTcp: '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n' +
      '   0: 0100007F:2382 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 88889 1\n',
    fds: { '3': 'socket:[88889]' },
  });
  const proc = setupFakeProc(t, { processes: procs });
  const result = proveSharedBrowserIsolation({ leaderPid: 100, procRoot: proc, route: 'unshare' });
  assert.equal(result.ok, true, `${result.code}: ${result.message}`);
  assert.equal(result.evidence.companionListenerCount, 1);
  assert.equal(result.evidence.route, 'unshare');
});

test('isLoopbackListener decodes and verifies full IPv4 and IPv6 addresses', () => {
  // IPv4 127.0.0.1 -> 0100007F (little-endian hex)
  assert.equal(isLoopbackListener({ address: '0100007F', ipv6: false }), true);
  // IPv4 127.0.0.2 -> 0200007F
  assert.equal(isLoopbackListener({ address: '0200007F', ipv6: false }), true);
  // IPv4 0.0.0.0 -> 00000000
  assert.equal(isLoopbackListener({ address: '00000000', ipv6: false }), false);
  // IPv4 1.2.3.4 -> 04030201
  assert.equal(isLoopbackListener({ address: '04030201', ipv6: false }), false);
  // IPv4 ending with 7F but NOT loopback: 1.2.3.127 -> 7F030201 (or non-127 first octet)
  assert.equal(isLoopbackListener({ address: '7F030201', ipv6: false }), false);
  // Non-hex or invalid length
  assert.equal(isLoopbackListener({ address: 'invalid', ipv6: false }), false);

  // IPv6 ::1 (32 hex little-endian words)
  assert.equal(isLoopbackListener({ address: '00000000000000000000000001000000', ipv6: true }), true);
  // IPv6 IPv4-mapped 127.0.0.1 (::ffff:127.0.0.1)
  assert.equal(isLoopbackListener({ address: '0000000000000000FFFF00000100007F', ipv6: true }), true);
  // IPv6 :: (any)
  assert.equal(isLoopbackListener({ address: '00000000000000000000000000000000', ipv6: true }), false);
  // IPv6 routable
  assert.equal(isLoopbackListener({ address: '00000000000000000000000002000000', ipv6: true }), false);
});
