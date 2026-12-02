// Provider-free feasibility only. This does not qualify a trusted-host route
// or establish containment against an uncooperative same-UID process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { constants, promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const CGROUP2_SUPER_MAGIC = 0x63677270;
const decodeMount = value => value.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8)));

async function currentCgroup() {
  const membership = (await fs.readFile('/proc/self/cgroup', 'utf8')).split('\n')
    .find(line => line.startsWith('0::'))?.slice(3);
  if (!membership?.startsWith('/')) return null;
  const mounts = (await fs.readFile('/proc/self/mountinfo', 'utf8')).split('\n');
  for (const line of mounts) {
    const [left, right] = line.split(' - ');
    if (!right?.startsWith('cgroup2 ')) continue;
    const fields = left.split(' '), root = decodeMount(fields[3]), mount = decodeMount(fields[4]);
    const relative = path.posix.relative(root, membership);
    if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) continue;
    const mountReal = await fs.realpath(mount), parent = await fs.realpath(path.join(mountReal, relative));
    if (parent !== mountReal && !parent.startsWith(mountReal + path.sep)) continue;
    if (Number((await fs.statfs(parent)).type) !== CGROUP2_SUPER_MAGIC) continue;
    const info = await fs.lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()) continue;
    try { await fs.access(parent, constants.W_OK); await fs.access(path.join(parent, 'cgroup.procs'), constants.W_OK); }
    catch { continue; }
    const pids = (await fs.readFile(path.join(parent, 'cgroup.procs'), 'utf8')).trim().split(/\s+/u);
    if (!pids.includes(String(process.pid))) continue;
    return { parent, info };
  }
  return null;
}

function nextLine(lines, child) {
  let timer;
  return Promise.race([
    once(lines, 'line').then(([line]) => JSON.parse(line)),
    once(child, 'exit').then(() => { throw Error('fixture exited before responding'); }),
    new Promise((_, reject) => { timer = setTimeout(() => reject(Error('fixture response timed out')), 3000); }),
  ]).finally(() => clearTimeout(timer));
}

test('a delegated cgroup does not by itself prove same-UID containment', { timeout: 15_000 }, async t => {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' || process.getuid() === 0) {
    return t.skip('requires a non-root Linux account');
  }
  let current;
  try { current = await currentCgroup(); }
  catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes(error.code)) {
      return t.skip(`cgroup discovery unavailable: ${error.code}`);
    }
    throw error;
  }
  if (!current) return t.skip('no writable, owned cgroup-v2 membership was observed');
  const directory = path.join(current.parent, `acp-feasibility-${randomBytes(12).toString('hex')}`);
  try { await fs.mkdir(directory, { mode: 0o700 }); }
  catch (error) {
    if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) return t.skip(`child cgroup creation refused: ${error.code}`);
    throw error;
  }
  const created = await fs.lstat(directory);
  let child = null, closed = null, lines = null;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin.end('{"command":"quit"}\n');
    }
    if (closed) {
      let timer;
      try { await Promise.race([closed, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('fixture child did not exit')), 3000);
      })]); } finally { clearTimeout(timer); }
    }
    lines?.close();
    const currentParent = await fs.lstat(current.parent), currentDir = await fs.lstat(directory);
    assert.equal(currentParent.dev, current.info.dev);
    assert.equal(currentParent.ino, current.info.ino);
    assert.equal(currentDir.dev, created.dev);
    assert.equal(currentDir.ino, created.ino);
    assert.equal(currentDir.isDirectory(), true);
    assert.equal((await fs.readFile(path.join(directory, 'cgroup.procs'), 'utf8')).trim(), '',
      'never remove a cgroup containing an unknown process');
    await fs.rmdir(directory);
  });
  assert.equal(created.isDirectory(), true);
  assert.equal(created.uid, process.getuid());
  const parentBeforeSpawn = await fs.lstat(current.parent);
  assert.equal(parentBeforeSpawn.dev, current.info.dev);
  assert.equal(parentBeforeSpawn.ino, current.info.ino);
  assert.equal(await fs.realpath(directory), directory);
  const script = `const fs=require('node:fs'),readline=require('node:readline');
    let parent=null,child=null;
    const emit=value=>process.stdout.write(JSON.stringify(value)+'\\n');
    readline.createInterface({input:process.stdin}).on('line',line=>{
      const message=JSON.parse(line);
      if(message.command==='quit')return process.exit(0);
      if(message.command==='join'){parent=message.parent;child=message.child;}
      try { fs.writeFileSync((message.command==='join'?child:parent)+'/cgroup.procs',String(process.pid));
        emit({stage:message.command,ok:true}); }
      catch(error){emit({stage:message.command,ok:false,code:error.code||'UNKNOWN'});}
    });`;
  child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  child.on('error', () => {});
  child.stderr.resume();
  closed = new Promise(resolve => child.once('close', resolve));
  lines = createInterface({ input: child.stdout });
  let response = nextLine(lines, child);
  child.stdin.write(JSON.stringify({ command: 'join', parent: current.parent, child: directory }) + '\n');
  const joined = await response;
  if (!joined.ok) return t.skip(`synthetic child could not join: ${joined.code}`);
  assert.equal(joined.stage, 'join');
  const joinedMembers = (await fs.readFile(path.join(directory, 'cgroup.procs'), 'utf8'))
    .trim().split(/\s+/u).filter(Boolean);
  assert.deepEqual(joinedMembers, [String(child.pid)], 'only the synthetic child enters the new scope');
  response = nextLine(lines, child);
  child.stdin.write('{"command":"escape"}\n');
  const escaped = await response;
  assert.equal(escaped.stage, 'escape');
  const childMembers = (await fs.readFile(path.join(directory, 'cgroup.procs'), 'utf8')).trim().split(/\s+/u);
  if (escaped.ok) {
    assert.ok(!childMembers.includes(String(child.pid)));
    assert.ok((await fs.readFile(path.join(current.parent, 'cgroup.procs'), 'utf8')).split(/\s+/u)
      .includes(String(child.pid)));
    t.diagnostic('same-UID synthetic process left the child cgroup; this scope is not a containment proof');
  } else {
    assert.ok(childMembers.includes(String(child.pid)));
    t.diagnostic(`same-UID escape attempt was denied (${escaped.code}); complete containment remains unproven`);
  }
});
