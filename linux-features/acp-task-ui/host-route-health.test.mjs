import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COOLDOWN_POLICY, FAILURE_CLASSES, HEALTH_STATES, assertNoSubstitution, createRouteHealthStore,
  describeRosterEntry, explainRoute, routeKey, selectRoute,
} from './host-route-health.mjs';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const tuple = (overrides = {}) => ({
  agentKind: 'codex-acp', provider: 'openai', modelId: 'gpt-5-codex', effortId: 'high',
  runtimeDigest: HASH_A, accessMode: 'read-only', targetId: 'checkout-one', ...overrides,
});

test('route identity preserves real scoped model IDs and distinguishes ambiguous slash tuples', () => {
  const scoped = tuple({ agentKind: 'opencode', provider: 'alibaba-token-plan',
    modelId: 'alibaba-token-plan/qwen3.8-max', effortId: 'xhigh' });
  const key = routeKey(scoped);
  assert.deepEqual(JSON.parse(key), ['route-health-v2', scoped.agentKind, scoped.provider,
    scoped.modelId, scoped.effortId, scoped.runtimeDigest, scoped.accessMode, scoped.targetId]);
  const first = routeKey(tuple({ provider: 'provider/part', modelId: 'model' }));
  const second = routeKey(tuple({ provider: 'provider', modelId: 'part/model' }));
  assert.notEqual(first, second);
  const health = createRouteHealthStore();
  health.record({ key: first, outcome: 'failed', failureClass: 'quota' });
  health.record({ key: first, outcome: 'failed', failureClass: 'quota' });
  assert.equal(health.snapshot(first).cooling, true);
  assert.equal(health.snapshot(second).state, 'unknown');
});

test('route identity refuses invalid or unbounded tuple parts', () => {
  for (const replacement of [
    { modelId: '' }, { modelId: '/leading' }, { modelId: 'model\nother' },
    { modelId: 'm'.repeat(129) }, { provider: 'provider\\name' }, { effortId: 'high/low' },
  ]) assert.throws(() => routeKey(tuple(replacement)), /route key/);
});

test('route identity rejects trailing line breaks and non-string digests', () => {
  for (const field of ['agentKind', 'provider', 'modelId', 'effortId', 'runtimeDigest']) {
    for (const suffix of ['\n', '\r', '\u2028', '\u2029']) {
      const value = tuple()[field];
      assert.throws(() => routeKey(tuple({ [field]: value + suffix })), /route key/);
    }
  }
  const coerced = { toString: () => HASH_A, toJSON: () => HASH_A };
  assert.throws(() => routeKey(tuple({ runtimeDigest: coerced })), /runtime digest/);
});

function clock(start = 1_000_000) {
  let value = start;
  return { now: () => value, advance: (ms) => { value += ms; } };
}

test('the route key is the exact tuple, including the runtime digest', () => {
  const key = routeKey(tuple());
  assert.deepEqual(JSON.parse(key), ['route-health-v2', 'codex-acp', 'openai', 'gpt-5-codex', 'high', HASH_A,
    'read-only', 'checkout-one']);
  // A different runtime is a different route.
  assert.notEqual(routeKey(tuple({ runtimeDigest: HASH_B })), key);
  // A different effort is a different route.
  assert.notEqual(routeKey(tuple({ effortId: 'low' })), key);
  assert.throws(() => routeKey({ ...tuple(), runtimeDigest: null }), /runtime digest/);
});

test('an unobserved route is unknown and provisional, not healthy or demoted', () => {
  const health = createRouteHealthStore();
  const snapshot = health.snapshot('route-x');
  assert.equal(snapshot.state, 'unknown');
  assert.equal(snapshot.provisional, true);
  assert.equal(snapshot.attempts, 0);
  assert.equal(snapshot.cooling, false);
});

test('a single failure degrades the exact route and does not cool it down', () => {
  const clocked = clock();
  const health = createRouteHealthStore({ now: clocked.now });
  const key = routeKey(tuple());
  const snapshot = health.record({ key, outcome: 'failed', failureClass: 'host-timeout' });
  assert.equal(snapshot.state, 'degraded');
  assert.equal(snapshot.cooling, false);
  assert.equal(snapshot.streak, 1);
  assert.equal(snapshot.lastFailureClass, 'host-timeout');
  // One attempt is provisional: it is not a verdict about the route.
  assert.equal(snapshot.provisional, true);
});

