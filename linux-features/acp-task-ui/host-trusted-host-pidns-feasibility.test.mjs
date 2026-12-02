// Provider-free feasibility only: the confined PID namespace is not a
// substitute for a qualified trusted-full-host session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexSandboxArgs } from './host-codex-runtime.mjs';

async function bounded(promise, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(message)), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

test('a confined PID namespace cannot assume full host process reach', { timeout: 15_000 }, async t => {
  if (process.platform !== 'linux') return t.skip('requires Linux PID namespaces');
  try { await access('/usr/bin/bwrap'); }
  catch { return t.skip('Bubblewrap is unavailable'); }
  const beforeDigest = createHash('sha256').update(await readFile('/usr/bin/bwrap')).digest('hex');
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-pidns-feasibility-'));
  let target = null, targetClosed = null;
  t.after(async () => {
    if (target && target.exitCode === null && target.signalCode === null) target.stdin.end('exit\n');
    if (targetClosed) await bounded(targetClosed, 'synthetic host process did not exit');
    await rm(root, { recursive: true, force: true });
  });
  const closure = path.join(root, 'closure'), auth = path.join(root, 'fixture-auth');
  await mkdir(path.join(closure, 'node_modules'), { recursive: true });
  await writeFile(auth, '{}');
  target = spawn(process.execPath, ['-e',
    'process.stdout.write("ready\\n");process.stdin.once("data",()=>process.exit(0));process.stdin.resume()'],
  { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  target.on('error', () => {});
  target.stdin.on('error', () => {});
  target.stderr.resume();
  targetClosed = new Promise(resolve => target.once('close', resolve));
  const [ready] = await bounded(once(target.stdout, 'data'), 'synthetic host process did not start');
  assert.equal(ready.toString(), 'ready\n');
  if (!Number.isSafeInteger(target.pid) || target.pid <= 100) {
    return t.skip('the synthetic host PID cannot be distinguished safely in this namespace');
  }
  process.kill(target.pid, 0); // Positive control; this sends no signal.

  const script = `const fs=require('node:fs');let input='';process.stdin.setEncoding('utf8');
    process.stdin.on('data',value=>input+=value);process.stdin.on('end',()=>{
      const pid=Number(input.trim());let reach='ok';
      try{process.kill(pid,0)}catch(error){reach=error.code||'UNKNOWN'}
      process.stdout.write(JSON.stringify({hostVisible:fs.existsSync('/hostproc/'+pid+'/stat'),reach})+'\\n');
    });`;
  const args = codexSandboxArgs({ root: closure, node: process.execPath, codex: process.execPath,
    socat: '/usr/bin/socat', auth }, ['/opt/codex-adapter-node', '-e', script]);
  // Bind the parent proc view before the sandbox mounts its own /proc. Only
  // the test-owned PID is queried; no owner process data is read.
  args.splice(args.indexOf('--proc'), 0, '--dir', '/hostproc', '--ro-bind', '/proc', '/hostproc');
  const sandbox = spawn('/usr/bin/bwrap', args, { stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  let stdout = '', stderr = '';
  sandbox.stdout.setEncoding('utf8'); sandbox.stderr.setEncoding('utf8');
  sandbox.stdout.on('data', value => { stdout += value; });
  sandbox.stderr.on('data', value => { if (stderr.length < 4096) stderr += value; });
  sandbox.on('error', () => {});
  sandbox.stdin.on('error', () => {});
  const sandboxClosed = new Promise(resolve => sandbox.once('close', (code, signal) => resolve({ code, signal })));
  sandbox.stdin.end(String(target.pid) + '\n');
  const exit = await bounded(sandboxClosed, 'PID namespace fixture did not exit');
  if (exit.code !== 0 && /operation not permitted|creating new namespace failed/iu.test(stderr)) {
    return t.skip('PID namespace setup was refused by this host');
  }
  assert.equal(exit.code, 0, `PID namespace fixture did not start: ${stderr}`);
  const observation = JSON.parse(stdout);
  assert.equal(observation.hostVisible, true, 'the test-owned host process must be visible through the bound host proc');
  assert.equal(observation.reach, 'ESRCH', 'signal 0 must not resolve an outside PID in the confined namespace');
  process.kill(target.pid, 0); // The test-owned process remains alive on the host.
  const digest = createHash('sha256').update(await readFile('/usr/bin/bwrap')).digest('hex');
  assert.equal(digest, beforeDigest, 'the observed Bubblewrap bytes changed during the fixture');
  t.diagnostic(`host proc was visible but the outside PID was unreachable; Bubblewrap SHA-256 ${digest}`);
});
