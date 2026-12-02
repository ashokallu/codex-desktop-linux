import assert from 'node:assert/strict';
import test from 'node:test';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const runtimeRevision = 'a'.repeat(64);
const modelOptions = [{ id: 'model-1', label: 'Model 1', effortOptions: [{ id: 'effort-1', label: 'Effort 1' }] }];

async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-projectless-host-'));
  t.after(async () => { await fs.rm(rootDir, { recursive: true, force: true }); });
  const candidate = {
    kind: 'claude-code',
    label: 'Claude Code',
    status: 'not-ready',
    reason: 'System Claude or its ACP adapter differs from the tested version; checking runtime readiness.',
    expectedVersion: '0.113.0',
    installedVersion: '0.113.0',
    cliInstalledVersion: '2.1.332',
    expectedCliVersion: '2.1.332',
    components: { adapter: { expectedVersion: '0.113.0', installedVersion: '0.113.0' }, cli: { expectedVersion: '2.1.332', installedVersion: '2.1.332' } },
    modelOptions: [],
    modelDiscovery: null,
    catalogRevision: null,
    runtimeRevision: null,
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false },
    eligible: false,
  };
  const storeFactory = () => createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory, agentCandidates: [candidate] });
  t.after(async () => { await host.shutdown(); });
  // No adapter yet — projectless must not auto-launch.
  return { host, rootDir };
}

test('projectless inventory initially requires Check eligibility and does not launch adapters', async t => {
  const { host } = await fixture(t);
  const inv = await host.eligibleAgents({ projectRoot: null, preferCached: true });
  assert.equal(inv.ok, true, inv.error);
  const row = inv.json.agents.find(a => a.kind === 'claude-code');
  assert.ok(row, 'claude-code row present');
  assert.equal(row.eligible, false, 'initially disabled');
  assert.equal(row.status, 'projectless-check-required');
  assert.equal(row.projectlessCheckRequired, true);
  // No adapter catalog fetched: modelOptions empty
  assert.deepEqual(row.modelOptions, []);
});

test('projectless Check eligibility with exact version passes and becomes selectable (model-discovery)', async t => {
  const { host } = await fixture(t);
  const check = await host.checkProjectlessAgent({ kind: 'claude-code' });
  assert.equal(check.ok, true, check.error);
  assert.equal(check.json.evaluated.eligible, true);
  assert.equal(check.json.evaluated.blocked, false);
  // After check, inventory for that kind should no longer be check-required
  const inv = await host.eligibleAgents({ kind: 'claude-code', projectRoot: null, preferCached: true });
  const row = inv.json.agents.find(a => a.kind === 'claude-code');
  assert.notEqual(row.status, 'projectless-check-required');
});

test('projectless Check eligibility blocks outdated version with ACP-INSTALL guidance', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-projectless-outdated-'));
  t.after(async () => { await fs.rm(rootDir, { recursive: true, force: true }); });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => createChildTaskStore({ rootDir }), agentCandidates: [{
    kind: 'claude-code',
    label: 'Claude Code',
    status: 'not-ready',
    reason: 'System Claude or its ACP adapter differs from the tested version; checking runtime readiness.',
    expectedVersion: '0.113.0',
    installedVersion: '0.110.0',
    cliInstalledVersion: '2.1.332',
    expectedCliVersion: '2.1.332',
    components: { adapter: { expectedVersion: '0.113.0', installedVersion: '0.110.0' }, cli: { expectedVersion: '2.1.332', installedVersion: '2.1.332' } },
    modelOptions: [],
    modelDiscovery: null,
    catalogRevision: null,
    runtimeRevision: null,
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false },
    eligible: false,
  }]});
  t.after(async () => { await host.shutdown(); });
  host.updateAgentCandidate({
    kind: 'claude-code',
    label: 'Claude Code',
    status: 'not-ready',
    reason: 'System Claude or its ACP adapter differs from the tested version; checking runtime readiness.',
    expectedVersion: '0.113.0',
    installedVersion: '0.110.0',
    cliInstalledVersion: '2.1.332',
    components: { adapter: { expectedVersion: '0.113.0', installedVersion: '0.110.0' }, cli: { expectedVersion: '2.1.332', installedVersion: '2.1.332' } },
    modelOptions: [],
    modelDiscovery: null,
    catalogRevision: null,
    runtimeRevision: null,
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false },
    eligible: false,
  });
  const check = await host.checkProjectlessAgent({ kind: 'claude-code' });
  assert.equal(check.ok, true);
  assert.equal(check.json.evaluated.blocked, true);
  assert.match(check.json.evaluated.reason, /ACP-INSTALL\.md/);
  assert.match(check.json.evaluated.reason, /older than tested/);
  const inv = await host.eligibleAgents({ kind: 'claude-code', projectRoot: null, preferCached: true });
  const row = inv.json.agents.find(a => a.kind === 'claude-code');
  assert.equal(row.eligible, false);
  assert.equal(row.projectlessBlocked, true);
});

