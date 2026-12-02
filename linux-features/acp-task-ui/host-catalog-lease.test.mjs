import assert from 'node:assert/strict';
import test from 'node:test';
import { createCatalogLease, catalogSelectionRefused, isCatalogSelectionRefused,
  beforeTransportRefusal, isBeforeTransportRefusal } from './host-catalog-lease.mjs';
const runtimeRevision = 'a'.repeat(64), oldRevision = 'b'.repeat(64), newRevision = 'c'.repeat(64);
const models = ids => ids.map(id => ({ id, effortOptions: [{ id: 'max' }] }));
test('a known catalog survives sibling changes, never selected-tuple or admission revocation', () => {
  let now = Date.now();
  const lease = createCatalogLease({ now: () => now });
  const proof = { runtimeRevision, catalogRevision: oldRevision, modelOptions: models(['chosen', 'sibling']),
    modelDiscovery: { observedAt: new Date(now).toISOString() } };
  lease.remember(proof);
  const selected = { runtimeRevision, catalogRevision: oldRevision, modelId: 'chosen', effortId: 'max' };
  const current = { ...proof, catalogRevision: newRevision, modelOptions: models(['chosen']) };
  lease.remember(current);
  assert.equal(lease.permits(selected, current), true);
  for (const changed of [{ ...selected, catalogRevision: 'd'.repeat(64) }, { ...selected, modelId: 'never-offered' },
    { ...selected, effortId: 'high' }]) assert.equal(lease.permits(changed, current), false);
  assert.equal(lease.permits(selected, { ...current, runtimeRevision: 'e'.repeat(64) }), false);
  assert.equal(lease.permits(selected, { ...current, modelOptions: models(['sibling']) }), false);
  now += 24 * 60 * 60_000;
  assert.equal(lease.permits(selected, current), false);
});
test('only a locally branded pre-instance refusal can prove non-delivery', () => {
  const refusal = catalogSelectionRefused('catalog changed before instance creation');
  assert.equal(isCatalogSelectionRefused(refusal), true);
  assert.equal(isCatalogSelectionRefused({ ...refusal }), false);
  assert.equal(isCatalogSelectionRefused(Object.assign(new Error(refusal.message), { code: refusal.code })), false);
});
test('pre-transport proof cannot be reconstructed from an error code or copied fields', () => {
  const error = beforeTransportRefusal(Object.assign(new Error('runtime changed'), { code: 'TRUSTED_HOST_REFUSED' }));
  assert.equal(isBeforeTransportRefusal(error), true);
  assert.equal(isBeforeTransportRefusal({ ...error }), false);
  assert.equal(isBeforeTransportRefusal(Object.assign(new Error(error.message), { code: error.code })), false);
});
