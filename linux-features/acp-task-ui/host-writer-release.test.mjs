import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  RELEASE_ACTIONS, RELEASE_DIMENSIONS, RELEASE_HOLDS, RELEASE_SCHEMA,
  commitWriterRelease, inspectWriterRelease, sha256, summarizeReleaseDecision,
} from './host-writer-release.mjs';
import { readVersionedRecord } from './host-release-contracts.mjs';

const BOOT = 'boot-7f3a';
const GENERATION = 'ctrl-gen-12';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

// A complete, positive evidence set: every dimension established.
function positive(overrides = {}) {
  return {
    childId: 'child-100',
    creatorChildId: 'child-100',
    bootId: BOOT,
    controllerGeneration: GENERATION,
    target: { targetId: 'target-9', ownerEpoch: 3 },
    retainedStateDigest: HASH_A,
    sourceHistoryHead: HASH_B,
    provider: {
      sessionId: 'session-1', jobId: 'job-1', connectionId: 'conn-1',
      terminated: true, durablyUnableToDispatch: false, reconnectable: false,
      evidence: 'authenticated-host', observedBootId: BOOT, observedControllerGeneration: GENERATION,
    },
    writers: {
      // A positive release needs an empty scope and a containment mechanism
      // that survives setsid. A live leader or any surviving member holds.
      scopeId: 'scope-1', scopeClosed: true, drained: true, drainedByScan: true,
      leaderExited: true, leaderPid: 4242, leaderStartTicks: 900, observedLeaderStartTicks: null,
      leaderExit: { observed: true, pid: 4242, startTicks: 900, bootId: BOOT },
      confinement: 'cgroup', unreadable: 0,
      restartObserved: false, scopeContinuityProven: true,
      registeredJobs: [{ id: 'job-shell-1', state: 'settled' }],
      members: [],
      escaped: [{ id: 'escape-1', kind: 'setsid', accounted: true, evidence: 'scope-member' }],
    },
    output: { pendingWrites: 0, acceptedThrough: 12, flushedThrough: 12, classified: true,
      partial: false, partialPreserved: false },
    effects: { inventoryDigest: HASH_A, inventoryStable: true,
      actions: [{ id: 'action-1', disposition: 'completed-recoverable', consequential: true }] },
    ownership: { currentOwnerEpoch: 3, newerContact: false, continuation: false, transfer: false,
      contradictions: [] },
    ...overrides,
  };
}

const mutate = (path, value) => {
  const copy = positive();
  const keys = path.split('.');
  let cursor = copy;
  for (const key of keys.slice(0, -1)) cursor = cursor[key];
  cursor[keys.at(-1)] = value;
  return copy;
};

test('the release vocabulary is fixed and bounded', () => {
  assert.deepEqual([...RELEASE_DIMENSIONS], ['provider', 'writers', 'output', 'effects', 'ownership']);
  assert.equal(RELEASE_SCHEMA, 1);
  // No next action replays a prompt or an external action.
  assert.deepEqual([...RELEASE_ACTIONS],
    ['none', 'retain-and-inspect', 'await-output-drain', 'owner-reconcile-effect',
      'reconcile-ownership', 'requalify-route']);
  assert.ok(RELEASE_HOLDS.includes('escaped-writer-unaccounted'));
  assert.ok(RELEASE_HOLDS.includes('leader-exited-with-descendants'));
});

test('a normal completion with all five dimensions positive is released', () => {
  const inspection = inspectWriterRelease(positive());
  assert.equal(inspection.ok, true);
  assert.equal(inspection.verdict, 'released');
  assert.deepEqual(inspection.holds, []);
  assert.equal(inspection.nextAction, 'none');
  assert.deepEqual(inspection.dimensions.map((entry) => entry.name), [...RELEASE_DIMENSIONS]);
  assert.ok(inspection.dimensions.every((entry) => entry.ok && entry.state === 'released'));
  assert.match(inspection.evidenceDigest, /^[a-f0-9]{64}$/);
});

test('PID-namespace closure releases only when the init and every registered job namespace are closed', () => {
  const evidence = positive();
  evidence.writers = {
    ...evidence.writers,
    confinement: 'pid-namespace',
    leaderPid: 4243,
    leaderStartTicks: 901,
    leaderExit: { observed: true, pid: 4243, startTicks: 901, bootId: BOOT },
    namespaceInitPresent: false,
    namespaceDevice: '4',
    namespaceInode: '5',
    registeredJobs: [{
      id: 'job-shell-1', state: 'settled', confinement: 'pid-namespace',
      namespaceInitObserved: true, namespaceClosed: true,
      namespaceInitPid: 5001, namespaceInitStartTicks: 950,
    }],
  };
  assert.equal(inspectWriterRelease(evidence).verdict, 'released');
  evidence.writers.namespaceInitPresent = true;
  assert.ok(inspectWriterRelease(evidence).holds.includes('namespace-init-live:init'));
  evidence.writers.namespaceInitPresent = false;
  evidence.writers.registeredJobs[0].namespaceClosed = false;
  assert.ok(inspectWriterRelease(evidence).holds.includes(
    'writer-job-scope-unproven:job-shell-1'));
});