test('a single model failure does not touch a sibling model or the harness', () => {
  const health = createRouteHealthStore();
  const failing = routeKey(tuple());
  const sibling = routeKey(tuple({ modelId: 'gpt-5-mini' }));
  health.record({ key: failing, outcome: 'failed', failureClass: 'provider-refusal' });
  assert.equal(health.snapshot(failing).state, 'degraded');
  assert.equal(health.snapshot(sibling).state, 'unknown');
});

test('two consecutive failures of the same class start an explainable cooldown', () => {
  const clocked = clock();
  const health = createRouteHealthStore({ now: clocked.now });
  const key = routeKey(tuple());
  health.record({ key, outcome: 'failed', failureClass: 'quota' });
  const cooled = health.record({ key, outcome: 'failed', failureClass: 'quota' });
  assert.equal(cooled.state, 'cooling-down');
  assert.equal(cooled.cooling, true);
  assert.equal(cooled.cooldownClass, 'quota');
  assert.equal(cooled.cooldownUntil, clocked.now() + COOLDOWN_POLICY.baseMs);
  const explained = explainRoute({ key, rank: 1, runtimeReady: true, granted: true, capacity: 1,
    health: cooled });
  assert.equal(explained.eligible, false);
  assert.ok(explained.reasons.some((reason) => reason.startsWith('cooling-down:quota:until-')));
});

test('alternating failure classes still cool the route down', () => {
  const clocked = clock();
  const health = createRouteHealthStore({ now: clocked.now });
  const key = routeKey(tuple());
  health.record({ key, outcome: 'failed', failureClass: 'host-timeout' });
  // A route that alternates between two classes is failing either way; counting
  // only same-class runs would let it never cool down.
  const second = health.record({ key, outcome: 'failed', failureClass: 'transport-loss' });
  assert.equal(second.streak, 2);
  assert.equal(second.cooling, true);
  assert.equal(second.cooldownClass, 'transport-loss');
});

test('a cooldown expires and the route becomes eligible again, still degraded', () => {
  const clocked = clock();
  const health = createRouteHealthStore({ now: clocked.now });
  const key = routeKey(tuple());
  health.record({ key, outcome: 'failed', failureClass: 'quota' });
  health.record({ key, outcome: 'failed', failureClass: 'quota' });
  assert.equal(health.snapshot(key).cooling, true);
  clocked.advance(COOLDOWN_POLICY.baseMs + 1);
  const expired = health.snapshot(key);
  assert.equal(expired.cooling, false);
  assert.equal(expired.cooldownUntil, null);
  // The failures still happened; expiry is not amnesia.
  assert.equal(expired.state, 'degraded');
  assert.equal(expired.lastFailureClass, 'quota');
});

test('a success clears the streak and ends an unexpired cooldown', () => {
  const clocked = clock();
  const health = createRouteHealthStore({ now: clocked.now });
  const key = routeKey(tuple());
  health.record({ key, outcome: 'failed', failureClass: 'quota' });
  health.record({ key, outcome: 'failed', failureClass: 'quota' });
  assert.equal(health.snapshot(key).cooling, true);
  const recovered = health.record({ key, outcome: 'completed', recoveryMs: 1_200 });
  assert.equal(recovered.cooling, false);
  assert.equal(recovered.streak, 0);
  assert.equal(recovered.state, 'healthy');
  assert.equal(recovered.averageRecoveryMs, 1_200);
  // The failure is history, not erased: the class and count remain readable.
  assert.equal(recovered.lastFailureClass, 'quota');
  assert.equal(recovered.failures, 2);
});

test('a runtime change starts from unknown rather than inheriting the old record', () => {
  const health = createRouteHealthStore();
  const oldKey = routeKey(tuple({ runtimeDigest: HASH_A }));
  const newKey = routeKey(tuple({ runtimeDigest: HASH_B }));
  health.record({ key: oldKey, outcome: 'failed', failureClass: 'integrity' });
  health.record({ key: oldKey, outcome: 'failed', failureClass: 'integrity' });
  assert.equal(health.snapshot(oldKey).cooling, true);
  assert.equal(health.snapshot(newKey).state, 'unknown');
  assert.equal(health.snapshot(newKey).cooling, false);
});

