// Desktop's custom catalog owns custom models; the native CLI owns OpenAI metadata.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const execute = promisify(execFile);
const maxBytes = 16 * 1024 * 1024;
const maxAge = 5 * 60 * 1000;

function models(catalog) {
  if (!Array.isArray(catalog?.models)) throw Error('Invalid catalog');
  const seen = new Set();
  for (const model of catalog.models) {
    if (!model || typeof model.slug !== 'string' || !model.slug || seen.has(model.slug)) throw Error('Invalid model IDs');
    seen.add(model.slug);
  }
  return catalog.models;
}

export function refreshCatalog(base, native, routing = { model_providers: {} }) {
  const original = models(base), current = models(native);
  if (!current.length || current.some(m => !Number.isSafeInteger(m.context_window) || m.context_window <= 0)) throw Error('Invalid native metadata');
  const mappings = routing.model_providers;
  if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings)) throw Error('Invalid routing');
  if (Object.values(mappings).some(v => typeof v !== 'string' || !v)) throw Error('Invalid provider IDs');
  const custom = new Set(Object.entries(mappings).filter(([, provider]) => provider !== 'openai').map(([slug]) => slug));
  const existing = new Set(original.map(m => m.slug));
  if ([...custom].some(slug => !existing.has(slug)) || current.some(m => custom.has(m.slug))) throw Error('Custom/native catalog conflict');
  return { ...base, models: [...current, ...original.filter(m => custom.has(m.slug))] };
}

// debug models may fill bundled instructions into otherwise identical remote rows.
// Require fresh native-cache provenance so its offline bundled fallback can never
// silently replace a newer service catalog.
export function freshNative(exported, cache, now = Date.now()) {
  const fetched = Date.parse(cache?.fetched_at);
  if (!Number.isFinite(fetched) || now - fetched > maxAge || fetched - now > 60000 ||
      typeof cache.client_version !== 'string' || !cache.client_version ||
      typeof cache.identity !== 'string' || !cache.identity) throw Error('Native cache is stale');
  const clean = value => models(value).map(({ base_instructions, ...metadata }) => metadata).sort((a, b) => a.slug.localeCompare(b.slug));
  if (!isDeepStrictEqual(clean(exported), clean(cache))) throw Error('Native export does not match cache');
  return { fetched_at: cache.fetched_at, client_version: cache.client_version, models: models(exported) };
}

async function readPrivateJson(file, optional = false, nativeCache = false) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    // The native CLI creates its non-secret metadata cache with the user's umask
    // (often 0664). It has just selected/validated that cache itself.
    if (!info.isFile() || info.uid !== process.getuid() || info.size > maxBytes ||
        (info.mode & (nativeCache ? 0o002 : 0o022))) throw Error('Unsafe catalog');
    return JSON.parse(await handle.readFile('utf8'));
  } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined;
    throw error;
  } finally { await handle?.close(); }
}

async function writeAtomic(file, value) {
  try {
    const existing = await fs.lstat(file);
    if (!existing.isFile() || existing.uid !== process.getuid() || (existing.mode & 0o077)) throw Error('Unsafe refresh output');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temp = file + '.' + randomUUID();
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}

export async function prepareCatalog({ cli, catalog, home, run = execute, now = Date.now,
  warn = message => console.error(message), timeout = 15000 }) {
  if (![cli, catalog, home].every(p => typeof p === 'string' && path.isAbsolute(p))) throw Error('Absolute catalog paths required');
  const base = await readPrivateJson(catalog);
  models(base);
  const routing = await readPrivateJson(path.join(home, 'desktop-model-providers.json'), true) ?? { model_providers: {} };
  // Invalid routing must not be disguised as an offline metadata refresh.
  const mappings = routing.model_providers;
  if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings) ||
      Object.values(mappings).some(p => typeof p !== 'string' || !p) ||
      Object.entries(mappings).some(([slug, p]) => p !== 'openai' && !base.models.some(m => m.slug === slug))) throw Error('Invalid routing');
  const directory = path.join(home, 'desktop-model-catalog');
  await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o077)) throw Error('Unsafe catalog cache');
  const snapshot = path.join(directory, 'openai.json');
  let native;
  try {
    const result = await run(cli, ['-c', 'model_provider="openai"', 'debug', 'models'], {
      timeout, maxBuffer: maxBytes, encoding: 'utf8', env: process.env,
    });
    native = freshNative(JSON.parse(result.stdout), await readPrivateJson(path.join(home, 'models_cache.json'), false, true), now());
    refreshCatalog(base, native, routing); // Validate preservation before publishing a snapshot.
    await writeAtomic(snapshot, native);
  } catch {
    native = await readPrivateJson(snapshot, true);
    warn('Desktop OpenAI model metadata refresh unavailable; retaining last-known limits. Retry by restarting Desktop when online.');
  }
  if (!native) return catalog;
  const output = path.join(directory, 'models.json');
  await writeAtomic(output, refreshCatalog(base, native, routing));
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const failed = () => {
    console.error('Desktop model catalog refresh failed; check catalog and routing files and their permissions.');
    process.exitCode = 78;
  };
  if (process.argv.length !== 5) failed();
  else prepareCatalog({ cli: process.argv[2], catalog: process.argv[3], home: process.argv[4] }).then(console.log, failed);
}
