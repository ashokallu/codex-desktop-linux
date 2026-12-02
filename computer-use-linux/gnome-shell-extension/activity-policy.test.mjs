import assert from 'node:assert/strict';
import test from 'node:test';

import {
    ActivityPolicy,
    DecisionPolicy,
    EXPECTED_POINTER_DEVICE,
    INPUT_MONITOR_SCOPE,
    PURPOSE_LABELS,
    validateHydratedPauseRecord,
} from './activity-policy.mjs';

test('native resume works without a notification and authorizes only the named pause once', () => {
    const session = 'shortcut-session';
    const pause = 'shortcut-pause';
    const policy = new DecisionPolicy(session, () => 'shortcut-decision');

    assert.equal(policy.recordResume(pause), false);
    assert.equal(policy.recordNativeResume(pause), true);
    assert.equal(policy.recordNativeResume(pause), false);
    assert.equal(policy.consume('different-pause', session).decision, null);
    assert.equal(policy.consume(pause, 'different-session').decision, null);
    assert.equal(policy.consume(pause, session).decision, 'resume');
    assert.equal(policy.recordNativeResume(pause), false);
    assert.equal(policy.consume(pause, session).decision, null);
    assert.equal(policy.takeConsumedResumeAuthorization(pause, session), true);
    assert.equal(policy.takeConsumedResumeAuthorization(pause, session), false);
});

const SESSION = 'extension-session';
const RUNTIME_SESSION = 'runtime-session';
const ACTION = 'action-1';
const LEASE = 'lease-1';
const CALLER = ':1.100';
const OTHER_CALLER = ':1.200';

function sequence(...events) {
    return {events};
}

function pointer(eventClass, x, y, button = null,
    sourceDevice = EXPECTED_POINTER_DEVICE) {
    return {
        class: eventClass,
        x,
        y,
        button,
        source_device: sourceDevice,
    };
}

function harness(options = {}) {
    let pausePresent = options.pausePresent ?? false;
    let clearedRecord = options.clearedRecord ?? null;
    let pauseSerial = 0;
    const persistedPayloads = [];
    const notificationAttempts = [];
    const operationOrder = [];
    const liveCallers = new Set(options.liveCallers ?? [CALLER]);
    const decisions = options.decisions ??
        new DecisionPolicy(SESSION, () => 'resume-token');
    const policy = new ActivityPolicy(SESSION, {
        pauseIdFactory: () => `pause-${++pauseSerial}`,
        wallClockMs: () => options.wallClockMs ?? 12_345,
        pauseFilePresent: () => pausePresent,
        clearedPauseRecord: () => clearedRecord,
        persistPause: payload => {
            operationOrder.push('persist');
            persistedPayloads.push(structuredClone(payload));
            if (options.persistCreatesFile !== false)
                pausePresent = true;
            return {persisted: options.persisted ?? true};
        },
        presentNotification: (pauseId, purposeCode) => {
            operationOrder.push('notify');
            notificationAttempts.push({pauseId, purposeCode});
            return options.notificationDelivered ?? true;
        },
        takeResumeAuthorization: (pauseId, sessionMarker) =>
            decisions.takeConsumedResumeAuthorization(pauseId, sessionMarker),
        callerIsAlive: callerId => liveCallers.has(callerId),
    });
    return {
        decisions,
        notificationAttempts,
        operationOrder,
        persistedPayloads,
        policy,
        setPausePresent(value) {
            pausePresent = value;
        },
        setClearedRecord(value) {
            clearedRecord = value;
        },
        setCallerAlive(callerId, alive) {
            if (alive)
                liveCallers.add(callerId);
            else
                liveCallers.delete(callerId);
        },
    };
}

function begin(policy, leaseId = LEASE, purpose = 'pointer_click') {
    return policy.beginInputLease(
        leaseId, purpose, RUNTIME_SESSION, CALLER);
}

function persistedPause(overrides = {}) {
    return {
        schema_version: 1,
        pause_id: 'persisted-pause',
        reason: 'human_input_detected',
        purpose: 'pointer_click',
        created_at_wall_ms: 12_345,
        session_marker: RUNTIME_SESSION,
        source_generation: 7,
        ...overrides,
    };
}

test('fresh state keeps nullable pointer coordinates and claims pointer/focus only', () => {
    const {policy} = harness();
    const state = policy.publicState(1_000);
    assert.deepEqual(state.pointer, {x: null, y: null});
    assert.equal(state.input_monitor_scope, 'pointer_and_focus_only');
    assert.equal(INPUT_MONITOR_SCOPE, 'pointer_and_focus_only');
    assert.equal(state.takeover_latched, false);
    assert.equal(state.active_lease_id, null);
    assert.equal(state.notification_delivery, 'not_attempted');
});

