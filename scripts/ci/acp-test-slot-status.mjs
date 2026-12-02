#!/usr/bin/env node
// Private, advisory identity for the host-wide ACP test slot. The kernel
// flock remains the authority; this file never grants or releases the slot.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const [action, lock, holderArg, childArg, labelArg, ...testArgs] = process.argv.slice(2);
const ownerFile = typeof lock === 'string' ? `${lock}.owner` : null;
const pid = value => /^[1-9][0-9]{0,9}$/.test(String(value ?? '')) ? Number(value) : null;
const label = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(value)
  ? value : 'unlabelled';
const testName = value => {
  const name = path.basename(String(value));
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.test\.(?:js|mjs)$/.test(name) && !name.includes('ct_') ? name : null;
};

function processInfo(value) {
  const id = pid(value);
  if (!id) return null;
  try {
    const stat = fs.readFileSync(`/proc/${id}/stat`, 'utf8');
    const tail = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
    if (tail.length < 20 || !/^\d+$/.test(tail[19])) return null;
    return { pid: id, state: tail[0], start: tail[19] };
  } catch { return null; }
}

function readOwner() {
  let fd;
  try {
    fd = fs.openSync(ownerFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.size > 4096) return null;
    const bytes = Buffer.alloc(info.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return null;
    const data = JSON.parse(bytes.toString('utf8'));
    if (data?.version !== 1 || !pid(data.holderPid) || typeof data.holderStart !== 'string') return null;
    return data;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function openProcesses() {
  const result = spawnSync('fuser', [lock], { encoding: 'utf8', timeout: 3000 });
  if (result.error) return null;
  return [...new Set((result.stdout ?? '').trim().split(/\s+/).map(pid).filter(Boolean))];
}

function describeOpenProcess(id) {
  const info = processInfo(id);
  if (!info) return null;
  let tests = [];
  try {
    const fd = fs.openSync(`/proc/${id}/cmdline`, 'r');
    try {
      const buffer = Buffer.alloc(4096);
      const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
      tests = buffer.subarray(0, count).toString('utf8').split('\0').map(testName).filter(Boolean).slice(0, 4);
    } finally { fs.closeSync(fd); }
  } catch { /* The process exited or its command is private. */ }
  return { ...info, tests };
}

function kernelOwners() {
  const result = spawnSync('lslocks', ['--json', '--notruncate', '--output', 'PID,TYPE,MODE,PATH'],
    { encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024 });
  try {
    const rows = JSON.parse(result.stdout).locks;
    // lslocks marks a blocked waiter with a trailing '*'; it is not an owner.
    return Array.isArray(rows) ? rows.filter(row => row.path === lock && row.type === 'FLOCK' &&
      typeof row.mode === 'string' && !row.mode.endsWith('*'))
      .map(row => pid(row.pid)).filter(Boolean) : [];
  } catch { return []; }
}

try {
  if (!ownerFile) throw Error('invalid arguments');
  if (action === 'record') {
    const holder = processInfo(holderArg), child = processInfo(childArg);
    if (!holder) throw Error('holder unavailable');
    const cwd = process.cwd();
    const workspace = cwd.includes('/tmp/worktrees/') ? 'isolated checkout' : 'current checkout';
    const data = { version: 1, holderPid: holder.pid, holderStart: holder.start,
      childPid: child?.pid ?? null, childStart: child?.start ?? null,
      owner: label(labelArg), workspace, tests: testArgs.map(testName).filter(Boolean).slice(0, 8),
      startedAt: new Date().toISOString() };
    const temporary = `${ownerFile}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, ownerFile);
    } finally { try { fs.unlinkSync(temporary); } catch {} }
  } else if (action === 'status') {
    const open = openProcesses(), data = readOwner(), holder = data && processInfo(data.holderPid);
    const matches = holder && holder.start === data.holderStart && (open === null || open.includes(holder.pid));
    if (matches) {
      const age = Math.max(0, Math.floor((Date.now() - Date.parse(data.startedAt)) / 1000));
      const tests = Array.isArray(data.tests) ? data.tests.map(testName).filter(Boolean).slice(0, 8) : [];
      console.log(`ACP test slot reported holder: ${label(data.owner)}, PID ${holder.pid}, ${data.workspace === 'isolated checkout' ? 'isolated checkout' : 'current checkout'}, ${Number.isFinite(age) ? age : 0}s elapsed.`);
      if (tests.length) console.log(`Tests: ${tests.join(', ')}`);
      const child = processInfo(data.childPid);
      if (child && child.start === data.childStart) console.log(`Test process PID ${child.pid}.`);
    } else {
      console.log('ACP test slot holder metadata is unavailable or stale.');
      if (data) console.log(`Last recorded owner: ${label(data.owner)}, coordinator PID ${data.holderPid}.`);
      const owners = kernelOwners();
      for (const id of owners) console.log(`Kernel lock owner PID ${id}.`);
      const candidates = (open ?? []).filter(id => id !== process.pid && id !== process.ppid)
        .map(describeOpenProcess).filter(Boolean).slice(0, 8);
      for (const candidate of candidates)
        console.log(`Lock-file process PID ${candidate.pid}, state ${candidate.state}${candidate.tests.length ? `, tests: ${candidate.tests.join(', ')}` : ''}.`);
      if (open === null) console.log('Process inventory is unavailable on this host.');
      else if (owners.length) console.log('The kernel-listed owner is confirmed; other listed processes only have the lock file open.');
      else console.log('These processes have the lock file open; ownership is not confirmed.');
    }
  } else throw Error('invalid arguments');
} catch {
  console.error('ACP test slot identity could not be recorded or inspected.');
  process.exitCode = 1;
}
