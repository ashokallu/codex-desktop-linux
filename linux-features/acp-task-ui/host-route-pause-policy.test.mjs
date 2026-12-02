
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseRoutePausePolicy, projectPausedModels, readRoutePausePolicy,
  routePauseDecision, routePausePolicyPath } from './host-route-pause-policy.mjs';

const policy = {
  schemaVersion: 1,
  pausedKinds: ['grok-build', 'mimo', 'muse', 'qwen-code'],
  allowedTuples: {
    opencode: [{ modelId: 'deepseek/deepseek-v4-flash', effortId: 'max' }],
    pi: [{ modelId: 'deepseek/deepseek-flash', effortId: 'max' },
      { modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'xhigh' },
      { modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'max' }],
  },
};

test('the policy path follows the user config home and never the feature payload', () => {
  assert.equal(routePausePolicyPath({ XDG_CONFIG_HOME: '/xdg/config' }, '/home/owner'),
    '/xdg/config/codex-desktop/acp-route-pause.json');
  assert.equal(routePausePolicyPath({}, '/home/owner'),
    '/home/owner/.config/codex-desktop/acp-route-pause.json');
  assert.equal(routePausePolicyPath({ XDG_CONFIG_HOME: 'relative' }, '/home/owner'),
    '/home/owner/.config/codex-desktop/acp-route-pause.json');
});

test('an absent policy file pauses nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-pause-absent-'));
  try {
    const result = readRoutePausePolicy({ env: {}, home });
    assert.equal(result.ok, true);
    assert.equal(result.present, false);
    assert.equal(routePauseDecision(result.policy, { kind: 'muse', modelId: 'muse-spark-1.3', effortId: 'max' }).paused, false);
    assert.equal(routePauseDecision(result.policy, { kind: 'pi', modelId: 'kimi-coding/k3.1-pro', effortId: 'max' }).paused, false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a valid policy pauses whole kinds and every tuple outside a kind allow list', () => {
  const parsed = parseRoutePausePolicy(JSON.stringify(policy));
  assert.equal(parsed.ok, true, parsed.reason);
  const paused = routePauseDecision(parsed.policy, { kind: 'muse', modelId: 'muse-spark-1.3', effortId: 'max' });
  assert.equal(paused.paused, true);
  assert.match(paused.reason, /paused every 'muse' ACP route/);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'grok-build', modelId: 'grok-4.7', effortId: 'xhigh' }).paused, true);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'mimo', modelId: 'xiaomi/mimo-v2.6-pro', effortId: 'high' }).paused, true);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'qwen-code', modelId: 'qwen3.8-max', effortId: 'max' }).paused, true);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'opencode', modelId: 'deepseek/deepseek-v4-flash', effortId: 'max' }).paused, false);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'opencode', modelId: 'alibaba-token-plan/glm-5.3', effortId: 'max' }).paused, true);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'pi', modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'xhigh' }).paused, false);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'pi', modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'high' }).paused, true);
  // A kind the policy never mentions keeps every route it admitted.
  assert.equal(routePauseDecision(parsed.policy, { kind: 'codex-acp', modelId: 'gpt-6.1-sol', effortId: 'max' }).paused, false);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'agy', modelId: 'gemini-4-argon', effortId: 'high' }).paused, false);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'mcode', modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'max' }).paused, false);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'deepseek', modelId: 'deepseek-flash', effortId: 'max' }).paused, false);
});

test('an empty allow list for a kind pauses that whole kind', () => {
  const parsed = parseRoutePausePolicy(JSON.stringify({ schemaVersion: 1, allowedTuples: { pi: [] } }));
  assert.equal(parsed.ok, true, parsed.reason);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'pi', modelId: 'deepseek/deepseek-flash', effortId: 'max' }).paused, true);
  assert.equal(routePauseDecision(parsed.policy, { kind: 'other', modelId: 'm', effortId: 'low' }).paused, false);
});

