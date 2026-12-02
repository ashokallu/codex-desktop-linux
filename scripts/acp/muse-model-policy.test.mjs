import assert from 'node:assert/strict';
import test from 'node:test';
import { museAdvertisedEfforts, usableMuseModels } from './muse-model-policy.mjs';

test('Muse exposes exactly the valid advertised effort variants', () => {
  assert.deepEqual(museAdvertisedEfforts(['low', 'deep-think']), ['low', 'deep-think']);
  for (const variants of [undefined, [], ['low', 'low'], ['low', 'bad value'],
    Array.from({ length: 65 }, (_, i) => `variant-${i}`)])
    assert.throws(() => museAdvertisedEfforts(variants), /invalid model variants/);
});

test('a malformed model does not suppress usable advertised Muse models', () => {
  const base = { providerId: 'meta', displayLabel: 'Model' };
  const models = usableMuseModels([{ ...base, modelId: 'bad', variants: [] },
    { ...base, modelId: 'valid', variants: ['high'] },
    { ...base, modelId: 'bad', variants: ['low'] }]);
  assert.deepEqual(models.map(model => [model.id, model.efforts]), [['valid', ['high']], ['bad', ['low']]]);
  assert.deepEqual(usableMuseModels([{ ...base, modelId: 'bad', variants: [] }]), []);
});