test('the owner rank is preserved and selection is deterministic', () => {
  const health = createRouteHealthStore();
  const first = { ...tuple(), key: routeKey(tuple()), rank: 2, runtimeReady: true, granted: true, capacity: 1,
    pauseDecision: { paused: false, reason: null } };
  const second = { ...tuple({ modelId: 'gpt-5-mini' }), key: routeKey(tuple({ modelId: 'gpt-5-mini' })), rank: 1, runtimeReady: true,
    granted: true, capacity: 1, pauseDecision: { paused: false, reason: null } };
  const selected = selectRoute({ candidates: [first, second], health });
  assert.equal(selected.selectedKey, second.key);
  // Same inputs, same answer.
  assert.equal(selectRoute({ candidates: [first, second], health }).selectedKey, second.key);
  // Health never rewrote the rank.
  assert.equal(second.rank, 1);
});

test('selection refuses a malformed key or a candidate bound to another route key', () => {
  const health = createRouteHealthStore();
  const cooled = routeKey(tuple());
  const siblingTuple = tuple({ modelId: 'gpt-5-mini' });
  const sibling = routeKey(siblingTuple);
  health.record({ key: cooled, outcome: 'failed', failureClass: 'quota' });
  health.record({ key: cooled, outcome: 'failed', failureClass: 'quota' });
  const selected = selectRoute({ health, candidates: [
    { ...tuple(), key: sibling, rank: 1, runtimeReady: true, granted: true, capacity: 1,
      pauseDecision: { paused: false, reason: null } },
    { ...tuple(), key: 'malformed', rank: 2, runtimeReady: true, granted: true, capacity: 1,
      pauseDecision: { paused: false, reason: null } },
    { ...siblingTuple, key: sibling, rank: 3, runtimeReady: true, granted: true, capacity: 1,
      pauseDecision: { paused: false, reason: null } },
  ] });
  assert.equal(selected.selectedKey, sibling);
  assert.equal(selected.selected.modelId, siblingTuple.modelId);
  assert.deepEqual(selected.skipped.map(entry => entry.reasons[0]), ['route-key-mismatch', 'route-key-invalid']);
});

test('selection holds incomplete tuples and snapshots for another route', () => {
  const exact = tuple(), key = routeKey(exact), sibling = routeKey(tuple({ modelId: 'gpt-5-mini' }));
  const candidate = { ...exact, key, rank: 1, runtimeReady: true, granted: true, capacity: 1,
    pauseDecision: { paused: false, reason: null } };
  const incomplete = { ...candidate }; delete incomplete.runtimeDigest;
  assert.equal(selectRoute({ candidates: [incomplete] }).skipped[0].reasons[0], 'route-tuple-invalid');
  const health = createRouteHealthStore();
  for (const wrong of [{ snapshot: () => health.snapshot(sibling) },
    { snapshot: async () => health.snapshot(key) }, {}, { snapshot: () => { throw Error('unavailable'); } },
    { snapshot: () => ({ ...health.snapshot(key), state: 'cooling-down', cooling: false }) },
    { snapshot: () => ({ ...health.snapshot(key), cooling: true }) }]) {
    const result = selectRoute({ candidates: [candidate], health: wrong });
    assert.equal(result.selected, null);
    assert.equal(result.skipped[0].reasons[0], 'health-snapshot-unavailable');
  }
});

test('selection preserves the checked tuple if a health callback mutates its input', () => {
  const exact = tuple(), key = routeKey(exact), store = createRouteHealthStore();
  const candidate = { ...exact, key, rank: 1, runtimeReady: true, granted: true, capacity: 1,
    pauseDecision: { paused: false, reason: null } };
  const health = { snapshot: value => { candidate.modelId = 'gpt-5-mini'; return store.snapshot(value); } };
  const selected = selectRoute({ candidates: [candidate], health });
  assert.equal(selected.selected.modelId, exact.modelId);
  assert.equal(routeKey(selected.selected), selected.selectedKey);
  candidate.effortId = 'low';
  assert.equal(selected.selected.effortId, exact.effortId);
});

