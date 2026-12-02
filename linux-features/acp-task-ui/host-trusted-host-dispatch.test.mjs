import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createCodexReadOnlyAdapter } from './host-codex-adapter.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import {
  createCodexTrustedHostRuntimeDescriptor,
} from './host-codex-runtime.mjs';
import {
  createConfiguredTrustedHostRoutes,
} from './host-trusted-host-config.mjs';
import {
  createTrustedHostRoutes,
} from './host-trusted-host-access.mjs';
import {
  createHostRetainedRuntime, createTrustedHostTransportForSelection,
} from './host-trusted-host-launch.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const revision = 'a'.repeat(64);
const modelId = 'gpt-6-luna';
const effortId = 'low';
const treeDigest = '644c502d8cad574ba47bcc9952e1a9997754284281be41c8b18993574d9e1a5f';

function configOptions(state = { mode: 'read-only', model: modelId, effort: effortId }) {
  return [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: state.mode,
      options: [
        { value: 'read-only', name: 'Read only' },
        { value: 'agent-full-access', name: 'Full access' },
      ] },
    { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: state.model,
      options: [{ value: modelId, name: 'Luna' }] },
    { id: 'effort', name: 'Effort', type: 'select', category: 'thought_level', currentValue: state.effort,
      options: [{ value: effortId, name: 'Low' }] },
  ];
}

async function confinedDiscoveryTransport() {
  const pair = createInMemoryTransportPair();
  const state = { mode: 'read-only', model: modelId, effort: effortId };
  const options = () => configOptions(state);
  pair.client.reap = async () => ({
    status: 'CONFIRMED_EMPTY',
    networkAccepted: 0,
    networkDenied: 0,
    networkTotal: 0,
    networkAuthorities: [],
    networkDeniedAuthorities: [],
  });
  new ScriptedAgent(pair.agent, { handlers: {
    'session/new'(frame, scripted) {
      scripted.sendResult(frame.id, { sessionId: 'dispatch-discovery', configOptions: options() });
    },
    'session/set_config_option'(frame, scripted) {
      state[frame.params.configId] = frame.params.value;
      scripted.sendResult(frame.id, { configOptions: options() });
    },
    'session/close'(frame, scripted) { scripted.sendResult(frame.id, {}); },
  } });
  return { confined: true, transport: pair.client };
}

