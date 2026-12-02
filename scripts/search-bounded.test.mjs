import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const search = fileURLToPath(new URL('./search-bounded.mjs', import.meta.url));
const inspect = fileURLToPath(new URL('./read-bounded.mjs', import.meta.url));
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bounded-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (script, ...args) => spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', env: { ...process.env, XDG_CACHE_HOME: dir, CODEX_BOUNDED_EXTRA_PRIVATE_DIR: path.join(dir, 'private') },
  });
  return { dir, run };
}
test('requires fresh inspections and suppresses private evidence', t => {
  const { dir, run } = fixture(t), file = path.join(dir, 'source');
  writeFileSync(file, 'one match\n');
  assert.notEqual(run(search, 'match', file).status, 0);
  assert.equal(run(inspect, 'inspect', file).status, 0);
  assert.match(run(search, 'match', file).stdout, /one match/);
  writeFileSync(file, 'new match\n');
  const stale = run(search, 'match', file);
  assert.notEqual(stale.status, 0);
  assert.equal(stale.stdout, '');
  const privateDir = path.join(dir, 'private'); mkdirSync(privateDir);
  const privateFile = path.join(privateDir, 'evidence'); writeFileSync(privateFile, 'private match\n');
  assert.equal(run(inspect, 'inspect', privateFile).status, 0);
  const refused = run(search, 'match', privateFile);
  assert.notEqual(refused.status, 0);
  assert.equal(refused.stdout, '');
});
test('does not emit a search result that exceeds the byte limit', t => {
  const { dir, run } = fixture(t), files = [];
  for (let i = 0; i < 4; i++) {
    const file = path.join(dir, `source-${i}`); files.push(file);
    writeFileSync(file, `${'match '.padEnd(290, 'x')}\n`.repeat(20));
    assert.equal(run(inspect, 'inspect', file).status, 0);
  }
  const result = run(search, 'match', ...files);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /too large/);
});
