import test from 'node:test';
import assert from 'node:assert/strict';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';

import { normalizeVibeCatalog as normalizeWithCapabilities } from './host-vibe-catalog.mjs';
import { VIBE_FIXTURE_EFFORTS } from './host-vibe-effort.fixture.mjs';
import {
  VIBE_PRIMARY_MODES, VIBE_SUBAGENT_MODES, observeVibeSessionAccount, parseVibeConfigOptions, planVibeSelection,
  vibeAccountBinding,
  vibeCancelRequest, vibePermissionOptionId, vibePermissionPolicy, vibeRequestedMatrix,
  vibeSessionMode, verifyVibeCancel, verifyVibeConfigUpdate, verifyVibeModelStep,
  verifyVibeThinkingStep,
} from './host-vibe-acp-session.mjs';
const normalizeVibeCatalog = payload => normalizeWithCapabilities(payload, VIBE_FIXTURE_EFFORTS);

test('Vibe account binding keeps private fields out while allowing the observer to record the plan', async () => {
  const identity = { id: 'synthetic-identity', email: 'synthetic-email', organization: { id: 'synthetic-org' } };
  const account = { status: 'ready', plan: { kind: 'chat', name: 'synthetic-plan' }, api_key: { preview: 'synthetic-preview' } };
  const input = { identity, account, credentialSource: 'vibe-home-env', credentialBindingDigest: 'a'.repeat(64) };
  const binding = vibeAccountBinding(input);
  assert.notEqual(vibeAccountBinding({ ...input, account: { ...account, plan: { ...account.plan, name: 'other-plan' } } }), binding);
  assert.notEqual(vibeAccountBinding({ ...input, identity: { ...identity, id: 'other-identity' } }), binding);
  assert.throws(() => vibeAccountBinding({ ...input, account: { status: 'unavailable' } }), /VIBE_ACCOUNT_OBSERVATION_INVALID/u);
  const calls = [];
  const core = { async readSessionExtension(jobId, method) {
    calls.push(method);
    return method === '_identity/read' ? identity : account;
  } };
  const result = await observeVibeSessionAccount({ core, jobId: 'synthetic-job',
    credentialSource: input.credentialSource, credentialBindingDigest: input.credentialBindingDigest });
  assert.deepEqual(result, { accountBindingDigest: binding });
  assert.deepEqual(calls, ['_identity/read', '_account/read']);
  assert.equal(JSON.stringify(result).includes('synthetic-'), false);
  const withPlan = await observeVibeSessionAccount({ core, jobId: 'synthetic-job',
    credentialSource: input.credentialSource, credentialBindingDigest: input.credentialBindingDigest,
    includePlanDetails: true });
  assert.deepEqual(withPlan, { accountBindingDigest: binding, accountPlan: { kind: 'chat', name: 'synthetic-plan' } });
  assert.equal(JSON.stringify(withPlan).includes('synthetic-identity'), false);
  assert.equal(JSON.stringify(withPlan).includes('synthetic-email'), false);
  assert.equal(JSON.stringify(withPlan).includes('synthetic-preview'), false);
  const apiCore = { async readSessionExtension(_jobId, method) {
    return method === '_identity/read' ? identity : { ...account, plan: { kind: 'api', name: 'PAYG' } };
  } };
  const api = await observeVibeSessionAccount({ core: apiCore, jobId: 'synthetic-job',
    credentialSource: input.credentialSource, credentialBindingDigest: input.credentialBindingDigest,
    includePlanDetails: true });
  assert.deepEqual(api.accountPlan, { kind: 'api', name: 'PAYG' });
  assert.notEqual(api.accountBindingDigest, binding);
  await assert.rejects(observeVibeSessionAccount({ core, includePlanDetails: 'yes' }),
    /VIBE_ACCOUNT_OBSERVER_UNAVAILABLE/u);
});