test('a selected Codex host dispatch launches through the existing adapter and refuses no selection', async t => {
  const fixtureNode = await realpath(process.execPath);
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-codex-dispatch-'));
  execFileSync('git', ['init', '-q', root]);
  const sentinel = path.join(root, 'host-dispatch.json');
  const script = String.raw`
    const fs = require('node:fs');
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin });
    const send = value => process.stdout.write(JSON.stringify(value) + '\n');
    const state = { mode: 'agent-full-access', model: 'gpt-6-luna', effort: 'low' };
    const options = () => [
      { id: 'mode', name: 'Mode', type: 'select', currentValue: state.mode,
        options: [{ value: 'agent-full-access', name: 'Full access' }] },
      { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: state.model,
        options: [{ value: 'gpt-6-luna', name: 'Luna' }] },
      { id: 'effort', name: 'Effort', type: 'select', category: 'thought_level', currentValue: state.effort,
        options: [{ value: 'low', name: 'Low' }] },
    ];
    rl.on('line', line => {
      const frame = JSON.parse(line);
      if (frame.method === 'initialize') {
        send({ jsonrpc: '2.0', id: frame.id, result: {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        } });
      } else if (frame.method === 'session/new') {
        send({ jsonrpc: '2.0', id: frame.id,
          result: { sessionId: 'host-dispatch-session', configOptions: options() } });
      } else if (frame.method === 'session/set_config_option') {
        state[frame.params.configId] = frame.params.value;
        send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
      } else if (frame.method === 'session/prompt') {
        fs.writeFileSync(process.env.TRUSTED_DISPATCH_SENTINEL, JSON.stringify({
          uid: process.getuid(),
          cwd: process.cwd(),
          mode: state.mode,
        }));
        send({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId: 'host-dispatch-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'host dispatch ok' } },
        } });
        send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
      } else if (frame.method === 'session/close') {
        send({ jsonrpc: '2.0', id: frame.id, result: {} });
      }
    });
    process.stdin.on('end', () => process.exit(0));
  `;
  let adapter = null;
  let service = null;
  let resolveLiveSelection = null;
  t.after(async () => {
    try { if (service) await service.shutdown(); else await adapter?.shutdown(); } catch {}
    await rm(root, { recursive: true, force: true });
  });

  const executableSha256 = createHash('sha256').update(await readFile(fixtureNode)).digest('hex');
  const runtime = await createHostRetainedRuntime({
    routeId: 'codex-acp-trusted-host',
    agentKind: 'codex-acp',
    modelId,
    effortId,
    command: fixtureNode,
    args: ['-e', script],
    cwd: root,
    cwdMode: 'workspace',
    env: {
      PATH: '/usr/bin:/bin',
      TRUSTED_DISPATCH_SENTINEL: sentinel,
      CODEX_PATH: path.join(root, 'codex'),
      INITIAL_AGENT_MODE: 'agent-full-access',
    },
    executableSha256,
    dependencyClosureDigest: revision,
    authorizedUid: process.getuid(),
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(runtime.ok, true, runtime.reason);

  const routes = createTrustedHostRoutes();
  routes.register('codex-acp', {
    routeId: 'codex-acp-trusted-host',
    runtimeDigest: runtime.runtime.runtimeDigest,
    runtimeDescriptor: runtime.runtime,
    accessModes: ['trusted-full-host'],
    launchReady: true,
    launchReason: 'provider-free host launch fixture is ready',
  });
  let hostLaunches = 0;
  adapter = await createCodexReadOnlyAdapter({
    featureDir,
    coreDir,
    runtimeRole: {
      admittedBy: 'provider-free test',
      roleId: 'codex-readonly-contributor',
      evidence: 'synthetic host dispatch',
      runtimeRevision: revision,
    },
    verifyRuntime: async () => ({
      prerequisitesVerified: true,
      runtimeRevision: revision,
      adapterVersion: '2.5.0',
      cliVersion: '0.166.0',
    }),
    resolveReadOnlyTarget: async () => '/workspace',
    createConfinedTransport: confinedDiscoveryTransport,
    createTrustedHostTransport: async ({ trustedHost, childId, workspaceClaim }) => {
      hostLaunches += 1;
      resolveLiveSelection = trustedHost?.resolveCurrentSelection;
      return createTrustedHostTransportForSelection({
        selection: trustedHost?.selection,
        resolveCurrentSelection: trustedHost?.resolveCurrentSelection,
        routes,
        workspaceClaim,
        sessionId: childId,
        StdioJsonRpcTransport,
        readyTimeoutMs: 5_000,
      });
    },
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
  });
  assert.equal(adapter.trustedHost, true);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true, ready.reason);

  let routeRefreshReady = false;
  service = createAcpChildTaskHost({
    rootDir: path.join(root, 'state'),
    storeFactory: createChildTaskStore,
    trustedHostRoutes: routes,
    readAcpControlState: () => ({ enabled: true, generation: 1 }),
    refreshTrustedHostRouteForModel: async () => ({ ok: routeRefreshReady }),
  });
  service.registerAgentAdapter(adapter);
  const agentConfig = {
    kind: 'codex-acp',
    modelId,
    effortId,
    catalogRevision: ready.catalogRevision,
    runtimeRevision: revision,
  };
  const grantInput = {
    conversationId: 'trusted-task',
    projectRoot: root,
    agentKinds: ['codex-acp'],
    agentConfigs: [agentConfig],
    diagnostics: [],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'codex-acp-trusted-host' },
  };
  const prepared = await service.prepareGrant(grantInput);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({
    ...grantInput,
    threadId: 'trusted-task',
    turnId: 'trusted-turn',
    intentId: prepared.json.intentId,
  });
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.json.trustedHost.launchState, 'ready');

  const refreshSource = { conversationId: 'trusted-task', sourceThreadId: 'trusted-task',
    sourceTurnId: 'trusted-turn', sourceHostId: 'local', sourceCallId: 'refresh-route', kind: 'codex-acp' };
  const unavailable = await service.codexRefreshAgentModels(refreshSource);
  assert.equal(unavailable.ok, true, unavailable.error);
  assert.equal(unavailable.json.nextAction, 'trusted-host-route-unavailable');
  routeRefreshReady = true;
  const available = await service.codexRefreshAgentModels(refreshSource);
  assert.equal(available.ok, true, available.error);
  assert.equal(available.json.nextAction, 'ready');

  const request = {
    conversationId: 'trusted-task',
    agentKind: 'codex-acp',
    targetMode: 'read-only',
    projectRoot: root,
    agentConfig,
    message: 'return provider-free host evidence',
  };
  const direct = await service.commitOwnerDirectSend(request);
  assert.equal(direct.ok, true, direct.error);
  const sent = await service.send({
    ...request,
    ownerDirectToken: direct.json.ownerDirectToken,
  });
  assert.equal(sent.ok, true, sent.error);
  assert.equal(sent.json.status, 'running');
  const observedChild = await service.codexRead({
    conversationId: 'trusted-task',
    childId: sent.json.childId,
    sourceThreadId: 'trusted-task',
    sourceTurnId: 'trusted-turn',
    sourceHostId: 'local',
    sourceCallId: 'read-after-host-dispatch',
  });
  assert.equal(observedChild.ok, true, observedChild.error);
  assert.match(JSON.stringify(observedChild.json), /host dispatch ok/u);
  assert.equal(observedChild.json.child.accessMode, 'trusted-full-host');
  assert.equal(observedChild.json.child.effectiveAccess.readOnly, false);
  assert.equal(observedChild.json.child.effectiveAccess.hostCapable, true);
  assert.equal(observedChild.json.child.response.verdictStatus, 'not-applicable-host-capable');
  assert.equal(observedChild.json.child.response.checkoutVerdictValid, false);
  assert.equal(observedChild.json.child.reviewWindow, undefined);
  assert.deepEqual(JSON.parse(await readFile(sentinel, 'utf8')), {
    uid: process.getuid(),
    cwd: root,
    mode: 'agent-full-access',
  });
  assert.equal(hostLaunches, 1);

  // A session remains open across turns. Its next prompt must use the new
  // grant without spawning a second process or reusing the old authority.
  const nextPrepared = await service.prepareGrant(grantInput);
  assert.equal(nextPrepared.ok, true, nextPrepared.error);
  const nextCommitted = await service.grantCommit({ ...grantInput,
    threadId: 'trusted-task', turnId: 'trusted-next-turn', intentId: nextPrepared.json.intentId });
  assert.equal(nextCommitted.ok, true, nextCommitted.error);
  assert.throws(() => resolveLiveSelection(), /not selected for the current prompt/u,
    'a later grant alone cannot authorize the old request');
  const followup = await service.codexSend({
    conversationId: 'trusted-task', sourceThreadId: 'trusted-task', sourceTurnId: 'trusted-next-turn',
    sourceHostId: 'local', sourceCallId: 'later-turn-followup', agentKind: 'codex-acp',
    targetMode: 'read-only', modelId, effortId, childId: sent.json.childId,
    message: 'continue in the existing provider session',
  });
  assert.equal(followup.ok, true, followup.error);
  assert.equal(hostLaunches, 1, 'the later turn must reuse the original host process');

  const ordinaryGrant = { ...grantInput, trustedHost: null };
  const ordinaryPrepared = await service.prepareGrant(ordinaryGrant);
  assert.equal(ordinaryPrepared.ok, true, ordinaryPrepared.error);
  assert.equal((await service.grantCommit({ ...ordinaryGrant, threadId: 'trusted-task',
    turnId: 'ordinary-turn', intentId: ordinaryPrepared.json.intentId })).ok, true);
  const deniedFollowup = await service.codexSend({
    conversationId: 'trusted-task', sourceThreadId: 'trusted-task', sourceTurnId: 'ordinary-turn',
    sourceHostId: 'local', sourceCallId: 'ordinary-followup', agentKind: 'codex-acp',
    targetMode: 'read-only', modelId, effortId, childId: sent.json.childId,
    message: 'must not reach the trusted process',
  });
  assert.equal(deniedFollowup.ok, false);
  assert.equal(deniedFollowup.code, 'process_access_mismatch');
  assert.equal(hostLaunches, 1);

  const refused = await createTrustedHostTransportForSelection({
    selection: null,
    routes,
    sessionId: 'unselected-child',
    StdioJsonRpcTransport,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'no-selection');
  assert.equal(hostLaunches, 1, 'the unselected request reached no host launch');

  const cancelled = await service.cancel({
    conversationId: 'trusted-task',
    childId: sent.json.childId,
  });
  // A stopped process group does not prove that detached host descendants
  // stopped. The existing cleanup contract must remain honest about that.
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.status, 'reconciliation-required');
  assert.equal(cancelled.transportStopped, true);

  // An explicitly selected full-host agent can also start without an open
  // project. Its starting directory is a stable private task workspace.
  const projectless = { ...grantInput, conversationId: 'projectless-task', projectRoot: null };
  const projectlessPrepared = await service.prepareGrant(projectless);
  assert.equal(projectlessPrepared.ok, true, projectlessPrepared.error);
  assert.equal((await service.grantCommit({ ...projectless, threadId: 'projectless-task',
    turnId: 'projectless-turn', intentId: projectlessPrepared.json.intentId })).ok, true);
  const projectlessSend = await service.codexSend({ conversationId: 'projectless-task',
    sourceThreadId: 'projectless-task', sourceTurnId: 'projectless-turn', sourceHostId: 'local',
    sourceCallId: 'projectless-send', agentKind: 'codex-acp', modelId, effortId,
    targetMode: 'read-only', message: 'projectless fixture' });
  assert.equal(projectlessSend.ok, true, projectlessSend.error);
  assert.equal(hostLaunches, 2);
  const projectlessCwd = JSON.parse(await readFile(sentinel, 'utf8')).cwd;
  assert.ok(projectlessCwd.startsWith(path.join(root, 'state', 'projectless-workspaces') + path.sep));
});