test('a positively unspawned job does not require a nonexistent namespace', () => {
  const evidence = positive();
  evidence.writers = { ...evidence.writers, confinement: 'pid-namespace',
    leaderPid: 4243, leaderStartTicks: 901,
    leaderExit: { observed: true, pid: 4243, startTicks: 901, bootId: BOOT },
    namespaceInitPresent: false, namespaceDevice: '4', namespaceInode: '5',
    registeredJobs: [{ id: 'job-never-spawned', state: 'failed', notSpawned: true }] };
  evidence.effects.actions = [{ id: 'job-never-spawned', disposition: 'proved-not-performed', consequential: true }];
  assert.equal(inspectWriterRelease(evidence).verdict, 'released');
  evidence.writers.registeredJobs[0].notSpawned = false;
  assert.ok(inspectWriterRelease(evidence).holds.includes('writer-job-scope-unproven:job-never-spawned'));
  evidence.writers.registeredJobs[0].notSpawned = true;
  evidence.writers.registeredJobs[0].state = 'running';
  assert.ok(inspectWriterRelease(evidence).holds.includes('writer-job-scope-unproven:job-never-spawned'));
});

test('missing or insufficient writer-release observations never become positive evidence', async (t) => {
  for (const [name, change, hold] of [
    ['scan result', (value) => { delete value.writers.drainedByScan; }, 'scope-not-drained'],
    ['unreadable count', (value) => { delete value.writers.unreadable; }, 'malformed-evidence'],
    ['scope continuity', (value) => { value.writers.scopeContinuityProven = false; }, 'scope-continuity-unproven'],
    ['restart observation', (value) => { delete value.writers.restartObserved; }, 'malformed-evidence'],
    ['bare subreaper', (value) => { value.writers.confinement = 'subreaper'; }, 'confinement-unproven'],
    ['leader birth', (value) => { delete value.writers.leaderStartTicks; }, 'writer-identity-unproven'],
    ['leader exit', (value) => { delete value.writers.leaderExit; }, 'leader-exit-unproven'],
    ['effect consequence', (value) => { value.effects.actions[0] = { id: 'unknown', disposition: 'unresolved' }; }, 'malformed-evidence'],
    ['ownership transfer', (value) => { delete value.ownership.transfer; }, 'malformed-evidence'],
    ['provider reconnectability', (value) => { delete value.provider.reconnectable; }, 'malformed-evidence'],
    ['output classification', (value) => { delete value.output.partial; }, 'malformed-evidence'],
  ]) {
    await t.test(name, () => {
      const evidence = positive();
      change(evidence);
      const decision = inspectWriterRelease(evidence);
      assert.equal(decision.verdict, 'held');
      assert.ok(decision.holds.some((entry) => entry.startsWith(hold)), decision.holds.join(', '));
    });
  }
});

test('an exited leader needs an exit observation bound to its recorded birth', () => {
  const complete = positive();
  assert.equal(inspectWriterRelease(complete).verdict, 'released');
  for (const [field, value] of [['observed', false], ['pid', 4243], ['startTicks', 901], ['bootId', 'other-boot']]) {
    const evidence = positive();
    evidence.writers.leaderExit[field] = value;
    assert.ok(inspectWriterRelease(evidence).holds.includes('leader-exit-unproven:leader'), field);
  }
  const inconsistent = positive();
  inconsistent.writers.observedLeaderStartTicks = 900;
  assert.ok(inspectWriterRelease(inconsistent).holds.includes('leader-exit-unproven:leader'));
  const reused = positive();
  reused.writers.leaderExited = false;
  reused.writers.observedLeaderStartTicks = 901;
  assert.ok(inspectWriterRelease(reused).holds.includes('writer-identity-reused:leader'));
});

test('a cancellation releases only when the same dimensions are positive', () => {
  // Cancellation is not itself a release signal: the provider must be closed and
  // the scope drained, exactly as for a completion.
  const cancelled = positive({ provider: { ...positive().provider, terminated: true,
    durablyUnableToDispatch: true } });
  assert.equal(inspectWriterRelease(cancelled).verdict, 'released');
  const stillLive = positive({ provider: { ...positive().provider, terminated: false,
    durablyUnableToDispatch: false } });
  const held = inspectWriterRelease(stillLive);
  assert.equal(held.verdict, 'held');
  assert.ok(held.holds.includes('provider-live:no-termination-proof'));
});

test('clean failed and cancelled writers release on the same positive dimensions', () => {
  // A failed turn with a closed session, drained scope and preserved partial
  // output is indistinguishable from a completion for handoff purposes: the
  // checkout effect is bounded by the stable inventory and the retained
  // digest. These positive() fixtures model a failed/cancelled terminal job
  // whose sandbox namespace is closed.
  const namespaceJob = { id: 'job-shell-1', state: 'failed', confinement: 'pid-namespace',
    namespaceInitObserved: true, namespaceClosed: true, namespaceInitPid: 5001, namespaceInitStartTicks: 950 };
  for (const state of ['failed', 'cancelled', 'settled']) {
    const evidence = positive();
    evidence.writers = {
      ...evidence.writers, confinement: 'pid-namespace', leaderPid: 4243, leaderStartTicks: 901,
      leaderExit: { observed: true, pid: 4243, startTicks: 901, bootId: BOOT },
      namespaceInitPresent: false, namespaceDevice: '4', namespaceInode: '5',
      registeredJobs: [{ ...namespaceJob, state }],
    };
    // Partial output preserved: the successor inherits the checkout, not the
    // transcript, so a classified preserved prefix releases.
    evidence.output = { pendingWrites: 0, acceptedThrough: 12, flushedThrough: 12,
      classified: true, partial: true, partialPreserved: true };
    assert.equal(inspectWriterRelease(evidence).verdict, 'released', state);
  }
});