// The `session/new` result as the pinned closure serializes it: camelCase, with
// exactly `mode`, `model` and `thinking` in that order.
function configOptions({ model = 'mistral-large-4', thinking = 'high',
  models = ['mistral-large-4', 'deepseek-v4-1-flash-1017'],
  levels = ['off', 'low', 'medium', 'high'] } = {}) {
  return [
    { id: 'mode', name: 'Session Mode', currentValue: 'accept-edits', category: 'mode', type: 'select',
      options: [{ value: 'ask', name: 'Ask' }, { value: 'accept-edits', name: 'Accept Edits' }] },
    { id: 'model', name: 'Model', currentValue: model, category: 'model', type: 'select',
      options: models.map((value) => ({ value, name: value, description: value })) },
    { id: 'thinking', name: 'Thinking', currentValue: thinking, category: 'thinking', type: 'select',
      options: levels.map((level) => ({ value: level, name: level.charAt(0).toUpperCase() + level.slice(1) })) },
  ];
}

const sessionNew = (options) => ({ sessionId: 'session-1', modes: { currentModeId: 'accept-edits' },
  configOptions: options });

const models = normalizeVibeCatalog({ models: [
  { id: 'mistral-large-4', label: 'Mistral Large 4', aliases: [],
    capabilities: { function_calling: true, vision: true },
    parameters: { reasoning: ['none', 'low', 'medium', 'high'] } },
  { id: 'deepseek-v4-1-flash-1017', label: 'DeepSeek V4.1 Flash 1017 (Mistral Hosted)', aliases: [],
    capabilities: { function_calling: true, vision: true },
    parameters: { reasoning: ['none', 'high', 'xhigh', 'max'] } },
] }).models;

test('the two selectors are read as protocol facts, not assumed', () => {
  const parsed = parseVibeConfigOptions(sessionNew(configOptions()));
  assert.deepEqual(parsed.ids, ['mode', 'model', 'thinking']);
  assert.deepEqual(parsed.model, { id: 'model', current: 'mistral-large-4',
    values: ['mistral-large-4', 'deepseek-v4-1-flash-1017'] });
  assert.equal(parsed.thinking.current, 'high');
  assert.deepEqual(parsed.thinking.values, ['off', 'low', 'medium', 'high']);
  assert.equal(parsed.mode.current, 'accept-edits');
  // A route that renames a selector is a changed protocol, not a degraded one.
  for (const [options, message] of [
    [[{ id: 'mode', type: 'select', options: [] }, configOptions()[2]], /VIBE_MODEL_SELECTOR_MISSING/],
    [[configOptions()[0], configOptions()[1]], /VIBE_THINKING_SELECTOR_MISSING/],
    [[], /VIBE_MODEL_SELECTOR_MISSING/],
  ]) {
    assert.throws(() => parseVibeConfigOptions(sessionNew(options)), message);
  }
  assert.throws(() => parseVibeConfigOptions({}), /VIBE_SESSION_CONFIG_OPTIONS_MISSING/);
  assert.throws(() => parseVibeConfigOptions(null), /VIBE_SESSION_RESPONSE_INVALID/);
  // A boolean option is not a select and cannot stand in for one.
  assert.throws(() => parseVibeConfigOptions(sessionNew([
    configOptions()[0], configOptions()[1], { id: 'thinking', type: 'boolean', currentValue: true }])),
  /VIBE_THINKING_SELECTOR_MISSING/);
});

test('the selection plan sets the model first, then the effort', () => {
  const planned = planVibeSelection({ options: parseVibeConfigOptions(sessionNew(configOptions())),
    slug: 'deepseek-v4-1-flash-1017', effortId: 'xhigh', models });
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.steps.map((step) => [step.method, step.params]),
    [['session/set_config_option', { sessionId: 'session-1', configId: 'model', value: 'deepseek-v4-1-flash-1017' }],
      ['session/set_config_option', { sessionId: 'session-1', configId: 'thinking', value: 'xhigh' }]]);
  assert.deepEqual(planned.expected,
    { model: 'deepseek-v4-1-flash-1017', thinking: 'xhigh', effectiveEffort: 'xhigh' });
});