test('pointer and focus changes update baseline without latching outside a lease', () => {
    const {policy, persistedPayloads, notificationAttempts} = harness();
    assert.equal(policy.observePointer(
        pointer('motion', 10.25, 20.75, null, 'physical-mouse'), 1_000),
    true);
    assert.equal(policy.observeFocus({window_id: 22, pid: 222}), true);
    const state = policy.publicState(1_000);
    assert.deepEqual(state.pointer, {x: 10.25, y: 20.75});
    assert.deepEqual(state.focus, {window_id: 22, pid: 222});
    assert.equal(state.unexpected_generation, 0);
    assert.equal(state.takeover_latched, false);
    assert.deepEqual(persistedPayloads, []);
    assert.deepEqual(notificationAttempts, []);
});

test('a fresh lease samples current focus but still pauses for later focus changes', () => {
    const {policy} = harness();
    policy.initializeFocus({window_id: 11, pid: 111});
    assert.equal(policy.sampleFocusBeforeLease({window_id: 22, pid: 222}), true);
    assert.equal(begin(policy, LEASE, 'semantic_app_action').ok, true);
    assert.equal(policy.observeFocus({window_id: 22, pid: 222}), false);
    assert.equal(policy.publicState(1_000).takeover_latched, false);
    assert.equal(policy.sampleFocusBeforeLease({window_id: 33, pid: 333}), false);
    assert.equal(policy.observeFocus({window_id: 33, pid: 333}), true);
    assert.equal(policy.publicState(1_000).takeover_latched, true);
});

test('idle pointer-position sampling detects physical takeover without a stage event', () => {
    const h = harness();
    assert.equal(h.policy.observePointerPosition(10, 20), true);
    assert.equal(h.policy.observePointerPosition(10, 20), false);
    assert.equal(begin(h.policy).ok, true);
    assert.equal(h.policy.observePointerPosition(11, 20), true);
    const state = h.policy.publicState(1_000);
    assert.equal(state.takeover_latched, true);
    assert.equal(state.last_reason, 'pointer_position_changed');
    assert.deepEqual(state.pointer, {x: 11, y: 20});
    assert.equal(h.persistedPayloads.length, 1);
    assert.equal(h.notificationAttempts.length, 1);
});

test('trusted persisted pause hydrates an unbound fail-closed latch', () => {
    const h = harness({pausePresent: true});
    assert.equal(h.policy.hydratePersistedPause(persistedPause()), true);
    const state = h.policy.publicState(1_000);
    assert.equal(state.takeover_latched, true);
    assert.equal(state.pause_id, 'persisted-pause');
    assert.equal(state.pause_persisted, true);
    assert.equal(state.active_lease_id, null);
    assert.equal(state.active_purpose_code, null);
    assert.equal(state.caller_authority_bound, false);
    assert.equal(state.unexpected_generation, 7);
    assert.equal(state.last_reason, 'human_input_detected');
    assert.deepEqual(h.persistedPayloads, []);
    assert.deepEqual(h.notificationAttempts, []);
});

test('an orphaned takeover latch is released once the cleared tombstone names it', () => {
    const h = harness({pausePresent: true});
    assert.equal(h.policy.hydratePersistedPause(persistedPause()), true);
    assert.equal(h.policy.publicState(1_000).takeover_latched, true);
    h.setPausePresent(false);
    h.setClearedRecord(persistedPause());
    const state = h.policy.publicState(1_000);
    assert.equal(state.takeover_latched, false);
    assert.equal(state.pause_id, null);
    assert.equal(state.pause_persisted, false);
    assert.equal(state.last_reason, 'orphaned_takeover_released');
});

test('a takeover latch outlives a cleared tombstone that names another pause', () => {
    const h = harness({pausePresent: true});
    assert.equal(h.policy.hydratePersistedPause(persistedPause()), true);
    h.setPausePresent(false);
    h.setClearedRecord(persistedPause({pause_id: 'other-pause'}));
    assert.equal(h.policy.publicState(1_000).takeover_latched, true);
});

test('a takeover latch survives while a pause is still pending on disk', () => {
    const h = harness({pausePresent: true});
    assert.equal(h.policy.hydratePersistedPause(persistedPause()), true);
    h.setClearedRecord(persistedPause());
    assert.equal(h.policy.publicState(1_000).takeover_latched, true);
});

test('a takeover latch survives without a cleared tombstone', () => {
    const h = harness({pausePresent: true});
    assert.equal(h.policy.hydratePersistedPause(persistedPause()), true);
    h.setPausePresent(false);
    assert.equal(h.policy.publicState(1_000).takeover_latched, true);
});

test('a released orphan latch lets a restarted app instance take the lease', () => {
    const h = harness({pausePresent: true});
    assert.equal(h.policy.hydratePersistedPause(persistedPause()), true);
    h.setPausePresent(false);
    h.setClearedRecord(persistedPause());
    const result = h.policy.beginInputLease(
        LEASE, 'semantic_app_action', 'restarted-session', CALLER);
    assert.equal(result.ok, true);
    assert.equal(result.status, 'started');
    assert.equal(h.policy.publicState(1_000).active_lease_id, LEASE);
});

