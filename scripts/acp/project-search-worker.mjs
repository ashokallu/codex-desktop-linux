import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { createRequire } from 'node:module';
import { BlockList, isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const privateIpv4 = new BlockList(), privateIpv6 = new BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
  ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]])
  privateIpv4.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 128], ['::1', 128], ['::ffff:0:0', 96],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]])
  privateIpv6.addSubnet(address, prefix, 'ipv6');

// The worker has network but no credentials or project mount. Pin each DNS
// result to the connection and reject local destinations, including redirects.
export async function fetchPublicPage(input, { resolve = lookup, request = https.request } = {}, redirects = 0) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || redirects > 3)
    throw Error('PUBLIC_HTTPS_URL_REQUIRED');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = isIP(hostname);
  const addresses = literalFamily ? [{ address: hostname, family: literalFamily }]
    : await resolve(hostname, { all: true, verbatim: true });
  if (!Array.isArray(addresses) || !addresses.length || addresses.some(({ address, family }) =>
    ![4, 6].includes(family) || isIP(address) !== family ||
      (family === 4 ? privateIpv4.check(address, 'ipv4') : privateIpv6.check(address, 'ipv6'))))
    throw Error('PUBLIC_HTTPS_ADDRESS_REQUIRED');
  const chosen = addresses[0];
  const response = await new Promise((resolveResponse, reject) => {
    const req = request(url, { method: 'GET', headers: { accept: 'text/html, text/plain, application/json, application/xml' },
      lookup: (_name, options, done) => options?.all ? done(null, [chosen]) : done(null, chosen.address, chosen.family) }, resolveResponse);
    req.once('error', reject);
    req.setTimeout(10_000, () => req.destroy(Error('PUBLIC_HTTPS_TIMEOUT')));
    req.end();
  });
  if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
    response.resume();
    return fetchPublicPage(new URL(response.headers.location, url).href, { resolve, request }, redirects + 1);
  }
  const contentType = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('text/') && !['application/json', 'application/xml', 'application/xhtml+xml'].includes(contentType)) {
    response.resume();
    throw Error('PUBLIC_HTTPS_TEXT_REQUIRED');
  }
  const chunks = []; let bytes = 0, truncated = false;
  for await (const chunk of response) {
    const data = Buffer.from(chunk), take = Math.min(data.length, 12_000 - bytes);
    if (take > 0) { chunks.push(data.subarray(0, take)); bytes += take; }
    if (take < data.length || bytes === 12_000) { truncated = true; response.destroy(); break; }
  }
  const content = Buffer.concat(chunks).toString('utf8').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  return { url: url.href, status: response.statusCode, contentType, content, truncated };
}

const require = createRequire('/opt/acp-tool-deps/package.json');
// The research worker carries the same result boundary. Each worker is mounted
// into its sandbox as a single file, so neither can import it from the other.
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
async function duckDuckGo(query) {
  const { search, SafeSearchType } = require('duck-duck-scrape');
  const result = await search(query, { safeSearch: SafeSearchType.MODERATE }, {
    open_timeout: 5000, response_timeout: 10000, read_timeout: 10000, follow_max: 0,
  });
  return result.results;
}
export async function searchPublic(query, { primary = duckDuckGo, decodeEntities = decodeHtmlEntities } = {}) {
  return { engine: 'DuckDuckGo', results: safeResults(await primary(query), decodeEntities) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const query = process.argv[2];
  try {
    const result = /^https:\/\//i.test(query) ? await fetchPublicPage(query) : await searchPublic(query);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    process.stdout.write(JSON.stringify({ error: 'Public web search or page retrieval failed; no automatic retry.' }) + '\n');
    process.exitCode = 1;
  }
}