test('a model change always re-sets the effort, even at the same level', () => {
  // The old model already shows `high`, but the new model's default is unknown
  // until the model step answers, so the effort must be set again.
  const planned = planVibeSelection({
    options: parseVibeConfigOptions(sessionNew(configOptions({ model: 'mistral-large-4', thinking: 'high' }))),
    slug: 'deepseek-v4-1-flash-1017', effortId: 'high', models });
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.steps.map((step) => step.params.configId), ['model', 'thinking']);
});

test('an already-selected pair produces no redundant calls', () => {
  const planned = planVibeSelection({
    options: parseVibeConfigOptions(sessionNew(configOptions({ model: 'mistral-large-4', thinking: 'high' }))),
    slug: 'mistral-large-4', effortId: 'high', models });
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.steps, []);
});

test('only the effort that moved is set when the model is already active', () => {
  const planned = planVibeSelection({
    options: parseVibeConfigOptions(sessionNew(configOptions({ model: 'mistral-large-4', thinking: 'high' }))),
    slug: 'mistral-large-4', effortId: 'xhigh', models });
  // `xhigh` is not advertised for this model, so it cannot be selected.
  assert.equal(planned.ok, false);
  assert.equal(planned.decision.reason, 'VIBE_EFFORT_NOT_ADVERTISED');
  assert.deepEqual(planned.steps, []);
});

test('an unsupported pair never becomes a plan', () => {
  const options = parseVibeConfigOptions(sessionNew(configOptions()));
  const planned = planVibeSelection({ options, slug: 'zai-glm-5-3', effortId: 'high', models });
  assert.equal(planned.ok, false);
  assert.equal(planned.decision.reason, 'VIBE_MODEL_NOT_ADVERTISED');
  assert.deepEqual(planned.steps, []);
  assert.equal(planVibeSelection({ options, slug: 'mistral-large-4', effortId: 'max', models }).ok, false);
});

test('an alias the selector does not list is refused before any call', () => {
  // The catalog resolves the slug to an alias, but this session's selector does
  // not offer it. Sending it would be an InvalidRequestError, not a selection.
  const options = parseVibeConfigOptions(sessionNew(configOptions({ models: ['other-model'] })));
  const planned = planVibeSelection({ options, slug: 'mistral-large-4', effortId: 'high', models });
  assert.equal(planned.ok, false);
  assert.equal(planned.decision.reason, 'VIBE_MODEL_ALIAS_NOT_SELECTABLE');
  assert.deepEqual(planned.decision.selectableAliases, ['other-model']);
  assert.deepEqual(planned.steps, []);
});

test('the model step is judged against the thinking levels it re-advertises', () => {
  const planned = planVibeSelection({ options: parseVibeConfigOptions(sessionNew(configOptions())),
    slug: 'deepseek-v4-1-flash-1017', effortId: 'max', models });
  assert.equal(planned.ok, true);
  // The model step answers with the new model's levels: `max` is there.
  const accepted = verifyVibeModelStep({ planned, response: { configOptions:
    configOptions({ model: 'deepseek-v4-1-flash-1017', thinking: 'high', levels: ['off', 'high', 'xhigh', 'max'] }) } });
  assert.equal(accepted.ok, true);
  // The same plan against a route that does not carry `max` is reported, not
  // clamped down to `xhigh`.
  const refused = verifyVibeModelStep({ planned, response: { configOptions:
    configOptions({ model: 'deepseek-v4-1-flash-1017', thinking: 'high', levels: ['off', 'high', 'xhigh'] }) } });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'VIBE_EFFORT_NOT_ADVERTISED_FOR_MODEL');
  assert.deepEqual(refused.offered, ['off', 'high', 'xhigh']);
  // A model echo for another alias is a mismatch, not a success.
  const wrongModel = verifyVibeModelStep({ planned, response: { configOptions:
    configOptions({ model: 'mistral-large-4', levels: ['off', 'high', 'xhigh', 'max'] }) } });
  assert.equal(wrongModel.ok, false);
  assert.equal(wrongModel.reason, 'VIBE_MODEL_ECHO_MISMATCH');
});

