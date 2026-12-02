import test from 'node:test';
import assert from 'node:assert/strict';
import { searchPublic } from './project-search-worker.mjs';

test('public search uses the primary result without a second request', async () => {
  const rows = [{ title: 'Example', url: 'https://example.com/', snippet: 'public' }];
  let fallback = 0;
  const result = await searchPublic('example', { primary: async () => rows,
    fetchImpl: async () => { fallback++; throw Error('unexpected'); } });
  assert.deepEqual(result, { engine: 'DuckDuckGo', results: rows });
  assert.equal(fallback, 0);
});

test('a failed primary search falls back to the fixed public encyclopedia endpoint', async () => {
  let called = 0;
  const result = await searchPublic('Node.js runtime', { primary: async () => { throw Error('rate limited'); },
    fetchImpl: async (url, options) => {
      called++;
      assert.equal(url.origin, 'https://en.wikipedia.org');
      assert.equal(url.pathname, '/w/api.php');
      assert.equal(url.searchParams.get('srsearch'), 'Node.js runtime');
      assert.equal(options.redirect, 'error');
      return Response.json({ query: { search: [{ title: 'Node.js', snippet: '<span>Public</span> summary' }] } });
    } });
  assert.equal(called, 1);
  assert.equal(result.engine, 'Wikipedia (fallback)');
  assert.deepEqual(result.results, [{ title: 'Node.js', url: 'https://en.wikipedia.org/wiki/Node.js', snippet: 'Public summary' }]);
});

test('both search providers failing returns a bounded error', async () => {
  await assert.rejects(searchPublic('example', { primary: async () => { throw Error('limited'); },
    fetchImpl: async () => { throw Error('offline'); } }), /SEARCH_UNAVAILABLE/);
  for (const query of ['', 'x\ny', 'x'.repeat(513)])
    await assert.rejects(searchPublic(query), /SEARCH_ARGUMENT_INVALID/);
});
