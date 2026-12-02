import crypto from 'node:crypto';
import stagingModule from './bulk-text-staging.js';
import { isExactLinuxWindowTarget } from './native-protocol.mjs';

const { createBulkTextStaging } = stagingModule;

// The actual model-facing bulk text boundary. Text is accepted only in bounded
// chunks; a commit is one host-bound operation and is retired whether the
// target-owned transaction succeeds, rejects, or becomes uncertain. The host
// supplies trusted task/turn identity outside model-visible parameters.
const MAX_TOTAL_BYTES = 1024 * 1024;
const MAX_CHUNK_BYTES = 64 * 1024;
const MAX_ENVELOPE_BYTES = 128 * 1024;
const MAX_SELECTOR_BYTES = 1024;
const MAX_STATES = 16;
const MAX_SELECTIONS = 8;
const MAX_PENDING_OPERATIONS = 64;
// Retired turn identities are replay fences, so they cannot be evicted merely
// because they are old. Bound them and fail closed at capacity instead.
const MAX_RETAINED_TURNS = 65_536;
const MAX_ACTIVE_TASKS = 2_048;
const MAX_TARGETS = 4_096;
const OPERATION_TTL_MS = 10 * 60 * 1000;
const OPERATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MODES = new Set(['insert', 'append', 'replace']);
const SELECTOR_KEYS = new Set(['role', 'name', 'text', 'states']);

export class BulkTextError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'BulkTextError';
    this.code = code;
  }
}

const fail = (code, detail) => { throw new BulkTextError(code, detail); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keysOnly = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const textBytes = value => Buffer.byteLength(value, 'utf8');
const characters = value => [...value].length;
const bytes = textBytes;
const sha256 = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

function validIdentity(value, pattern = UUID) {
  return typeof value === 'string' && pattern.test(value);
}

function trustedMeta(meta) {
  if (!object(meta) || !validIdentity(meta.threadId)) fail('host_task_unavailable');
  if (!validIdentity(meta.turnId)) fail('host_turn_unavailable');
  return Object.freeze({ threadId: meta.threadId, turnId: meta.turnId });
}

function boundedString(value, label) {
  if (typeof value !== 'string' || value.length === 0 || textBytes(value) > MAX_SELECTOR_BYTES) {
    fail('invalid_target', `${label} must be a non-empty bounded string`);
  }
  return value;
}

function selector(value, label) {
  if (!keysOnly(value, [...SELECTOR_KEYS]) || Object.keys(value).length === 0) {
    fail('invalid_target', `${label} must be a non-empty semantic selector`);
  }
  const result = {};
  for (const key of ['role', 'name', 'text']) {
    if (value[key] !== undefined) result[key] = boundedString(value[key], `${label}.${key}`);
  }
  if (value.states !== undefined) {
    if (!Array.isArray(value.states) || value.states.length === 0 || value.states.length > MAX_STATES) {
      fail('invalid_target', `${label}.states must be a bounded non-empty array`);
    }
    result.states = value.states.map((state, index) => boundedString(state, `${label}.states[${index}]`));
  }
  if (result.role === undefined && result.name === undefined && result.text === undefined) {
    fail('invalid_target', `${label} needs role, name, or text; states alone do not identify a destination`);
  }
  return Object.freeze(result);
}

export function normalizeBulkTarget(app, params) {
  if (!isExactLinuxWindowTarget(app)) {
    fail('exact_target_required', 'bulk text requires an exact linux-window:<id> target');
  }
  if (!object(params)) fail('invalid_target', 'parameters must be an object');
  const snapshotId = params.snapshot_id;
  if (snapshotId !== undefined && (typeof snapshotId !== 'string' || snapshotId.length > 256)) {
    fail('invalid_target', 'snapshot_id must be a bounded string');
  }
  if (params.provider === 'editor_buffer') {
    if (params.context !== undefined || params.editor !== undefined || params.file_path !== undefined ||
        snapshotId !== undefined || params.save_for_readback === true ||
        typeof params.buffer_id !== 'string' || !/^[a-f0-9]{32}$/.test(params.buffer_id)) {
      fail('invalid_target', 'editor_buffer requires only the window and the adapter buffer id, without a save request');
    }
    const canonical = { app, provider: 'editor_buffer', bufferId: params.buffer_id };
    return Object.freeze({ ...canonical, key: sha256(JSON.stringify(canonical)) });
  }
  if (params.buffer_id !== undefined) fail('invalid_target', 'buffer_id requires the editor_buffer provider');
  if (params.provider !== undefined) {
    if (params.provider !== 'sublime' || params.context !== undefined || params.editor !== undefined) {
      fail('invalid_target', 'only the sublime provider may omit context/editor selectors');
    }
    if (typeof params.file_path !== 'string' || !params.file_path.startsWith('/') ||
        params.file_path.length > 4096 || params.file_path.includes('\0')) {
      fail('invalid_target', 'sublime file_path must be an absolute bounded path');
    }
    const canonical = { app, provider: 'sublime', filePath: params.file_path };
    return Object.freeze({
      app,
      provider: 'sublime',
      filePath: params.file_path,
      snapshotId,
      key: sha256(JSON.stringify(canonical)),
    });
  }
  if (params.file_path !== undefined) fail('invalid_target', 'file_path requires the sublime provider');
  const context = selector(params.context, 'context');
  const editor = selector(params.editor, 'editor');
  const canonical = { app, context, editor };
  return Object.freeze({
    app,
    context,
    editor,
    snapshotId,
    key: sha256(JSON.stringify(canonical)),
  });
}

function integer(value, minimum, maximum, label) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail('invalid_operation', `${label} is outside its allowed range`);
  }
  return value;
}