test('the effort step must echo both selectors', () => {
  const planned = planVibeSelection({ options: parseVibeConfigOptions(sessionNew(configOptions())),
    slug: 'deepseek-v4-1-flash-1017', effortId: 'xhigh', models });
  const echoed = verifyVibeThinkingStep({ planned, response: { configOptions:
    configOptions({ model: 'deepseek-v4-1-flash-1017', thinking: 'xhigh', levels: ['off', 'high', 'xhigh', 'max'] }) } });
  assert.deepEqual(echoed, { ok: true, echoed: { model: 'deepseek-v4-1-flash-1017', thinking: 'xhigh' } });
  // Accepting the call but reporting another level is not an applied choice.
  const drifted = verifyVibeThinkingStep({ planned, response: { configOptions:
    configOptions({ model: 'deepseek-v4-1-flash-1017', thinking: 'high', levels: ['off', 'high', 'xhigh', 'max'] }) } });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.reason, 'VIBE_SELECTION_ECHO_MISMATCH');
  assert.deepEqual(drifted.mismatches,
    [{ selector: 'thinking', expected: 'xhigh', actual: 'high' }]);
  // Both selectors drifting is reported as both.
  const both = verifyVibeThinkingStep({ planned, response: { configOptions: configOptions() } });
  assert.deepEqual(both.mismatches.map((row) => row.selector), ['model', 'thinking']);
});

test('a config_option_update carries the same echo', () => {
  const planned = planVibeSelection({ options: parseVibeConfigOptions(sessionNew(configOptions())),
    slug: 'deepseek-v4-1-flash-1017', effortId: 'max', models });
  const update = { sessionUpdate: 'config_option_update', configOptions:
    configOptions({ model: 'deepseek-v4-1-flash-1017', thinking: 'max', levels: ['off', 'high', 'xhigh', 'max'] }) };
  assert.equal(verifyVibeConfigUpdate({ planned, update }).ok, true);
  assert.equal(verifyVibeConfigUpdate({ planned, update: { sessionUpdate: 'agent_message_chunk' } }).ok, false);
  assert.equal(verifyVibeConfigUpdate({ planned, update: { sessionUpdate: 'config_option_update',
    configOptions: configOptions() } }).reason, 'VIBE_SELECTION_ECHO_MISMATCH');
});

test('cancellation is a notification answered by a cancelled stop reason', () => {
  assert.deepEqual(vibeCancelRequest('session-1'),
    { method: 'session/cancel', params: { sessionId: 'session-1' } });
  assert.throws(() => vibeCancelRequest(''), /VIBE_SESSION_ID_INVALID/);
  assert.deepEqual(verifyVibeCancel({ response: { stopReason: 'cancelled' } }), { ok: true, stopReason: 'cancelled' });
  // A turn that finished before the cancel landed is not a cancellation.
  const raced = verifyVibeCancel({ response: { stopReason: 'end_turn' } });
  assert.equal(raced.ok, false);
  assert.equal(raced.reason, 'VIBE_CANCEL_NOT_ACKNOWLEDGED');
  // An unknown reason is a protocol change, not a silent success.
  assert.equal(verifyVibeCancel({ response: { stopReason: 'interrupted' } }).reason, 'VIBE_STOP_REASON_UNKNOWN');
  assert.equal(verifyVibeCancel({ response: null }).reason, 'VIBE_PROMPT_RESPONSE_INVALID');
});

test('read-only is an OS boundary, because Vibe offers no read-only session mode', () => {
  // `explore` is a subagent; `build_mode_state` advertises primary agents only.
  assert.deepEqual([...VIBE_SUBAGENT_MODES], ['explore']);
  assert.equal(VIBE_PRIMARY_MODES.includes('explore'), false);
  assert.equal(vibeSessionMode({ targetMode: 'read-only' }), 'ask');
  assert.equal(vibeSessionMode({ targetMode: 'isolated-worktree' }), 'ask');
  assert.equal(vibeSessionMode({ targetMode: 'current-branch' }), 'ask');
  assert.throws(() => vibeSessionMode({ targetMode: 'plan' }), /VIBE_TARGET_MODE_INVALID/);
  assert.throws(() => vibeSessionMode({}), /VIBE_TARGET_MODE_INVALID/);
});

