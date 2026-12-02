import test from 'node:test';
import assert from 'node:assert/strict';

import {
  diffVibeCatalog, findVibeModel, normalizeVibeCatalog as normalizeWithCapabilities,
  normalizeVibeEffortCapabilities, resolveVibeSelection,
  vibeCatalogFingerprint, vibeEffortOptions, vibeLevelFromWire, vibeModelOptions, vibeWireEffort,
} from './host-vibe-catalog.mjs';
import { VIBE_FIXTURE_EFFORTS } from './host-vibe-effort.fixture.mjs';

const normalizeVibeCatalog = (payload, capabilities = VIBE_FIXTURE_EFFORTS) =>
  normalizeWithCapabilities(payload, capabilities);

// One catalog entry shaped like the `/model-catalog` response the inspected
// candidate parses: identity, capabilities, and `parameters.reasoning` in wire
// wording (`none` for off).
function entry(id, label, reasoning, extra = {}) {
  return { id, label, aliases: [], recommended: false, max_context_length: 262144,
    capabilities: { completion_chat: true, function_calling: true, vision: false },
    parameters: { temperature: null, reasoning }, ...extra };
}

const catalog = (models) => ({ models });

// Select the row a single-entry fixture produced.
const rowFor = (models, id) => vibeModelOptions(models).find((row) => row.id === id);

test('Vibe effort vocabulary and wire mapping remain explicit', () => {
  assert.equal(vibeWireEffort('off'), 'none');
  assert.equal(vibeLevelFromWire('none'), 'off');
  assert.equal(vibeWireEffort('xhigh'), 'xhigh');
});

test('Vibe accepts new installed SDK efforts and invalidates an older catalog', () => {
  const payload = catalog([entry('future-model', 'Future model', ['none', 'Future-Effort'])]);
  const older = normalizeVibeCatalog(payload).models;
  const newer = normalizeVibeCatalog(payload, { standardLevels: ['off'], defaultLevels: ['off', 'Future-Effort'],
    wireEfforts: ['none', 'Future-Effort'] }).models;
  assert.deepEqual(vibeEffortOptions(older[0]).map(option => option.id), ['off']);
  assert.deepEqual(vibeEffortOptions(newer[0]).map(option => option.id), ['off', 'Future-Effort']);
  assert.equal(resolveVibeSelection({ slug: 'future-model', effortId: 'Future-Effort', models: newer }).ok, true);
  assert.notEqual(vibeCatalogFingerprint(older), vibeCatalogFingerprint(newer));
  assert.equal(diffVibeCatalog(older, newer).unchanged, false);
  assert.throws(() => normalizeVibeEffortCapabilities({ defaultLevels: ['off'], wireEfforts: [] }),
    /VIBE_EFFORT_CAPABILITIES_UNAVAILABLE/);
});

test('four actual ACP model mappings resolve to their advertised aliases', () => {
  const normalized = normalizeVibeCatalog(catalog([
    entry('mistral-large-4', 'Mistral Large 4', ['none', 'low', 'medium', 'high']),
    entry('zai-glm-5-3', 'GLM-5.3 (Mistral Hosted)', ['none', 'high', 'max']),
    entry('zai-glm-5-3-flash', 'GLM-5.3 Flash (Mistral Hosted)', ['none', 'high', 'max']),
    entry('deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash 1017 (Mistral Hosted)',
      ['none', 'high', 'xhigh', 'max']),
  ]));
  assert.deepEqual(normalized.skipped, []);
  const rows = vibeModelOptions(normalized.models);
  assert.deepEqual(rows.map((row) => row.id),
    ['mistral-large-4', 'zai-glm-5-3', 'zai-glm-5-3-flash', 'deepseek-v4-1-flash-1017']);
  assert.deepEqual(rows.map((row) => row.alias),
    ['mistral-large-4', 'zai-glm-5-3', 'zai-glm-5-3-flash', 'deepseek-v4-1-flash-1017']);
  assert.deepEqual(rows.map((row) => row.effortOptions.map((option) => option.id)),
    [['off', 'low', 'medium', 'high'], ['off', 'high', 'max'], ['off', 'high', 'max'], ['off', 'high', 'xhigh', 'max']]);
  assert.deepEqual(rows.map((row) => row.unsupported), [[], [], [], []]);
  assert.ok(rows.every((row) => row.available));
  // The wire's `none` is the local `off`, and the advertised set keeps it.
  assert.deepEqual(rows[0].advertisedLevels, ['off', 'low', 'medium', 'high']);
});

