// Public research only. The parent owns the turn lease and kills this worker
// on cancellation. Neither search service receives credentials.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire('/opt/acp-tool-deps/package.json');
function safeResults(rows) {
  return rows.slice(0, 8).flatMap(row => {
    try {
      const url = new URL(row.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return [];
      return [{ title: String(row.title).slice(0, 512), url: url.href.slice(0, 2048),
        snippet: String(row.description ?? row.snippet ?? '').slice(0, 2048) }];
    } catch { return []; }
  });
}
async function defaultPrimary(query) {
  const { search, SafeSearchType } = require('duck-duck-scrape');
  const result = await search(query, { safeSearch: SafeSearchType.MODERATE }, {
    open_timeout: 2000, response_timeout: 3000, read_timeout: 3000, follow_max: 0,
  });
  if (!Array.isArray(result?.results)) throw Error('SEARCH_INVALID');
  return safeResults(result.results);
}
async function wikipedia(query, fetchImpl) {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.search = new URLSearchParams({ action: 'query', list: 'search', format: 'json', srsearch: query, srlimit: '8' }).toString();
  const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'user-agent': 'CodexDesktopACP/1.0 public research' } });
  if (!response.ok || !response.body) throw Error('SEARCH_UNAVAILABLE');
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 256 * 1024) throw Error('SEARCH_RESULT_TOO_LARGE');
    chunks.push(Buffer.from(chunk));
  }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(result?.query?.search)) throw Error('SEARCH_INVALID');
  return safeResults(result.query.search.map(row => ({ title: row.title,
    url: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(String(row.title).replaceAll(' ', '_')),
    snippet: String(row.snippet ?? '').replace(/<[^>]*>/g, '') })));
}
export async function searchPublic(query, { primary = defaultPrimary, fetchImpl = fetch, primaryTimeoutMs = 4000 } = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 512 || /[\x00-\x1f]/.test(query) ||
      typeof primary !== 'function' || typeof fetchImpl !== 'function' || !Number.isSafeInteger(primaryTimeoutMs) ||
      primaryTimeoutMs < 1 || primaryTimeoutMs > 4000) throw Error('SEARCH_ARGUMENT_INVALID');
  let timer;
  try {
    const results = await Promise.race([primary(query), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('SEARCH_TIMED_OUT')), primaryTimeoutMs);
    })]);
    if (!Array.isArray(results)) throw Error('SEARCH_INVALID');
    return { engine: 'DuckDuckGo', results };
  } catch {
    try { return { engine: 'Wikipedia (fallback)', results: await wikipedia(query, fetchImpl) }; }
    catch { throw Error('SEARCH_UNAVAILABLE'); }
  } finally { clearTimeout(timer); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await searchPublic(process.argv[2]);
    process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0));
  } catch {
    process.stdout.write(JSON.stringify({ error: 'Search unavailable, timed out, or rate limited.' }) + '\n', () => process.exit(1));
  }
}