test('an orphaned latch still refuses a lease until the tombstone names it', () => {
    const h = harness({pausePresent: true});
    assert.equal(h.policy.hydratePersistedPause(persistedPause()), true);
    h.setPausePresent(false);
    const blocked = h.policy.beginInputLease(
        LEASE, 'semantic_app_action', 'restarted-session', CALLER);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'caller_mismatch');
    assert.equal(h.policy.publicState(1_000).takeover_latched, true);
});

test('hydration accepts every closed Rust schema-v1 pause reason', () => {
    for (const reason of [
        'human_input_detected',
        'input_ownership_ambiguous',
        'input_monitoring_unavailable',
    ]) {
        const h = harness({pausePresent: true});
        assert.equal(h.policy.hydratePersistedPause(
            persistedPause({reason})), true);
        assert.equal(h.policy.publicState(1_000).last_reason, reason);
    }
});

test('hydrated pause binds first exact Present but Resume still requires decision', () => {
    const h = harness({pausePresent: true, liveCallers: [CALLER, OTHER_CALLER]});
    h.policy.hydratePersistedPause(persistedPause());
    assert.equal(h.policy.authorizePauseCaller(
        'persisted-pause', RUNTIME_SESSION, CALLER, 'pointer_click'), true);
    assert.equal(h.policy.publicState(1_000).caller_authority_bound, false);
    assert.equal(h.policy.authorizePauseCaller(
        'persisted-pause', 'wrong-runtime', CALLER), false);
    assert.equal(h.policy.claimHydratedPausePresenter(
        'persisted-pause', RUNTIME_SESSION, CALLER, 'pointer_click'), true);
    assert.equal(h.policy.publicState(1_000).caller_authority_bound, true);
    assert.equal(h.policy.authorizePauseCaller(
        'persisted-pause', RUNTIME_SESSION, OTHER_CALLER), false);

    h.decisions.present('persisted-pause', 'pointer_click');
    h.decisions.recordResume('persisted-pause');
    assert.equal(h.decisions.consume(
        'persisted-pause', SESSION).decision, 'resume');
    assert.equal(h.policy.claimPauseCaller(
        'persisted-pause', RUNTIME_SESSION, CALLER), true);

    h.setPausePresent(false);
    assert.equal(h.policy.beginInputLease(
        'lease-after-restart', 'pointer_click', RUNTIME_SESSION, CALLER).ok,
    true);
});

test('a live pause caller is not transferable to another backend', () => {
    const h = harness({pausePresent: true, liveCallers: [CALLER, OTHER_CALLER]});
    h.policy.hydratePersistedPause(persistedPause());
    assert.equal(h.policy.claimHydratedPausePresenter(
        'persisted-pause', RUNTIME_SESSION, CALLER, 'pointer_click'), true);
    assert.equal(h.policy.authorizePauseCaller(
        'persisted-pause', RUNTIME_SESSION, CALLER, 'pointer_click'), true);
    assert.equal(h.policy.authorizePauseCaller(
        'persisted-pause', RUNTIME_SESSION, OTHER_CALLER, 'pointer_click'), false);
    assert.equal(h.policy.authorizePauseNotification(
        'persisted-pause', RUNTIME_SESSION, 'pointer_click'), true);
    assert.equal(h.policy.authorizePauseNotification(
        'another-pause', RUNTIME_SESSION, 'pointer_click'), false);
    assert.equal(h.policy.authorizePauseNotification(
        'persisted-pause', 'another-session', 'pointer_click'), false);
    assert.equal(h.policy.authorizePauseNotification(
        'persisted-pause', RUNTIME_SESSION, 'screenshot_capture'), false);
    assert.equal(h.policy.authorizePauseCaller(
        'persisted-pause', RUNTIME_SESSION, OTHER_CALLER, 'screenshot_capture'), false);

    h.decisions.present('persisted-pause', 'pointer_click');
    h.decisions.recordResume('persisted-pause');
    assert.equal(h.decisions.consume(
        'persisted-pause', SESSION).decision, 'resume');
    assert.equal(h.policy.authorizePauseCaller(
        'persisted-pause', RUNTIME_SESSION, OTHER_CALLER), false);

    h.setCallerAlive(CALLER, false);
    assert.equal(h.policy.authorizePauseCaller(
        'persisted-pause', RUNTIME_SESSION, OTHER_CALLER), true);
    assert.equal(h.policy.claimPauseCaller(
        'persisted-pause', RUNTIME_SESSION, OTHER_CALLER), true);
});