test('supported effort filtering never adds a level the route does not advertise', () => {
  const normalized = normalizeVibeCatalog(catalog([
    entry('deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash 1017 (Mistral Hosted)', ['none', 'high']),
  ]));
  const row = rowFor(normalized.models, 'deepseek-v4-1-flash-1017');
  assert.deepEqual(row.effortOptions.map((option) => option.id), ['off', 'high']);
  // `xhigh` and `max` were requested but are not advertised: they are reported,
  // not invented and not replaced by the `high` that happens to be there.
  assert.deepEqual(row.unsupported, []);
  assert.deepEqual(row.effortOptions.map((option) => option.label), ['Off', 'High']);
});

test('all advertised levels remain available without inventing higher levels', () => {
  const normalized = normalizeVibeCatalog(catalog([
    entry('zai-glm-5-3', 'GLM-5.3 (Mistral Hosted)', ['none', 'low', 'medium']),
  ]));
  const row = rowFor(normalized.models, 'zai-glm-5-3');
  assert.deepEqual(row.effortOptions.map(option => option.id), ['off', 'low', 'medium']);
  assert.equal(row.available, true);
  assert.equal(resolveVibeSelection({ slug: 'zai-glm-5-3', effortId: 'medium', models: normalized.models }).ok, true);
});

test('unsupported values are refused with the exact reason, never clamped', () => {
  const models = normalizeVibeCatalog(catalog([
    entry('mistral-large-4', 'Mistral Large 4', ['none', 'high']),
  ])).models;
  const ok = resolveVibeSelection({ slug: 'mistral-large-4', effortId: 'high', models });
  assert.deepEqual({ ok: ok.ok, alias: ok.alias, effectiveEffort: ok.effectiveEffort },
    { ok: true, alias: 'mistral-large-4', effectiveEffort: 'high' });
  // A requested level this model was never asked to support.
  assert.equal(resolveVibeSelection({ slug: 'mistral-large-4', effortId: 'max', models }).reason,
    'VIBE_EFFORT_NOT_ADVERTISED');
  // Offered by the route but outside the owner's request.
  assert.equal(resolveVibeSelection({ slug: 'mistral-large-4', effortId: 'low', models }).reason,
    'VIBE_EFFORT_NOT_ADVERTISED');
  // Asked for a model the owner did not request.
  assert.equal(resolveVibeSelection({ slug: 'mistral-medium-3.5', effortId: 'high', models }).reason,
    'VIBE_MODEL_NOT_ADVERTISED');
  // Requested model absent from the route.
  assert.equal(resolveVibeSelection({ slug: 'zai-glm-5-3', effortId: 'high', models }).reason,
    'VIBE_MODEL_NOT_ADVERTISED');
  // Requested level the model does not ask for at all.
  assert.equal(resolveVibeSelection({ slug: 'deepseek-v4-1-flash-1017', effortId: 'high', models }).reason,
    'VIBE_MODEL_NOT_ADVERTISED');
});

