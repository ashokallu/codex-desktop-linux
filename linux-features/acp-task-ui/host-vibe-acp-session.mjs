// Vibe ACP session facts: the two selectors, their echo, cancellation and the
// permission boundary.
//
// These protocol observations came from the installed 3.0.4 candidate, which
// is not yet a reviewed or pinned Desktop closure:
//
//   * `session/new` and `session/load` return `config_options` holding exactly
//     `mode`, `model` and `thinking` (`vibe/acp/agent.py::_config_options`).
//   * `session/set_config_option` returns the *whole* option list again. Setting
//     `model` therefore re-advertises `thinking` for the newly active model, and
//     that second list - not the first - is what the effort must be judged
//     against.
//   * `model` accepts only an alias of a currently advertised model; anything
//     else is an `InvalidRequestError`, not a clamp.
//   * `thinking` accepts any non-blank string and lets the provider judge it, so
//     a level the model does not list is a request the route may refuse. This
//     module never sends one: `resolveVibeSelection` decided it first.
//   * `session/cancel` is a notification and the prompt request settles with
//     `stopReason: "cancelled"` (`vibe/acp/agent.py::cancel`).
//
// Vibe exposes no read-only *session mode*: `explore` is a subagent, and
// `build_mode_state` only advertises primary agents. Read-only is therefore an
// OS-level mount plus denying every permission request, never a mode string.

import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';

import {
  VIBE_MODEL_OPTION_ID, VIBE_THINKING_OPTION_ID,
  resolveVibeSelection,
} from './host-vibe-catalog.mjs';
import { VIBE_CREDENTIAL_SOURCES } from './host-vibe-credential.mjs';

// `acp.schema.StopReason`.
export const VIBE_STOP_REASONS = Object.freeze(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);
// `acp.schema.PermissionOptionKind`.
export const VIBE_PERMISSION_KINDS = Object.freeze(['allow_once', 'allow_always', 'reject_once', 'reject_always']);

