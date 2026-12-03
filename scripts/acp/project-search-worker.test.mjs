import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fetchPublicPage, searchPublic } from './project-search-worker.mjs';
import { searchPublic as researchSearch } from './research-tools/project-search-worker.mjs';

function requestFixture(responses, seen) {
  return (url, options, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.end = () => {
      options.lookup(url.hostname, { all: true }, (error, addresses) => {
        assert.ifError(error);
        seen.push({ url: url.href, addresses });
      });
      const row = responses.shift();
      const response = Readable.from([row.body ?? '']);
      response.statusCode = row.status ?? 200;
      response.headers = row.headers ?? { 'content-type': 'text/plain' };
      queueMicrotask(() => callback(response));
    };
    return req;
  };
}

test('public page retrieval pins the resolved address and returns text', async () => {
  const seen = [];
  const result = await fetchPublicPage('https://example.com/docs', {
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: requestFixture([{ body: 'documentation' }], seen),
  });
  assert.equal(result.status, 200);
  assert.equal(result.content, 'documentation');
  assert.deepEqual(seen[0].addresses, [{ address: '93.184.216.34', family: 4 }]);
});

test('public page retrieval refuses local destinations, including redirects', async () => {
  let requests = 0;
  const request = (...args) => { requests++; return requestFixture([{ status: 302,
    headers: { location: 'https://127.0.0.1/private' } }], [])(...args); };
  const resolve = async () => [{ address: '93.184.216.34', family: 4 }];
  await assert.rejects(fetchPublicPage('https://127.0.0.1/', { resolve, request }), /ADDRESS_REQUIRED/);
  await assert.rejects(fetchPublicPage('https://example.com/', { resolve: async () => [{ address: '10.0.0.1', family: 4 }], request }), /ADDRESS_REQUIRED/);
  await assert.rejects(fetchPublicPage('https://example.com/', { resolve, request }), /ADDRESS_REQUIRED/);
  assert.equal(requests, 1);
});

test('search results carry the same plain-text boundary as the research worker', async () => {
  // Stands in for the decoder mounted with the tool tree.
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"' };
  const decodeEntities = text => text.replace(/&(amp|lt|gt|quot);/g, (_, name) => entities[name]);
  const rows = [
    { title: 'Q&amp;A <b>notes</b>', url: 'https://example.com/a', description: 'already decoded',
      rawDescription: '<b>Bold</b> &quot;1 &lt; 2&quot;\nand List&lt;T&gt; \u2014 \u6771\u4eac' },
    { title: 'Skipped', url: 'ftp://example.com/', description: 'not a web address' },
  ];
  const options = { primary: async () => rows, decodeEntities };
  const result = await searchPublic('example', options);
  assert.deepEqual(result, { engine: 'DuckDuckGo', results: [{ title: 'Q&A notes', url: 'https://example.com/a',
    snippet: 'Bold "1 \u2039 2" and List\u2039T\u203a \u2014 \u6771\u4eac' }] });
  assert.deepEqual(result, await researchSearch('example', options));
});
