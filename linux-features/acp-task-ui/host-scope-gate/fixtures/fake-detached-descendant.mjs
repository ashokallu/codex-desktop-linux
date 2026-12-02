// Disposable target for the configured-bwrap namespace feasibility test. It
// makes no provider calls and leaves no inherited stdio on its detached child.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const marker = process.argv[2];
if (typeof marker !== 'string' || !marker.startsWith('/workspace/')) process.exit(64);

// The intermediate process creates a new session, creates another detached
// process, and exits. The final process reports its namespace-local identity
// after reparenting and has a short independent lifetime as a cleanup backstop.
const descendant = String.raw`
import fs from 'node:fs';
setTimeout(() => {
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/u);
  fs.writeFileSync(process.argv[1], JSON.stringify({
    pid: process.pid, ppid: process.ppid, pgrp: Number(fields[2]),
    session: Number(fields[3]), namespace: fs.readlinkSync('/proc/self/ns/pid'),
  }));
}, 200);
setTimeout(() => process.exit(0), 15000);
`;
const intermediate = String.raw`
import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['--input-type=module', '-e', process.argv[1], process.argv[2]],
  { detached: true, stdio: 'ignore' });
child.unref();
`;
const child = spawn(process.execPath, ['--input-type=module', '-e', intermediate, descendant, marker],
  { detached: true, stdio: 'ignore' });
child.unref();

// Record these exact attempts only. A denial is not a general proof that no
// other nested-namespace mechanism exists on the host.
const nestedAttempts = [
  ['pid', ['--pid', '--fork', '/bin/true']],
  ['user-pid', ['--user', '--map-root-user', '--pid', '--fork', '/bin/true']],
].map(([kind, args]) => {
  const result = spawnSync('/usr/bin/unshare', args,
    { encoding: 'utf8', timeout: 2000, maxBuffer: 4096 });
  return { kind, status: result.status, signal: result.signal,
    errorCode: result.error?.code ?? null, stderr: String(result.stderr ?? '').slice(0, 300) };
});
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'fixture/parent',
  params: { pid: process.pid, namespace: fs.readlinkSync('/proc/self/ns/pid'), nestedAttempts } }) + '\n');
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