function digest(value, label) {
  if (typeof value !== 'string' || !DIGEST.test(value)) fail('invalid_operation', `${label} must be a sha256 digest`);
  return value;
}

function selections(value, characterCount) {
  if (!Array.isArray(value) || value.length > MAX_SELECTIONS) {
    fail('invalid_operation', 'selection state must be a bounded array');
  }
  return value.map((selection, index) => {
    if (!keysOnly(selection, ['start_offset', 'end_offset'])) {
      fail('invalid_operation', `selection ${index} has unsupported fields`);
    }
    const start = integer(selection.start_offset, 0, characterCount, `selection ${index} start`);
    const end = integer(selection.end_offset, start, characterCount, `selection ${index} end`);
    return { start_offset: start, end_offset: end };
  });
}

function normalizeBaseline(params) {
  const characterCount = integer(params.expected_character_count, 0, MAX_TOTAL_BYTES, 'expected character count');
  const caret = params.expected_caret_offset;
  if (caret !== null && caret !== undefined) integer(caret, -1, characterCount, 'expected caret offset');
  const rangeStart = integer(params.range_start, 0, characterCount, 'range start');
  const rangeEnd = integer(params.range_end, rangeStart, characterCount, 'range end');
  const mode = params.mode;
  if (!MODES.has(mode)) fail('invalid_operation', 'mode must be insert, append, or replace');
  if (mode === 'insert' && rangeStart !== rangeEnd) {
    fail('invalid_operation', 'insert mode requires an empty authorized range');
  }
  if (mode === 'append' && (rangeStart !== rangeEnd || rangeStart !== characterCount)) {
    fail('invalid_operation', 'append mode requires an empty range at the end of the bound draft');
  }
  if (mode === 'replace' && rangeStart === rangeEnd) {
    fail('invalid_operation', 'replace mode requires a non-empty authorized range');
  }
  if (params.replace_authorized !== undefined && typeof params.replace_authorized !== 'boolean') {
    fail('invalid_operation', 'replace_authorized must be a boolean');
  }
  if (mode === 'replace' && params.replace_authorized !== true) {
    fail('replacement_not_authorized', 'replace mode requires replace_authorized=true and an exact previous-draft proof');
  }
  if (mode !== 'replace' && params.replace_authorized === true) {
    fail('invalid_operation', 'replace_authorized is only valid with replace mode');
  }
  return Object.freeze({
    mode,
    rangeStart,
    rangeEnd,
    replaceAuthorized: params.replace_authorized === true,
    expectedTextSha256: digest(params.expected_text_sha256, 'expected_text_sha256'),
    ...(params.expected_browser_document_sha256 === undefined ? {} : {
      expectedBrowserDocumentSha256: digest(
        params.expected_browser_document_sha256, 'expected_browser_document_sha256',
      ),
    }),
    expectedCharacterCount: characterCount,
    expectedCaretOffset: caret === undefined ? null : caret,
    expectedSelections: Object.freeze(selections(params.expected_selections, characterCount)),
    expectedRangeSha256: digest(params.expected_range_sha256, 'expected_range_sha256'),
  });
}