test('invalid or non-exact persisted records never become trusted latch state', () => {
    for (const record of [
        persistedPause({schema_version: 2}),
        persistedPause({reason: 'caller prose'}),
        persistedPause({purpose: 'unknown'}),
        persistedPause({source_generation: 1.5}),
        {...persistedPause(), extra: 'not allowed'},
    ]) {
        const h = harness({pausePresent: true});
        assert.equal(h.policy.hydratePersistedPause(record), false);
        assert.equal(h.policy.publicState(1_000).takeover_latched, false);
        assert.equal(begin(h.policy).status, 'pause_present');
        assert.throws(() => validateHydratedPauseRecord(record));
    }
});

test('unexpected pointer activity latches immediately with exact persisted payload', () => {
    const h = harness({wallClockMs: 98_765});
    assert.deepEqual(begin(h.policy), {ok: true, status: 'started'});
    assert.equal(h.policy.observePointer(
        pointer('motion', 4.5, 9.25, null, 'physical-mouse'), 1_010), false);

    assert.deepEqual(h.operationOrder, ['persist', 'notify']);
    assert.deepEqual(h.persistedPayloads, [{
        schema_version: 1,
        pause_id: 'pause-1',
        reason: 'human_input_detected',
        purpose: 'pointer_click',
        created_at_wall_ms: 98_765,
        session_marker: RUNTIME_SESSION,
        source_generation: 1,
    }]);
    assert.deepEqual(h.notificationAttempts, [{
        pauseId: 'pause-1',
        purposeCode: 'pointer_click',
    }]);
    const state = h.policy.publicState(1_010);
    assert.equal(state.takeover_latched, true);
    assert.equal(state.pause_id, 'pause-1');
    assert.equal(state.pause_persisted, true);
    assert.equal(state.notification_delivery, 'delivered');
    assert.equal(state.active_lease_id, null);
    assert.equal(state.active_purpose_code, null);
    assert.equal(state.caller_authority_bound, true);
    assert.equal(state.last_reason, 'pointer_without_expectation');
});

test('private AppShot observation ignores pointer activity and cancels on focus without a pause', () => {
    const h = harness();
    h.policy.initializeFocus({window_id: 10, pid: 100});
    assert.deepEqual(begin(h.policy, LEASE, 'appshot_capture'), {
        ok: true,
        status: 'started',
    });
    assert.equal(h.policy.observePointer(
        pointer('motion', 4.5, 9.25, null, 'physical-mouse'), 1_010), true);
    assert.equal(h.policy.publicState(1_010).active_lease_id, LEASE);

    assert.equal(h.policy.observeFocus({window_id: 20, pid: 200}), true);
    const state = h.policy.publicState(1_020);
    assert.equal(state.active_lease_id, null);
    assert.equal(state.active_purpose_code, null);
    assert.equal(state.takeover_latched, false);
    assert.equal(state.pause_id, null);
    assert.equal(state.last_reason, 'focus_changed');
    assert.deepEqual(h.persistedPayloads, []);
    assert.deepEqual(h.notificationAttempts, []);
});

test('persistence failure still attempts notification and exposes both outcomes', () => {
    const h = harness({persisted: false, notificationDelivered: false});
    begin(h.policy);
    h.policy.observeFocus({window_id: 9, pid: 99});
    const state = h.policy.publicState(1_000);
    assert.deepEqual(h.operationOrder, ['persist', 'notify']);
    assert.equal(state.takeover_latched, true);
    assert.equal(state.pause_persisted, false);
    assert.equal(state.notification_delivery, 'failed');
});

test('takeover pause id and side effects remain stable after later activity', () => {
    const h = harness();
    begin(h.policy);
    h.policy.observePointer(pointer('motion', 1, 2, null, 'physical'), 1_000);
    h.policy.observeFocus({window_id: 5, pid: 55});
    const state = h.policy.publicState(1_010);
    assert.equal(state.pause_id, 'pause-1');
    assert.equal(state.unexpected_generation, 1);
    assert.equal(h.persistedPayloads.length, 1);
    assert.equal(h.notificationAttempts.length, 1);
});

test('caller binding blocks live takeover but permits dead-owner clean replacement', () => {
    const h = harness();
    assert.equal(begin(h.policy).ok, true);
    assert.deepEqual(
        h.policy.beginInputLease(
            LEASE, 'pointer_click', RUNTIME_SESSION, CALLER),
        {ok: false, status: 'lease_already_active'});
    assert.equal(h.policy.beginInputLease(
        'lease-2', 'window_management', RUNTIME_SESSION, OTHER_CALLER).status,
    'lease_owned_by_live_caller');
    h.setCallerAlive(CALLER, false);
    assert.deepEqual(h.policy.beginInputLease(
        'lease-2', 'window_management', RUNTIME_SESSION, OTHER_CALLER),
    {ok: true, status: 'replaced_stale_lease'});
    h.policy.observeFocus({window_id: 2, pid: 2});
    assert.equal(h.policy.beginInputLease(
        'fake-lease', 'pointer_click', RUNTIME_SESSION, CALLER).status,
    'caller_mismatch');
    const state = h.policy.publicState(1_000);
    assert.equal(state.active_lease_id, null);
    assert.equal(state.takeover_latched, true);
    assert.equal(state.pause_id, 'pause-1');
});