test('a job positively proven never to have spawned needs no namespace proof', () => {
  const evidence = positive();
  evidence.writers = {
    ...evidence.writers, confinement: 'pid-namespace', leaderPid: 4243, leaderStartTicks: 901,
    leaderExit: { observed: true, pid: 4243, startTicks: 901, bootId: BOOT },
    namespaceInitPresent: false, namespaceDevice: '4', namespaceInode: '5',
    registeredJobs: [{ id: 'job-never', state: 'failed', confinement: null,
      namespaceInitObserved: false, namespaceClosed: false, namespaceInitPid: null,
      namespaceInitStartTicks: null, notSpawned: true }],
  };
  assert.equal(inspectWriterRelease(evidence).verdict, 'released');
  // Without the positive never-spawned proof the same job holds: a failed job
  // that may have run is not assumed to have no process.
  evidence.writers.registeredJobs[0].notSpawned = false;
  assert.ok(inspectWriterRelease(evidence).holds.includes('writer-job-scope-unproven:job-never'));
  // A running outcome never qualifies, even with the flag set.
  evidence.writers.registeredJobs[0].notSpawned = true;
  evidence.writers.registeredJobs[0].state = 'running';
  assert.ok(inspectWriterRelease(evidence).holds.includes('writer-job-running:job-never'));
});

test('terminal jobs still require proof when the confinement is generic', () => {
  // Generic adapter families report cgroup confinement for the leader scope.
  // The inspector proves per-job namespaces only for a pid-namespace leader
  // scope; the cgroup producer route proves them separately. Here the
  // generic case carries a closed namespace on the leader scope.
  const closed = { id: 'j1', state: 'failed', confinement: 'pid-namespace', namespaceInitObserved: true,
    namespaceClosed: true, namespaceInitPid: 5001, namespaceInitStartTicks: 950 };
  const evidence = positive();
  evidence.writers = { ...evidence.writers, registeredJobs: [closed] };
  assert.equal(inspectWriterRelease(evidence).verdict, 'released');
  // On a pid-namespace leader scope an open job namespace holds.
  const open = { ...closed, id: 'j2', namespaceClosed: false };
  const pidEvidence = positive();
  pidEvidence.writers = {
    ...pidEvidence.writers, confinement: 'pid-namespace', leaderPid: 4243, leaderStartTicks: 901,
    leaderExit: { observed: true, pid: 4243, startTicks: 901, bootId: BOOT },
    namespaceInitPresent: false, namespaceDevice: '4', namespaceInode: '5',
    registeredJobs: [open],
  };
  const held = inspectWriterRelease(pidEvidence);
  assert.equal(held.verdict, 'held');
  assert.ok(held.holds.includes('writer-job-scope-unproven:j2'));
  // The exemption is for positively proven pre-spawn failures; a cancelled
  // job without a closed namespace is not covered by that proof.
  const never = { id: 'j3', state: 'cancelled', notSpawned: true };
  const cancelled = structuredClone(pidEvidence);
  cancelled.writers.registeredJobs = [never];
  assert.ok(inspectWriterRelease(cancelled).holds.includes('writer-job-scope-unproven:j3'));
});

test('interrupted delivery holds on pending output rather than releasing', () => {
  const interrupted = positive({ output: { pendingWrites: 2, acceptedThrough: 12, flushedThrough: 10,
    classified: false, partial: true, partialPreserved: false } });
  const inspection = inspectWriterRelease(interrupted);
  assert.equal(inspection.verdict, 'held');
  assert.ok(inspection.holds.includes('output-pending:2'));
  assert.ok(inspection.holds.includes('output-pending:10/12'));
  assert.ok(inspection.holds.includes('output-unclassified:terminal-event'));
  assert.ok(inspection.holds.includes('partial-not-preserved:partial-output'));
  assert.equal(inspection.nextAction, 'await-output-drain');
  // Partial output that is preserved and classified still holds until flushed.
  const preserved = positive({ output: { pendingWrites: 0, acceptedThrough: 12, flushedThrough: 12,
    classified: true, partial: true, partialPreserved: true } });
  assert.equal(inspectWriterRelease(preserved).verdict, 'released');
});

test('a restart cannot prove closure from a rebuilt, empty map', () => {
  const restarted = positive({ writers: { ...positive().writers, restartObserved: true,
    scopeContinuityProven: false, members: [], registeredJobs: [] } });
  const inspection = inspectWriterRelease(restarted);
  assert.equal(inspection.verdict, 'held');
  assert.ok(inspection.holds.includes('maps-rebuilt-after-restart:continuity-unproven'));
  assert.equal(inspection.nextAction, 'requalify-route');
  // Continuity that was actually proven is accepted.
  const proven = positive({ writers: { ...positive().writers, restartObserved: true,
    scopeContinuityProven: true } });
  assert.equal(inspectWriterRelease(proven).verdict, 'released');
});