test('per-call permission mode does not select Vibe auto-approval of file edits', () => {
  assert.equal(vibeSessionMode({ targetMode: 'isolated-worktree' }), 'ask');
  assert.equal(vibeSessionMode({ targetMode: 'current-branch' }), 'ask');
});

test('tool permissions refuse everything when read-only and never grant standing access', () => {
  const offered = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'always', name: 'Always', kind: 'allow_always' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' }];
  const readOnly = vibePermissionPolicy({ targetMode: 'read-only' });
  assert.deepEqual(readOnly.allow, []);
  assert.equal(readOnly.readOnly, true);
  assert.equal(vibePermissionOptionId({ policy: readOnly, options: offered }), 'no');
  // Nothing usable offered means a refusal, never an implicit allow.
  assert.equal(vibePermissionOptionId({ policy: readOnly, options: [] }), null);

  const writable = vibePermissionPolicy({ targetMode: 'isolated-worktree' });
  assert.deepEqual(writable.allow, ['allow_once']);
  assert.equal(writable.standingGrant, false);
  assert.equal(vibePermissionOptionId({ policy: writable, options: offered }), 'allow');
  // `allow_always` alone is not a writable grant: the next call is decided again.
  assert.equal(vibePermissionOptionId({ policy: writable,
    options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' }] }), 'no');
  assert.throws(() => vibePermissionPolicy({ targetMode: 'write' }), /VIBE_TARGET_MODE_INVALID/);
  assert.throws(() => vibePermissionOptionId({ policy: writable, options: null }), /VIBE_PERMISSION_REQUEST_INVALID/);
});

test('the matrix contains the actual advertised model and effort combinations', () => {
  const rows = vibeRequestedMatrix(models);
  assert.equal(rows.length, 8);
  const supported = rows.filter((row) => row.supported).map((row) => `${row.model}:${row.effort}`);
  assert.deepEqual(supported, ['mistral-large-4:off', 'mistral-large-4:low',
    'mistral-large-4:medium', 'mistral-large-4:high', 'deepseek-v4-1-flash-1017:off', 'deepseek-v4-1-flash-1017:high',
    'deepseek-v4-1-flash-1017:xhigh', 'deepseek-v4-1-flash-1017:max']);
  assert.equal(rows.filter((row) => !row.supported).length, 0);
  // A supported row carries the alias and the wire effort that will be sent.
  assert.deepEqual(rows.find((row) => row.model === 'deepseek-v4-1-flash-1017' && row.effort === 'max'),
    { model: 'deepseek-v4-1-flash-1017', effort: 'max', supported: true,
      alias: 'deepseek-v4-1-flash-1017', effectiveEffort: 'max' });
});

test('permission replies reject ambiguous option IDs and fabricated policies', () => {
  const writable = vibePermissionPolicy({ targetMode: 'isolated-worktree' });
  const duplicated = [{ optionId: 'same', kind: 'allow_once' }, { optionId: 'same', kind: 'allow_always' }];
  assert.equal(vibePermissionOptionId({ policy: writable, options: duplicated }), null);
  assert.equal(vibePermissionOptionId({ policy: writable, options: [{ optionId: '', kind: 'allow_once' }] }), null);
  assert.throws(() => vibePermissionOptionId({ policy: { allow: ['allow_always'], reject: [], standingGrant: false },
    options: [{ optionId: 'always', kind: 'allow_always' }] }), /VIBE_PERMISSION_REQUEST_INVALID/u);
});

test('a session cannot confirm an unadvertised effort or ambiguous selector', () => {
  const inconsistent = configOptions({ model: 'mistral-large-4', thinking: 'high', levels: ['off', 'low'] });
  const plan = planVibeSelection({ options: parseVibeConfigOptions(sessionNew(inconsistent)),
    slug: 'mistral-large-4', effortId: 'high', models });
  assert.equal(plan.ok, false);
  assert.equal(plan.decision.reason, 'VIBE_EFFORT_NOT_ADVERTISED_FOR_MODEL');
  const repeated = configOptions(); repeated.push({ ...repeated[1] });
  assert.throws(() => parseVibeConfigOptions(sessionNew(repeated)), /VIBE_SESSION_CONFIG_OPTIONS_INVALID/u);
  const duplicateValues = configOptions(); duplicateValues[1].options.push({ ...duplicateValues[1].options[0] });
  assert.throws(() => parseVibeConfigOptions(sessionNew(duplicateValues)), /VIBE_SESSION_CONFIG_OPTIONS_INVALID/u);
  const validPlan = planVibeSelection({ options: parseVibeConfigOptions(sessionNew(configOptions())),
    slug: 'mistral-large-4', effortId: 'high', models });
  const invalidEcho = verifyVibeThinkingStep({ planned: validPlan, response: { configOptions: inconsistent } });
  assert.equal(invalidEcho.ok, false);
  assert.equal(invalidEcho.reason, 'VIBE_SELECTION_NOT_OFFERED');
});

test('session selectors require a mode and reject conflicting aliases or unadvertised model echoes', () => {
  assert.throws(() => parseVibeConfigOptions(sessionNew(configOptions().filter(option => option.id !== 'mode'))),
    /VIBE_MODE_SELECTOR_MISSING/u);
  const conflict = sessionNew(configOptions());
  conflict.config_options = configOptions({ model: 'other-model' });
  assert.throws(() => parseVibeConfigOptions(conflict), /VIBE_SESSION_CONFIG_OPTIONS_INVALID/u);
  const conflictingCurrent = configOptions();
  conflictingCurrent[1].current_value = 'other-model';
  assert.throws(() => parseVibeConfigOptions(sessionNew(conflictingCurrent)), /VIBE_SESSION_CONFIG_OPTIONS_INVALID/u);
  const planned = planVibeSelection({ options: parseVibeConfigOptions(sessionNew(configOptions())),
    slug: 'deepseek-v4-1-flash-1017', effortId: 'xhigh', models });
  const response = { configOptions: configOptions({ model: 'deepseek-v4-1-flash-1017',
    models: ['mistral-large-4'], levels: ['off', 'high', 'xhigh', 'max'] }) };
  assert.equal(verifyVibeModelStep({ planned, response }).reason, 'VIBE_MODEL_NOT_OFFERED_IN_ECHO');
});

// Exercise the actual core's normalized configSelections and RPC ordering,
// without starting Vibe, opening a network connection or asserting admission.
async function coreFixture({ resetModeOnModel = false, omitEffortAfterModel = false,
  modelNames = ['mistral-large-4', 'deepseek-v4-1-flash-1017'], revealModelsAfterModeCalls = 0 } = {}) {
  const pair = createInMemoryTransportPair();
  const calls = [];
  let mode = 'accept-edits', model = 'mistral-large-4', thinking = 'high';
  let modeCalls = 0;
  const currentOptions = () => {
    const visibleModels = modeCalls >= revealModelsAfterModeCalls ? modelNames : [modelNames[0]];
    const options = configOptions({ model, thinking, models: visibleModels, levels: model === 'mistral-large-4'
      ? ['off', 'low', 'high'] : omitEffortAfterModel ? ['off', 'high'] : ['off', 'high', 'xhigh', 'max'] });
    options[0].currentValue = mode;
    return options;
  };
  pair.agent.onMessage(frame => {
    calls.push(frame);
    const reply = result => pair.agent.send({ jsonrpc: '2.0', id: frame.id, result });
    if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
    else if (frame.method === 'session/new') reply({ sessionId: 'vibe-test-session', configOptions: currentOptions() });
    else if (frame.method === 'session/set_config_option') {
      if (frame.params.configId === 'mode') { mode = frame.params.value; modeCalls += 1; }
      if (frame.params.configId === 'model') { model = frame.params.value; thinking = 'high'; if (resetModeOnModel) mode = 'accept-edits'; }
      if (frame.params.configId === 'thinking') thinking = frame.params.value;
      reply({ configOptions: currentOptions() });
    } else if (frame.method === 'session/prompt') {
      pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'vibe-test-session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'synthetic reply' } } } });
      reply({ stopReason: 'end_turn' });
    } else if (frame.method === 'session/close') reply({});
  });
  const core = new AcpControlCore({ transport: pair.client, connectionId: 'vibe-test', coreInstanceId: 'vibe-test',
    clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: timer => clearTimeout(timer) } });
  await core.initialize();
  const job = await core.createSession({ cwd: '/workspace' });
  return { core, job, calls, emitModeChange(value) {
    mode = value;
    pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: job.sessionId,
      update: { sessionUpdate: 'config_option_update', configOptions: currentOptions() } } });
  } };
}

