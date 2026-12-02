#!/usr/bin/env node
// Search only inspected files and suppress an oversized or stale result.
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { checkedFile, fingerprint, isPrivateEvidence } from './read-bounded.mjs';

const LIMIT = 16 * 1024;
async function main([pattern, ...files]) {
  if (typeof pattern !== 'string' || !pattern || Buffer.byteLength(pattern) > 512 || files.length < 1 || files.length > 32)
    throw Error('Usage: search-bounded.mjs PATTERN INSPECTED_FILE [INSPECTED_FILE ...]');
  const checked = [];
  try {
    for (const file of files) {
      const entry = await checkedFile(file);
      checked.push(entry);
      if (await isPrivateEvidence(entry.canonical)) throw Error('Private evidence must be filtered inside the tool wrapper');
      let witness;
      try { witness = JSON.parse(await fs.readFile(entry.witness, 'utf8')); } catch { witness = null; }
      if (witness?.fingerprint !== fingerprint(entry.stat)) throw Error('Inspect every unchanged file before searching');
    }
    const result = spawnSync('rg', ['--no-heading', '--line-number', '--max-columns', '300', '--max-count', '20',
      '--regexp', pattern, '--', ...checked.map(entry => entry.canonical)], { maxBuffer: LIMIT + 1 });
    if (result.error || result.stdout.length > LIMIT || result.stderr.length > LIMIT)
      throw Error('Search output is unavailable or too large; narrow the search');
    if (result.status !== 0 && result.status !== 1) throw Error('Search failed; check the pattern');
    for (const entry of checked) {
      const opened = await entry.handle.stat({ bigint: true });
      const current = await fs.stat(entry.canonical, { bigint: true });
      if (fingerprint(opened) !== fingerprint(entry.stat) || fingerprint(current) !== fingerprint(entry.stat))
        throw Error('A searched file changed; inspect it again');
    }
    if (result.stdout.length) process.stdout.write(result.stdout);
    process.stderr.write('Search limited to 20 matches per file.\n');
  } finally { await Promise.all(checked.map(entry => entry.handle.close())); }
}
main(process.argv.slice(2)).catch(error => {
  process.stderr.write(`search-bounded: ${error.message}\n`);
  process.exitCode = 1;
});