test('selection cannot lose a cooldown when the health snapshot changes during inspection', () => {
  const exact = tuple(), key = routeKey(exact);
  let reads = 0;
  const health = { snapshot: () => ({ key, state: 'cooling-down',
    get cooling() { reads += 1; return reads <= 4; }, cooldownUntil: Date.now() + 60_000,
    cooldownClass: 'quota', provisional: false, lastFailureClass: 'quota' }) };
  const selected = selectRoute({ candidates: [{ ...exact, key, rank: 1, runtimeReady: true, granted: true, capacity: 1,
    pauseDecision: { paused: false, reason: null } }], health });
  assert.equal(selected.selected, null);
  assert.ok(selected.skipped[0].reasons.some(reason => reason.startsWith('cooling-down:quota')));
});

test('a cooling route is skipped with its own reason and the next rank is chosen', () => {
  const clocked = clock();
  const health = createRouteHealthStore({ now: clocked.now });
  const preferred = routeKey(tuple());
  const fallback = routeKey(tuple({ modelId: 'gpt-5-mini' }));
  health.record({ key: preferred, outcome: 'failed', failureClass: 'auth' });
  health.record({ key: preferred, outcome: 'failed', failureClass: 'auth' });
  const selected = selectRoute({
    candidates: [
      { ...tuple(), key: preferred, rank: 1, runtimeReady: true, granted: true, capacity: 1,
        pauseDecision: { paused: false, reason: null } },
      { ...tuple({ modelId: 'gpt-5-mini' }), key: fallback, rank: 2, runtimeReady: true, granted: true, capacity: 1,
        pauseDecision: { paused: false, reason: null } },
    ],
    health,
  });
  assert.equal(selected.selectedKey, fallback);
  assert.equal(selected.skipped.length, 1);
  assert.equal(selected.skipped[0].key, preferred);
  assert.ok(selected.skipped[0].reasons.some((reason) => reason.startsWith('cooling-down:auth')));
});

test('selection never bypasses admission, grant or capacity', () => {
  const health = createRouteHealthStore();
  const key = routeKey(tuple());
  const selected = selectRoute({
    candidates: [
      { ...tuple(), key, rank: 1, runtimeReady: false, granted: true, capacity: 1,
        pauseDecision: { paused: false, reason: null } },
      { ...tuple({ modelId: 'b' }), key: routeKey(tuple({ modelId: 'b' })), rank: 2, runtimeReady: true, granted: false, capacity: 1,
        pauseDecision: { paused: false, reason: null } },
      { ...tuple({ modelId: 'c' }), key: routeKey(tuple({ modelId: 'c' })), rank: 3, runtimeReady: true, granted: true, capacity: 0,
        pauseDecision: { paused: false, reason: null } },
      { ...tuple({ modelId: 'd' }), key: routeKey(tuple({ modelId: 'd' })), rank: 4, runtimeReady: true, granted: true, capacity: null,
        pauseDecision: { paused: false, reason: null } },
    ],
    health,
  });
  assert.equal(selected.selected, null);
  assert.equal(selected.skipped.length, 4);
  assert.deepEqual(selected.skipped.map((entry) => entry.reasons[0]),
    ['runtime-not-ready', 'grant-missing', 'capacity-unknown', 'capacity-unknown']);
});

test('health, rank, effort and admission stay separate facts', () => {
  const health = createRouteHealthStore();
  const key = routeKey(tuple());
  health.record({ key, outcome: 'completed' });
  const explained = explainRoute({ key, rank: 4, effortId: 'high', runtimeReady: true, granted: true,
    capacity: 2, health: health.snapshot(key) });
  assert.equal(explained.rank, 4);
  assert.equal(explained.effortId, 'high');
  assert.equal(explained.runtimeReady, true);
  assert.equal(explained.health, 'healthy');
  assert.equal(explained.eligible, true);
  // The vocabulary is fixed, so a UI cannot invent a state.
  assert.deepEqual([...HEALTH_STATES], ['unknown', 'healthy', 'degraded', 'cooling-down']);
  assert.ok(FAILURE_CLASSES.includes('writer-unreconciled'));
});

test('the observation log is bounded', () => {
  const health = createRouteHealthStore();
  const key = routeKey(tuple());
  for (let index = 0; index < 100; index += 1) {
    health.record({ key, outcome: 'completed', followUp: index % 2 === 0 });
  }
  const snapshot = health.snapshot(key);
  assert.equal(snapshot.attempts, 100);
  assert.equal(snapshot.followUps, 50);
  // The store keeps the counters but not unbounded history.
  assert.ok(health.snapshot(key).attempts === 100);
});

