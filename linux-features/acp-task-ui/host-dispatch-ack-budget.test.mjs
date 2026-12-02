import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { dispatchNative } from './host-native-dispatch.mjs';

const { coreIngress } = createRequire(import.meta.url)('./host-native-origin.js');

// The dispatch acknowledgement window bounds how long an invoked-but-unwritten
// prompt may stay live before the host retires the native request. An adapter
// whose own setup legitimately costs more than the shared default declares its
// own window, so a healthy preflight is not mistaken for a retired request.
//
// Every refused case holds the adapter's preflight open until the
// acknowledgement has actually expired, and asserts that the acknowledgement
// arrived inside a bound well below the 15 s fallback. That separates a
// declared or shared window from the fallback without racing a short deadline,
// and it fails loudly when the effective window is the fallback.

const THREAD_ID = '01a00000-0000-7000-8000-000000000002';
const ACK_BOUND_MS = 10_000;
const SHARED_WINDOW_MS = 500;
const WIDE_WINDOW_MS = 10_000;
const NARROW_WINDOW_MS = 500;
const TIGHT_WINDOW_MS = 200;

async function fixture({ sharedWindowMs = SHARED_WINDOW_MS, widePreflightMs = 20 } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acp-ack-budget-'));
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-qm', 'fixture']);
  const modelOptions = [{ id: 'test-model', label: 'Test', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const contacts = new Map();
  const gates = new Map();
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory: createChildTaskStore,
    dispatchAckTimeoutMs: sharedWindowMs });
  const kinds = [
    // wide-agent declares a window that comfortably covers its preflight.
    { kind: 'wide-agent', declaredWindowMs: WIDE_WINDOW_MS, hold: false, preflightMs: widePreflightMs },
    // default-agent has no declaration, so the shared default applies.
    { kind: 'default-agent', declaredWindowMs: undefined, hold: true },
    // narrow-agent declares a window far below the shared default.
    { kind: 'narrow-agent', declaredWindowMs: NARROW_WINDOW_MS, hold: true },
    // tight-agent declares a window its own preflight overruns.
    { kind: 'tight-agent', declaredWindowMs: TIGHT_WINDOW_MS, hold: true },
  ];
  for (const { kind, declaredWindowMs, hold, preflightMs = 20 } of kinds) {
    contacts.set(kind, 0);
    let enter;
    let release;
    gates.set(kind, { entered: new Promise(resolve => { enter = resolve; }), release: () => release() });
    const adapter = { kind, label: kind,
      admission: { admittedBy: 'fixture', roleId: 'fixture', evidence: 'fixture' },
      readOnlyRole: { admittedBy: 'fixture', roleId: 'fixture', evidence: 'fixture' },
      readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
        expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision: 'd'.repeat(64), modelOptions,
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: root }),
      createSession: async () => ({ sessionId: 'fixture-session', connectionId: 'fixture-connection',
        jobId: 'fixture-job', provider: kind, model: 'test-model' }),
      sendMessage: async request => {
        if (hold) {
          enter();
          await new Promise(resolve => { release = resolve; });
        } else {
          await new Promise(resolve => setTimeout(resolve, preflightMs));
        }
        await request.assertPromptRouteNotPaused();
        contacts.set(kind, contacts.get(kind) + 1);
        await request.onLocalWrite({ method: 'session/prompt', completed: true, requestId: 1,
          observedAt: new Date().toISOString() });
        return { messages: [{ messageId: 'fixture-reply', actor: 'agent', text: 'done' }],
          turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: 'fixture-job' };
      },
      cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
      shutdown: async () => ({ confirmedEmpty: true }) };
    if (declaredWindowMs !== undefined) adapter.dispatchAckTimeoutMs = declaredWindowMs;
    host.registerAgentAdapter(adapter);
  }
  const agentConfigs = kinds.map(({ kind }) => ({ kind, modelId: 'test-model', effortId: 'high',
    catalogRevision, runtimeRevision: 'd'.repeat(64) }));
  const selection = { conversationId: THREAD_ID, agentKinds: kinds.map(({ kind }) => kind),
    agentConfigs, projectRoot: root };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: THREAD_ID, turnId: 'turn-1',
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);

  const connection = { hostId: 'local', connection: {}, disposed: false, isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    readThread: async () => ({ id: THREAD_ID, cwd: root }), getConversation: () => null, getTurn: () => null };
  let sequence = 0;
  const send = async kind => {
    const callId = `fixture-call-${++sequence}`;
    const args = { agent_kind: kind, message: 'fixture message', completion: 'dispatch',
      intent_id: `fixture_intent_${sequence}`, target_mode: 'read-only', purpose_label: 'Fixture' };
    const envelope = { namespace: 'codex_app', tool: 'acp_send_child_task', threadId: THREAD_ID,
      turnId: 'turn-1', callId, arguments: args };
    const frame = await coreIngress(connection, { id: callId, method: 'item/tool/call', params: envelope },
      (origin, value) => dispatchNative(host, origin, value));
    return { frame, body: JSON.parse(frame.contentItems[0].text) };
  };
  // The acknowledgement must arrive inside the bound; the 15 s fallback would
  // not, so a fallback window is reported as a failed bound rather than a pass.
  const sendWithinBound = async kind => {
    const raced = await Promise.race([
      send(kind).then(value => ({ arrived: true, value })),
      new Promise(resolve => setTimeout(() => resolve({ arrived: false }), ACK_BOUND_MS)),
    ]);
    assert.ok(raced.arrived, `the dispatch acknowledgement for ${kind} did not arrive within ${ACK_BOUND_MS} ms`);
    return raced.value;
  };
  const releaseAll = () => { for (const gate of gates.values()) { try { gate.release(); } catch { /* not held yet */ } } };
  let originlessCalls = 0;
  // A dispatch through the host's own API carries no native origin. The
  // retirement after an expired acknowledgement window must not depend on
  // one, so this route is exercised separately from the native ingress above.
  const sendOriginless = async kind => {
    const result = await host.codexSend({ conversationId: THREAD_ID, sourceThreadId: THREAD_ID,
      sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: `fixture-originless-${++originlessCalls}`,
      agentKind: kind, message: 'fixture message', label: 'Fixture', targetMode: 'read-only',
      completion: 'dispatch', intentId: `fixture_originless_intent_${originlessCalls}` });
    return { frame: { success: result.ok === true }, body: result.json ?? {}, ok: result.ok, error: result.error };
  };
  return { root, host, send, sendOriginless, sendWithinBound, contacts, gates, releaseAll };
}