// `build_mode_state` advertises primary agents only. `explore` is a subagent and
// can never be selected as the session mode.
export const VIBE_PRIMARY_MODES = Object.freeze(['ask', 'accept-edits', 'smart-approve', 'auto-approve']);
export const VIBE_SUBAGENT_MODES = Object.freeze(['explore']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const boundedText = (value, maximum = 256) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= maximum && !/[\u0000-\u001f\u007f]/u.test(value);
const issuedPermissionPolicies = new WeakSet();
const catalogRefreshDeadlines = new WeakMap();
const CATALOG_REFRESH_WINDOW_MS = 5_500;
const CATALOG_REFRESH_INTERVAL_MS = 500;

// Account responses may contain personal details or key previews. Use only
// stable identity fields and the plan kind to derive a binding; never return
// the responses or put their contents in an error or job evidence.
export function vibeAccountBinding({ identity, account, credentialSource, credentialBindingDigest } = {}) {
  const id = value => boundedText(value, 512) ? value : null;
  const identityId = id(identity?.id);
  const workspaceId = identity?.workspace == null ? null : id(identity.workspace.id);
  const organizationId = identity?.organization == null ? null : id(identity.organization.id);
  const planKind = account?.plan?.kind;
  const planName = id(account?.plan?.name);
  if (!identityId || (identity?.workspace != null && !workspaceId) ||
      (identity?.organization != null && !organizationId) || account?.status !== 'ready' ||
      !['api', 'chat', 'mistral_code'].includes(planKind) || !planName ||
      !VIBE_CREDENTIAL_SOURCES.includes(credentialSource) ||
      !/^[a-f0-9]{64}$/u.test(credentialBindingDigest ?? '')) throw Error('VIBE_ACCOUNT_OBSERVATION_INVALID');
  return createHash('sha256').update(JSON.stringify(['vibe-account-binding-v1', credentialSource,
    credentialBindingDigest, identityId, workspaceId, organizationId, planKind, planName])).digest('hex');
}

export async function observeVibeSessionAccount({ core, jobId, credentialSource, credentialBindingDigest,
  includePlanDetails = false } = {}) {
  if (!core || typeof core.readSessionExtension !== 'function' || typeof includePlanDetails !== 'boolean') {
    throw Error('VIBE_ACCOUNT_OBSERVER_UNAVAILABLE');
  }
  try {
    const identity = await core.readSessionExtension(jobId, '_identity/read');
    const account = await core.readSessionExtension(jobId, '_account/read');
    const accountBindingDigest = vibeAccountBinding({ identity, account, credentialSource, credentialBindingDigest });
    // The private candidate observer needs the plan to distinguish an API path
    // from a possible subscription path. Runtime callers receive only the
    // binding; neither path returns identity fields or the key preview.
    return includePlanDetails
      ? { accountBindingDigest, accountPlan: { kind: account.plan.kind, name: account.plan.name } }
      : { accountBindingDigest };
  } catch { throw Error('VIBE_ACCOUNT_OBSERVER_UNAVAILABLE'); }
}

// Discovery checks multiple choices in one session. Give that session a
// single wait budget when its first catalog-backed model is not selectable.
function catalogRefreshDeadline(core, jobId) {
  let jobs = catalogRefreshDeadlines.get(core);
  if (!jobs) { jobs = new Map(); catalogRefreshDeadlines.set(core, jobs); }
  if (!jobs.has(jobId)) jobs.set(jobId, performance.now() + CATALOG_REFRESH_WINDOW_MS);
  return jobs.get(jobId);
}

// ACP serializes with camelCase aliases (`configOptions`, `currentValue`,
// `optionId`). The snake_case spellings are tolerated so a fixture written from
// the Python constructor kwargs still parses, but the wire shape is the contract.
const field = (value, camel, snake) => (value[camel] !== undefined ? value[camel] : value[snake]);
const conflictingFields = (value, camel, snake) => value[camel] !== undefined && value[snake] !== undefined &&
  value[camel] !== value[snake];

function selectOption(options, id) {
  if (!Array.isArray(options)) return null;
  const found = options.find((option) => isObject(option) && option.id === id);
  if (!found) return null;
  if (found.type !== 'select' || !Array.isArray(found.options)) return null;
  if (conflictingFields(found, 'currentValue', 'current_value')) throw Error('VIBE_SESSION_CONFIG_OPTIONS_INVALID');
  const values = found.options
    .filter((entry) => isObject(entry) && typeof entry.value === 'string')
    .map((entry) => entry.value);
  const current = field(found, 'currentValue', 'current_value');
  return { id: found.id, current: typeof current === 'string' ? current : null, values };
}

// Read the `mode`, `model` and `thinking` selectors out of a session response.
// A missing or reshaped selector is a changed protocol, reported as such.
export function parseVibeConfigOptions(result) {
  if (!isObject(result)) throw Error('VIBE_SESSION_RESPONSE_INVALID');
  if (conflictingFields(result, 'configOptions', 'config_options') || conflictingFields(result, 'sessionId', 'session_id')) {
    throw Error('VIBE_SESSION_CONFIG_OPTIONS_INVALID');
  }
  const options = field(result, 'configOptions', 'config_options');
  if (!Array.isArray(options)) throw Error('VIBE_SESSION_CONFIG_OPTIONS_MISSING');
  if (options.length > 64 || options.some(option => !isObject(option) || !boundedText(option.id, 128)) ||
      new Set(options.map(option => option.id)).size !== options.length) {
    throw Error('VIBE_SESSION_CONFIG_OPTIONS_INVALID');
  }
  for (const option of options.filter(entry => ['mode', VIBE_MODEL_OPTION_ID, VIBE_THINKING_OPTION_ID].includes(entry.id))) {
    if (option.type !== 'select' || !Array.isArray(option.options)) continue;
    const values = option.options.map(entry => isObject(entry) ? entry.value : null);
    if (values.length > 128 || values.some(value => !boundedText(value)) || new Set(values).size !== values.length) {
      throw Error('VIBE_SESSION_CONFIG_OPTIONS_INVALID');
    }
  }
  const model = selectOption(options, VIBE_MODEL_OPTION_ID);
  const thinking = selectOption(options, VIBE_THINKING_OPTION_ID);
  const mode = selectOption(options, 'mode');
  if (!model) throw Error('VIBE_MODEL_SELECTOR_MISSING');
  if (!thinking) throw Error('VIBE_THINKING_SELECTOR_MISSING');
  if (!mode) throw Error('VIBE_MODE_SELECTOR_MISSING');
  // The session id is protocol state the config-option calls must echo, so it
  // is carried with the selectors rather than looked up again at call time.
  const sessionId = field(result, 'sessionId', 'session_id');
  return { sessionId: typeof sessionId === 'string' ? sessionId : null,
    model, thinking, mode, ids: options.filter((entry) => isObject(entry)).map((entry) => entry.id) };
}

// Plan the ordered selection for one requested (model, effort) pair.
//
// The plan is a list of `session/set_config_option` steps plus the echo each
// step must produce. `thinking` is judged against the option list returned by
// the *model* step, because that is the list the newly active model advertises.
export function planVibeSelection({ options, slug, effortId, models } = {}) {
  if (!isObject(options) || !isObject(options.model) || !isObject(options.thinking)) {
    throw Error('VIBE_SESSION_CONFIG_OPTIONS_MISSING');
  }
  const decision = resolveVibeSelection({ slug, effortId, models });
  if (!decision.ok) return { ok: false, decision, steps: [], expected: null };
  // The alias the route advertises is the only value the model selector accepts.
  if (!options.model.values.includes(decision.alias)) {
    return { ok: false, steps: [], expected: null,
      decision: { ...decision, ok: false, reason: 'VIBE_MODEL_ALIAS_NOT_SELECTABLE',
        selectableAliases: [...options.model.values] } };
  }
  const steps = [];
  // The ACP schema requires the session on every config option change. A step
  // without it is rejected by the adapter's own validation.
  const sessionId = options.sessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { ok: false, steps: [], expected: null,
      decision: { ...decision, ok: false, reason: 'VIBE_SESSION_ID_MISSING' } };
  }
  const modelChanges = options.model.current !== decision.alias;
  if (!modelChanges && !options.thinking.values.includes(decision.effortId)) {
    return { ok: false, steps: [], expected: null,
      decision: { ...decision, ok: false, reason: 'VIBE_EFFORT_NOT_ADVERTISED_FOR_MODEL',
        offered: [...options.thinking.values] } };
  }
  if (modelChanges) {
    steps.push({ method: 'session/set_config_option',
      params: { sessionId, configId: VIBE_MODEL_OPTION_ID, value: decision.alias } });
  }
  // A model change resets the thinking selector to the new model's own default,
  // which is not known until the model step answers. The effort is therefore set
  // whenever the model moves, even if the old model already showed that level.
  if (modelChanges || options.thinking.current !== decision.effortId) {
    steps.push({ method: 'session/set_config_option',
      params: { sessionId, configId: VIBE_THINKING_OPTION_ID, value: decision.effortId } });
  }
  return { ok: true, decision, steps,
    expected: { model: decision.alias, thinking: decision.effortId, effectiveEffort: decision.effectiveEffort } };
}

