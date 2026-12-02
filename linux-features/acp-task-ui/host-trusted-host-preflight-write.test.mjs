import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { beforeTransportRefusal } from './host-catalog-lease.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { dispatchNative } from './host-native-dispatch.mjs';
import { createTrustedHostRoutes } from './host-trusted-host-access.mjs';

const { coreIngress, mcpIngress, observeMcpSource } = createRequire(import.meta.url)('./host-native-origin.js');

test('a proven pre-transport refusal releases a fresh isolated writer without claiming provider contact', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-preflight-writer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  await mkdir(project);
  const git = (...args) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
  const models = [{ id: 'model', label: 'Model', effortOptions: [{ id: 'max', label: 'Max' }] }];
  const runtimeRevision = 'a'.repeat(64);
  const tuple = { kind: 'deepseek', modelId: 'model', effortId: 'max', targetMode: 'isolated-worktree',
    catalogRevision: createHash('sha256').update(JSON.stringify(models)).digest('hex'), runtimeRevision };
  const routes = createTrustedHostRoutes();
  routes.register('deepseek', { routeId: 'deepseek-host', accessModes: ['trusted-full-host'],
    runtimeDigest: runtimeRevision, runtimeDescriptor: { runtimeDigest: runtimeRevision }, launchReady: true });
  const host = createAcpChildTaskHost({ rootDir: path.join(root, 'state'), storeFactory: createChildTaskStore,
    trustedHostRoutes: routes });
  t.after(() => host.shutdown());
  let target = null, prompts = 0;
  const role = { roleId: 'fixture' };
  host.registerAgentAdapter({ kind: 'deepseek', label: 'DeepSeek', trustedHost: true,
    trustedHostTargetModes: ['isolated-worktree'], readOnlyRole: role, worktreeRole: role,
    readinessCheck: async () => ({ eligible: true, status: 'ready', installedVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async options => {
      target = options.target;
      assert.ok(path.isAbsolute(target));
      assert.ok(target.startsWith(path.join(project, 'tmp', 'worktrees') + path.sep));
      assert.equal(existsSync(target), true, 'the actual isolated checkout exists before refusal');
      throw beforeTransportRefusal(
      Object.assign(new Error('runtime changed before transport'), { code: 'TRUSTED_HOST_REFUSED' })); },
    sendMessage: async () => { prompts++; throw Error('unexpected prompt'); },
    cancel: async () => { throw Error('unexpected cancel'); },
    shutdown: async () => ({ confirmedEmpty: true }) });
  const task = '01a00000-0000-7000-8000-000000000098', turn = 'preflight-turn';
  const selection = { conversationId: task, projectRoot: project, agentKinds: ['deepseek'], agentConfigs: [tuple],
    trustedHosts: [{ agentKind: 'deepseek', modelId: 'model', effortId: 'max',
      accessMode: 'trusted-full-host', routeId: 'deepseek-host' }] };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: task, turnId: turn, intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const args = { agent_kind: 'deepseek', model_id: 'model', effort_id: 'max', target_mode: 'isolated-worktree',
    purpose_label: 'preflight fixture', intent_id: 'preflight_fixture', message: 'fixture', completion: 'settled' };
  const item = { type: 'mcpToolCall', id: 'preflight-call', server: 'codex_app',
    tool: 'acp_send_child_task', status: 'inProgress', arguments: args };
  const connection = { hostId: 'local', connection: {}, disposed: false, isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler: () => () => {},
    readThread: async () => ({ id: task, cwd: project, turns: [{ id: turn, status: 'inProgress', items: [item] }] }) };
  observeMcpSource(connection, { method: 'turn/started', params: { threadId: task, turn: { id: turn, status: 'inProgress' } } });
  observeMcpSource(connection, { method: 'item/started', params: { threadId: task, turnId: turn, item } });
  const result = await mcpIngress(() => connection, { callerSource: 'codex', hostId: 'local', params: {
    namespace: 'codex_app', tool: item.tool, threadId: task, turnId: turn, callId: item.id, arguments: args,
  } }, new AbortController().signal, (bound, value) => dispatchNative(host, bound, value), coreIngress);
  const receipt = JSON.parse(result.contentItems[0].text);
  assert.equal(result.success, false);
  assert.equal(receipt.code, 'session_preflight_rejected');
  assert.equal(receipt.delivery, 'not-dispatched');
  assert.equal(prompts, 0);
  assert.ok(target, 'the isolated target was created before the adapter preflight');
  assert.equal(existsSync(target), false, 'the unused host-created target is retired');
  assert.equal((await host.shutdown()).confirmedEmpty, true);
});
