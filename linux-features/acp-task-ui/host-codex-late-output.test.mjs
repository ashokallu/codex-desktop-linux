import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createCodexReadOnlyAdapter } from './host-codex-adapter.mjs';
import { prepareSessionHome } from './host-session-home.mjs';
import { CODEX_RUNTIME_VERSIONS } from './host-codex-runtime.mjs';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const revision = 'a'.repeat(64);

test('Codex core forwards a between-turn output violation to the durable host hold', { timeout: 15000 }, async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-late-output-'));
  let host, adapter, childPeer, notifyHold;
  const held = new Promise(resolve => { notifyHold = resolve; });
  t.after(async () => {
    try {
      if (host) assert.equal((await host.shutdown({ deadlineMs: 3000 })).confirmedEmpty, true);
      else if (adapter) assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });
  const config = () => [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: 'read-only', options: [{ value: 'read-only', name: 'Read only' }] },
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fixture-model',
      options: [{ value: 'fixture-model', name: 'Fixture' }] },
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }] },
  ];
  adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { admittedBy: 'fixture', roleId: 'codex-readonly-contributor', evidence: 'synthetic', runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision,
      adapterVersion: CODEX_RUNTIME_VERSIONS.adapter, cliVersion: CODEX_RUNTIME_VERSIONS.cli }),
    resolveReadOnlyTarget: async () => '/workspace', shutdownRuntime: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async options => {
      if (options?.childId) {
        const homes = path.join(rootDir, 'session-homes');
        await prepareSessionHome(homes, path.join(homes, options.childId), [], 'FIXTURE_SESSION_HOME_INVALID');
      }
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => { pair.client.close('fixture reap'); return { status: 'CONFIRMED_EMPTY' }; };
      const peer = new ScriptedAgent(pair.agent, { handlers: {
        'session/new'(frame, agent) { agent.sendResult(frame.id, { sessionId: 'fixture-session', configOptions: config() }); },
        'session/set_config_option'(frame, agent) { agent.sendResult(frame.id, { configOptions: config() }); },
        'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
        'session/prompt'(frame, agent) {
          agent.sendNotification('session/update', { sessionId: 'fixture-session', update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } });
          agent.sendResult(frame.id, { stopReason: 'end_turn' });
        },
      } });
      if (options?.childId) childPeer = peer;
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  const storeFactory = options => {
    const store = createChildTaskStore(options);
    return { ...store, appendEvidence: async event => {
      const acknowledgement = await store.appendEvidence(event);
      if (event.kind === 'turn-failure' && event.diagnostic?.reason === 'OUTPUT_LATE') notifyHold();
      return acknowledgement;
    } };
  };
  host = createAcpChildTaskHost({ rootDir, storeFactory });
  host.registerAgentAdapter(adapter);
  const request = { conversationId: 'parent', agentKind: 'codex-acp', targetMode: 'read-only',
    acknowledgedDirectBranch: false, message: 'Inspect the fixture', agentConfig: {
      kind: 'codex-acp', modelId: 'fixture-model', effortId: 'low',
      catalogRevision: ready.catalogRevision, runtimeRevision: revision } };
  const grant = await host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const sent = await host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(sent.ok, true, sent.error);
  const childId = (await host.list({ conversationId: 'parent' })).json.children[0].childId;
  assert.ok(childPeer, 'the synthetic child peer must exist');
  childPeer.sendNotification('session/update', { sessionId: 'fixture-session', update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'private-late-frame' } } });
  let timer;
  try {
    await Promise.race([held, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('late output was not held')), 2500); })]);
  } finally { clearTimeout(timer); }
  const store = createChildTaskStore({ rootDir });
  const child = (await store.read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
  const history = await store.readHistory({ childId });
  assert.equal(JSON.stringify(history).includes('private-late-frame'), false);
});
