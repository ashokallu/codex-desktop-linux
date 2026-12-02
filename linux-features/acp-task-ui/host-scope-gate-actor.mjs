// Single-history-root gate ordering groundwork. This module is not registered
// with a production route: its callbacks are not host authority, and neither
// its lock nor its journal proves a common view across configurable roots or
// fences an older host. No result proves that a target did not execute.
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { withJournalLock } from './child-task-journal.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const receiptValid = ack => ack?.durable === true && Number.isSafeInteger(ack.seq) && ack.seq > 0 &&
  typeof ack.hash === 'string' && HASH.test(ack.hash);
const common = Object.freeze({ noExecutionProven: false, authoritative: false });
const activeActorRoots = new AsyncLocalStorage();

export function createScopeGateActor({ rootDir, childId, gateId, grantGenerationId, scopeDigest,
  isCurrent, writeRelease, closeGate, fault } = {}) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || path.resolve(rootDir) !== rootDir ||
      ![childId, gateId, grantGenerationId].every(value => typeof value === 'string' && ID.test(value)) ||
      typeof scopeDigest !== 'string' || !HASH.test(scopeDigest) ||
      ![isCurrent, writeRelease, closeGate].every(value => typeof value === 'function') ||
      (fault !== undefined && typeof fault !== 'function')) throw new TypeError('Invalid scope-gate actor');
  const store = createChildTaskStore({ rootDir, ...(fault ? { fault } : {}) });
  const identity = { childId, kind: 'scope-gate', schema: 1, gateId, grantGenerationId, scopeDigest };
  let retirementRequested = false;
  const current = () => { try { return isCurrent() === true; } catch { return false; } };
  const read = () => store.readScopeGate({ childId, gateId });
  const matches = state => state.status === 'recorded' && state.gateId === gateId &&
    state.grantGenerationId === grantGenerationId && state.scopeDigest === scopeDigest;
  const append = async stage => {
    const ack = await store.appendEvidence({ ...identity, stage });
    if (!receiptValid(ack)) throw Error('SCOPE_GATE_DURABILITY_UNCONFIRMED');
    return ack;
  };
  const activeHere = () => activeActorRoots.getStore()?.some(lease => lease.held && lease.rootDir === rootDir) === true;
  const transact = operation => withJournalLock(rootDir, async () => {
    const lease = { rootDir, held: true };
    const roots = [...(activeActorRoots.getStore() ?? []), lease];
    try { return await activeActorRoots.run(roots, operation); }
    finally { lease.held = false; }
  });

  async function prepare() {
    if (activeHere()) throw Error('SCOPE_GATE_OPERATION_IN_PROGRESS');
    if (retirementRequested) throw Error('SCOPE_GATE_RETIREMENT_PENDING');
    await append('prepared');
    return { prepared: true, ...common };
  }

  async function release() {
    if (activeHere()) return { ok: false, reason: 'operation-in-progress', intentRecorded: null,
      writeAttempted: false, writeCompleted: false, ...common };
    return transact(async () => {
      const state = await read();
      const held = (reason, intentRecorded = false) => ({ ok: false, reason, intentRecorded,
        writeAttempted: false, writeCompleted: false, ...common });
      if (!matches(state)) return held(state.status === 'unknown' ? 'gate-unprepared' : 'binding-changed');
      if (state.retired) return held('gate-retired', state.intentRecorded);
      if (state.intentRecorded) return held('intent-already-recorded', true);
      if (retirementRequested) return held('retirement-pending');
      if (!current()) return held('grant-not-current');
      if (retirementRequested) return held('retirement-pending');
      await append('execution-possible');
      // Revocation can be requested while persistence yields. There must be no
      // asynchronous step between this final check and starting the write.
      if (retirementRequested) return held('retirement-pending', true);
      const granted = current();
      if (retirementRequested || !granted) return held(retirementRequested ? 'retirement-pending' : 'grant-not-current', true);
      let completed = false;
      try { completed = await writeRelease() === true; } catch { /* delivery may still have occurred */ }
      return { ok: completed, reason: completed ? null : 'write-unconfirmed', intentRecorded: true,
        writeAttempted: true, writeCompleted: completed, ...common };
    });
  }

  function retire() {
    // Set this synchronously so a release awaiting its journal receipt sees a
    // same-actor revoke before it can start the write.
    retirementRequested = true;
    if (activeHere()) return Promise.resolve({ ok: false, reason: 'operation-in-progress', retired: false,
      intentRecorded: null, closeCompleted: false, ...common });
    return transact(async () => {
      const state = await read();
      if (!matches(state)) return { ok: false, reason: state.status === 'unknown' ? 'gate-unprepared' : 'binding-changed',
        retired: false, intentRecorded: state.intentRecorded ?? null, closeCompleted: false, ...common };
      if (!state.retired) await append('retired');
      let closed = false;
      try { closed = await closeGate() === true; } catch { /* cleanup remains unconfirmed */ }
      return { ok: closed, reason: closed ? null : 'close-unconfirmed', retired: true,
        intentRecorded: state.intentRecorded, closeCompleted: closed, ...common };
    });
  }

  // A hung write or close retains the lock until it settles. Callers must keep
  // the operation tracked and report pending cleanup; a timeout must not
  // release the lock while a write can still be delivered.
  return Object.freeze({ prepare, release, retire });
}
