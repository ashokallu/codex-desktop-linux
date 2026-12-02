import assert from 'node:assert/strict';
import test from 'node:test';
import { collectPiModelEfforts } from './host-pi-api-key-runtime.mjs';

test('Pi uses each advertised model\'s own ACP effort choices', async () => {
  const models = [{ value: 'example/first' }, { value: 'example/new-model' }];
  const choices = { 'example/first': ['low'], 'example/new-model': ['high', 'max'] };
  const job = { jobId: 'job', configSelections: [] };
  const core = { async setConfigOption(_id, option, value) {
    assert.equal(option, 'model');
    return { ...job, configSelections: [
      { id: 'model', currentValue: value },
      { id: 'thought_level', options: choices[value].map(value => ({ value })) },
    ] };
  } };

  const result = await collectPiModelEfforts(core, job, 'model', 'thought_level', models);
  assert.deepEqual(result.efforts.get('example/first').map(option => option.value), ['low']);
  assert.deepEqual(result.efforts.get('example/new-model').map(option => option.value), ['high', 'max']);
});