test('a Codex descriptor binds the selected Node and observed system identity to its route', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-codex-descriptor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemNode = await realpath(process.execPath);
  const nodeBytes = await readFile(systemNode);
  const nodeSha256 = createHash('sha256').update(nodeBytes).digest('hex');

  const descriptor = createCodexTrustedHostRuntimeDescriptor({
    proof: {
      prerequisitesVerified: true,
      sourceDigest: revision,
      systemIdentityDigest: treeDigest,
      runtimeRevision: revision,
      adapterVersion: '2.5.0',
      cliVersion: '0.166.0',
      nodeVersion: process.versions.node,
      nodeSha256,
    },
    files: {
      root: path.join(root, 'codex-closure'),
      node: systemNode,
      adapter: path.join(root, 'codex-closure/adapter.mjs'),
      codex: path.join(root, 'codex-closure/codex'),
      adapterSha256: revision,
      cliSha256: treeDigest,
    },
    home: root,
  });
  assert.ok(descriptor);
  assert.equal(descriptor.command, systemNode);
  assert.equal(descriptor.executableSha256, nodeSha256);
  assert.equal(descriptor.adapterSha256, revision);
  assert.equal(descriptor.cliSha256, treeDigest);

  const configured = createConfiguredTrustedHostRoutes({
    configuration: { ok: true, status: 'missing', document: null },
    runtimeDescriptor: descriptor,
    now: () => 1_700_000_000_000,
  });
  assert.equal(configured.ok, true, configured.reason);
  assert.equal(configured.status, 'builtin-ready');
  const route = configured.routes.get('codex-acp-trusted-host');
  assert.equal(route?.launchReady, true);
  assert.equal(route?.runtimeDigest, descriptor.runtimeDigest);

  const retained = await createHostRetainedRuntime({
    routeId: route.routeId,
    agentKind: route.kind,
    modelId,
    effortId,
    command: descriptor.command,
    args: [...descriptor.args],
    cwd: descriptor.cwd,
    env: { ...descriptor.env },
    executableSha256: descriptor.executableSha256,
    dependencyClosureDigest: descriptor.dependencyClosureDigest,
    authorizedUid: process.getuid(),
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(retained.ok, true, retained.reason);
  assert.equal(retained.runtime.runtimeDigest, descriptor.runtimeDigest);
});
