// Host-level regression for the trusted-host Mistral Vibe route. It runs the ordinary
// path the panel uses: a real child-task host, a grant prepared and committed for the
// trusted route, and a send through that grant. The host's own selection object
// reaches the adapter, and a follow-up send revalidates the same grant against the
// ordinary catalog. No provider and no real CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createTrustedHostRoutes } from './host-trusted-host-access.mjs';
import { trustedFixture } from './host-vibe-trusted.fixture.mjs';

async function hostFor(t, fixture) {
  execFileSync('git', ['init', '-q', fixture.project]);
  const routes = createTrustedHostRoutes();
  routes.register('vibe', { routeId: 'vibe', accessModes: ['trusted-full-host'],
    runtimeDigest: fixture.descriptor.runtimeDigest, launchReady: true, runtimeDescriptor: fixture.descriptor });
  const service = createAcpChildTaskHost({ rootDir: `${fixture.home}/host-state`, trustedHostRoutes: routes,
    storeFactory: createChildTaskStore });
  t.after(() => service.shutdown());
  service.registerCheckoutWriterProver('vibe', async () => ({ verified: true }));
  service.registerAgentAdapter(fixture.adapter);
  // The panel's model refresh discovers the ordinary catalog before a grant names it.
  assert.equal((await fixture.adapter.discoverModelOptions()).refreshed, true);
  const readiness = await fixture.adapter.readinessCheck();
  assert.equal(readiness.eligible, true, readiness.reason);
  const config = { kind: 'vibe', modelId: 'mistral-large-4', effortId: 'high',
    catalogRevision: readiness.catalogRevision, runtimeRevision: readiness.runtimeRevision };
  const hostChoice = { agentKind: 'vibe', modelId: 'mistral-large-4', effortId: 'high',
    accessMode: 'trusted-full-host', routeId: 'vibe' };
  const draft = { conversationId: 'task', projectRoot: fixture.project, agentKinds: ['vibe'], diagnostics: [],
    agentConfigs: [config], trustedHosts: [hostChoice] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn',
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const send = (call, extra = {}) => service.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: call, agentKind: 'vibe', modelId: 'mistral-large-4',
    effortId: 'high', targetMode: 'read-only', message: 'Reply with OK.', ...extra });
  return { service, send };
}

test('an ordinary host grant reaches the trusted Vibe route, and a follow-up send revalidates the same grant', async t => {
  const fixture = await trustedFixture(t);
  const { send } = await hostFor(t, fixture);
  const started = await send('first-call');
  assert.equal(started.ok, true, started.error);
  assert.equal(fixture.recorder.launches, 1, 'the granted send launches the trusted route once');
  assert.equal(fixture.recorder.lastGrant.routeId, 'vibe', 'the launch carries the host grant, not a stand-in');
  assert.equal(fixture.recorder.lastGrant.runtimeDigest, fixture.descriptor.runtimeDigest,
    'the grant names the launched descriptor');
  assert.equal(fixture.recorder.lastGrant.accessMode, 'trusted-full-host');

  const follow = await send('follow-call', { childId: started.json.childId });
  assert.equal(follow.ok, true, follow.error);
  assert.equal(fixture.recorder.prompts.length, 2, 'both prompts reach the trusted CLI through the same session');
  assert.equal(fixture.recorder.launches, 1, 'the follow-up reuses the session and launches nothing');
});

test('a catalog change between the grant and a follow-up send stops the follow-up before the CLI sees it', async t => {
  const fixture = await trustedFixture(t);
  const { send } = await hostFor(t, fixture);
  const started = await send('first-call');
  assert.equal(started.ok, true, started.error);
  assert.equal(fixture.recorder.prompts.length, 1);

  fixture.confined.state.models = { 'mistral-large-4': ['high'], 'added-after-grant': ['high'] };
  const follow = await send('follow-call', { childId: started.json.childId });
  assert.equal(follow.ok, false, 'the stale catalog refuses the follow-up');
  assert.equal(fixture.recorder.prompts.length, 1, 'the CLI receives no second prompt');
});