test('mutation eligibility rejects missing lease, latch, and pause-file state', () => {
    const h = harness();
    assert.deepEqual(h.policy.mutationEligibility(CALLER), {
        allowed: false,
        status: 'lease_required',
    });
    assert.equal(begin(h.policy).ok, true);
    assert.deepEqual(h.policy.mutationEligibility(CALLER), {
        allowed: true,
        status: 'allowed',
    });
    assert.deepEqual(h.policy.mutationEligibility(OTHER_CALLER), {
        allowed: false,
        status: 'caller_mismatch',
    });
    assert.deepEqual(h.policy.mutationEligibility(
        CALLER, ['window_management']), {
        allowed: false,
        status: 'purpose_mismatch',
    });
    assert.deepEqual(h.policy.mutationEligibility(CALLER, ['pointer_click']), {
        allowed: true,
        status: 'allowed',
    });
    h.setPausePresent(true);
    assert.deepEqual(h.policy.mutationEligibility(CALLER), {
        allowed: false,
        status: 'pause_present',
    });
    h.setPausePresent(false);
    h.policy.observePointer(pointer('motion', 1, 2, null, 'physical'), 1_000);
    assert.deepEqual(h.policy.mutationEligibility(CALLER), {
        allowed: false,
        status: 'takeover_latched',
    });
});

test('only the bound caller may End, arm, or cancel a lease', () => {
    const h = harness();
    begin(h.policy);
    assert.deepEqual(h.policy.endInputLease(LEASE, OTHER_CALLER), {
        ok: false,
        status: 'lease_mismatch',
    });
    assert.throws(() => h.policy.arm(ACTION, LEASE,
        sequence({class: 'motion', x: 1, y: 2}),
        1_000, OTHER_CALLER));
    h.policy.arm(ACTION, LEASE,
        sequence({class: 'motion', x: 1, y: 2}), 1_000, CALLER);
    assert.equal(h.policy.cancel(ACTION, LEASE, OTHER_CALLER), false);
    assert.equal(h.policy.cancel(ACTION, LEASE, CALLER), true);
    assert.deepEqual(h.policy.endInputLease(LEASE, CALLER), {
        ok: true,
        status: 'ended',
    });
});

test('exact expected focus transition is accepted and unrelated focus latches', () => {
    const exact = harness();
    exact.policy.initializeFocus({window_id: 10, pid: 100});
    begin(exact.policy, LEASE, 'window_management');
    assert.equal(exact.policy.armExpectedFocus(
        CALLER, {window_id: 20, pid: 200}, 1_000), true);
    assert.deepEqual(exact.policy.publicState(1_000).focus_expectation, {
        window_id: 20,
        pid: 200,
        deadline_ms: 1_250,
    });
    exact.policy.observeFocus({window_id: 20, pid: 200}, 1_020);
    assert.equal(exact.policy.publicState(1_020).takeover_latched, false);
    assert.equal(exact.policy.publicState(1_020).focus_expectation, null);

    const unrelated = harness();
    unrelated.policy.initializeFocus({window_id: 10, pid: 100});
    begin(unrelated.policy, LEASE, 'window_management');
    unrelated.policy.armExpectedFocus(
        CALLER, {window_id: 20, pid: 200}, 1_000);
    unrelated.policy.observeFocus({window_id: 30, pid: 300}, 1_020);
    assert.equal(unrelated.policy.publicState(1_020).takeover_latched, true);
    assert.equal(unrelated.policy.publicState(1_020).last_reason,
        'focus_changed');
});

test('wrong caller and missing expected focus transition fail closed', () => {
    const h = harness();
    h.policy.initializeFocus({window_id: 10, pid: 100});
    begin(h.policy, LEASE, 'window_management');
    assert.equal(h.policy.armExpectedFocus(
        OTHER_CALLER, {window_id: 20, pid: 200}, 1_000), false);
    assert.equal(h.policy.armExpectedFocus(
        CALLER, {window_id: 20, pid: 200}, 1_000), true);
    h.policy.tick(1_251);
    assert.equal(h.policy.publicState(1_251).takeover_latched, true);
    assert.equal(h.policy.publicState(1_251).last_reason,
        'expected_focus_timeout');
});

