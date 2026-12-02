import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createScopeGateActor } from './host-scope-gate-actor.mjs';

async function fixture(t, overrides = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gate-actor-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({ parentTaskId: 'parent', agentKind: 'codex-acp',
    targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'Inspect' });
  const options = { rootDir, childId, gateId: 'gate-1', grantGenerationId: 'grant-1',
    scopeDigest: 'a'.repeat(64), isCurrent: () => true,
    writeRelease: async () => true, closeGate: async () => true, ...overrides };
  return { rootDir, childId, store, options, actor: createScopeGateActor(options) };
}

test('gate actor records durable intent before its one release write', async t => {
  let writes = 0, observed;
  const f = await fixture(t, { writeRelease: async () => {
    writes += 1;
    observed = await f.store.readScopeGate({ childId: f.childId, gateId: 'gate-1' });
    return true;
  } });
  await f.actor.prepare();
  const released = await f.actor.release();
  assert.equal(released.writeCompleted, true);
  assert.equal(released.noExecutionProven, false);
  assert.equal(released.authoritative, false);
  assert.equal(observed.intentRecorded, true);
  assert.equal(writes, 1);
  const retired = await f.actor.retire();
  assert.equal(retired.retired, true);
  assert.equal(retired.intentRecorded, true);
  assert.equal(retired.noExecutionProven, false);
  assert.equal((await f.actor.release()).writeAttempted, false);
  assert.equal(writes, 1);
});

test('revocation while intent is being persisted prevents that actor from writing', async t => {
  let arm = false, notify, resume, writes = 0;
  const entered = new Promise(resolve => { notify = resolve; });
  const blocked = new Promise(resolve => { resume = resolve; });
  t.after(() => resume());
  const f = await fixture(t, { fault: async point => {
    if (arm && point === 'published') { arm = false; notify(); await blocked; }
  }, writeRelease: async () => { writes += 1; return true; } });
  await f.actor.prepare();
  arm = true;
  const releasing = f.actor.release();
  await entered;
  const retiring = f.actor.retire();
  resume();
  const [release, retirement] = await Promise.all([releasing, retiring]);
  assert.equal(release.writeAttempted, false);
  assert.equal(release.intentRecorded, true);
  assert.equal(retirement.retired, true);
  assert.equal(retirement.intentRecorded, true);
  assert.equal(retirement.noExecutionProven, false);
  assert.equal(writes, 0);
});

test('another actor cannot acknowledge retirement while the release write is unresolved', async t => {
  let notify, resume, retired = false;
  const entered = new Promise(resolve => { notify = resolve; });
  const blocked = new Promise(resolve => { resume = resolve; });
  t.after(() => resume());
  const f = await fixture(t, { writeRelease: async () => { notify(); await blocked; return true; } });
  const other = createScopeGateActor(f.options);
  await f.actor.prepare();
  const releasing = f.actor.release();
  await entered;
  const retiring = other.retire().then(value => { retired = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(retired, false, 'the write transaction still owns the root lock');
  resume();
  assert.equal((await releasing).writeCompleted, true);
  const result = await retiring;
  assert.equal(result.retired, true);
  assert.equal(result.intentRecorded, true);
  assert.equal(result.noExecutionProven, false);
});

test('separate processes serialize a pending release against retirement', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.actor.prepare();
  const moduleUrl = new URL('./host-scope-gate-actor.mjs', import.meta.url).href;
  const program = `import {createScopeGateActor} from ${JSON.stringify(moduleUrl)};\n` +
    `const [rootDir,childId,mode]=process.argv.slice(1);\n` +
    `const actor=createScopeGateActor({rootDir,childId,gateId:'gate-1',grantGenerationId:'grant-1',` +
    `scopeDigest:'a'.repeat(64),isCurrent:()=>true,closeGate:async()=>true,` +
    `writeRelease:()=>new Promise(resolve=>{console.log('write-pending');` +
    `process.stdin.once('data',()=>resolve(true));})});\n` +
    `if(mode==='release')console.log(JSON.stringify(await actor.release()));` +
    `else {const pending=actor.retire();console.log('retire-queued');console.log(JSON.stringify(await pending));}`;
  const processes = [];
  async function cleanup() {
    for (const item of processes) {
      item.child.stdin.destroy();
      if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill('SIGKILL');
    }
    await Promise.allSettled(processes.map(item => item.exited));
  }
  t.after(cleanup);
  function start(mode) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program, f.rootDir, f.childId, mode],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TMPDIR: process.env.TMPDIR } });
    let stderr = '';
    child.stderr.on('data', bytes => { stderr += bytes.toString().slice(0, 2048); });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal, stderr }));
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const item = { child, exited, lines }; processes.push(item); return item;
  }
  async function line(item) {
    let timer;
    try {
      const value = await Promise.race([item.lines.next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('actor fixture response timed out')), 5000);
      })]);
      assert.equal(value.done, false);
      return value.value;
    } finally { clearTimeout(timer); }
  }
  try {
    const writer = start('release');
    assert.equal(await line(writer), 'write-pending');
    const retiring = start('retire');
    assert.equal(await line(retiring), 'retire-queued');
    let settled = false;
    const result = line(retiring).then(value => { settled = true; return JSON.parse(value); });
    result.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(settled, false, 'retirement must wait while the other process owns the write transaction');
    writer.child.stdin.end('continue\n');
    assert.equal(JSON.parse(await line(writer)).writeCompleted, true);
    const retired = await result;
    assert.equal(retired.retired, true);
    assert.equal(retired.intentRecorded, true);
    assert.equal(retired.noExecutionProven, false);
    for (const item of processes) assert.equal((await item.exited).code, 0);
  } finally { await cleanup(); }
});