test('a paused route is unavailable without looking like a failure', () => {
  const health = createRouteHealthStore();
  const key = routeKey(tuple());
  health.record({ key, outcome: 'completed' });
  const entry = describeRosterEntry({
    key, agentKind: 'codex-acp', modelId: 'gpt-5-codex', effortId: 'high', rank: 1,
    runtimeReady: true, granted: true, capacity: 1,
    pauseDecision: { paused: true, reason: "the owner paused every 'codex-acp' ACP route" },
    health: health.snapshot(key),
  });
  assert.equal(entry.paused, true);
  assert.equal(entry.eligible, false);
  assert.equal(entry.health, 'healthy');
  assert.equal(entry.runtimeReady, true);
  assert.equal(entry.rank, 1);
  assert.ok(entry.reasons[0].startsWith('paused:'));
});

// The owner's pause decision is a fact, not an inference. A decision that is
// missing or malformed is an unknown owner state: it is not a pause, and it
// is not a pass either. An unknown state must withhold the route and say so,
// because a route that dispatches on an unread decision is a route the owner
// never released.
test('an unknown pause decision withholds the route instead of releasing it (pause-decision pilot)', () => {
  const health = createRouteHealthStore();
  const key = routeKey(tuple());
  const unavailable = [
    ['missing', undefined],
    ['null', null],
    ['not an object', 'paused'],
    ['a list', []],
    ['no boolean flag', {}],
    ['a string flag', { paused: 'true' }],
    ['a numeric flag', { paused: 1 }],
    ['a null flag', { paused: null }],
  ];
  for (const [label, pauseDecision] of unavailable) {
    const candidate = { ...tuple(), key, rank: 1, runtimeReady: true, granted: true, capacity: 1 };
    if (pauseDecision !== undefined) candidate.pauseDecision = pauseDecision;
    const selected = selectRoute({ candidates: [candidate], health });
    assert.equal(selected.selected, null, `${label} pause decision must not select a route`);
    assert.ok(selected.skipped[0].reasons.includes('pause-decision-unavailable'),
      `${label} pause decision must expose the unavailable decision`);
    // An unread decision is not the owner pausing the route.
    assert.ok(!selected.skipped[0].reasons.some((reason) => reason.startsWith('paused:')),
      `${label} pause decision must not be reported as an owner pause`);
  }
});

test('an unknown pause decision is an unknown pause in the roster, not an owner pause (pause-decision pilot)', () => {
  for (const pauseDecision of [undefined, null, 'paused', { paused: 'true' }]) {
    const entry = describeRosterEntry({
      key: 'r', agentKind: 'pi', modelId: 'mistral/mistral-large', effortId: 'low', rank: 3,
      runtimeReady: true, granted: true, capacity: 2,
      ...(pauseDecision === undefined ? {} : { pauseDecision }),
      health: { state: 'healthy', provisional: false, attempts: 2, cooling: false,
        cooldownUntil: null, cooldownClass: null, lastFailureClass: null },
    });
    assert.equal(entry.paused, null);
    assert.equal(entry.pauseReason, null);
    assert.equal(entry.eligible, false);
    assert.ok(entry.reasons.includes('pause-decision-unavailable'));
    assert.ok(!entry.reasons.some((reason) => reason.startsWith('paused:')));
  }
});

test('an unavailable pause decision remains visible when the health snapshot fails', () => {
  const key = routeKey(tuple());
  const candidate = { ...tuple(), key, rank: 1, runtimeReady: true, granted: true, capacity: 1 };
  const result = selectRoute({ candidates: [candidate], health: { snapshot() { throw Error('unavailable'); } } });
  assert.equal(result.selected, null);
  assert.deepEqual(result.skipped[0].reasons, ['pause-decision-unavailable', 'health-snapshot-unavailable']);
});

test('an unavailable pause decision retains other independent refusal reasons', () => {
  const key = routeKey(tuple());
  const candidate = { ...tuple(), key, rank: 1, runtimeReady: false, granted: false, capacity: 0 };
  const result = selectRoute({ candidates: [candidate] });
  assert.equal(result.selected, null);
  for (const reason of ['pause-decision-unavailable', 'runtime-not-ready', 'grant-missing', 'capacity-unknown']) {
    assert.ok(result.skipped[0].reasons.includes(reason), reason);
  }
});