// After the model step, the response carries the new model's thinking options.
// The requested effort must be in that list; a missing level is reported, not
// replaced by a neighbour.
export function verifyVibeModelStep({ planned, response } = {}) {
  if (!planned?.ok) throw Error('VIBE_SELECTION_NOT_PLANNED');
  const options = parseVibeConfigOptions(response);
  if (options.model.current !== planned.expected.model) {
    return { ok: false, reason: 'VIBE_MODEL_ECHO_MISMATCH', expected: planned.expected.model, actual: options.model.current };
  }
  if (!options.model.values.includes(planned.expected.model)) {
    return { ok: false, reason: 'VIBE_MODEL_NOT_OFFERED_IN_ECHO' };
  }
  const offered = options.thinking.values;
  if (!offered.includes(planned.expected.thinking)) {
    return { ok: false, reason: 'VIBE_EFFORT_NOT_ADVERTISED_FOR_MODEL', expected: planned.expected.thinking,
      offered: [...offered], advertisedLevels: [...planned.decision.advertisedLevels] };
  }
  return { ok: true, options };
}

// After the thinking step, both selectors must echo the planned pair. A route
// that accepts the call but reports another value has not applied the choice.
export function verifyVibeThinkingStep({ planned, response } = {}) {
  if (!planned?.ok) throw Error('VIBE_SELECTION_NOT_PLANNED');
  const options = parseVibeConfigOptions(response);
  const mismatches = [];
  if (options.model.current !== planned.expected.model) {
    mismatches.push({ selector: VIBE_MODEL_OPTION_ID, expected: planned.expected.model, actual: options.model.current });
  }
  if (options.thinking.current !== planned.expected.thinking) {
    mismatches.push({ selector: VIBE_THINKING_OPTION_ID, expected: planned.expected.thinking, actual: options.thinking.current });
  }
  if (mismatches.length) return { ok: false, reason: 'VIBE_SELECTION_ECHO_MISMATCH', mismatches };
  if (!options.model.values.includes(planned.expected.model) || !options.thinking.values.includes(planned.expected.thinking)) {
    return { ok: false, reason: 'VIBE_SELECTION_NOT_OFFERED' };
  }
  return { ok: true, echoed: { model: options.model.current, thinking: options.thinking.current } };
}