test('a surviving writer holds even when the leader PID is gone', () => {
  const survivor = positive({ writers: { ...positive().writers, leaderExited: true,
    members: [{ pid: 4243, pgid: 4242, sid: 4242, startTicks: 901, bootId: BOOT,
      confined: true, identityMatches: true }] } });
  const inspection = inspectWriterRelease(survivor);
  assert.equal(inspection.verdict, 'held');
  assert.ok(inspection.holds.includes('leader-exited-with-descendants:1'));
  // A running registered host job is a writer too.
  const job = positive({ writers: { ...positive().writers,
    registeredJobs: [{ id: 'job-shell-2', state: 'running' }] } });
  assert.ok(inspectWriterRelease(job).holds.includes('writer-job-running:job-shell-2'));
  // An unconfined member is outside the qualified scope.
  const unconfined = positive({ writers: { ...positive().writers,
    members: [{ pid: 4244, pgid: 4242, sid: 4242, startTicks: 902, bootId: BOOT,
      confined: false, identityMatches: true }] } });
  assert.ok(inspectWriterRelease(unconfined).holds.includes('writer-unconfined:4244'));
});

test('an escaped process group the scope cannot account for requalifies the route', () => {
  for (const kind of ['setsid', 'detached', 'omitted-from-map']) {
    const escaped = positive({ writers: { ...positive().writers,
      escaped: [{ id: 'escape-2', kind, accounted: false }] } });
    const inspection = inspectWriterRelease(escaped);
    assert.equal(inspection.verdict, 'held');
    assert.ok(inspection.holds.includes(`escaped-writer-unaccounted:${kind}:escape-2`));
    // The route is unsupported for release, not merely this attempt.
    assert.equal(inspection.nextAction, 'requalify-route');
  }
  // An attempt the scope does account for is fine.
  const accounted = positive({ writers: { ...positive().writers,
    escaped: [{ id: 'escape-3', kind: 'setsid', accounted: true }] } });
  assert.equal(inspectWriterRelease(accounted).verdict, 'released');
});

test('stale identity holds: reused PID, stale boot and stale controller generation', () => {
  const reused = positive({ writers: { ...positive().writers,
    members: [{ pid: 4242, pgid: 4242, sid: 4242, startTicks: 1, bootId: BOOT,
      confined: true, identityMatches: false }] } });
  assert.ok(inspectWriterRelease(reused).holds.includes('writer-identity-reused:4242'));
  const staleBoot = positive({ writers: { ...positive().writers,
    members: [{ pid: 4242, pgid: 4242, sid: 4242, startTicks: 900, bootId: 'boot-old',
      confined: true, identityMatches: true }] } });
  assert.ok(inspectWriterRelease(staleBoot).holds.includes('writer-boot-stale:4242'));
  // A terminated session observed under an older controller generation proves
  // nothing about the controller that could dispatch now.
  const staleGeneration = positive({ provider: { ...positive().provider,
    observedControllerGeneration: 'ctrl-gen-11' } });
  const inspection = inspectWriterRelease(staleGeneration);
  assert.ok(inspection.holds.includes('controller-generation-stale:provider'));
  assert.ok(inspection.holds.includes('boot-stale:provider') === false);
  const staleProviderBoot = positive({ provider: { ...positive().provider, observedBootId: 'boot-old' } });
  assert.ok(inspectWriterRelease(staleProviderBoot).holds.includes('boot-stale:provider'));
});

test('provider prose is not host evidence', () => {
  const prose = positive({ provider: { ...positive().provider, evidence: 'provider-prose' } });
  const inspection = inspectWriterRelease(prose);
  assert.equal(inspection.verdict, 'held');
  assert.ok(inspection.holds.includes('provider-prose-only:provider-prose'));
  // A reconnectable owner is live, whatever the session reports.
  const reconnectable = positive({ provider: { ...positive().provider, reconnectable: true } });
  assert.ok(inspectWriterRelease(reconnectable).holds.includes('provider-live:reconnectable'));
});

test('an unresolved consequential effect holds, a settled one does not', () => {
  const unresolved = positive({ effects: { ...positive().effects,
    actions: [{ id: 'action-2', disposition: 'unresolved', consequential: true }] } });
  const inspection = inspectWriterRelease(unresolved);
  assert.equal(inspection.verdict, 'held');
  assert.ok(inspection.holds.includes('effect-unresolved:action-2'));
  assert.equal(inspection.nextAction, 'owner-reconcile-effect');
  // An unresolved effect that is not consequential does not hold.
  const trivial = positive({ effects: { ...positive().effects,
    actions: [{ id: 'action-3', disposition: 'unresolved', consequential: false }] } });
  assert.equal(inspectWriterRelease(trivial).verdict, 'released');
  // Proved-not-performed is a disposition, not a hold.
  const notPerformed = positive({ effects: { ...positive().effects,
    actions: [{ id: 'action-4', disposition: 'proved-not-performed', consequential: true }] } });
  assert.equal(inspectWriterRelease(notPerformed).verdict, 'released');
  // An unstable inventory holds even with every action settled.
  const unstable = positive({ effects: { ...positive().effects, inventoryStable: false } });
  assert.ok(inspectWriterRelease(unstable).holds.includes('inventory-unstable:inventory'));
});