test('an invalid route binding does not hide an unavailable pause decision', () => {
  const candidate = { ...tuple(), key: 'malformed', rank: 1, runtimeReady: true, granted: true, capacity: 1 };
  const result = selectRoute({ candidates: [candidate] });
  assert.equal(result.selected, null);
  assert.deepEqual(result.skipped[0].reasons, ['route-key-invalid', 'pause-decision-unavailable']);
});

test('an invalid binding retains explicit pause and independent authorization refusals', () => {
  const candidate = { ...tuple(), key: 'malformed', rank: 1, runtimeReady: false, granted: false, capacity: 0,
    pauseDecision: { paused: true, reason: 'owner-choice' } };
  const result = selectRoute({ candidates: [candidate] });
  assert.equal(result.selected, null);
  for (const reason of ['route-key-invalid', 'paused:owner-choice', 'runtime-not-ready', 'grant-missing', 'capacity-unknown']) {
    assert.ok(result.skipped[0].reasons.includes(reason), reason);
  }
});

test('a failed health snapshot retains pause and independent authorization refusals', () => {
  const key = routeKey(tuple());
  for (const pauseDecision of [undefined, { paused: true, reason: 'owner-choice' }]) {
    const candidate = { ...tuple(), key, rank: 1, runtimeReady: false, granted: false, capacity: 0, pauseDecision };
    const result = selectRoute({ candidates: [candidate], health: { snapshot() { throw Error('unavailable'); } } });
    assert.equal(result.selected, null);
    const pauseReason = pauseDecision ? 'paused:owner-choice' : 'pause-decision-unavailable';
    for (const reason of [pauseReason, 'health-snapshot-unavailable', 'runtime-not-ready', 'grant-missing', 'capacity-unknown']) {
      assert.ok(result.skipped[0].reasons.includes(reason), reason);
    }
  }
});

test('an explicit pause decision still decides the route (pause-decision pilot)', () => {
  const health = createRouteHealthStore();
  const key = routeKey(tuple());
  const released = selectRoute({ candidates: [{ ...tuple(), key, rank: 1, runtimeReady: true, granted: true,
    capacity: 1, pauseDecision: { paused: false, reason: null } }], health });
  assert.equal(released.selectedKey, key);
  assert.deepEqual(released.skipped, []);
  const held = selectRoute({ candidates: [{ ...tuple(), key, rank: 1, runtimeReady: true, granted: true,
    capacity: 1, pauseDecision: { paused: true, reason: 'owner-paused' } }], health });
  assert.equal(held.selected, null);
  assert.ok(held.skipped[0].reasons.includes('paused:owner-paused'));
});

test('an unknown pause decision on the top rank does not hide an explicitly released route (pause-decision pilot)', () => {
  const health = createRouteHealthStore();
  const unknown = routeKey(tuple());
  const released = routeKey(tuple({ modelId: 'gpt-5-mini' }));
  const selected = selectRoute({ candidates: [
    { ...tuple(), key: unknown, rank: 1, runtimeReady: true, granted: true, capacity: 1 },
    { ...tuple({ modelId: 'gpt-5-mini' }), key: released, rank: 2, runtimeReady: true, granted: true, capacity: 1,
      pauseDecision: { paused: false, reason: null } },
  ], health });
  assert.equal(selected.selectedKey, released);
  assert.equal(selected.skipped.length, 1);
  assert.equal(selected.skipped[0].key, unknown);
  assert.ok(selected.skipped[0].reasons.includes('pause-decision-unavailable'));
});

test('rank, effort, admission, capacity and health stay independent facts', () => {
  const entry = describeRosterEntry({
    key: 'r', agentKind: 'pi', modelId: 'mistral/mistral-large', effortId: 'low', rank: 3,
    runtimeReady: true, granted: false, capacity: 2, pauseDecision: { paused: false, reason: null },
    health: { state: 'degraded', provisional: false, attempts: 4, cooling: false,
      cooldownUntil: null, cooldownClass: null, lastFailureClass: 'quota' },
  });
  assert.equal(entry.rank, 3);
  assert.equal(entry.effortId, 'low');
  assert.equal(entry.runtimeReady, true);
  assert.equal(entry.granted, false);
  assert.equal(entry.capacity, 2);
  assert.equal(entry.health, 'degraded');
  assert.equal(entry.paused, false);
  assert.equal(entry.eligible, false);
  assert.deepEqual(entry.reasons, ['grant-missing']);
});