test('an alias that differs from the API slug is resolved, not assumed', () => {
  // The owner's own config pins `mistral-large-4-0-3`, which the route rejected
  // as "no such model". The advertised alias is the only selectable value.
  const normalized = normalizeVibeCatalog(catalog([
    entry('mistral-large-4-0-3', 'Mistral Large 4', ['none', 'low', 'medium', 'high'],
      { aliases: ['mistral-large-4'] }),
  ]));
  assert.equal(findVibeModel(normalized.models, 'mistral-large-4').id, 'mistral-large-4-0-3');
  const decision = resolveVibeSelection({ slug: 'mistral-large-4', effortId: 'high', models: normalized.models });
  assert.equal(decision.ok, true);
  assert.equal(decision.alias, 'mistral-large-4-0-3', 'the selector value is the advertised alias');
  assert.equal(decision.slug, 'mistral-large-4', 'the owner-facing identity stays the requested slug');
});

test('duplicate IDs and conflicting aliases cannot select an arbitrary Vibe model', () => {
  for (const entries of [
    [entry('first', 'First', ['high'], { aliases: ['mistral-large-4'] }),
      entry('second', 'Second', ['high'], { aliases: ['mistral-large-4'] })],
    [entry('mistral-large-4', 'First', ['high']), entry('mistral-large-4', 'Second', ['high'])],
    [entry('mistral-large-4', 'Exact', ['high']),
      entry('other', 'Other', ['high'], { aliases: ['mistral-large-4'] })],
  ]) {
    const models = normalizeVibeCatalog(catalog(entries)).models;
    assert.equal(findVibeModel(models, 'mistral-large-4'), null);
    const decision = resolveVibeSelection({ slug: 'mistral-large-4', effortId: 'high', models });
    assert.equal(decision.ok, false);
    assert.equal(decision.reason, 'VIBE_MODEL_IDENTITY_AMBIGUOUS');
    for (const row of vibeModelOptions(models).filter(row => row.id === 'mistral-large-4')) {
      assert.equal(row.available, false); assert.equal(row.alias, null);
      assert.equal(row.unsupported[0].reason, 'VIBE_MODEL_IDENTITY_AMBIGUOUS');
    }
  }
});

test('an uncurated catalog entry keeps the CLI default five levels', () => {
  const normalized = normalizeVibeCatalog(catalog([
    entry('zai-glm-5-3-flash', 'GLM-5.3 Flash (Mistral Hosted)', null),
  ]));
  assert.deepEqual(normalized.models[0].advertisedLevels, ['off', 'low', 'medium', 'high', 'max']);
  assert.equal(normalized.models[0].curated, false);
  assert.deepEqual(vibeEffortOptions(normalized.models[0]).map((option) => option.id), ['off', 'low', 'medium', 'high', 'max']);
});

test('an empty reasoning list offers off, exactly as the closure does', () => {
  const normalized = normalizeVibeCatalog(catalog([
    entry('zai-glm-5-3', 'GLM-5.3 (Mistral Hosted)', []),
  ]));
  assert.deepEqual(normalized.models[0].advertisedLevels, ['off']);
  assert.deepEqual(vibeEffortOptions(normalized.models[0]), [{id:'off',label:'Off'}]);
});

test('levels are lowercased, de-duplicated in first-seen order and blanks dropped', () => {
  const normalized = normalizeVibeCatalog(catalog([
    entry('deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash 1017 (Mistral Hosted)',
      ['none', 'HIGH', 'high', '  ', 'xhigh', 'Max']),
  ]));
  assert.deepEqual(normalized.models[0].advertisedLevels, ['off', 'high', 'xhigh', 'max']);
});

test('advertised entries remain visible even when function calling is unavailable', () => {
  const normalized = normalizeVibeCatalog(catalog([
    entry('mistral-large-4', 'Mistral Large 4', ['none', 'high'],
      { capabilities: { completion_chat: true, function_calling: false, vision: false } }),
    { id: '', label: 'broken' },
    entry('zai-glm-5-3', 'GLM-5.3 (Mistral Hosted)', ['none', 'high', 'max']),
  ]));
  assert.deepEqual(normalized.models.map((model) => model.id), ['mistral-large-4', 'zai-glm-5-3']);
  assert.equal(normalized.models[0].functionCalling, false);
  assert.deepEqual(normalized.skipped, [{ id: null, reason: 'malformed' }]);
});

