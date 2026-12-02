// The in-flight measurement a route publishes beside its settled usage.
//
// A route that proxies the provider request knows the prompt side of a
// running request: the provider reports the input and cache counts with the
// first event of its stream. The settled record is only written when the
// request ends, so a request that runs for minutes would leave the panel with
// nothing to show for the whole time. The companion names the requests that
// are still running, so the panel can show what the running request has been
// charged so far.
//
// Only the prompt side is published. The provider reports the completion count
// when the request ends, so a count read before that is a placeholder rather
// than a measurement, and it stays with the settled record.
//
// The companion is written into a host-owned directory that the harness cannot
// reach, so a guest can neither forge nor replace a measurement. The file is
// replaced in one step, so a reader never sees a half-written record, and it
// leaves the directory as soon as no request is running.
import { constants } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export const LIVE_USAGE_FILE = 'live.json';

// The prompt side of one running request, as the provider reported it.
function promptSide(entry) {
  return `${entry.usage.input_tokens}/${entry.usage.cache_read_input_tokens}/${entry.usage.cache_creation_input_tokens}`;
}

// Create the companion for one route's usage directory.
//
// A route with no usage directory publishes nothing: the in-progress
// measurement is then simply absent, and the settled record stays the only
// evidence the panel has.
export function createLiveUsageCompanion({ usageRoot = null, file = LIVE_USAGE_FILE,
  clock = () => performance.now(), now = () => Date.now() } = {}) {
  if (usageRoot !== null && (typeof usageRoot !== 'string' || !path.isAbsolute(usageRoot) ||
      usageRoot.length > 4096 || usageRoot !== path.resolve(usageRoot))) {
    throw new TypeError('Live usage companion requires an absolute usage root');
  }
  if (typeof file !== 'string' || file.length === 0 || file.length > 128 ||
      file === '.' || file === '..' || file.includes('/') || file.includes('\\')) {
    throw new TypeError('Live usage companion requires a plain file name');
  }
  // The requests that are still running.
  const inFlight = new Map();
  let sequence = 0;
  const writeCompanion = async () => {
    if (usageRoot === null) return;
    const requests = [];
    for (const entry of inFlight.values()) {
      requests.push({
        usage: {
          input_tokens: entry.usage.input_tokens,
          cache_read_input_tokens: entry.usage.cache_read_input_tokens,
          cache_creation_input_tokens: entry.usage.cache_creation_input_tokens,
        },
        elapsedMs: Math.round(clock() - entry.startedAt),
      });
    }
    const payload = JSON.stringify({ at: now(), requests }) + '\n';
    const target = path.join(usageRoot, file);
    const temporary = path.join(usageRoot, `.${file}.${process.pid}.${sequence++}`);
    try {
      // The usage directory is host-owned and is not part of any mount the
      // harness can write. It is still opened without following a link, so a
      // replaced path stays unusable rather than becoming a write target.
      const directory = await open(usageRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      await directory.close();
      // No request is running, so there is no live measurement to publish and
      // the companion leaves the directory.
      if (requests.length === 0) {
        await unlink(target);
        return;
      }
      const handle = await open(temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.write(payload); }
      finally { await handle.close(); }
      // The rename replaces the companion in one step, so a reader never sees
      // a half-written record.
      await rename(temporary, target);
    } catch {
      // No companion is no in-progress measurement, never a failed request.
      await unlink(temporary).catch(() => {});
    }
  };
  // The publishes are serialized. A publish that was started while a request
  // was running must never land after the publish that retired it, or the
  // companion would come back with an ended request in it.
  let chain = Promise.resolve();
  const publish = () => {
    chain = chain.then(() => writeCompanion(), () => writeCompanion());
    return chain;
  };
  return Object.freeze({
    // Register a running request. The usage object is the scanner's own
    // counts, so it keeps reporting the provider's latest numbers.
    begin(usage, startedAt) {
      const entry = { usage, startedAt, published: null };
      inFlight.set(entry, entry);
      return entry;
    },
    // Publish the request when the provider's prompt side changed. The
    // completion count is never published: it belongs to the settled record.
    async update(entry) {
      if (!entry || !inFlight.has(entry)) return;
      const prompt = promptSide(entry);
      if (prompt === entry.published) return;
      entry.published = prompt;
      await publish();
    },
    // Retire a request. The request leaves the companion before its settled
    // record is written, so a reader never counts one request on both sides.
    async end(entry) {
      if (!entry || !inFlight.delete(entry)) return false;
      await publish();
      return true;
    },
    get running() { return inFlight.size; },
  });
}