test('ownership that moved holds and reports the epoch it saw', () => {
  const moved = positive({ ownership: { ...positive().ownership, currentOwnerEpoch: 4 } });
  const inspection = inspectWriterRelease(moved);
  assert.equal(inspection.verdict, 'held');
  assert.ok(inspection.holds.includes('ownership-moved:epoch'));
  assert.equal(inspection.nextAction, 'reconcile-ownership');
  for (const flag of ['newerContact', 'continuation', 'transfer']) {
    const held = positive({ ownership: { ...positive().ownership, [flag]: true } });
    assert.ok(inspectWriterRelease(held).holds.includes(`ownership-moved:${flag}`), flag);
  }
});

test('contradictory evidence is reported, never resolved by preferring a side', () => {
  const contradictory = positive({ ownership: { ...positive().ownership,
    contradictions: ['provider reports settled while the scope still lists a writer'] } });
  const inspection = inspectWriterRelease(contradictory);
  assert.equal(inspection.verdict, 'held');
  assert.deepEqual(inspection.contradictions,
    ['provider reports settled while the scope still lists a writer']);
  assert.ok(inspection.holds.includes('contradiction:provider reports settled while the scope still lists a writer'));
});

test('malformed or missing evidence holds instead of releasing by default', () => {
  for (const field of ['childId', 'bootId', 'controllerGeneration']) {
    const broken = positive({ [field]: undefined });
    const inspection = inspectWriterRelease(broken);
    assert.equal(inspection.verdict, 'held');
    assert.ok(inspection.holds.includes(`malformed-evidence:${field}`), field);
  }
  for (const broken of [
    positive({ target: { targetId: 'target-9', ownerEpoch: 0 } }),
    positive({ provider: null }),
    positive({ writers: { scopeId: 'scope-1' } }),
    positive({ output: { pendingWrites: -1 } }),
    positive({ effects: { inventoryDigest: 'nope' } }),
    positive({ ownership: {} }),
  ]) {
    assert.equal(inspectWriterRelease(broken).verdict, 'held');
  }
  assert.throws(() => inspectWriterRelease(null), /must be an object/);
});

test('an inspected version-one release record stays held until a durable host transition exists', () => {
  const evidence = positive();
  const inspection = inspectWriterRelease(evidence);
  const committed = commitWriterRelease({ inspection,
    expected: { sourceHistoryHead: HASH_B, targetEpoch: 3, inventoryDigest: HASH_A },
    current: evidence });
  assert.equal(committed.ok, true);
  assert.equal(committed.record.releaseCommit, true);
  assert.equal(committed.record.processReleased, true);
  assert.equal(committed.record.effectsReconciled, true);
  assert.equal(committed.record.ownerEpoch, 3);
  assert.equal(committed.record.evidenceDigest, inspection.evidenceDigest);
  const read = readVersionedRecord('release-record', committed.record);
  assert.equal(read.ok, true);
  assert.equal(read.executable, false);
  assert.equal(read.held, true);
  assert.equal(read.reason, 'release-authority-unverified');
});

test('commit refuses when the evidence moved between inspection and commit', () => {
  const evidence = positive();
  const inspection = inspectWriterRelease(evidence);
  const expected = { sourceHistoryHead: HASH_B, targetEpoch: 3, inventoryDigest: HASH_A };
  // A source history that moved is a stale decision.
  assert.equal(commitWriterRelease({ inspection, expected: { ...expected,
    sourceHistoryHead: 'c'.repeat(64) }, current: evidence }).reason, 'source-history-changed');
  // An inventory that moved is a different target state.
  assert.equal(commitWriterRelease({ inspection, expected: { ...expected,
    inventoryDigest: 'd'.repeat(64) }, current: evidence }).reason, 'inventory-changed');
  // An epoch that moved means the target changed owner.
  assert.equal(commitWriterRelease({ inspection, expected: { ...expected, targetEpoch: 4 },
    current: evidence }).reason, 'target-epoch-changed');
  // Fresh evidence that is no longer positive cannot commit.
  const regressed = positive({ output: { pendingWrites: 1, acceptedThrough: 2, flushedThrough: 1,
    classified: true, partial: false, partialPreserved: false } });
  const refused = commitWriterRelease({ inspection, expected, current: regressed });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'evidence-not-positive');
  assert.equal(refused.record, null);
  // A different binding cannot inherit another child's inspection.
  const other = positive({ childId: 'child-200' });
  assert.equal(commitWriterRelease({ inspection, expected, current: other }).reason, 'binding-changed');
  assert.throws(() => commitWriterRelease({}), /requires inspection/);
  assert.equal(commitWriterRelease({ inspection, expected: { sourceHistoryHead: 'x' }, current: evidence }).reason,
    'malformed-expectation');
});

test('a legacy or unknown release record stays readable and cannot grant release', () => {
  // Incomplete and unknown records remain inspectable while release is held.
  const legacy = readVersionedRecord('release-record', { schema: 1, writer: 'legacy' });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.readable, true);
  assert.equal(legacy.executable, false);
  assert.equal(legacy.held, true);
  assert.equal(legacy.record.releaseCommit, false);
  const unknown = readVersionedRecord('release-record', { schema: 99, releaseCommit: true });
  assert.equal(unknown.executable, false);
  assert.equal(unknown.reason, 'unknown-version');
  assert.equal(unknown.record.releaseCommit, false);
  // A record this module would never produce is still not executable.
  const partial = readVersionedRecord('release-record', { schema: 1, releaseCommit: true,
    processReleased: true, effectsReconciled: false, creatorChildId: 'a', sourceChildId: 'b',
    ownerEpoch: 1, retainedStateDigest: HASH_A });
  assert.equal(partial.executable, false);
  assert.equal(partial.held, true);
});