test('exact expected pointer sequence exposes progress and completion', () => {
    const h = harness();
    assert.equal(begin(h.policy).ok, true);
    h.policy.arm(ACTION, LEASE, sequence(
        {class: 'motion', x: 20, y: 30},
        {class: 'button_press', x: 20, y: 30, button: 1},
        {class: 'button_release', x: 20, y: 30, button: 1}
    ), 1_000, CALLER);

    assert.equal(h.policy.observePointer(pointer('motion', 20, 30), 1_020), true);
    assert.deepEqual(h.policy.publicState(1_020).expectation, {
        action_id: ACTION,
        lease_id: LEASE,
        status: 'armed',
        next_index: 1,
        event_count: 3,
        armed_at_ms: 1_000,
        deadline_ms: 1_270,
    });
    assert.equal(h.policy.observePointer(
        pointer('button_press', 20, 30, 1), 1_030), true);
    assert.equal(h.policy.observePointer(
        pointer('button_release', 20, 30, 1), 1_040), true);
    assert.equal(h.policy.publicState(1_040).expectation.status, 'completed');
    assert.equal(h.policy.publicState(1_040).takeover_latched, false);
});

test('pointer-position sampling does not preempt an exact armed uinput sequence', () => {
    const h = harness();
    h.policy.observePointerPosition(1, 2);
    assert.equal(begin(h.policy).ok, true);
    h.policy.arm(ACTION, LEASE,
        sequence({class: 'motion', x: 20, y: 30}), 1_000, CALLER);
    assert.equal(h.policy.observePointerPosition(20, 30), true);
    assert.equal(h.policy.publicState(1_010).takeover_latched, false);
    assert.equal(h.policy.observePointer(
        pointer('motion', 20, 30), 1_020), true);
    assert.equal(h.policy.publicState(1_020).expectation.status, 'completed');
    assert.equal(h.policy.publicState(1_020).takeover_latched, false);
});

test('pointer-position sampling latches unexpected movement while armed', () => {
    const h = harness();
    h.policy.observePointerPosition(1, 2);
    assert.equal(begin(h.policy).ok, true);
    h.policy.arm(ACTION, LEASE,
        sequence({class: 'motion', x: 20, y: 30}), 1_000, CALLER);

    assert.equal(h.policy.observePointerPosition(19, 30), true);
    const state = h.policy.publicState(1_010);
    assert.equal(state.takeover_latched, true);
    assert.equal(state.last_reason, 'pointer_position_changed');
    assert.equal(state.expectation, null);
});

test('pointer-position sampling latches movement after sequence completion', () => {
    const h = harness();
    h.policy.observePointerPosition(1, 2);
    assert.equal(begin(h.policy).ok, true);
    h.policy.arm(ACTION, LEASE,
        sequence({class: 'motion', x: 20, y: 30}), 1_000, CALLER);
    assert.equal(h.policy.observePointerPosition(20, 30), true);
    assert.equal(h.policy.observePointer(
        pointer('motion', 20, 30), 1_020), true);
    assert.equal(h.policy.publicState(1_020).expectation.status, 'completed');

    assert.equal(h.policy.observePointerPosition(21, 30), true);
    const state = h.policy.publicState(1_030);
    assert.equal(state.takeover_latched, true);
    assert.equal(state.last_reason, 'pointer_position_changed');
    assert.equal(state.expectation, null);
});

test('missing, extra, out-of-order, unknown, wrong-source, and late fail closed', () => {
    const cases = [
        ['missing', policy => policy.tick(1_251), 'expectation_timeout'],
        ['out-of-order', policy => policy.observePointer(
            {...pointer('scroll', 1, 2), scroll_direction: 'up'}, 1_001),
        'pointer_sequence_mismatch'],
        ['unknown', policy => policy.observePointer(
            pointer('touch', 1, 2), 1_001), 'unknown_pointer_event'],
        ['wrong-source', policy => policy.observePointer(
            pointer('motion', 1, 2, null, 'physical'), 1_001),
        'source_mismatch'],
        ['late', policy => policy.observePointer(
            pointer('motion', 1, 2), 1_251), 'pointer_late'],
    ];
    for (const [name, act, reason] of cases) {
        const h = harness();
        begin(h.policy);
        h.policy.arm(ACTION, LEASE,
            sequence({class: 'motion', x: 1, y: 2}), 1_000, CALLER);
        act(h.policy);
        const state = h.policy.publicState(1_251);
        assert.equal(state.takeover_latched, true, name);
        assert.equal(state.last_reason, reason, name);
    }

    const extra = harness();
    begin(extra.policy);
    extra.policy.arm(ACTION, LEASE,
        sequence({class: 'motion', x: 1, y: 2}), 1_000, CALLER);
    extra.policy.observePointer(pointer('motion', 1, 2), 1_001);
    extra.policy.observePointer(pointer('motion', 1, 2), 1_002);
    assert.equal(extra.policy.publicState(1_002).last_reason,
        'pointer_sequence_extra');
});

