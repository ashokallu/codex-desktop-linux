import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareSemver,
  compareToTested,
  evaluateProjectlessCandidate,
  parseSemver,
  projectlessCheckRequiredReason,
} from './host-projectless-eligibility.mjs';

test('parseSemver handles dotted versions and prerelease', () => {
  assert.deepEqual(parseSemver('2.4.2'), { major: 2, minor: 4, patch: 2, prerelease: '' });
  assert.deepEqual(parseSemver('0.2.2-rc.5'), { major: 0, minor: 2, patch: 2, prerelease: 'rc.5' });
  assert.deepEqual(parseSemver('2026.11.22-e9042b2'), { major: 2026, minor: 11, patch: 22, prerelease: 'e9042b2' });
  assert.equal(parseSemver(null), null);
  assert.equal(parseSemver('not-a-version'), null);
});

test('compareSemver orders major/minor/patch and prerelease', () => {
  assert.ok(compareSemver('1.0.0', '2.0.0') < 0);
  assert.ok(compareSemver('2.0.0', '1.9.9') > 0);
  assert.ok(compareSemver('1.2.3', '1.2.3') === 0);
  assert.ok(compareSemver('1.2.4', '1.2.3') > 0);
  assert.ok(compareSemver('1.0.0-rc.1', '1.0.0') < 0);
  assert.ok(compareSemver('1.0.0', '1.0.0-rc.1') > 0);
  assert.ok(compareSemver('0.2.2-rc.5', '0.2.2') < 0);
  assert.ok(compareSemver('2026.11.22-e9042b2', '2026.11.22') < 0);
});

test('compareToTested returns null for missing and negative for outdated', () => {
  assert.equal(compareToTested(null, '1.0.0'), null);
  assert.equal(compareToTested('1.0.0', null), null);
  assert.equal(compareToTested('not-a-version', '1.0.0'), null);
  assert.ok(compareToTested('1.0.0', '1.0.1') < 0);
  assert.ok(compareToTested('1.0.2', '1.0.1') > 0);
  assert.ok(compareToTested('1.0.1', '1.0.1') === 0);
});

test('evaluateProjectlessCandidate blocks missing statuses with ACP-INSTALL guidance', () => {
  const candidate = {
    kind: 'claude-code',
    label: 'Claude Code',
    status: 'adapter-missing',
    reason: 'Claude system runtime is unavailable',
    expectedVersion: '0.113.0',
    installedVersion: null,
    cliInstalledVersion: null,
    components: { adapter: { expectedVersion: '0.113.0', installedVersion: null }, cli: { expectedVersion: '2.1.332', installedVersion: null } },
  };
  const result = evaluateProjectlessCandidate(candidate);
  assert.equal(result.eligible, false);
  assert.equal(result.blocked, true);
  assert.match(result.reason, /ACP-INSTALL\.md/);
  assert.match(result.reason, /Claude/);
});

test('evaluateProjectlessCandidate blocks outdated adapter with tested-version guidance', () => {
  const candidate = {
    kind: 'claude-code',
    label: 'Claude Code',
    status: 'not-ready',
    reason: 'System Claude or its ACP adapter differs from the tested version; checking runtime readiness.',
    expectedVersion: '0.113.0',
    installedVersion: '0.110.0',
    cliInstalledVersion: '2.1.332',
    components: { adapter: { expectedVersion: '0.113.0', installedVersion: '0.110.0' }, cli: { expectedVersion: '2.1.332', installedVersion: '2.1.332' } },
  };
  const result = evaluateProjectlessCandidate(candidate);
  assert.equal(result.eligible, false);
  assert.match(result.reason, /older than tested 0\.113\.0/);
  assert.match(result.reason, /ACP-INSTALL\.md/);
});

test('evaluateProjectlessCandidate keeps newer versions advisory (eligible)', () => {
  const candidate = {
    kind: 'claude-code',
    label: 'Claude Code',
    status: 'not-ready',
    reason: 'System Claude or its ACP adapter differs from the tested version; checking runtime readiness.',
    expectedVersion: '0.113.0',
    installedVersion: '0.115.0',
    cliInstalledVersion: '2.1.332',
    components: { adapter: { expectedVersion: '0.113.0', installedVersion: '0.115.0' }, cli: { expectedVersion: '2.1.332', installedVersion: '2.1.332' } },
  };
  const result = evaluateProjectlessCandidate(candidate);
  assert.equal(result.eligible, true);
  assert.equal(result.blocked, false);
  assert.equal(result.versionState, 'newer-advisory');
  assert.match(result.reason, /newer than tested/);
  assert.doesNotMatch(result.reason, /ACP-INSTALL\.md/);
});

test('evaluateProjectlessCandidate allows exact tested versions', () => {
  const candidate = {
    kind: 'codex-acp',
    label: 'Codex CLI',
    status: 'not-ready',
    reason: 'System Codex and its ACP adapter are present; checking runtime readiness.',
    expectedVersion: '2.12.1',
    installedVersion: '2.12.1',
    cliInstalledVersion: '0.172.0',
    components: { adapter: { expectedVersion: '2.12.1', installedVersion: '2.12.1' }, cli: { expectedVersion: '0.172.0', installedVersion: '0.172.0' } },
  };
  const result = evaluateProjectlessCandidate(candidate);
  assert.equal(result.eligible, true);
  assert.equal(result.versionState, 'exact');
});

test('evaluateProjectlessCandidate allows agy existence without version block', () => {
  const candidate = {
    kind: 'agy',
    label: 'Antigravity CLI',
    status: 'not-ready',
    reason: 'Installed Antigravity found; checking ACP runtime readiness.',
    expectedVersion: '1.5.0',
    installedVersion: null,
    cliInstalledVersion: null,
    components: { adapter: { expectedVersion: null, installedVersion: null }, cli: { expectedVersion: null, installedVersion: null }, server: { expectedVersion: '1.5.0', installedVersion: null } },
    serverPath: '/usr/bin/agy_acp_server.par',
  };
  const result = evaluateProjectlessCandidate(candidate);
  assert.equal(result.blocked, false);
  assert.equal(result.eligible, true);
});

test('projectlessCheckRequiredReason mentions Check eligibility', () => {
  assert.match(projectlessCheckRequiredReason({ kind: 'claude-code', label: 'Claude Code' }), /Check eligibility/);
  assert.match(projectlessCheckRequiredReason({ kind: 'opencode', label: 'OpenCode' }), /Check eligibility/);
});