// The child reaches its terminal state after the send call returns.
async function settledChild(root, childId, predicate, timeoutMs = 5000) {
  const store = createChildTaskStore({ rootDir: root });
  const deadline = Date.now() + timeoutMs;
  let child = (await store.read({ childId })).child;
  while (Date.now() < deadline) {
    if (predicate(child)) return child;
    await new Promise(resolve => setTimeout(resolve, 10));
    child = (await store.read({ childId })).child;
  }
  return child;
}

test('an adapter that declares its own dispatch window keeps a slow preflight alive', async () => {
  // The shared window is shorter than the preflight and the declared window is
  // longer, so this case can only pass when the declared window is the one in
  // force. A shorter shared window alone would retire the request before the
  // prompt was ever written.
  const state = await fixture({ sharedWindowMs: 100, widePreflightMs: 400 });
  try {
    const { frame, body } = await state.send('wide-agent');
    assert.equal(frame.success, true, body.error);
    assert.equal(state.contacts.get('wide-agent'), 1, 'the prompt reached the transport inside the declared window');
    assert.equal(body.delivery, 'local-write-complete');
    const child = await settledChild(state.root, body.childId, value => value.lastActivity?.stage === 'complete');
    assert.equal(child.lastActivity.stage, 'complete');
    const replies = child.messages.filter(message => message.actor === 'agent');
    assert.equal(replies.length, 1, 'the agent answered exactly once');
    assert.equal(replies[0].text, 'done');
  } finally { state.releaseAll(); await state.host.shutdown(); rmSync(state.root, { recursive: true, force: true }); }
});