test('a payload that is not a catalog is refused rather than read as empty', () => {
  for (const payload of [null, [], {}, { models: null }, 'models']) {
    assert.throws(() => normalizeVibeCatalog(payload), /VIBE_CATALOG_PAYLOAD_INVALID/);
  }
});

test('a changed catalog is a different fingerprint and a reported diff', () => {
  const before = normalizeVibeCatalog(catalog([
    entry('mistral-large-4', 'Mistral Large 4', ['none', 'high']),
    entry('zai-glm-5-3', 'GLM-5.3 (Mistral Hosted)', ['none', 'high', 'max']),
  ])).models;
  const after = normalizeVibeCatalog(catalog([
    entry('mistral-large-4', 'Mistral Large 4', ['none', 'high', 'xhigh']),
    entry('zai-glm-5-3-flash', 'GLM-5.3 Flash (Mistral Hosted)', ['none', 'high', 'max']),
  ])).models;
  assert.notEqual(vibeCatalogFingerprint(before), vibeCatalogFingerprint(after));
  const diff = diffVibeCatalog(before, after);
  assert.deepEqual(diff.added, ['zai-glm-5-3-flash']);
  assert.deepEqual(diff.removed, ['zai-glm-5-3']);
  assert.deepEqual(diff.changed.map((row) => row.id), ['mistral-large-4']);
  assert.deepEqual(diff.changed[0].after.advertisedLevels, ['off', 'high', 'xhigh']);
  assert.equal(diff.unchanged, false);
  assert.equal(diffVibeCatalog(before, before).unchanged, true);
  // The fingerprint ignores entry order so a reordered catalog is not a change.
  assert.equal(vibeCatalogFingerprint(before),
    vibeCatalogFingerprint([...before].reverse()));
});

test('catalog identity and diff preserve array boundaries and reject duplicate IDs', () => {
  const before = normalizeVibeCatalog(catalog([
    entry('mistral-large-4', 'Large', ['high'], { aliases: ['alpha,beta'] }),
  ])).models;
  const after = normalizeVibeCatalog(catalog([
    entry('mistral-large-4', 'Large', ['high'], { aliases: ['alpha', 'beta'] }),
  ])).models;
  assert.notEqual(vibeCatalogFingerprint(before), vibeCatalogFingerprint(after));
  const diff = diffVibeCatalog(before, after);
  assert.equal(diff.unchanged, false);
  assert.deepEqual(diff.changed.map((row) => row.id), ['mistral-large-4']);

  const combinedLevel = normalizeVibeCatalog(catalog([
    entry('mistral-large-4', 'Large', ['high,max']),
  ])).models;
  const separateLevels = normalizeVibeCatalog(catalog([
    entry('mistral-large-4', 'Large', ['high', 'max']),
  ])).models;
  assert.notEqual(vibeCatalogFingerprint(combinedLevel), vibeCatalogFingerprint(separateLevels));
  assert.equal(diffVibeCatalog(combinedLevel, separateLevels).unchanged, false);

  const duplicate = normalizeVibeCatalog(catalog([
    entry('mistral-large-4', 'Large', ['high']), entry('mistral-large-4', 'Other', ['max']),
  ])).models;
  assert.throws(() => diffVibeCatalog(duplicate, after), /VIBE_CATALOG_DUPLICATE_ID/);
  assert.throws(() => diffVibeCatalog(before, duplicate), /VIBE_CATALOG_DUPLICATE_ID/);
});

test('a new advertised model is exposed without a source change', () => {
  const normalized = normalizeVibeCatalog(catalog([
    entry('mistral-medium-3.5', 'Mistral Medium 3.5', ['none', 'high']),
  ]));
  const rows = vibeModelOptions(normalized.models);
  assert.deepEqual(rows.map(row => row.id), ['mistral-medium-3.5']);
  assert.equal(rows[0].available, true);
});