test('the summary is bounded and names the first hold', () => {
  const held = inspectWriterRelease(positive({ output: { pendingWrites: 3, acceptedThrough: 9,
    flushedThrough: 6, classified: false, partial: false, partialPreserved: false } }));
  const summary = summarizeReleaseDecision(held);
  assert.equal(summary.verdict, 'held');
  assert.equal(summary.firstHold, held.holds[0]);
  assert.equal(summary.nextAction, 'await-output-drain');
  assert.equal(summary.evidenceDigest, held.evidenceDigest);
  const released = summarizeReleaseDecision(inspectWriterRelease(positive()));
  assert.equal(released.firstHold, null);
  assert.equal(released.nextAction, 'none');
  assert.throws(() => summarizeReleaseDecision(null), /inspection required/);
});

test('the module belongs to the installed resource closure', async () => {
  const manifest = JSON.parse(await readFile(new URL('./feature.json', import.meta.url), 'utf8'));
  assert.ok(manifest.resources.some((row) => row.source === 'host-writer-release.mjs' &&
    row.target === '.codex-linux/features/acp-task-ui/host-writer-release.mjs'));
});

test('the release capability stays held on this source', async () => {
  // This module proves the decision; it does not advertise the capability. An
  // installed route must be demonstrated before `releaseCommit` becomes true.
  const { DISPATCH_CAPABILITIES } = await import('./host-release-contracts.mjs');
  assert.equal(DISPATCH_CAPABILITIES.releaseCommit, false);
  assert.equal(DISPATCH_CAPABILITIES.targetTransfer, false);
});

test('P02 the digest binds writer leader birth and exit identity at unchanged counts', () => {
  const base = inspectWriterRelease(positive());
  const changedBirth = positive();
  changedBirth.writers.leaderPid = 4243;
  changedBirth.writers.leaderExit.pid = 4243;
  const birth = inspectWriterRelease(changedBirth);
  assert.equal(birth.ok, true);
  assert.notEqual(birth.evidenceDigest, base.evidenceDigest);

  const changedTicks = positive();
  changedTicks.writers.leaderStartTicks = 901;
  changedTicks.writers.leaderExit.startTicks = 901;
  const ticks = inspectWriterRelease(changedTicks);
  assert.equal(ticks.ok, true);
  assert.notEqual(ticks.evidenceDigest, base.evidenceDigest);

  const changedExitBoot = positive();
  changedExitBoot.writers.leaderExit.bootId = 'boot-other';
  const exitBoot = inspectWriterRelease(changedExitBoot);
  assert.equal(exitBoot.ok, false);
  assert.notEqual(exitBoot.evidenceDigest, base.evidenceDigest);
});

test('P02 the digest binds registered-job and effect identities at unchanged counts', () => {
  const base = inspectWriterRelease(positive());
  const changedJob = positive();
  changedJob.writers.registeredJobs = [{ id: 'job-shell-2', state: 'settled' }];
  const job = inspectWriterRelease(changedJob);
  assert.equal(job.ok, true);
  assert.notEqual(job.evidenceDigest, base.evidenceDigest);

  const changedAction = positive();
  changedAction.effects.actions = [{ id: 'action-2', disposition: 'completed-recoverable', consequential: true }];
  const action = inspectWriterRelease(changedAction);
  assert.equal(action.ok, true);
  assert.notEqual(action.evidenceDigest, base.evidenceDigest);

  const changedDisposition = positive();
  changedDisposition.effects.actions = [{ id: 'action-1', disposition: 'proved-not-performed', consequential: true }];
  const disposition = inspectWriterRelease(changedDisposition);
  assert.equal(disposition.ok, true);
  assert.notEqual(disposition.evidenceDigest, base.evidenceDigest);

  const changedConsequence = positive();
  changedConsequence.effects.actions = [{ id: 'action-1', disposition: 'completed-recoverable', consequential: false }];
  const consequence = inspectWriterRelease(changedConsequence);
  assert.equal(consequence.ok, true);
  assert.notEqual(consequence.evidenceDigest, base.evidenceDigest);
});

test('P02 the digest binds other decision-relevant fields at unchanged counts', () => {
  const base = inspectWriterRelease(positive());

  const changedProvider = positive();
  changedProvider.provider.reconnectable = true;
  const provider = inspectWriterRelease(changedProvider);
  assert.equal(provider.ok, false);
  assert.notEqual(provider.evidenceDigest, base.evidenceDigest);

  const changedOutput = positive();
  changedOutput.output.classified = false;
  const output = inspectWriterRelease(changedOutput);
  assert.equal(output.ok, false);
  assert.notEqual(output.evidenceDigest, base.evidenceDigest);

  const changedPartial = positive();
  changedPartial.output.partialPreserved = true;
  const partial = inspectWriterRelease(changedPartial);
  assert.equal(partial.ok, true);
  assert.notEqual(partial.evidenceDigest, base.evidenceDigest);

  const changedOwnership = positive();
  changedOwnership.ownership.newerContact = true;
  const ownership = inspectWriterRelease(changedOwnership);
  assert.equal(ownership.ok, false);
  assert.notEqual(ownership.evidenceDigest, base.evidenceDigest);
});