test('a malformed policy is refused and never read as an empty pause', () => {
  const cases = [
    ['not json', '{'],
    ['not an object', '[]'],
    ['unknown field', JSON.stringify({ schemaVersion: 1, pausedRoutes: ['muse'] })],
    ['wrong schema', JSON.stringify({ schemaVersion: 2, pausedKinds: ['muse'] })],
    ['bad kind', JSON.stringify({ schemaVersion: 1, pausedKinds: ['Muse'] })],
    ['duplicate kind', JSON.stringify({ schemaVersion: 1, pausedKinds: ['muse', 'muse'] })],
    ['malformed tuple', JSON.stringify({ schemaVersion: 1, allowedTuples: { pi: [{ modelId: 'm' }] } })],
    ['extra tuple field', JSON.stringify({ schemaVersion: 1, allowedTuples: { pi: [{ modelId: 'm', effortId: 'max', extra: 1 }] } })],
    ['duplicate tuple', JSON.stringify({ schemaVersion: 1, allowedTuples: { pi: [{ modelId: 'm', effortId: 'max' }, { modelId: 'm', effortId: 'max' }] } })],
    ['ambiguous kind', JSON.stringify({ schemaVersion: 1, pausedKinds: ['pi'], allowedTuples: { pi: [{ modelId: 'm', effortId: 'max' }] } })],
    ['control characters', JSON.stringify({ schemaVersion: 1, allowedTuples: { pi: [{ modelId: 'm\u0000x', effortId: 'max' }] } })],
  ];
  for (const [label, text] of cases) {
    const parsed = parseRoutePausePolicy(text);
    assert.equal(parsed.ok, false, label);
    assert.equal(typeof parsed.reason, 'string', label);
    // The decision function holds every route when the policy is unusable.
    const decision = routePauseDecision(parsed.policy ?? null, { kind: 'codex-acp', modelId: 'gpt-6.1-sol', effortId: 'max' });
    assert.equal(decision.paused, true, label);
    assert.match(decision.reason, /invalid/, label);
  }
});

test('a malformed policy file on disk is reported as a failure', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-pause-broken-'));
  try {
    const file = routePausePolicyPath({}, home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ not json');
    const result = readRoutePausePolicy({ env: {}, home });
    assert.equal(result.ok, false);
    assert.equal(result.present, true);
    assert.match(result.reason, /not valid JSON/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('oversized and symlinked policy files fail closed', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-pause-unsafe-'));
  try {
    const file = routePausePolicyPath({}, home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x'.repeat(64 * 1024 + 1));
    assert.match(readRoutePausePolicy({ env: {}, home }).reason, /too large/);
    fs.unlinkSync(file);
    fs.writeFileSync(path.join(path.dirname(file), 'target.json'), JSON.stringify(policy));
    fs.symlinkSync('target.json', file);
    assert.equal(readRoutePausePolicy({ env: {}, home }).ok, false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('projection preserves an unrestricted model with no effort options', () => {
  const model = { id: 'not-yet-discovered', label: 'Pending', effortOptions: [] };
  const parsed = parseRoutePausePolicy(JSON.stringify(policy));
  assert.deepEqual(projectPausedModels([model], 'codex-acp', parsed.policy).modelOptions, [model]);
  assert.deepEqual(projectPausedModels([model], 'muse', parsed.policy).modelOptions, []);
  assert.deepEqual(projectPausedModels([model], 'pi', parsed.policy).modelOptions, []);
});

test('the projection withholds whole models and single efforts', () => {
  const parsed = parseRoutePausePolicy(JSON.stringify(policy));
  const models = [
    { id: 'deepseek/deepseek-flash', label: 'DeepSeek', effortOptions: [{ id: 'max', label: 'Max' }] },
    { id: 'minimax/MiniMax-M3.1-Flash', label: 'MiniMax', effortOptions: [{ id: 'max', label: 'Max' }, { id: 'xhigh', label: 'XHigh' }, { id: 'high', label: 'High' }] },
    { id: 'kimi-coding/k3.1-pro', label: 'Kimi', effortOptions: [{ id: 'max', label: 'Max' }] },
  ];
  const projected = projectPausedModels(models, 'pi', parsed.policy);
  assert.deepEqual(projected.modelOptions.map(model => model.id),
    ['deepseek/deepseek-flash', 'minimax/MiniMax-M3.1-Flash']);
  assert.deepEqual(projected.modelOptions[1].effortOptions.map(effort => effort.id), ['max', 'xhigh']);
  assert.deepEqual(projected.pausedModels, [
    { modelId: 'minimax/MiniMax-M3.1-Flash', effortIds: ['high'] },
    { modelId: 'kimi-coding/k3.1-pro', effortIds: ['max'] },
  ]);
  const whole = projectPausedModels(models, 'muse', parsed.policy);
  assert.deepEqual(whole.modelOptions, []);
  assert.equal(whole.pausedModels.length, 3);
  const broken = projectPausedModels(models, 'pi', null);
  assert.deepEqual(broken.modelOptions, []);
});
