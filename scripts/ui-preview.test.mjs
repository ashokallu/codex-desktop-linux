import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planUiPreview } from './ui-preview.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-plan-'));
  fs.mkdirSync(path.join(root, 'output/playwright/example'), { recursive: true });
  fs.writeFileSync(path.join(root, 'output/playwright/example/preview.html'), '<!doctype html><p>Synthetic</p>');
  fs.writeFileSync(path.join(root, 'component.js'), 'export const ready = true;');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifest = { schemaVersion: 1, synthetic: true, canvas: '#preview',
    html: 'output/playwright/example/preview.html', output: 'output/playwright/example/captures-1',
    sourceFiles: ['component.js'], cases: [{ id: 'desktop-current', width: 1000, height: 900, theme: 'dark', state: 'current' }] };
  return { root, manifest };
}

test('preview plan binds exact source and fixture bytes before a browser can launch', t => {
  const { root, manifest } = fixture(t), first = planUiPreview(manifest, root);
  assert.match(first.htmlSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(first, planUiPreview(manifest, root + path.sep), 'file URL roots may retain a trailing separator');
  fs.writeFileSync(path.join(root, 'component.js'), 'export const ready = false;');
  assert.notEqual(first.sources['component.js'], planUiPreview(manifest, root).sources['component.js']);
});
test('preview refuses output reuse, aliases, external source and non-synthetic inputs', t => {
  const { root, manifest } = fixture(t);
  fs.mkdirSync(path.join(root, manifest.output));
  assert.throws(() => planUiPreview(manifest, root), /new output/);
  fs.rmdirSync(path.join(root, manifest.output));
  assert.throws(() => planUiPreview({ ...manifest, synthetic: false }, root), /synthetic/);
  assert.throws(() => planUiPreview({ ...manifest, sourceFiles: ['/etc/hosts'] }, root), /repository file/);
  fs.symlinkSync(path.join(root, 'component.js'), path.join(root, 'alias.js'));
  assert.throws(() => planUiPreview({ ...manifest, sourceFiles: ['alias.js'] }, root), /canonical/);
});
test('preview rejects ambiguous state names and misleading dimensions', t => {
  const { root, manifest } = fixture(t), scenario = manifest.cases[0];
  for (const change of [{ width: 200 }, { theme: 'invented' }, { state: '../other' }, { height: 2000 }])
    assert.throws(() => planUiPreview({ ...manifest, cases: [{ ...scenario, ...change }] }, root), /preview case/);
  assert.throws(() => planUiPreview({ ...manifest, cases: [scenario, scenario] }, root), /duplicate/);
});