// A `config_option_update` session notification carries the same list; it is the
// only other place the echo can appear before a prompt.
export function verifyVibeConfigUpdate({ planned, update } = {}) {
  if (!planned?.ok) throw Error('VIBE_SELECTION_NOT_PLANNED');
  if (!isObject(update) || update.sessionUpdate !== 'config_option_update') return { ok: false, reason: 'VIBE_CONFIG_UPDATE_INVALID' };
  if (conflictingFields(update, 'configOptions', 'config_options')) return { ok: false, reason: 'VIBE_CONFIG_UPDATE_INVALID' };
  return verifyVibeThinkingStep({ planned, response: { configOptions: field(update, 'configOptions', 'config_options') } });
}

// The shared core exposes normalized config selections, not the raw
// session/new response. Inspect that live job at every step so an intervening
// config update cannot be replaced by an earlier RPC response. These checks
// establish protocol selection only; the adapter must separately bind the
// runtime, catalog, grant and mount to its host-owned session.
function currentCoreOptions(core, jobId) {
  if (!core || typeof core.observe !== 'function' || typeof core.setConfigOption !== 'function' ||
      !boundedText(jobId)) throw Error('VIBE_CORE_SESSION_INVALID');
  const job = core.observe(jobId);
  if (!job || job.jobId !== jobId || job.phase !== 'BOUND' || job.released || !boundedText(job.sessionId)) {
    throw Error('VIBE_CORE_SESSION_INVALID');
  }
  return { job, options: parseVibeConfigOptions({ sessionId: job.sessionId, configOptions: job.configSelections }) };
}

function assertMode(options, mode) {
  if (!options.mode.values.includes(mode) || options.mode.current !== mode) throw Error('VIBE_MODE_ECHO_MISMATCH');
}

// Call immediately before a prompt as well as after configuration. This is an
// observation, not a grant or an atomic fence against later peer updates.
export function assertVibeSessionSelection({ core, jobId, expected } = {}) {
  if (!isObject(expected) || !['sessionId', 'mode', 'model', 'thinking'].every(key => boundedText(expected[key]))) {
    throw Error('VIBE_SELECTION_EXPECTATION_INVALID');
  }
  const { job, options } = currentCoreOptions(core, jobId);
  if (job.sessionId !== expected.sessionId) throw Error('VIBE_SESSION_ID_MISMATCH');
  assertMode(options, expected.mode);
  if (options.model.current !== expected.model || options.thinking.current !== expected.thinking ||
      !options.model.values.includes(expected.model) || !options.thinking.values.includes(expected.thinking)) {
    throw Error('VIBE_SELECTION_ECHO_MISMATCH');
  }
  return job;
}

