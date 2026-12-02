import assert from 'node:assert/strict';
import test from 'node:test';
import { compareHostGrants } from './host-grant-changes.mjs';

const agent = (kind, overrides = {}) => ({ kind, modelId: 'model', effortId: 'high',
  targetMode: 'read-only', accessMode: 'ordinary', workspace: null, toolNetwork: 'disabled', ...overrides });
const snapshot = (agents, overrides = {}) => ({ agents, roles: {}, scope: 'turn',
  autoApproval: false, diagnostics: [], ...overrides });

test('a missing previous host grant is reported as unknown', () => {
  const result = compareHostGrants(null, snapshot([agent('agy')]));
  assert.equal(result.baseline, 'unavailable');
  assert.deepEqual(result.agentChanges, []);
});

test('agent additions, removals and permission increases are grouped by exact tuple', () => {
  const result = compareHostGrants(snapshot([agent('agy'), agent('muse')]),
    snapshot([agent('agy', { accessMode: 'trusted-full-host', targetMode: 'isolated-worktree',
      toolNetwork: 'enabled' }), agent('deepseek')], { autoApproval: true }));
  const agy = result.agentChanges.find(row => row.kind === 'agy');
  assert.equal(agy.type, 'modified');
  assert.deepEqual(agy.changes.map(row => row.field), ['targetMode', 'accessMode', 'toolNetwork']);
  assert.ok(agy.changes.every(row => row.severity === 'warning'));
  assert.equal(result.agentChanges.find(row => row.kind === 'muse').type, 'removed');
  assert.equal(result.agentChanges.find(row => row.kind === 'deepseek').type, 'added');
  assert.equal(result.otherChanges.find(row => row.field === 'autoApproval').severity, 'warning');
});

test('unchanged grants produce no changes and report role and diagnostic changes separately', () => {
  const before = snapshot([agent('agy')]);
  assert.deepEqual(compareHostGrants(before, structuredClone(before)).agentChanges, []);
  const after = snapshot([agent('agy')], { roles: { workhorse: ['agy'] }, diagnostics: ['network-health'] });
  assert.deepEqual(compareHostGrants(before, after).otherChanges.map(change => change.field), ['roles', 'diagnostics']);
});

test('a project change is reported even when the selected agent is unchanged', () => {
  const before = snapshot([agent('agy')], { projectRoot: '/project-a' });
  const after = snapshot([agent('agy')], { projectRoot: '/project-b' });
  assert.deepEqual(compareHostGrants(before, after).otherChanges, [
    { field: 'projectRoot', before: '/project-a', after: '/project-b', severity: 'change' },
  ]);
});

test('a separate output folder is reported as additional write access', () => {
  const before = snapshot([agent('muse', { targetMode: 'isolated-worktree' })]);
  const after = snapshot([agent('muse', { targetMode: 'isolated-worktree', outputFolder: { path: '/project/tmp/reviews' } })]);
  const change = compareHostGrants(before, after).agentChanges[0].changes[0];
  assert.equal(change.field, 'outputFolder');
  assert.equal(change.severity, 'warning');
  assert.equal(compareHostGrants(after, before).agentChanges[0].changes[0].field, 'outputFolder');
});
