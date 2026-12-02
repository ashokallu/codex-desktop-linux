import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createModelWaitPreferences, STANDARD_WAIT_SECONDS, SLOW_WAIT_SECONDS } from './host-model-wait-policy.mjs';

test('slow-model preferences persist by agent and model, and can be removed', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'model-wait-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = createModelWaitPreferences(root);
  assert.equal(first.recommended('deepseek', 'longcat'), STANDARD_WAIT_SECONDS);
  first.set('deepseek', 'longcat', true);
  const restored = createModelWaitPreferences(root);
  assert.equal(restored.recommended('deepseek', 'longcat'), SLOW_WAIT_SECONDS);
  assert.equal(restored.recommended('other', 'longcat'), STANDARD_WAIT_SECONDS);
  assert.equal(restored.recommended('deepseek', 'other'), STANDARD_WAIT_SECONDS);
  restored.set('deepseek', 'longcat', false);
  assert.deepEqual(first.read(), []);
  assert.throws(() => first.set('deepseek', 'bad\nmodel', true));
});

test('unsafe preference files are refused and do not affect ordinary waits', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'model-wait-unsafe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createModelWaitPreferences(root);
  store.set('deepseek', 'longcat', true);
  const file = path.join(root, 'model-wait-preferences', 'slow-models.json');
  await fs.unlink(file);
  await fs.symlink(path.join(root, 'external'), file);
  assert.throws(() => store.read());
  assert.equal(store.recommended('deepseek', 'longcat'), STANDARD_WAIT_SECONDS);
  assert.throws(() => store.set('deepseek', 'longcat', false));
});