// Apply the requested mode, model, then model-specific effort using the actual
// ACP core. No prompt is sent and a returned selection is not admission.
export async function configureVibeSession({ core, jobId, targetMode, slug, effortId, models } = {}) {
  const mode = vibeSessionMode({ targetMode });
  let { job, options } = currentCoreOptions(core, jobId);
  const sessionId = job.sessionId;
  let planned = planVibeSelection({ options, slug, effortId, models });
  if (!planned.ok && planned.decision.reason !== 'VIBE_MODEL_ALIAS_NOT_SELECTABLE') {
    throw Error(planned.decision.reason);
  }
  if (!options.mode.values.includes(mode)) throw Error('VIBE_MODE_NOT_ADVERTISED');
  if (options.mode.current !== mode) {
    await core.setConfigOption(jobId, 'mode', mode);
    ({ job, options } = currentCoreOptions(core, jobId));
    if (job.sessionId !== sessionId) throw Error('VIBE_SESSION_ID_MISMATCH');
    assertMode(options, mode);
    // The mode change may also alter the model inventory.
    planned = planVibeSelection({ options, slug, effortId, models });
    if (!planned.ok && planned.decision.reason !== 'VIBE_MODEL_ALIAS_NOT_SELECTABLE') {
      throw Error(planned.decision.reason);
    }
  }
  if (!planned.ok) {
    // Vibe can fetch its catalog after session/new without sending another ACP
    // config update. Reapplying the already selected mode returns its current
    // selectors. Only wait when the account catalog already named this model.
    const deadline = catalogRefreshDeadline(core, jobId);
    while (!planned.ok && planned.decision.reason === 'VIBE_MODEL_ALIAS_NOT_SELECTABLE') {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(CATALOG_REFRESH_INTERVAL_MS, remaining)));
      ({ job, options } = currentCoreOptions(core, jobId));
      if (job.sessionId !== sessionId) throw Error('VIBE_SESSION_ID_MISMATCH');
      assertMode(options, mode);
      planned = planVibeSelection({ options, slug, effortId, models });
      if (planned.ok || planned.decision.reason !== 'VIBE_MODEL_ALIAS_NOT_SELECTABLE') break;
      await core.setConfigOption(jobId, 'mode', mode);
      ({ job, options } = currentCoreOptions(core, jobId));
      if (job.sessionId !== sessionId) throw Error('VIBE_SESSION_ID_MISMATCH');
      assertMode(options, mode);
      planned = planVibeSelection({ options, slug, effortId, models });
    }
  }
  if (!planned.ok) throw Error(planned.decision.reason);
  if (planned.steps.some(step => step.params.configId === VIBE_MODEL_OPTION_ID)) {
    await core.setConfigOption(jobId, VIBE_MODEL_OPTION_ID, planned.expected.model);
    ({ job, options } = currentCoreOptions(core, jobId));
    if (job.sessionId !== sessionId) throw Error('VIBE_SESSION_ID_MISMATCH');
    assertMode(options, mode);
    const verified = verifyVibeModelStep({ planned, response: { sessionId, configOptions: job.configSelections } });
    if (!verified.ok) throw Error(verified.reason);
  }
  if (planned.steps.some(step => step.params.configId === VIBE_THINKING_OPTION_ID)) {
    await core.setConfigOption(jobId, VIBE_THINKING_OPTION_ID, planned.expected.thinking);
  }
  const expected = Object.freeze({ sessionId, mode, model: planned.expected.model, thinking: planned.expected.thinking });
  job = assertVibeSessionSelection({ core, jobId, expected });
  return { job, expected, effectiveEffort: planned.expected.effectiveEffort };
}

// The cancel notification and the prompt settlement it must produce.
export function vibeCancelRequest(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) throw Error('VIBE_SESSION_ID_INVALID');
  return { method: 'session/cancel', params: { sessionId } };
}