function sameSelections(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((value, index) =>
    value?.start_offset === right[index].start_offset && value?.end_offset === right[index].end_offset);
}

function sameBaseline(left, right) {
  return left.mode === right.mode &&
    left.rangeStart === right.rangeStart &&
    left.rangeEnd === right.rangeEnd &&
    left.replaceAuthorized === right.replaceAuthorized &&
    left.expectedTextSha256 === right.expectedTextSha256 &&
    left.expectedBrowserDocumentSha256 === right.expectedBrowserDocumentSha256 &&
    left.expectedCharacterCount === right.expectedCharacterCount &&
    left.expectedCaretOffset === right.expectedCaretOffset &&
    left.expectedRangeSha256 === right.expectedRangeSha256 &&
    sameSelections(left.expectedSelections, right.expectedSelections);
}

function stateMatches(state, baseline) {
  return state?.text_sha256 === baseline.expectedTextSha256 &&
    state?.character_count === baseline.expectedCharacterCount &&
    (state?.caret_offset ?? null) === baseline.expectedCaretOffset &&
    sameSelections(state?.selections, baseline.expectedSelections) &&
    state?.range_sha256 === baseline.expectedRangeSha256;
}

function stateSummary(state, baseline) {
  return {
    text_sha256: baseline.expectedTextSha256,
    character_count: baseline.expectedCharacterCount,
    caret_offset: baseline.expectedCaretOffset,
    selections: baseline.expectedSelections.map(value => ({ ...value })),
    range_start: baseline.rangeStart,
    range_end: baseline.rangeEnd,
    range_sha256: baseline.expectedRangeSha256,
    target_owned_transaction: state?.target_owned_transaction === true,
    practical_write_available: state?.practical_write_available === true,
    ...(typeof state?.practical_keyboard_ready === 'boolean'
      ? { practical_keyboard_ready: state.practical_keyboard_ready } : {}),
    write_route: state?.target_owned_transaction === true ? 'target_owned'
      : state?.write_route === 'sublime_staged' ? 'sublime_staged'
      : state?.practical_write_available === true ? 'selection_paste' : 'unavailable',
  };
}