test('P02 semantically equivalent evidence keeps a stable digest', () => {
  const first = positive();
  first.writers.registeredJobs = [
    { id: 'job-shell-1', state: 'settled' },
    { id: 'job-shell-2', state: 'settled' },
  ];
  first.writers.escaped = [
    { id: 'escape-1', kind: 'setsid', accounted: true, evidence: 'scope-member' },
    { id: 'escape-2', kind: 'detached', accounted: true, evidence: 'scope-member' },
  ];
  first.effects.actions = [
    { id: 'action-1', disposition: 'completed-recoverable', consequential: true },
    { id: 'action-2', disposition: 'proved-not-performed', consequential: false },
  ];

  const second = positive();
  second.writers.registeredJobs = [
    { id: 'job-shell-2', state: 'settled' },
    { id: 'job-shell-1', state: 'settled' },
  ];
  second.writers.escaped = [
    { id: 'escape-2', kind: 'detached', accounted: true, evidence: 'scope-member' },
    { id: 'escape-1', kind: 'setsid', accounted: true, evidence: 'scope-member' },
  ];
  second.effects.actions = [
    { id: 'action-2', disposition: 'proved-not-performed', consequential: false },
    { id: 'action-1', disposition: 'completed-recoverable', consequential: true },
  ];
  second.irrelevant = { not: 'decision evidence' };
  second.provider.extra = 'ignored';

  const left = inspectWriterRelease(first);
  const right = inspectWriterRelease(second);
  assert.equal(left.ok, true);
  assert.equal(right.ok, true);
  assert.equal(right.evidenceDigest, left.evidenceDigest);
});

test('P02 the digest preserves duplicate evidence entries', () => {
  const base = positive();
  const duplicateJob = positive();
  duplicateJob.writers.registeredJobs.push({ ...duplicateJob.writers.registeredJobs[0] });
  const duplicateAction = positive();
  duplicateAction.effects.actions.push({ ...duplicateAction.effects.actions[0] });
  const first = inspectWriterRelease(base);
  for (const changed of [duplicateJob, duplicateAction]) {
    const next = inspectWriterRelease(changed);
    assert.equal(next.ok, true);
    assert.notEqual(next.evidenceDigest, first.evidenceDigest);
  }
});

test('P02 oversized binding evidence holds rather than being hashed', () => {
  const tooMany = positive();
  tooMany.writers.registeredJobs = Array.from({ length: 4097 }, (_, i) =>
    ({ id: `job-${i}`, state: 'settled' }));
  const longValue = positive();
  longValue.writers.escaped[0].evidence = 'x'.repeat(8193);
  for (const evidence of [tooMany, longValue]) {
    const inspection = inspectWriterRelease(evidence);
    assert.equal(inspection.ok, false);
    assert.equal(inspection.verdict, 'held');
    assert.equal(inspection.evidenceDigest, null);
  }
});

test('P02 malformed or noncanonical binding fields cannot produce a positive binding', () => {
  const base = inspectWriterRelease(positive());
  for (const [field, value] of [
    ['creatorChildId', undefined],
    ['retainedStateDigest', null],
    ['sourceHistoryHead', 'not-a-hash'],
  ]) {
    const inspection = inspectWriterRelease(positive({ [field]: value }));
    assert.equal(inspection.ok, false, field);
    assert.equal(inspection.verdict, 'held', field);
    assert.equal(inspection.evidenceDigest, null, field);
  }

  const malformedOutput = inspectWriterRelease(positive({ output: {
    ...positive().output, partialPreserved: 'yes' } }));
  assert.equal(malformedOutput.ok, false);
  assert.ok(malformedOutput.holds.includes('malformed-evidence:output-partial-preserved'));
  assert.notEqual(malformedOutput.evidenceDigest, base.evidenceDigest);

  const malformedContradiction = inspectWriterRelease(positive({ ownership: {
    ...positive().ownership, contradictions: [42] } }));
  assert.equal(malformedContradiction.ok, false);
  assert.ok(malformedContradiction.holds.includes('malformed-evidence:ownership-contradiction'));
  assert.notEqual(malformedContradiction.evidenceDigest, base.evidenceDigest);

  const noncanonicalClassified = inspectWriterRelease(positive({ output: {
    ...positive().output, classified: 'true' } }));
  assert.equal(noncanonicalClassified.ok, false);
  assert.notEqual(noncanonicalClassified.evidenceDigest, base.evidenceDigest);
});

