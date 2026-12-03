import test from 'node:test';
import assert from 'node:assert/strict';
import { searchPublic } from './project-search-worker.mjs';

// The production decoder comes from the tool tree mounted into the sandbox,
// which is absent here. This stand-in covers exactly the fixture entities.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: '\u00a0', eacute: '\u00e9' };
const decodeEntities = text => text.replace(/&(amp|lt|gt|quot|#39|nbsp|eacute);/g, (_, name) => ENTITIES[name]);

test('public search uses the primary result without a second request', async () => {
  const rows = [{ title: 'Example', url: 'https://example.com/', snippet: 'public' }];
  let fallback = 0;
  const result = await searchPublic('example', { decodeEntities, primary: async () => rows,
    fetchImpl: async () => { fallback++; throw Error('unexpected'); } });
  assert.deepEqual(result, { engine: 'DuckDuckGo', results: rows });
  assert.equal(fallback, 0);
});

test('a failed primary search falls back to the fixed public encyclopedia endpoint', async () => {
  let called = 0;
  const result = await searchPublic('Node.js runtime', { decodeEntities, primary: async () => { throw Error('rate limited'); },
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

// Mirrors the transport: the worker prints one JSON line, the host parses it and
// forwards it re-serialized as the text of an MCP tool result.
function throughTransport(result) {
  const parsed = JSON.parse(JSON.stringify(result) + '\n');
  return JSON.parse({ type: 'text', text: JSON.stringify(parsed) }.text);
}
const formatted = '<span class="searchmatch">Caf&eacute;</span> &amp; <b title="a > b">cr\u00e8me</b>:\n' +
  '&quot;1 &lt; 2&quot;, &#39;List&lt;T&gt;&#39; \u2014 \u6771\u4eac \ud83d\ude42 x < y';
const expected = 'Caf\u00e9 & cr\u00e8me: "1 \u2039 2", \'List\u2039T\u203a\' \u2014 \u6771\u4eac \ud83d\ude42 x \u2039 y';

for (const [name, options] of [
  ['primary', { primary: async () => [{ title: 'Q&amp;A <b>notes</b>', url: 'https://example.com/a',
    description: 'already decoded', rawDescription: formatted }] }],
  ['fallback', { primary: async () => { throw Error('limited'); },
    fetchImpl: async () => Response.json({ query: { search: [{ title: 'Q&A notes', snippet: formatted }] } }) }],
]) test(`${name} snippets reach the tool result consumer as plain text`, async () => {
  const [row] = throughTransport(await searchPublic('example', { decodeEntities, ...options })).results;
  assert.equal(row.title, 'Q&A notes');
  assert.equal(row.snippet, expected);
  assert.doesNotMatch(row.title + row.snippet, /[<>]/);
});

test('encoded formatting stays literal text and is never turned back into markup', async () => {
  const { results } = await searchPublic('example', { decodeEntities, primary: async () => [
    { title: '&lt;em&gt;literal&lt;/em&gt;', url: 'https://example.com/', snippet: '&amp;lt;once&amp;gt;' },
  ] });
  assert.equal(results[0].title, '\u2039em\u203aliteral\u2039/em\u203a');
  assert.equal(results[0].snippet, '&lt;once&gt;');
});

test('result text, count and addresses stay bounded', async () => {
  const row = url => ({ title: 't'.repeat(600), url, snippet: 'a'.repeat(2047) + '\ud83d\ude42' });
  const { results } = await searchPublic('example', { decodeEntities, primary: async () => [
    row('ftp://example.com/'), row('https://user:pw@example.com/'), row('not a url'), null,
    row('https://example.com/' + 'p'.repeat(2048)), row('https://example.com/a b?q=<x>'),
    ...Array.from({ length: 8 }, () => row('http://example.com/')),
  ] });
  assert.deepEqual(results.map(item => item.url),
    ['https://example.com/a%20b?q=%3Cx%3E', 'http://example.com/', 'http://example.com/']);
  assert.equal(results[0].title.length, 512);
  assert.equal(results[0].snippet, 'a'.repeat(2047));
});