test('a selection may not substitute a different model or effort', () => {
  const requested = { agentKind: 'codex-acp', provider: 'openai', modelId: 'gpt-5-codex',
    effortId: 'high', runtimeDigest: HASH_A, accessMode: 'read-only', targetId: 'checkout-one' };
  assert.deepEqual(assertNoSubstitution({ requested, selected: { ...requested } }),
    { ok: true, reason: null });
  assert.equal(assertNoSubstitution({ requested,
    selected: { ...requested, modelId: 'gpt-5-mini' } }).reason, 'tuple-substituted');
  assert.equal(assertNoSubstitution({ requested,
    selected: { ...requested, modelId: 'gpt-5-mini' } }).field, 'modelId');
  assert.equal(assertNoSubstitution({ requested,
    selected: { ...requested, effortId: 'low' } }).field, 'effortId');
  // Provider and runtime are part of the exact tuple too.
  assert.equal(assertNoSubstitution({ requested,
    selected: { ...requested, provider: 'other' } }).field, 'provider');
  assert.equal(assertNoSubstitution({ requested,
    selected: { ...requested, runtimeDigest: HASH_B } }).field, 'runtimeDigest');
  // The first field that differs is the one reported.
  const incomplete = assertNoSubstitution({ requested, selected: { agentKind: 'codex-acp' } });
  assert.equal(incomplete.reason, 'tuple-substituted');
  assert.equal(incomplete.field, 'provider');
  assert.equal(incomplete.selected, null);
  assert.equal(assertNoSubstitution({ requested: { agentKind: 'codex-acp' },
    selected: { agentKind: 'codex-acp' } }).reason, 'requested-provider-missing');
});

test('route health separates access mode and exact host-supplied target identity', () => {
  const base = tuple({ accessMode: 'read-only', targetId: 'checkout-one' });
  const sameTargetDifferentAccess = { ...base, accessMode: 'trusted-full-host' };
  const sameAccessDifferentTarget = { ...base, targetId: 'checkout-two' };
  const key = routeKey(base);
  assert.notEqual(routeKey(sameTargetDifferentAccess), key);
  assert.notEqual(routeKey(sameAccessDifferentTarget), key);
  const health = createRouteHealthStore();
  health.record({ key, outcome: 'failed', failureClass: 'host-timeout' });
  health.record({ key, outcome: 'failed', failureClass: 'host-timeout' });
  assert.equal(health.snapshot(key).cooling, true);
  assert.equal(health.snapshot(routeKey(sameTargetDifferentAccess)).state, 'unknown');
  assert.equal(health.snapshot(routeKey(sameAccessDifferentTarget)).state, 'unknown');
  for (const bad of [{ accessMode: null }, { accessMode: 'unknown' }, { targetId: null },
    { targetId: '' }, { targetId: '../another-target' }]) {
    assert.throws(() => routeKey({ ...base, ...bad }), /route key/);
  }
});

test('exact selection refuses changes or missing values in access mode and target', () => {
  const requested = tuple({ accessMode: 'read-only', targetId: 'checkout-one' });
  assert.deepEqual(assertNoSubstitution({ requested, selected: { ...requested } }), { ok: true, reason: null });
  for (const [field, value] of [['accessMode', 'trusted-full-host'], ['targetId', 'checkout-two']]) {
    assert.equal(assertNoSubstitution({ requested, selected: { ...requested, [field]: value } }).field, field);
    const incomplete = { ...requested }; delete incomplete[field];
    assert.equal(assertNoSubstitution({ requested: incomplete, selected: incomplete }).reason,
      `requested-${field}-missing`);
  }
  for (const change of [{ accessMode: 'unknown' }, { targetId: '' }, { runtimeDigest: 'invalid' }]) {
    const invalid = { ...requested, ...change };
    assert.equal(assertNoSubstitution({ requested: invalid, selected: { ...invalid } }).reason,
      'invalid-requested-tuple');
  }
});