test('expected pointer schema rejects null coordinates and unsupported fields', () => {
    const h = harness();
    begin(h.policy);
    assert.throws(() => h.policy.arm(
        ACTION, LEASE, {events: []}, 1_000, CALLER));
    assert.throws(() => h.policy.arm(ACTION, LEASE,
        sequence({class: 'motion', x: null, y: 2}), 1_000, CALLER));
    assert.throws(() => h.policy.arm(ACTION, LEASE,
        sequence({class: 'motion', x: 1, y: 2, text: 'not allowed'}),
        1_000, CALLER));
});

test('consumed native Resume plus absent file clears latch for one next Begin', () => {
    const h = harness();
    begin(h.policy);
    h.policy.observePointer(pointer('motion', 1, 2, null, 'physical'), 1_000);
    h.decisions.present('pause-1', 'pointer_click');
    h.decisions.recordResume('pause-1');
    assert.equal(h.decisions.consume('pause-1', SESSION).decision, 'resume');
    h.setPausePresent(false);

    assert.deepEqual(h.policy.beginInputLease(
        'lease-2', 'semantic_app_action', RUNTIME_SESSION, CALLER),
    {ok: true, status: 'started'});
    assert.equal(h.policy.publicState(2_000).takeover_latched, false);
    assert.equal(h.decisions.takeConsumedResumeAuthorization(
        'pause-1', SESSION), false);
});

test('app restart transfers a consumed Resume only from a dead exact caller', () => {
    const h = harness({liveCallers: [CALLER, OTHER_CALLER]});
    begin(h.policy);
    h.policy.observePointer(pointer(
        'motion', 1, 2, null, 'physical'), 1_000);
    h.decisions.present('pause-1', 'pointer_click');
    h.decisions.recordResume('pause-1');
    assert.equal(h.decisions.consume(
        'pause-1', SESSION).decision, 'resume');
    h.setPausePresent(false);

    assert.equal(h.policy.beginInputLease(
        'new-process-lease', 'pointer_click', RUNTIME_SESSION,
        OTHER_CALLER).status, 'caller_mismatch');
    h.setCallerAlive(CALLER, false);
    assert.equal(h.policy.publicState(2_000).caller_authority_bound, false);
    assert.deepEqual(h.policy.beginInputLease(
        'new-process-lease', 'pointer_click', RUNTIME_SESSION,
        OTHER_CALLER), {ok: true, status: 'started'});
    assert.equal(h.policy.publicState(2_000).takeover_latched, false);
    assert.equal(h.decisions.takeConsumedResumeAuthorization(
        'pause-1', SESSION), false);
});

test('app restart without native Resume never transfers a dead caller latch', () => {
    const h = harness({liveCallers: [CALLER, OTHER_CALLER]});
    begin(h.policy);
    h.policy.observePointer(pointer(
        'motion', 1, 2, null, 'physical'), 1_000);
    h.setPausePresent(false);
    h.setCallerAlive(CALLER, false);

    assert.equal(h.policy.beginInputLease(
        'new-process-lease', 'pointer_click', RUNTIME_SESSION,
        OTHER_CALLER).status, 'resume_not_authorized');
    assert.equal(h.policy.publicState(2_000).takeover_latched, true);
    assert.equal(h.policy.publicState(2_000).caller_authority_bound, false);
});

test('present pause file prevents Begin without consuming Resume authorization', () => {
    const h = harness();
    begin(h.policy);
    h.policy.observePointer(pointer('motion', 1, 2, null, 'physical'), 1_000);
    h.decisions.present('pause-1', 'pointer_click');
    h.decisions.recordResume('pause-1');
    h.decisions.consume('pause-1', SESSION);

    assert.equal(h.policy.beginInputLease(
        'lease-2', 'pointer_click', RUNTIME_SESSION, CALLER).status,
    'pause_present');
    h.setPausePresent(false);
    assert.equal(h.policy.beginInputLease(
        'lease-2', 'pointer_click', RUNTIME_SESSION, CALLER).ok, true);
});

test('dead caller pause recovery binds only the first exact decision consumer', () => {
    const h = harness({liveCallers: [CALLER, OTHER_CALLER, ':1.300']});
    begin(h.policy);
    h.policy.observePointer(pointer('motion', 1, 2, null, 'physical'), 1_000);
    assert.equal(h.policy.authorizePauseCaller(
        'pause-1', RUNTIME_SESSION, OTHER_CALLER), false);

    h.setCallerAlive(CALLER, false);
    assert.equal(h.policy.authorizePauseCaller(
        'wrong-pause', RUNTIME_SESSION, OTHER_CALLER), false);
    assert.equal(h.policy.authorizePauseCaller(
        'pause-1', 'wrong-runtime', OTHER_CALLER), false);
    assert.equal(h.policy.authorizePauseCaller(
        'pause-1', RUNTIME_SESSION, OTHER_CALLER, 'pointer_drag'), false);
    assert.equal(h.policy.authorizePauseCaller(
        'pause-1', RUNTIME_SESSION, OTHER_CALLER, 'pointer_click'), true);
    assert.equal(h.policy.authorizePauseCaller(
        'pause-1', RUNTIME_SESSION, OTHER_CALLER), true);
    assert.equal(h.policy.claimPauseCaller(
        'pause-1', RUNTIME_SESSION, OTHER_CALLER), true);
    assert.equal(h.policy.authorizePauseCaller(
        'pause-1', RUNTIME_SESSION, ':1.300'), false);

    h.decisions.present('pause-1', 'pointer_click');
    h.decisions.recordResume('pause-1');
    h.decisions.consume('pause-1', SESSION);
    h.setPausePresent(false);
    assert.equal(h.policy.beginInputLease(
        'lease-2', 'pointer_click', RUNTIME_SESSION, OTHER_CALLER).ok, true);
});