test('projectless Check eligibility keeps newer version advisory (eligible)', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-projectless-newer-'));
  t.after(async () => { await fs.rm(rootDir, { recursive: true, force: true }); });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => createChildTaskStore({ rootDir }), agentCandidates: [{
    kind: 'claude-code',
    label: 'Claude Code',
    status: 'not-ready',
    reason: 'System Claude or its ACP adapter differs from the tested version; checking runtime readiness.',
    expectedVersion: '0.113.0',
    installedVersion: '0.115.0',
    cliInstalledVersion: '2.1.332',
    expectedCliVersion: '2.1.332',
    components: { adapter: { expectedVersion: '0.113.0', installedVersion: '0.115.0' }, cli: { expectedVersion: '2.1.332', installedVersion: '2.1.332' } },
    modelOptions: [],
    modelDiscovery: null,
    catalogRevision: null,
    runtimeRevision: null,
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false },
    eligible: false,
  }]});
  t.after(async () => { await host.shutdown(); });
  host.updateAgentCandidate({
    kind: 'claude-code',
    label: 'Claude Code',
    status: 'not-ready',
    reason: 'System Claude or its ACP adapter differs from the tested version; checking runtime readiness.',
    expectedVersion: '0.113.0',
    installedVersion: '0.115.0',
    cliInstalledVersion: '2.1.332',
    components: { adapter: { expectedVersion: '0.113.0', installedVersion: '0.115.0' }, cli: { expectedVersion: '2.1.332', installedVersion: '2.1.332' } },
    modelOptions: [],
    modelDiscovery: null,
    catalogRevision: null,
    runtimeRevision: null,
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false },
    eligible: false,
  });
  const check = await host.checkProjectlessAgent({ kind: 'claude-code' });
  assert.equal(check.ok, true);
  assert.equal(check.json.evaluated.eligible, true);
  assert.equal(check.json.evaluated.blocked, false);
  assert.equal(check.json.evaluated.versionState, 'newer-advisory');
  assert.match(check.json.evaluated.reason, /newer than tested/);
});

test('projectless Check eligibility blocks missing adapter with guidance', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-projectless-missing-'));
  t.after(async () => { await fs.rm(rootDir, { recursive: true, force: true }); });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => createChildTaskStore({ rootDir }), agentCandidates: [{
    kind: 'claude-code',
    label: 'Claude Code',
    status: 'adapter-missing',
    reason: 'Claude system runtime is unavailable: System executable not found',
    expectedVersion: '0.113.0',
    installedVersion: null,
    cliInstalledVersion: null,
    expectedCliVersion: '2.1.332',
    components: { adapter: { expectedVersion: '0.113.0', installedVersion: null }, cli: { expectedVersion: '2.1.332', installedVersion: null } },
    modelOptions: [],
    modelDiscovery: null,
    catalogRevision: null,
    runtimeRevision: null,
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false },
    eligible: false,
  }]});
  t.after(async () => { await host.shutdown(); });
  host.updateAgentCandidate({
    kind: 'claude-code',
    label: 'Claude Code',
    status: 'adapter-missing',
    reason: 'Claude system runtime is unavailable: System executable not found',
    expectedVersion: '0.113.0',
    installedVersion: null,
    cliInstalledVersion: null,
    components: { adapter: { expectedVersion: '0.113.0', installedVersion: null }, cli: { expectedVersion: '2.1.332', installedVersion: null } },
    modelOptions: [],
    modelDiscovery: null,
    catalogRevision: null,
    runtimeRevision: null,
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false },
    eligible: false,
  });
  const check = await host.checkProjectlessAgent({ kind: 'claude-code' });
  assert.equal(check.ok, true);
  assert.equal(check.json.evaluated.blocked, true);
  assert.match(check.json.evaluated.reason, /ACP-INSTALL\.md/);
});