export function verifyVibeCancel({ response } = {}) {
  if (!isObject(response)) return { ok: false, reason: 'VIBE_PROMPT_RESPONSE_INVALID' };
  const stopReason = field(response, 'stopReason', 'stop_reason') ?? null;
  if (!VIBE_STOP_REASONS.includes(stopReason)) {
    return { ok: false, reason: 'VIBE_STOP_REASON_UNKNOWN', stopReason };
  }
  if (stopReason !== 'cancelled') return { ok: false, reason: 'VIBE_CANCEL_NOT_ACKNOWLEDGED', stopReason };
  return { ok: true, stopReason };
}

// The session mode Desktop selects. Vibe has no read-only mode, and its
// `accept-edits` profile auto-approves file edits. Use `ask` for writable and
// read-only targets; the latter still requires a real read-only OS mount.
// `ask` alone is not proof that every tool requests permission: configuration,
// allowlists and built-in tool defaults can change that behavior. Qualification
// must verify the controlled configuration and actual tool paths.
export function vibeSessionMode({ targetMode } = {}) {
  if (!['read-only', 'isolated-worktree', 'current-branch'].includes(targetMode)) {
    throw Error('VIBE_TARGET_MODE_INVALID');
  }
  return 'ask';
}

// Which permission option Desktop answers when Vibe actually asks. Read-only
// refuses every such request; a writable target may allow this one request,
// never a standing grant. This policy cannot authorize or deny a tool that
// Vibe executes without a permission request.
export function vibePermissionPolicy({ targetMode } = {}) {
  if (!['read-only', 'isolated-worktree', 'current-branch'].includes(targetMode)) {
    throw Error('VIBE_TARGET_MODE_INVALID');
  }
  const policy = Object.freeze({
    allow: targetMode === 'read-only' ? Object.freeze([]) : Object.freeze(['allow_once']),
    reject: Object.freeze(['reject_once', 'reject_always']),
    standingGrant: false,
    readOnly: targetMode === 'read-only',
  });
  issuedPermissionPolicies.add(policy);
  return policy;
}

// Choose the option id to answer a `session/request_permission` with. `null`
// means the request offered nothing usable and must be treated as a refusal.
export function vibePermissionOptionId({ policy, options } = {}) {
  if (!issuedPermissionPolicies.has(policy) || !Array.isArray(options)) throw Error('VIBE_PERMISSION_REQUEST_INVALID');
  if (options.length > 32) return null;
  const usable = [];
  const ids = new Set();
  for (const option of options) {
    if (!isObject(option) || !VIBE_PERMISSION_KINDS.includes(option.kind) ||
        option.optionId !== undefined && option.option_id !== undefined && option.optionId !== option.option_id) return null;
    const optionId = field(option, 'optionId', 'option_id');
    if (!boundedText(optionId) || ids.has(optionId)) return null;
    ids.add(optionId);
    usable.push({ kind: option.kind, optionId });
  }
  // The policy's order decides, not the request's. Choosing by the order the
  // adapter happened to list would let a request put `reject_always` first and
  // turn a writable session into one that refuses every later action.
  for (const kind of policy.allow) {
    const allowed = usable.find((option) => option.kind === kind);
    if (allowed) return allowed.optionId;
  }
  for (const kind of policy.reject) {
    const rejected = usable.find((option) => option.kind === kind);
    if (rejected) return rejected.optionId;
  }
  return null;
}

// The full set of requested pairs, resolved against one advertised catalog.
// Used by diagnostics and by the candidate descriptor so an unsupported
// combination is named once, in one shape, everywhere.
export function vibeRequestedMatrix(models) {
  const rows = [];
  for (const model of models ?? []) {
    const slug = model.id;
    for (const effortId of model.advertisedLevels ?? []) {
      const decision = resolveVibeSelection({ slug, effortId, models });
      rows.push({ model: slug, effort: effortId, supported: decision.ok,
        ...(decision.ok ? { alias: decision.alias, effectiveEffort: decision.effectiveEffort }
          : { reason: decision.reason }) });
    }
  }
  return rows;
}