test('Keep consumption never authorizes clearing the takeover latch', () => {
    const h = harness();
    begin(h.policy);
    h.policy.observePointer(pointer('motion', 1, 2, null, 'physical'), 1_000);
    h.decisions.present('pause-1', 'pointer_click');
    h.decisions.recordKeepControl('pause-1');
    assert.equal(h.decisions.consume('pause-1', SESSION).decision,
        'keep_control');
    h.setPausePresent(false);
    assert.equal(h.policy.beginInputLease(
        'lease-2', 'pointer_click', RUNTIME_SESSION, CALLER).status,
    'resume_not_authorized');
    assert.equal(h.policy.publicState(2_000).takeover_latched, true);
});

test('closed purposes and runtime session identifiers are required for Begin', () => {
    const h = harness();
    assert.equal(h.policy.beginInputLease(
        LEASE, 'caller prose', RUNTIME_SESSION, CALLER).ok, false);
    assert.equal(h.policy.beginInputLease(
        LEASE, 'pointer_click', 'runtime session with spaces', CALLER).ok,
    false);
    assert.equal(begin(h.policy).ok, true);
});

test('Resume decision is native, bound, consumed once, and retained for Begin', () => {
    let serial = 0;
    const decisions = new DecisionPolicy(SESSION, () => `token-${++serial}`);
    assert.deepEqual(decisions.present('pause-1', 'pointer_click'), {
        created: true,
        allow_sound: true,
        purpose_label: 'click an exact on-screen target',
    });
    assert.equal(decisions.recordResume('pause-1'), true);
    assert.equal(decisions.consume('pause-1', 'wrong-session').decision, null);
    assert.deepEqual(decisions.consume('pause-1', SESSION), {
        session_marker: SESSION,
        pause_id: 'pause-1',
        decision: 'resume',
        resume_token: 'token-1',
    });
    assert.equal(decisions.consume('pause-1', SESSION).decision, null);
    assert.equal(decisions.takeConsumedResumeAuthorization(
        'pause-1', 'wrong-session'), false);
    assert.equal(decisions.takeConsumedResumeAuthorization(
        'pause-1', SESSION), true);
    assert.equal(decisions.takeConsumedResumeAuthorization(
        'pause-1', SESSION), false);
});

test('Keep remains resident and native Resume can immediately supersede it', () => {
    const decisions = new DecisionPolicy(SESSION, () => 'resume-later');
    decisions.present('pause-keep', 'pointer_scroll');
    assert.equal(decisions.recordKeepControl('pause-keep'), true);
    assert.equal(decisions.recordResume('pause-keep'), true);
    assert.deepEqual(decisions.consume('pause-keep', SESSION), {
        session_marker: SESSION,
        pause_id: 'pause-keep',
        decision: 'resume',
        resume_token: 'resume-later',
    });

    decisions.present('pause-consume-keep', 'pointer_scroll');
    assert.equal(decisions.recordKeepControl('pause-consume-keep'), true);
    assert.equal(decisions.consume('pause-consume-keep', SESSION).decision,
        'keep_control');
    assert.equal(decisions.recordResume('pause-consume-keep'), true);

    decisions.present('pause-dismiss', 'pointer_drag');
    decisions.recordDismissed('pause-dismiss');
    assert.deepEqual(decisions.present('pause-dismiss', 'pointer_drag'), {
        created: true,
        allow_sound: false,
        purpose_label: 'drag an exact on-screen target',
    });
});

test('notification purposes are a fixed closed vocabulary', () => {
    const decisions = new DecisionPolicy(SESSION, () => 'token');
    assert.throws(
        () => decisions.present('pause-2', 'arbitrary user text'),
        /purpose code is unsupported/
    );
    assert.deepEqual(Object.keys(PURPOSE_LABELS), [
        'fresh_task_bootstrap',
        'semantic_app_action',
        'pointer_click',
        'pointer_scroll',
        'pointer_drag',
        'window_management',
        'non_enter_key_chord',
        'screenshot_capture',
        'appshot_capture',
        'bulk_text_insert',
    ]);
});
