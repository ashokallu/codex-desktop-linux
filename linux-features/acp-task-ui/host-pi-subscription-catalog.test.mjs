import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readProjectedSubscriptionModelStore } from './host-pi-runtime.mjs';

test('Pi subscription catalog accepts newly advertised models without a fixed bootstrap model', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-subscription-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'models.json');
  const record = { models: [{ id: 'new-model', name: 'New model', provider: 'xai',
    api: 'openai-responses', baseUrl: 'https://api.x.ai/v1' }],
  checkedAt: 1, lastModified: 1, etag: 'fixture' };
  await writeFile(file, JSON.stringify({ xai: record, other: { private: true } }), { mode: 0o600 });
  const result = await readProjectedSubscriptionModelStore(file, 'xai');
  assert.deepEqual(JSON.parse(result.json), { xai: record });
  record.models[0].provider = 'other';
  await writeFile(file, JSON.stringify({ xai: record }));
  await assert.rejects(readProjectedSubscriptionModelStore(file, 'xai'), /invalid model/);
});