test('real ACP core applies Vibe mode, model and newly advertised effort in order', async () => {
  const f = await coreFixture();
  try {
    const { configureVibeSession, assertVibeSessionSelection } = await import('./host-vibe-acp-session.mjs');
    assert.equal(typeof configureVibeSession, 'function');
    const configured = await configureVibeSession({ core: f.core, jobId: f.job.jobId, targetMode: 'read-only',
      slug: 'deepseek-v4-1-flash-1017', effortId: 'xhigh', models });
    assert.deepEqual(f.calls.filter(x => x.method === 'session/set_config_option').map(x => [x.params.configId, x.params.value]),
      [['mode', 'ask'], ['model', 'deepseek-v4-1-flash-1017'], ['thinking', 'xhigh']]);
    assert.equal(assertVibeSessionSelection({ core: f.core, jobId: f.job.jobId, expected: configured.expected }).sessionId,
      f.job.sessionId);
    f.emitModeChange('accept-edits');
    await Promise.resolve(); await Promise.resolve();
    assert.throws(() => assertVibeSessionSelection({ core: f.core, jobId: f.job.jobId, expected: configured.expected }),
      /VIBE_MODE_ECHO_MISMATCH/u);
    assert.equal(f.calls.some(x => x.method === 'session/prompt'), false);
  } finally { await f.core.release(f.job.jobId); f.core.shutdown(); }
});

