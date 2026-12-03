// Public research only. The parent owns the turn lease and kills this worker
// on cancellation. Neither search service receives credentials.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire('/opt/acp-tool-deps/package.json');
// html-entities is installed with duck-duck-scrape in the mounted tool tree.
const decodeHtmlEntities = text => require('html-entities').decode(text);

// Removes provider highlight markup so the text stays readable. This is not the
// safety boundary: plainText() decides which characters may leave the worker.
function withoutTags(html) {
  let text = '', kept = 0;
  for (let open = html.indexOf('<'); open !== -1; open = html.indexOf('<', open + 1)) {
    if (!/[A-Za-z/!?]/.test(html[open + 1] ?? '')) continue;
    let end = open + 1, quote = '';
    for (; end < html.length; end++) {
      if (quote) { if (html[end] === quote) quote = ''; }
      else if (html[end] === '"' || html[end] === "'") quote = html[end];
      else if (html[end] === '>') break;
    }
    if (end === html.length) break;
    text += html.slice(kept, open);
    kept = end + 1;
    open = end;
  }
  return text + html.slice(kept);
}
// Every external title and snippet is single-line plain text with no ASCII angle
// brackets, including those an entity decodes to, so no consumer can read it as
// markup. Literal comparisons and generics remain legible as single guillemets.
function plainText(value, limit, decodeEntities) {
  return decodeEntities(withoutTags(String(value ?? '').slice(0, 16 * 1024)))
    .replaceAll('<', '\u2039').replaceAll('>', '\u203a')
    .replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim()
    .slice(0, limit).replace(/[\ud800-\udbff]$/, '');
}
function publicUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    // A shortened address can name a different page, so an oversized one is dropped.
    return url.href.length > 2048 ? null : url.href;
  } catch { return null; }
}
function safeResults(rows, decodeEntities) {
  return rows.slice(0, 8).flatMap(row => {
    const url = publicUrl(row?.url);
    if (url === null) return [];
    return [{ title: plainText(row.title, 512, decodeEntities), url,
      snippet: plainText(row.rawDescription ?? row.description ?? row.snippet, 2048, decodeEntities) }];
  });
}
async function defaultPrimary(query) {
  const { search, SafeSearchType } = require('duck-duck-scrape');
  const result = await search(query, { safeSearch: SafeSearchType.MODERATE }, {
    open_timeout: 2000, response_timeout: 3000, read_timeout: 3000, follow_max: 0,
  });
  if (!Array.isArray(result?.results)) throw Error('SEARCH_INVALID');
  return result.results;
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
  return result.query.search.map(row => ({ title: row.title,
    url: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(String(row.title).replaceAll(' ', '_')),
    snippet: row.snippet }));
}
export async function searchPublic(query, { primary = defaultPrimary, fetchImpl = fetch, primaryTimeoutMs = 4000,
  decodeEntities = decodeHtmlEntities } = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 512 || /[\x00-\x1f]/.test(query) ||
      typeof primary !== 'function' || typeof fetchImpl !== 'function' || typeof decodeEntities !== 'function' ||
      !Number.isSafeInteger(primaryTimeoutMs) ||
      primaryTimeoutMs < 1 || primaryTimeoutMs > 4000) throw Error('SEARCH_ARGUMENT_INVALID');
  let timer;
  try {
    const results = await Promise.race([primary(query), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('SEARCH_TIMED_OUT')), primaryTimeoutMs);
    })]);
    if (!Array.isArray(results)) throw Error('SEARCH_INVALID');
    return { engine: 'DuckDuckGo', results: safeResults(results, decodeEntities) };
  } catch {
    try { return { engine: 'Wikipedia (fallback)', results: safeResults(await wikipedia(query, fetchImpl), decodeEntities) }; }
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