test('an adapter without a declared window keeps the shared default', async () => {
  const state = await fixture({ sharedWindowMs: SHARED_WINDOW_MS });
  try {
    const pending = state.sendWithinBound('default-agent');
    await state.gates.get('default-agent').entered;
    const { frame, body } = await pending;
    assert.equal(frame.success, true, body.error);
    assert.equal(body.delivery, 'invoked-unconfirmed');
    state.gates.get('default-agent').release();
    const child = await settledChild(state.root, body.childId, value => value.status === 'reconciliation-required');
    assert.equal(child.status, 'reconciliation-required');
    assert.equal(child.lastActivity.stage, 'failed-unconfirmed');
    assert.equal(state.contacts.get('default-agent'), 0, 'the shared window still retires an over-long preflight');
  } finally { state.releaseAll(); await state.host.shutdown(); rmSync(state.root, { recursive: true, force: true }); }
});

test('a declared dispatch window replaces the shared default', async () => {
  const state = await fixture({ sharedWindowMs: 60_000 });
  try {
    const pending = state.sendWithinBound('narrow-agent');
    await state.gates.get('narrow-agent').entered;
    const { frame, body } = await pending;
    assert.equal(frame.success, true, body.error);
    assert.equal(body.delivery, 'invoked-unconfirmed');
    state.gates.get('narrow-agent').release();
    const child = await settledChild(state.root, body.childId, value => value.status === 'reconciliation-required');
    assert.equal(child.status, 'reconciliation-required');
    assert.equal(child.lastActivity.stage, 'failed-unconfirmed');
    assert.equal(state.contacts.get('narrow-agent'), 0, 'the declared window replaced the shared default');
  } finally { state.releaseAll(); await state.host.shutdown(); rmSync(state.root, { recursive: true, force: true }); }
});

test('a declared dispatch window still bounds its own adapter', async () => {
  const state = await fixture({ sharedWindowMs: 60_000 });
  try {
    const pending = state.sendWithinBound('tight-agent');
    await state.gates.get('tight-agent').entered;
    const { frame, body } = await pending;
    assert.equal(frame.success, true, body.error);
    assert.equal(body.delivery, 'invoked-unconfirmed');
    state.gates.get('tight-agent').release();
    const child = await settledChild(state.root, body.childId, value => value.status === 'reconciliation-required');
    assert.equal(child.status, 'reconciliation-required');
    assert.equal(child.lastActivity.stage, 'failed-unconfirmed');
    assert.equal(state.contacts.get('tight-agent'), 0, 'a preflight past its own window never reaches the transport');
  } finally { state.releaseAll(); await state.host.shutdown(); rmSync(state.root, { recursive: true, force: true }); }
});

test('a dispatch without a native origin is retired by its window too', async () => {
  // The retirement is the host's own: a dispatch through the host's API has
  // no native origin, and the adapter must still not reach the transport
  // after the acknowledgement window expired.
  const state = await fixture({ sharedWindowMs: 100 });
  try {
    const pending = state.sendOriginless('default-agent');
    await state.gates.get('default-agent').entered;
    const { body } = await pending;
    assert.equal(body.delivery, 'invoked-unconfirmed');
    state.gates.get('default-agent').release();
    const child = await settledChild(state.root, body.childId, value => value.status === 'reconciliation-required');
    assert.equal(child.status, 'reconciliation-required');
    assert.equal(child.lastActivity.stage, 'failed-unconfirmed');
    assert.equal(state.contacts.get('default-agent'), 0,
      'an origin-less dispatch never reaches the transport after its window expired');
  } finally { state.releaseAll(); await state.host.shutdown(); rmSync(state.root, { recursive: true, force: true }); }
});

test('a declared dispatch window outside the supported range is refused at registration', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acp-ack-budget-'));
  try {
    const host = createAcpChildTaskHost({ rootDir: root, storeFactory: createChildTaskStore });
    for (const dispatchAckTimeoutMs of [0, 10 ** 9, 1.5]) {
      assert.throws(() => host.registerAgentAdapter({ kind: 'test-agent', label: 'Test',
        admission: { admittedBy: 'fixture', roleId: 'fixture', evidence: 'fixture' },
        readOnlyRole: { admittedBy: 'fixture', roleId: 'fixture', evidence: 'fixture' },
        dispatchAckTimeoutMs,
        readinessCheck: async () => ({ eligible: true }), discoverModelOptions: async () => ({ refreshed: false }),
        resolveTarget: async () => ({ target: root }), createSession: async () => ({}),
        sendMessage: async () => ({ messages: [] }), cancel: async () => ({}), shutdown: async () => ({}) }),
        /dispatchAckTimeoutMs/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
