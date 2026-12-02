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

const { coreIngress, mcpIngress, observeMcpSource } = createRequire(import.meta.url)('./host-native-origin.js');

test('native dispatch ACK cannot release authority before delayed preflight', { concurrency: 4 }, async t => {
  await Promise.all(['core', 'mcp'].flatMap(route => [false, true].map(followup =>
    t.test(`${route} ${followup ? 'follow-up' : 'initial'} send`, async t => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'native-ack-'));
      execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
      execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        'commit', '--allow-empty', '-qm', 'fixture']);
      const threadId = '01a00000-0000-7000-8000-000000000002';
      const modelOptions = [{ id: 'test-model', label: 'Test', effortOptions: [{ id: 'high', label: 'High' }] }];
      const agentConfig = { kind: 'test-agent', modelId: 'test-model', effortId: 'high',
        catalogRevision: createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex'),
        runtimeRevision: 'd'.repeat(64) };
      let entered, release, completed, contacts = 0, sends = 0;
      const preflightEntered = new Promise(resolve => { entered = resolve; });
      const gate = new Promise(resolve => { release = resolve; });
      const preflightCompleted = new Promise(resolve => { completed = resolve; });
      const host = createAcpChildTaskHost({ rootDir: root, storeFactory: createChildTaskStore });
      t.after(async () => { release(); await host.shutdown(); rmSync(root, { recursive: true, force: true }); });
      host.registerAgentAdapter({
        kind: 'test-agent', label: 'Test',
        admission: { admittedBy: 'fixture', roleId: 'fixture', evidence: 'fixture' },
        readOnlyRole: { admittedBy: 'fixture', roleId: 'fixture', evidence: 'fixture' },
        readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
          expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
          runtimeRevision: agentConfig.runtimeRevision, modelOptions,
          modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
        discoverModelOptions: async () => ({ refreshed: false }),
        resolveTarget: async () => ({ target: root }),
        createSession: async () => ({ sessionId: 'fixture-session', connectionId: 'fixture-connection',
          jobId: 'fixture-job', provider: 'test-agent', model: 'test-model' }),
        sendMessage: async request => {
          sends++;
          const delayed = followup ? sends === 2 : sends === 1;
          if (delayed) { entered(); await gate; }
          else await new Promise(resolve => setTimeout(resolve, 20));
          try {
            await request.assertPromptRouteNotPaused();
            contacts++;
            await request.onLocalWrite({ method: 'session/prompt', completed: true, requestId: 1,
              observedAt: new Date().toISOString() });
            return { messages: [{ messageId: 'fixture-reply', actor: 'agent', text: 'done' }],
              turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: 'fixture-job' };
          } finally { if (delayed) completed(); }
        },
        cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
        shutdown: async () => ({ confirmedEmpty: true }),
      });
      const selection = { conversationId: threadId, agentKinds: ['test-agent'], agentConfigs: [agentConfig], projectRoot: root };
      const prepared = await host.prepareGrant(selection);
      assert.equal(prepared.ok, true);
      assert.equal((await host.grantCommit({ ...selection, threadId, turnId: 'turn-1', intentId: prepared.json.intentId })).ok, true);

      const handlers = new Set();
      const connection = { hostId: 'local', connection: {}, disposed: false, isLocalAppServerConnection: () => true,
        captureRequestLifetime: () => () => {},
        registerInternalNotificationHandler: handler => { handlers.add(handler); return () => handlers.delete(handler); },
        readThread: async () => ({ id: threadId, cwd: root }), getConversation: () => null, getTurn: () => null };
      let sequence = 0;
      const send = async childId => {
        const callId = `fixture-call-${++sequence}`;
        const args = { agent_kind: 'test-agent', message: 'fixture message', completion: 'dispatch',
          intent_id: `fixture_intent_${sequence}`,
          ...(childId ? { child_id: childId } : { target_mode: 'read-only', purpose_label: 'Fixture' }) };
        const envelope = { namespace: 'codex_app', tool: 'acp_send_child_task', threadId, turnId: 'turn-1', callId, arguments: args };
        let frame;
        if (route === 'core') {
          frame = await coreIngress(connection, { id: callId, method: 'item/tool/call', params: envelope },
            (origin, value) => dispatchNative(host, origin, value));
        } else {
          const item = { type: 'mcpToolCall', id: callId, server: 'codex_app', tool: 'acp_send_child_task',
            status: 'inProgress', arguments: args };
          observeMcpSource(connection, { method: 'turn/started', params: { threadId, turn: { id: 'turn-1', status: 'inProgress' } } });
          observeMcpSource(connection, { method: 'item/started', params: { threadId, turnId: 'turn-1', item } });
          connection.readThread = async () => ({ id: threadId, cwd: root,
            turns: [{ id: 'turn-1', status: 'inProgress', items: [item] }] });
          frame = await mcpIngress(() => connection, { callerSource: 'codex', hostId: 'local', params: envelope },
            new AbortController().signal, (origin, value) => dispatchNative(host, origin, value), coreIngress);
        }
        return { callId, success: frame.success, body: JSON.parse(frame.contentItems[0].text) };
      };

      let childId;
      if (followup) {
        const first = await send();
        assert.equal(first.success, true);
        childId = first.body.childId;
        const store = createChildTaskStore({ rootDir: root });
        const deadline = Date.now() + 3000;
        let idle = false;
        while (Date.now() < deadline) {
          const child = (await store.read({ childId })).child;
          if (child.lastActivity?.stage === 'complete' && child.progress?.status === 'idle') { idle = true; break; }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(idle, true, 'the initial send settled before the follow-up');
        assert.equal(contacts, 1, 'the confirmed initial send reached the transport');
      }
      const pending = send(childId);
      await preflightEntered;
      const ack = await pending;
      assert.equal(ack.success, true);
      assert.equal(ack.body.delivery, 'invoked-unconfirmed');
      const event = route === 'core'
        ? { method: 'serverRequest/resolved', params: { requestId: ack.callId } }
        : { method: 'item/completed', params: { threadId, turnId: 'turn-1', item: { id: ack.callId } } };
      for (const handler of handlers) handler(event);
      if (route === 'mcp') observeMcpSource(connection, event);
      const before = contacts;
      release();
      await preflightCompleted;
      assert.equal(contacts, before, 'a retired native request cannot start a later prompt');
    }))));
});