test('real ACP core refreshes a Vibe catalog that arrives after session creation', async () => {
  const f = await coreFixture({ revealModelsAfterModeCalls: 2 });
  try {
    const { configureVibeSession } = await import('./host-vibe-acp-session.mjs');
    const configured = await configureVibeSession({ core: f.core, jobId: f.job.jobId, targetMode: 'read-only',
      slug: 'deepseek-v4-1-flash-1017', effortId: 'xhigh', models });
    assert.equal(configured.effectiveEffort, 'xhigh');
    assert.deepEqual(f.calls.filter(x => x.method === 'session/set_config_option').map(x => [x.params.configId, x.params.value]),
      [['mode', 'ask'], ['mode', 'ask'], ['model', 'deepseek-v4-1-flash-1017'], ['thinking', 'xhigh']]);
    assert.equal(f.calls.some(x => x.method === 'session/prompt'), false);
  } finally { await f.core.release(f.job.jobId); f.core.shutdown(); }
});

test('a missing Vibe model is held after one shared catalog-refresh budget', { timeout: 15_000 }, async () => {
  const f = await coreFixture({ modelNames: ['mistral-large-4'] });
  try {
    const { configureVibeSession } = await import('./host-vibe-acp-session.mjs');
    const request = { core: f.core, jobId: f.job.jobId, targetMode: 'read-only',
      slug: 'deepseek-v4-1-flash-1017', effortId: 'xhigh', models };
    await assert.rejects(configureVibeSession(request), /VIBE_MODEL_ALIAS_NOT_SELECTABLE/u);
    const count = f.calls.filter(frame => frame.method === 'session/set_config_option').length;
    assert.ok(count > 1, 'the first attempt refreshed the selector');
    await assert.rejects(configureVibeSession(request), /VIBE_MODEL_ALIAS_NOT_SELECTABLE/u);
    assert.equal(f.calls.filter(frame => frame.method === 'session/set_config_option').length, count,
      'another choice in the same session must not repeat the wait');
    assert.equal(f.calls.some(frame => frame.method === 'session/prompt'), false);
  } finally { await f.core.release(f.job.jobId); f.core.shutdown(); }
});