export function createBulkTextTransactions({
  inspectTarget,
  applyTarget,
  now = () => performance.now(),
  staging = createBulkTextStaging({ now }),
  limits = {},
} = {}) {
  if (typeof inspectTarget !== 'function' || typeof applyTarget !== 'function') {
    throw new Error('bulk text requires inspect and apply host callbacks');
  }
  if (typeof now !== 'function') throw new Error('bulk text requires a clock');
  const capacity = Object.freeze({
    retainedTurns: limits.retainedTurns ?? MAX_RETAINED_TURNS,
    activeTasks: limits.activeTasks ?? MAX_ACTIVE_TASKS,
    targets: limits.targets ?? MAX_TARGETS,
  });
  for (const [name, maximum] of Object.entries({ retainedTurns: MAX_RETAINED_TURNS,
    activeTasks: MAX_ACTIVE_TASKS, targets: MAX_TARGETS })) {
    if (!Number.isSafeInteger(capacity[name]) || capacity[name] < 1 || capacity[name] > maximum)
      throw new Error('invalid bulk text capacity');
  }

  const profiles = new Map();
  const tasks = new Map();
  const turns = new Map();
  const targets = new Map();
  const currentTurns = new Map();
  const operations = new Map();
  let lastNow = 0;

  function time() {
    const value = now();
    if (!Number.isFinite(value) || value < lastNow) fail('host_clock_unavailable');
    lastNow = value;
    return value;
  }

  function stable(map, key, create) {
    let value = map.get(key);
    if (!value) { value = create(); map.set(key, value); }
    return value;
  }

  function turnKey(meta) { return `${meta.threadId}\0${meta.turnId}`; }
  function turnFor(meta) {
    const key = turnKey(meta);
    return stable(turns, key, () => ({ key, threadId: meta.threadId, turnId: meta.turnId, retired: false }));
  }
  function targetFor(meta, normalized) {
    const key = `${turnKey(meta)}\0${normalized.key}`;
    if (!targets.has(key) && targets.size >= capacity.targets)
      fail('host_target_capacity', 'Too many active text targets; finish an existing turn before opening another target.');
    return stable(targets, key, () => ({
      key,
      app: normalized.app,
      provider: normalized.provider,
      filePath: normalized.filePath,
      bufferId: normalized.bufferId,
      context: normalized.context,
      editor: normalized.editor,
      retired: false,
    }));
  }
  function binding(meta, turn, target) {
    const threadId = meta.threadId;
    const profile = stable(profiles, threadId, () => Object.freeze({ threadId }));
    const task = stable(tasks, threadId, () => Object.freeze({ threadId }));
    return {
      profile,
      task,
      turn,
      target,
      assertTurnCurrent() {
        if (turn.retired || currentTurns.get(threadId) !== turn) throw new Error('turn retired');
      },
      assertCallCurrent() {
        if (turn.retired) throw new Error('turn retired');
      },
      assertTargetCurrent() {
        if (target.retired) throw new Error('target retired');
      },
    };
  }

  function prune() {
    const at = time();
    for (const [stageId, operation] of operations) {
      if (at - operation.createdAt < OPERATION_TTL_MS) continue;
      operations.delete(stageId);
    }
  }

  function activate(meta) {
    const key = turnKey(meta);
    const existing = turns.get(key);
    if (existing?.retired) fail('host_turn_unavailable');
    const current = currentTurns.get(meta.threadId);
    if (!existing && turns.size >= capacity.retainedTurns)
      fail('host_turn_capacity', 'Computer Use reached its safe turn-history limit; restart Computer Use before starting another turn.');
    if (!current && currentTurns.size >= capacity.activeTasks)
      fail('host_task_capacity', 'Too many active Computer Use tasks; continue an existing task or restart Computer Use.');
    if (current && current.key !== key) {
      if (existing) fail('host_turn_stale');
      retire(current);
    }
    const turn = existing ?? turnFor(meta);
    currentTurns.set(meta.threadId, turn);
    prune();
    return turn;
  }

  function retire(turn) {
    if (turn.retired) return;
    turn.retired = true;
    if (currentTurns.get(turn.threadId) === turn) currentTurns.delete(turn.threadId);
    for (const [key, target] of targets) {
      if (target.key.startsWith(`${turn.key}\0`)) {
        target.retired = true;
        targets.delete(key);
      }
    }
    for (const [stageId, operation] of operations) {
      if (operation.turn !== turn) continue;
      operations.delete(stageId);
    }
    try { staging.retireTurn(binding({ threadId: turn.threadId }, turn, { retired: false })); }
    catch { /* closed stages are already unusable */ }
    // Only the current turn can use a task's identity objects. A retired
    // turn remains in `turns` as a replay fence, but its profile and task
    // objects no longer need strong references here.
    profiles.delete(turn.threadId);
    tasks.delete(turn.threadId);
  }

  function operationFor(meta, app, stageId) {
    if (typeof stageId !== 'string' || !/^[a-f0-9]{32}$/.test(stageId)) {
      fail('stage_unavailable', 'stage id is invalid');
    }
    prune();
    const operation = operations.get(stageId);
    if (!operation) fail('stage_unavailable');
    if (operation.meta.threadId !== meta.threadId || operation.meta.turnId !== meta.turnId) fail('stage_unavailable');
    if (operation.turn.retired || currentTurns.get(meta.threadId) !== operation.turn) fail('stage_unavailable');
    if (operation.attempted) fail('operation_retired');
    if (app !== undefined && app !== operation.target.app) fail('target_mismatch');
    return operation;
  }

  async function inspect(metaValue, app, params, { preparing = false } = {}) {
    const meta = trustedMeta(metaValue);
    const turn = activate(meta);
    const normalized = normalizeBulkTarget(app, params);
    const target = targetFor(meta, normalized);
    const rangeStart = integer(params.range_start, 0, MAX_TOTAL_BYTES, 'range start');
    const rangeEnd = integer(params.range_end, rangeStart, MAX_TOTAL_BYTES, 'range end');
    const includeText = params.include_text === true;
    if (params.include_text !== undefined && typeof params.include_text !== 'boolean') {
      fail('invalid_operation', 'include_text must be a boolean');
    }
    const maxCharacters = params.max_characters === undefined
      ? MAX_TOTAL_BYTES
      : integer(params.max_characters, 1, MAX_TOTAL_BYTES, 'max_characters');
    const state = await inspectTarget({
      meta,
      turn,
      target,
      binding: binding(meta, turn, target),
      preparing,
      params: {
        ...(normalized.snapshotId === undefined ? {} : { snapshot_id: normalized.snapshotId }),
        ...(target.provider === 'sublime' ? { provider: target.provider, file_path: target.filePath } : {}),
        ...(target.provider === 'editor_buffer' ? { provider: target.provider, buffer_id: target.bufferId } : {}),
        ...(target.provider === undefined ? { context: target.context, editor: target.editor } : {}),
        range_start: rangeStart,
        range_end: rangeEnd,
        include_text: includeText,
        max_characters: maxCharacters,
      },
    });
    if (!object(state) || state.ok !== true) {
      fail(state?.code || 'inspection_failed', state?.message);
    }
    if (state.text_sha256 === undefined || state.character_count === undefined ||
        state.range_sha256 === undefined || typeof state.target_owned_transaction !== 'boolean') {
      fail('inspection_failed', 'host returned an incomplete editable-text state');
    }
    return state;
  }

  async function prepare(metaValue, app, params) {
    const meta = trustedMeta(metaValue);
    const turn = activate(meta);
    if (!keysOnly(params, [
      'operation_id', 'mode', 'total_bytes', 'range_start', 'range_end', 'replace_authorized',
      'expected_text_sha256', 'expected_character_count', 'expected_caret_offset', 'expected_selections',
      'expected_range_sha256', 'context', 'editor', 'snapshot_id', 'provider', 'file_path', 'buffer_id', 'save_for_readback',
    ])) fail('invalid_operation', 'prepare parameters contain unsupported fields');
    if (typeof params.operation_id !== 'string' || !OPERATION_ID.test(params.operation_id)) {
      fail('invalid_operation', 'operation_id is invalid');
    }
    const totalBytes = integer(params.total_bytes, 1, MAX_TOTAL_BYTES, 'total_bytes');
    if (params.save_for_readback !== undefined && typeof params.save_for_readback !== 'boolean') {
      fail('invalid_operation', 'save_for_readback must be a boolean');
    }
    const baseline = normalizeBaseline(params);
    const normalized = normalizeBulkTarget(app, params);
    const target = targetFor(meta, normalized);
    const state = await inspect(meta, app, params, { preparing: true });
    if (state.browser_document_sha256 !== baseline.expectedBrowserDocumentSha256) {
      fail('browser_document_changed_since_inspection');
    }
    if (!stateMatches(state, baseline)) fail('draft_changed_since_inspection');
    if (state.target_owned_transaction !== true && state.practical_write_available !== true) {
      fail('editable_write_unavailable',
        'the target exposes neither a conditional editor transaction nor the practical editable-text route');
    }
    if (state.target_owned_transaction !== true && state.practical_keyboard_ready === false) {
      fail('input_backend_unavailable',
        'the text input backend could not be prepared; no text was staged or sent');
    }
    if (operations.size >= MAX_PENDING_OPERATIONS) fail('stage_capacity');
    const prepared = staging.prepare(binding(meta, turn, target), {
      operationId: params.operation_id, totalBytes, mode: baseline.mode,
    });
    if (prepared.replayed) {
      const existing = operations.get(prepared.stageId);
      if (!existing) fail('stage_unavailable');
      if (!sameBaseline(existing.baseline, baseline) || existing.operationId !== params.operation_id ||
          existing.snapshotId !== normalized.snapshotId ||
          existing.saveForReadback !== (params.save_for_readback === true)) {
        fail('operation_conflict');
      }
      return { stage_id: prepared.stageId, total_bytes: totalBytes, replayed: true,
        ...stateSummary(state, baseline) };
    }
    operations.set(prepared.stageId, {
      stageId: prepared.stageId,
      meta,
      turn,
      target,
      binding: binding(meta, turn, target),
      operationId: params.operation_id,
      snapshotId: normalized.snapshotId,
      createdAt: time(),
      attempted: false,
      baseline,
      saveForReadback: params.save_for_readback === true,
      totalBytes,
    });
    return { stage_id: prepared.stageId, total_bytes: totalBytes, replayed: false,
      ...stateSummary(state, baseline) };
  }

  function append(metaValue, params) {
    const meta = trustedMeta(metaValue);
    activate(meta);
    if (!keysOnly(params, ['stage_id', 'index', 'text'])) {
      fail('invalid_chunk', 'append parameters contain unsupported fields');
    }
    const operation = operationFor(meta, undefined, params.stage_id);
    if (typeof params.text !== 'string') fail('invalid_chunk', 'chunk text must be a string');
    const size = textBytes(params.text);
    if (size > MAX_CHUNK_BYTES || Buffer.byteLength(JSON.stringify(params)) > MAX_ENVELOPE_BYTES) {
      fail('invalid_chunk', 'chunk exceeds the host envelope limit');
    }
    return staging.append(operation.binding, {
      stageId: operation.stageId, index: params.index, text: params.text,
    });
  }

  async function commit(metaValue, app, params) {
    const meta = trustedMeta(metaValue);
    activate(meta);
    if (!keysOnly(params, ['stage_id'])) fail('invalid_operation', 'commit parameters contain unsupported fields');
    // Commit must name the target it prepared against; append stays
    // target-agnostic because it only stages content.
    if (typeof app !== 'string') fail('target_mismatch');
    const operation = operationFor(meta, app, params.stage_id);
    let staged;
    try {
      staged = staging.readForAdapter(operation.binding, operation.stageId);
    } catch (error) {
      if (error?.code === 'stage_incomplete') fail('stage_incomplete');
      fail('stage_unavailable');
    }
    // From this point the operation is retired even if the target commit
    // becomes uncertain. No later commit may replay the same staged text.
    operation.attempted = true;
    staging.discard(operation.binding, operation.stageId);
    operations.delete(operation.stageId);
    try {
      const result = await applyTarget({
        meta,
        turn: operation.turn,
        target: operation.target,
        binding: operation.binding,
        operationId: operation.operationId,
        snapshotId: operation.snapshotId,
        attributes: { ...operation.baseline, saveForReadback: operation.saveForReadback === true },
        text: staged.text,
      });
      if (!object(result)) {
        fail('commit_unknown', 'the target returned no reliable commit result; the operation is retired and must not be replayed');
      }
      if (result.commit_unknown === true) {
        fail('commit_unknown', result.message);
      }
      if (result.ok !== true) {
        fail(result?.code || 'commit_rejected', result?.message);
      }
      // Return only a closed, secret-safe shape. The target, selector text,
      // draft, and staged text never enter result metadata.
      return {
        ok: true,
        delivered: result.delivered === true,
        retired: true,
        commit_unknown: result.commit_unknown === true,
        mode: operation.baseline.mode,
        range_start: operation.baseline.rangeStart,
        range_end: operation.baseline.rangeEnd,
        text_characters: Number.isSafeInteger(result.text_characters)
          ? result.text_characters
          : characters(staged.text),
        text_bytes: Number.isSafeInteger(result.text_bytes) ? result.text_bytes : bytes(staged.text),
        target_owned_transaction: result.target_owned_transaction === true,
        readback_verified: result.readback_verified === true,
        selection_verified: result.selection_verified === true,
        saved: result.saved === true,
        // Closed-vocabulary previous-clipboard outcome; never clipboard contents.
        clipboard_restore: ['restored', 'restore_failed', 'cleared', 'concurrent_change', 'delivery_unconfirmed'].includes(result.clipboard_restore)
          ? result.clipboard_restore
          : null,
        write_route: result.write_route === 'target_owned' ? 'target_owned'
          : result.write_route === 'selection_paste' ? 'selection_paste'
          : result.write_route === 'sublime_menu' || result.write_route === 'sublime_command' || result.write_route === 'sublime_staged' ? 'sublime_staged'
          : 'unavailable',
        message: (result.target_owned_transaction === true
          ? 'The target-owned conditional transaction committed one edit. No send or Enter action was performed.'
          : result.write_route === 'sublime_menu' || result.write_route === 'sublime_command' || result.write_route === 'sublime_staged'
            ? 'The exact-window/file Sublime menu route acted once. No send or Enter action was performed; selection is not independently readable and the route is not atomic.'
            : 'The practical focus/selection/readback route delivered one edit. No send or Enter action was performed; this route is not atomic.') +
          (result.clipboard_restore === 'restore_failed'
            ? ' The previous clipboard could not be restored or cleared; the temporary payload may remain.'
            : result.clipboard_restore === 'concurrent_change'
              ? ' Clipboard ownership could not be confirmed; its current contents were left in place and the temporary payload may remain.'
              : result.clipboard_restore === 'delivery_unconfirmed'
                ? ' Paste delivery was not confirmed; the temporary clipboard payload may remain.' : ''),
      };
    } catch (error) {
      if (error instanceof BulkTextError) throw error;
      fail('commit_unknown', 'the target commit result is uncertain; the operation is retired and must not be replayed');
    }
  }

  function discard(metaValue, app, params) {
    const meta = trustedMeta(metaValue);
    activate(meta);
    if (!keysOnly(params, ['stage_id'])) fail('invalid_operation', 'discard parameters contain unsupported fields');
    // Discard must also name its target, like commit; append stays open.
    if (typeof app !== 'string') fail('target_mismatch');
    const operation = operationFor(meta, app, params.stage_id);
    operation.attempted = true;
    staging.discard(operation.binding, operation.stageId);
    operations.delete(operation.stageId);
    return { discarded: true, retired: true };
  }

  function retireTurn(metaValue) {
    const meta = trustedMeta(metaValue);
    const turn = turns.get(turnKey(meta));
    if (turn) retire(turn);
    return { retired: true };
  }

  return Object.freeze({
    inspect,
    prepare,
    append,
    commit,
    discard,
    retireTurn,
  });
}

export const bulkTextLimits = Object.freeze({
  maxTotalBytes: MAX_TOTAL_BYTES,
  maxChunkBytes: MAX_CHUNK_BYTES,
  maxEnvelopeBytes: MAX_ENVELOPE_BYTES,
  maxPendingOperations: MAX_PENDING_OPERATIONS,
  maxRetainedTurns: MAX_RETAINED_TURNS,
  maxActiveTasks: MAX_ACTIVE_TASKS,
  maxTargets: MAX_TARGETS,
  operationTtlMs: OPERATION_TTL_MS,
});
