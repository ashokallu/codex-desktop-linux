import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createChildTaskStore as priorProjectionStore } from './test-fixtures/store-before-release-contracts.mjs';

const exec = promisify(execFile);
const storeUrl = new URL('./child-task-store-v2.mjs', import.meta.url).href;
const input = { parentTaskId: 'parent', agentKind: 'codex-acp', targetMode: 'read-only',
  target: '/workspace', actor: 'codex', text: 'Investigate' };

async function fixture(t, options = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gate-state-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir, ...options });
  const { childId } = await store.create(input);
  const base = { childId, kind: 'scope-gate', schema: 1, gateId: 'gate-1',
    grantGenerationId: 'grant-1', scopeDigest: 'a'.repeat(64) };
  return { rootDir, store, childId, base };
}

test('durable gate intent and retirement survive reopen without claiming no execution', async t => {
  const { rootDir, store, childId, base } = await fixture(t);
  const absent = await store.readScopeGate({ childId, gateId: base.gateId });
  assert.equal(absent.status, 'unknown');
  assert.equal(absent.noExecutionProven, false);
  assert.equal(absent.authoritative, false);
  const prepared = await store.appendEvidence({ ...base, stage: 'prepared' });
  assert.equal(prepared.durable, true);
  assert.equal((await store.appendEvidence({ ...base, stage: 'prepared' })).deduplicated, true);
  const possible = await store.appendEvidence({ ...base, stage: 'execution-possible' });
  assert.equal(possible.durable, true);
  await assert.rejects(store.appendEvidence({ ...base, stage: 'execution-possible' }), { code: 'CONFLICT' });
  await assert.rejects(store.appendEvidence({ ...base, stage: 'prepared' }), { code: 'CONFLICT' });
  const retired = await store.appendEvidence({ ...base, stage: 'retired' });
  assert.equal(retired.durable, true);
  assert.ok(prepared.seq < possible.seq && possible.seq < retired.seq);
  const reopened = createChildTaskStore({ rootDir });
  const status = await reopened.readScopeGate({ childId, gateId: base.gateId });
  assert.deepEqual(status, { status: 'recorded', gateId: base.gateId,
    grantGenerationId: base.grantGenerationId, scopeDigest: base.scopeDigest,
    intentRecorded: true, retired: true, noExecutionProven: false, authoritative: false });
  await assert.rejects(reopened.appendEvidence({ ...base, stage: 'execution-possible' }), { code: 'CONFLICT' });
  await assert.rejects(reopened.appendEvidence({ ...base, stage: 'prepared' }), { code: 'CONFLICT' });
  assert.equal((await reopened.appendEvidence({ ...base, stage: 'retired' })).deduplicated, true);
});

test('unprepared, retired, changed or malformed gate transitions hold', async t => {
  const { store, childId, base } = await fixture(t);
  await assert.rejects(store.appendEvidence({ ...base, stage: 'execution-possible' }), { code: 'CONFLICT' });
  await assert.rejects(store.appendEvidence({ ...base, stage: 'prepared', rawSecret: 'must-not-persist' }),
    { code: 'INVALID_INPUT' });
  for (const field of ['evidenceId', 'projectionDigest']) {
    await assert.rejects(store.appendEvidence({ ...base, gateId: `forged-${field}`,
      stage: 'prepared', [field]: 'b'.repeat(64) }), { code: 'INVALID_INPUT' });
  }
  await store.appendEvidence({ ...base, stage: 'prepared' });
  await assert.rejects(store.appendEvidence({ ...base, grantGenerationId: 'different', stage: 'retired' }),
    { code: 'CONFLICT' });
  await store.appendEvidence({ ...base, stage: 'retired' });
  await assert.rejects(store.appendEvidence({ ...base, stage: 'execution-possible' }), { code: 'CONFLICT' });
  const status = await store.readScopeGate({ childId, gateId: base.gateId });
  assert.equal(status.intentRecorded, false);
  assert.equal(status.retired, true);
  assert.equal(status.noExecutionProven, false, 'a journal state alone cannot prove every gate writer is closed');
  assert.doesNotMatch(JSON.stringify(await store.readHistory({ childId })), /must-not-persist/u);
});

test('separate processes serialize gate intent against retirement in one history root', { timeout: 30000 }, async t => {
  const { rootDir, store, childId, base } = await fixture(t);
  await store.appendEvidence({ ...base, stage: 'prepared' });
  const program = `const {createChildTaskStore}=await import(process.argv[1]);\n` +
    `const [root,event]=[process.argv[2],JSON.parse(process.argv[3])];\n` +
    `try { const ack=await createChildTaskStore({rootDir:root}).appendEvidence(event);` +
    `console.log(JSON.stringify({ok:true,seq:ack.seq})); }` +
    ` catch(error) { console.log(JSON.stringify({ok:false,code:error.code})); }`;
  const run = async stage => {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', program, storeUrl, rootDir,
      JSON.stringify({ ...base, stage })], { timeout: 20000,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TMPDIR: process.env.TMPDIR } });
    return JSON.parse(stdout);
  };
  const [intent, retirement] = await Promise.all([run('execution-possible'), run('retired')]);
  assert.equal(retirement.ok, true, JSON.stringify({ intent, retirement }));
  if (intent.ok) assert.ok(intent.seq < retirement.seq, 'retirement must follow a committed intent');
  else assert.equal(intent.code, 'CONFLICT', 'retirement winning must prevent a later intent');
  const status = await createChildTaskStore({ rootDir }).readScopeGate({ childId, gateId: base.gateId });
  assert.equal(status.retired, true);
  assert.equal(status.intentRecorded, intent.ok);
  assert.equal(status.noExecutionProven, false);
});

test('an interrupted intent append never reports proof that execution was prevented', async t => {
  for (const point of ['file-synced', 'published', 'directory-synced']) await t.test(point, async subtest => {
    let inject = false;
    const { rootDir, store, childId, base } = await fixture(subtest, { fault: async observed => {
      if (inject && observed === point) throw Error('fixture interrupted');
    } });
    await store.appendEvidence({ ...base, stage: 'prepared' });
    inject = true;
    await assert.rejects(store.appendEvidence({ ...base, stage: 'execution-possible' }), /fixture interrupted/u);
    const reopened = createChildTaskStore({ rootDir });
    const status = await reopened.readScopeGate({ childId, gateId: base.gateId });
    assert.equal(status.status, 'recorded');
    assert.equal(status.intentRecorded, point !== 'file-synced',
      'a published intent must be recovered even if its acknowledgment was lost');
    assert.equal(status.noExecutionProven, false);
    assert.equal(status.authoritative, false);
    if (status.intentRecorded) await assert.rejects(
      reopened.appendEvidence({ ...base, stage: 'execution-possible' }), { code: 'CONFLICT' });
  });
});

test('an older projection reader holds on gate state after normal and interrupted publication', async t => {
  const { rootDir, store, childId, base } = await fixture(t);
  const pointer = path.join(rootDir, 'children', `${childId}.json`);
  const before = await readFile(pointer);
  await store.appendEvidence({ ...base, stage: 'prepared' });
  await assert.rejects(priorProjectionStore({ rootDir }).read({ childId }), { code: 'STORE_CORRUPT' });
  await writeFile(pointer, before);
  await assert.rejects(priorProjectionStore({ rootDir }).read({ childId }), { code: 'STORE_CORRUPT' });
  const recovered = await createChildTaskStore({ rootDir }).readScopeGate({ childId, gateId: base.gateId });
  assert.equal(recovered.status, 'recorded');
  assert.equal(recovered.noExecutionProven, false);
});
