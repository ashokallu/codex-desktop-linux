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

async function search(query) {
  const require = createRequire('/opt/acp-tool-deps/package.json');
  const { search: duckSearch, SafeSearchType } = require('duck-duck-scrape');
  const result = await duckSearch(query, { safeSearch: SafeSearchType.MODERATE }, {
    open_timeout: 5000, response_timeout: 10000, read_timeout: 10000, follow_max: 0,
  });
  const results = result.results.slice(0, 8).flatMap(row => {
    try {
      const url = new URL(row.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return [];
      return [{ title: String(row.title).slice(0, 512), url: url.href.slice(0, 2048),
        snippet: String(row.description).slice(0, 2048) }];
    } catch { return []; }
  });
  return { engine: 'DuckDuckGo', results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const query = process.argv[2];
  try {
    const result = /^https:\/\//i.test(query) ? await fetchPublicPage(query) : await search(query);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    process.stdout.write(JSON.stringify({ error: 'Public web search or page retrieval failed; no automatic retry.' }) + '\n');
    process.exitCode = 1;
  }
}