test('retirement requested from the write callback reports pending and must be retried', async t => {
  let notify, resume, actor, retirement;
  const entered = new Promise(resolve => { notify = resolve; });
  const blocked = new Promise(resolve => { resume = resolve; });
  t.after(() => resume());
  const f = await fixture(t, { writeRelease: async () => {
    retirement = actor.retire();
    notify();
    await blocked;
    return true;
  } });
  actor = f.actor;
  await actor.prepare();
  const releasing = actor.release();
  await entered;
  const pending = await retirement;
  assert.equal(pending.reason, 'operation-in-progress');
  assert.equal(pending.retired, false);
  assert.equal(pending.intentRecorded, null);
  assert.equal(pending.noExecutionProven, false);
  resume();
  assert.equal((await releasing).writeCompleted, true);
  const result = await actor.retire();
  assert.equal(result.retired, true);
  assert.equal(result.intentRecorded, true);
  assert.equal(result.noExecutionProven, false);
});

test('a callback created during release can retire after the transaction finishes', async t => {
  let actor, trigger, later;
  const wait = new Promise(resolve => { trigger = resolve; });
  const f = await fixture(t, { writeRelease: async () => {
    later = wait.then(() => actor.retire());
    return true;
  } });
  actor = f.actor;
  await actor.prepare();
  assert.equal((await actor.release()).writeCompleted, true);
  trigger();
  const result = await later;
  assert.equal(result.retired, true, 'a completed transaction must not leave a stale re-entry marker');
  assert.equal(result.intentRecorded, true);
  assert.equal(result.noExecutionProven, false);
});

test('retirement requested inside the final grant check prevents the write', async t => {
  let actor, calls = 0, retirement, writes = 0;
  const f = await fixture(t, { isCurrent: () => {
    calls += 1;
    if (calls === 2) retirement = actor.retire();
    return true;
  }, writeRelease: async () => { writes += 1; return true; } });
  actor = f.actor;
  await actor.prepare();
  const release = await actor.release();
  assert.equal(release.writeAttempted, false);
  assert.equal(release.intentRecorded, true);
  assert.equal((await retirement).reason, 'operation-in-progress');
  assert.equal((await actor.retire()).retired, true);
  assert.equal(writes, 0);
});

test('a stale grant or an ambiguous write never permits replay', async t => {
  let current = false, writes = 0;
  const f = await fixture(t, { isCurrent: () => current, writeRelease: () => {
    writes += 1; throw Error('write outcome unknown');
  } });
  await f.actor.prepare();
  assert.equal((await f.actor.release()).reason, 'grant-not-current');
  assert.equal(writes, 0);
  current = true;
  const ambiguous = await f.actor.release();
  assert.equal(ambiguous.reason, 'write-unconfirmed');
  assert.equal(ambiguous.intentRecorded, true);
  assert.equal(ambiguous.noExecutionProven, false);
  const reopened = createScopeGateActor(f.options);
  assert.equal((await reopened.release()).reason, 'intent-already-recorded');
  assert.equal(writes, 1);
  const retired = await reopened.retire();
  assert.equal(retired.intentRecorded, true);
});