test('P02 a changed positive inspection cannot commit as the earlier inspection', () => {
  const expected = { sourceHistoryHead: HASH_B, targetEpoch: 3, inventoryDigest: HASH_A };
  const inspection = inspectWriterRelease(positive());
  assert.equal(inspection.ok, true);

  for (const change of [
    (value) => { value.writers.leaderPid = 4243; value.writers.leaderExit.pid = 4243; },
    (value) => { value.writers.leaderStartTicks = 901; value.writers.leaderExit.startTicks = 901; },
    (value) => { value.writers.registeredJobs = [{ id: 'job-shell-2', state: 'settled' }]; },
    (value) => { value.effects.actions = [{ id: 'action-2', disposition: 'completed-recoverable', consequential: true }]; },
  ]) {
    const current = positive();
    change(current);
    const committed = commitWriterRelease({ inspection, expected, current });
    assert.equal(committed.ok, false);
    assert.equal(committed.reason, 'evidence-changed');
    assert.equal(committed.record, null);
    assert.equal(committed.inspection.ok, true);
    assert.notEqual(committed.inspection.evidenceDigest, inspection.evidenceDigest);
  }
});

test('P02 a held inspection cannot commit a later positive inspection', () => {
  const expected = { sourceHistoryHead: HASH_B, targetEpoch: 3, inventoryDigest: HASH_A };
  const held = inspectWriterRelease(positive({ output: {
    ...positive().output, pendingWrites: 1, flushedThrough: 11 } }));
  assert.equal(held.ok, false);
  const committed = commitWriterRelease({ inspection: held, expected, current: positive() });
  assert.equal(committed.ok, false);
  assert.equal(committed.reason, 'inspection-not-positive');
  assert.equal(committed.record, null);
});

test('the evidence digest binds the retained state, not just the dimensions', () => {
  const base = inspectWriterRelease(positive());
  // A different retained state is a different decision even when every
  // dimension still reads positive.
  const other = inspectWriterRelease(positive({ retainedStateDigest: 'e'.repeat(64) }));
  assert.notEqual(base.evidenceDigest, other.evidenceDigest);
  // The source history head is bound too, so a moved head cannot reuse a digest.
  const moved = inspectWriterRelease(positive({ sourceHistoryHead: 'f'.repeat(64) }));
  assert.notEqual(base.evidenceDigest, moved.evidenceDigest);
});

test('the evidence digest changes when a dimension changes', () => {
  const base = inspectWriterRelease(positive());
  const changed = inspectWriterRelease(positive({ output: { pendingWrites: 0, acceptedThrough: 13,
    flushedThrough: 13, classified: true, partial: false, partialPreserved: false } }));
  assert.notEqual(base.evidenceDigest, changed.evidenceDigest);
  // The digest is stable for identical evidence, so it can bind a decision.
  assert.equal(inspectWriterRelease(positive()).evidenceDigest, base.evidenceDigest);
  assert.match(sha256('x'), /^[a-f0-9]{64}$/);
});

// A caller-supplied record must never release a checkout: a record's shape does
// not prove the host-owned observation and durable transition.
test('the checkout reconciliation refuses a caller-supplied release record', async () => {
  const { createCheckoutReuseInspector } = await import('./host-checkout-reuse.mjs');
  const inspector = createCheckoutReuseInspector({
    store: {}, transferLedger: null, collectInventory: async () => null,
    recordedCloneRoot: () => null, isChildUnsettled: () => false, isChildLive: () => false,
    clearReconciliationFlag: async () => {},
  });
  const child = { childId: 'child-100', targetMode: 'isolated-worktree', worktree: { ownerEpoch: 3 } };

  // No record: the previous unconditional hold is preserved.
  assert.deepEqual(await inspector.reconcileRetainedCheckout({ child, reason: 'writer stopped' }),
    { error: 'verified process release and effect reconciliation are required before this checkout can be released',
      code: 'checkout_reconciliation_evidence_required' });

  // A fabricated record with matching child and epoch, three true booleans and
  // a made-up hash is exactly what the review constructed. It must not release.
  const fabricated = { schema: 1, kind: 'release-record', releaseCommit: true, processReleased: true,
    effectsReconciled: true, creatorChildId: 'child-100', sourceChildId: 'child-100', ownerEpoch: 3,
    retainedStateDigest: 'a'.repeat(64) };
  const refused = await inspector.reconcileRetainedCheckout({ child, reason: 'writer stopped',
    releaseDecision: fabricated });
  assert.equal(refused.code, 'checkout_release_requires_host_evidence');
  assert.equal(refused.recordState, 'not-executable');
  assert.equal(refused.recordReason, 'release-authority-unverified');
  assert.equal(refused.released, undefined, 'no release flag is ever returned');

  // An incomplete record gets the same refusal, with its own state.
  const incomplete = await inspector.reconcileRetainedCheckout({ child, reason: 'writer stopped',
    releaseDecision: { schema: 1, writer: 'legacy' } });
  assert.equal(incomplete.code, 'checkout_release_requires_host_evidence');
  assert.equal(incomplete.recordState, 'not-executable');

  // Even a positive engine inspection cannot substitute for host-owned release.
  const evidence = positive();
  const committed = commitWriterRelease({ inspection: inspectWriterRelease(evidence),
    expected: { sourceHistoryHead: HASH_B, targetEpoch: 3, inventoryDigest: HASH_A }, current: evidence });
  assert.equal(committed.ok, true);
  const stillHeld = await inspector.reconcileRetainedCheckout({ child, reason: 'writer stopped',
    releaseDecision: committed.record });
  assert.equal(stillHeld.code, 'checkout_release_requires_host_evidence');
  assert.equal(stillHeld.released, undefined);
});