test('real ACP core holds Vibe when a model change resets mode or does not offer the effort', async () => {
  const { configureVibeSession } = await import('./host-vibe-acp-session.mjs');
  assert.equal(typeof configureVibeSession, 'function');
  for (const [fixtureOptions, reason] of [
    [{ resetModeOnModel: true }, /VIBE_MODE_ECHO_MISMATCH/u],
    [{ omitEffortAfterModel: true }, /VIBE_EFFORT_NOT_ADVERTISED_FOR_MODEL/u],
  ]) {
    const f = await coreFixture(fixtureOptions);
    try {
      await assert.rejects(configureVibeSession({ core: f.core, jobId: f.job.jobId, targetMode: 'read-only',
        slug: 'deepseek-v4-1-flash-1017', effortId: 'xhigh', models }), reason);
      assert.equal(f.calls.some(x => x.method === 'session/set_config_option' && x.params.configId === 'thinking'), false);
      assert.equal(f.calls.some(x => x.method === 'session/prompt'), false);
    } finally { await f.core.release(f.job.jobId); f.core.shutdown(); }
  }
});

test('real ACP core sends no configuration or prompt for an ambiguous catalog identity', async () => {
  const { configureVibeSession } = await import('./host-vibe-acp-session.mjs');
  const ambiguous = normalizeVibeCatalog({ models: [
    { id: 'mistral-large-4', label: 'Exact', capabilities: { function_calling: true },
      parameters: { reasoning: ['high'] } },
    { id: 'other-model', label: 'Other', aliases: ['mistral-large-4'],
      capabilities: { function_calling: true }, parameters: { reasoning: ['high'] } },
  ] }).models;
  const f = await coreFixture();
  try {
    await assert.rejects(configureVibeSession({ core: f.core, jobId: f.job.jobId, targetMode: 'read-only',
      slug: 'mistral-large-4', effortId: 'high', models: ambiguous }), /VIBE_MODEL_IDENTITY_AMBIGUOUS/u);
    assert.equal(f.calls.some((frame) => frame.method === 'session/set_config_option' ||
      frame.method === 'session/prompt'), false);
  } finally { await f.core.release(f.job.jobId); f.core.shutdown(); }
});

test('each requested Vibe model family can configure and prompt through a synthetic ACP peer', async () => {
  const { configureVibeSession, assertVibeSessionSelection } = await import('./host-vibe-acp-session.mjs');
  const modelNames = ['mistral-large-4', 'zai-glm-5-3', 'zai-glm-5-3-flash', 'deepseek-v4-1-flash-1017'];
  const catalog = normalizeVibeCatalog({ models: modelNames.map(id => ({ id, label: id,
    capabilities: { function_calling: true }, parameters: { reasoning: ['high', 'xhigh', 'max'] } })) }).models;
  for (const [slug, effortId] of [[modelNames[0], 'high'], [modelNames[1], 'max'],
    [modelNames[2], 'high'], [modelNames[3], 'xhigh']]) {
    const f = await coreFixture({ modelNames });
    try {
      const configured = await configureVibeSession({ core: f.core, jobId: f.job.jobId,
        targetMode: 'isolated-worktree', slug, effortId, models: catalog });
      assertVibeSessionSelection({ core: f.core, jobId: f.job.jobId, expected: configured.expected });
      const terminal = await f.core.prompt(f.job.jobId, 'synthetic prompt');
      assert.equal(terminal.outcome, 'SUCCEEDED');
      assert.equal(terminal.completeness, 'COMPLETE');
      assert.equal(f.calls.filter(x => x.method === 'session/prompt').length, 1);
    } finally { await f.core.release(f.job.jobId); f.core.shutdown(); }
  }
  const f = await coreFixture({ modelNames });
  try {
    await assert.rejects(configureVibeSession({ core: f.core, jobId: f.job.jobId, targetMode: 'read-only',
      slug: 'mistral-large-4', effortId: 'max', models: catalog }), /VIBE_EFFORT_NOT_ADVERTISED_FOR_MODEL/u);
    assert.equal(f.calls.some(x => x.method === 'session/set_config_option' || x.method === 'session/prompt'), false);
  } finally { await f.core.release(f.job.jobId); f.core.shutdown(); }
});
