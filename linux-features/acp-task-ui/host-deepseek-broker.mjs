// Only the parent holds the real key. The native harness and its shell see a
// non-secret placeholder and a Unix-socket bridge to this bounded Messages API.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { performance } from 'node:perf_hooks';
import { constants } from 'node:fs';
import { chmod, lstat, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createDeepSeekUpstream } from './host-deepseek-upstream.mjs';
import { createLiveUsageCompanion } from './host-live-usage-companion.mjs';
import { validDeepSeekProviderHeaders } from './host-deepseek-custom-providers.mjs';
import { TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';
// Reference version for advisory reporting of the installed CLI.
export const DEEPSEEK_CLI_VERSION = TESTED_ACP_VERSIONS.deepseek.cli;
// The Desktop package's own CUA Node. The staged CLI closure keeps its pinned
// tree digest; only the executable that runs it is the packaged Desktop Node.
export const DEEPSEEK_MESSAGES_URL = 'https://api.deepseek.com/anthropic/v1/messages';
export const DEEPSEEK_MAX_OUTPUT_TOKENS = 393216;
// The harness defaults to eight live teammates. Leave room for their lead's
// request while retaining a finite per-session provider-connection limit.
export const DEEPSEEK_MAX_CONCURRENT_REQUESTS = 9;

// The native ACP catalog owns the available model and effort choices. Keep
// their wire values bounded here and bind requests to the selected values.
export function isDeepSeekSelectionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value);
}

// The observed usage of one provider request is recorded in the child's own
// home, so the host can read the token split the provider reported without
// the harness ever seeing it. The file is bounded in both directions: a
// request that cannot be recorded never changes what the client receives.
export const DEEPSEEK_USAGE_FILE = 'usage.jsonl';
const USAGE_MAX_BYTES = 256 * 1024;
// The usage records keep this much room for the truncation marker, so the
// marker always fits inside the bound and the file never grows past it.
const USAGE_TRUNCATION_RESERVE_BYTES = 256;
const USAGE_MAX_EVENT_BYTES = 64 * 1024;
// An Anthropic-format event stream separates its events with a blank line.
// Both the LF and the CRLF framing are accepted, because a provider that
// emits CRLF would otherwise leave every usage event unread.
const EVENT_BOUNDARY = /\r?\n\r?\n/;

// Scan the selected provider's event stream for its usage block.
//
// The provider reports the prompt side in `message_start` and the completion
// side in `message_delta`. The scan never changes the bytes that reach the
// client: the stream is copied through unchanged and only a bounded copy of
// the event text is inspected. A stream that carries no usage block leaves
// every count absent instead of reporting a zero.
export function createDeepSeekUsageScanner(api = 'anthropic-messages') {
  const usage = { input_tokens: null, output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null,
    prompt_total_tokens: null, reasoning_tokens: null };
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const take = (text) => {
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let record;
      try { record = JSON.parse(payload); } catch { continue; }
      const block = (api === 'openai-responses' && record?.response?.usage && typeof record.response.usage === 'object')
        ? record.response.usage
        : (record && typeof record === 'object' && record.usage && typeof record.usage === 'object')
        ? record.usage
        : (record && typeof record === 'object' && record.message && typeof record.message === 'object'
          && record.message.usage && typeof record.message.usage === 'object') ? record.message.usage : null;
      if (!block) continue;
      if (api === 'openai-completions' || api === 'openai-responses') {
        // OpenAI-format input already includes cached tokens. Only publish an
        // uncached remainder when the provider also reported the cache split.
        const total = api === 'openai-completions' ? block.prompt_tokens : block.input_tokens;
        const cached = api === 'openai-completions' ? block.prompt_tokens_details?.cached_tokens
          : block.input_tokens_details?.cached_tokens;
        const output = api === 'openai-completions' ? block.completion_tokens : block.output_tokens;
        const reasoning = api === 'openai-completions' ? block.completion_tokens_details?.reasoning_tokens
          : block.output_tokens_details?.reasoning_tokens;
        if (Number.isSafeInteger(total) && total >= 0) {
          usage.prompt_total_tokens = total;
          usage.input_tokens = Number.isSafeInteger(cached) && cached >= 0 && cached <= total ? total - cached : null;
          usage.cache_read_input_tokens = usage.input_tokens === null ? null : cached;
        }
        if (Number.isSafeInteger(output) && output >= 0) usage.output_tokens = output;
        if (Number.isSafeInteger(reasoning) && reasoning >= 0 &&
            (usage.output_tokens === null || reasoning <= usage.output_tokens)) usage.reasoning_tokens = reasoning;
        continue;
      }
      for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
        const value = block[key];
        if (Number.isInteger(value) && value >= 0) usage[key] = value;
      }
      // The Anthropic-format completion count carries its thinking inside
      // `output_tokens`, and the schema names no separate count. A provider
      // that does report one puts it under `output_tokens_details.thinking_tokens`,
      // which is the field the Claude route already reads. A provider that
      // reports none leaves the count absent: the thinking is never derived by
      // subtracting from the output count.
      const thinking = block.output_tokens_details?.thinking_tokens;
      if (Number.isInteger(thinking) && thinking >= 0) usage.reasoning_tokens = thinking;
      // A completion count that cannot hold the thinking count already
      // published withdraws it, so the record never reports a reasoning count
      // the output cannot contain.
      if (usage.reasoning_tokens !== null && usage.output_tokens !== null &&
          usage.reasoning_tokens > usage.output_tokens) usage.reasoning_tokens = null;
    }
  };
  return Object.freeze({
    usage,
    push(chunk) {
      buffer += decoder.write(chunk);
      // Complete events are read before the cap applies. One large chunk can
      // carry a whole event stream, and the prompt side of the usage block
      // arrives in its first event, so truncating first would silently lose
      // the input and cache counts.
      let match;
      while ((match = EVENT_BOUNDARY.exec(buffer)) !== null) {
        take(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
      }
      // Only the unfinished remainder is bounded, so a complete event is never
      // dropped because a later chunk happened to be large.
      if (buffer.length > USAGE_MAX_EVENT_BYTES) buffer = buffer.slice(-USAGE_MAX_EVENT_BYTES);
    },
    flush() {
      buffer += decoder.end();
      if (buffer.trim()) take(buffer);
      buffer = '';
    },
  });
}

export async function startDeepSeekBroker({ socketPath, key, modelId = null, customRoute = null,
  effortId = null, maxRequests = null, maxOutputTokens = 4096,
  maxBodyBytes = 8 * 1024 * 1024, fetchUpstream = null, reserveRequest = () => true,
  usageRoot = null } = {}) {
  if (!socketPath?.startsWith('/') || Buffer.byteLength(socketPath) > 103 ||
      typeof key !== 'string' || (!key && customRoute === null) || /[\r\n\0]/.test(key) ||
      modelId !== null && !isDeepSeekSelectionId(modelId) ||
      effortId !== null && !isDeepSeekSelectionId(effortId) ||
      (maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 0)) ||
      !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 ||
      customRoute === null && maxOutputTokens > DEEPSEEK_MAX_OUTPUT_TOKENS ||
      !Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 8 * 1024 * 1024 ||
      typeof reserveRequest !== 'function' || fetchUpstream !== null && typeof fetchUpstream !== 'function' ||
      customRoute !== null && (!customRoute || typeof customRoute !== 'object' ||
        !/^[a-z][a-z0-9-]{0,79}$/u.test(customRoute.providerId ?? '') ||
        !['openai-completions', 'openai-responses', 'anthropic-messages'].includes(customRoute.api) ||
        customRoute.maxTokensField !== undefined && (customRoute.api !== 'openai-completions' ||
          !['max_tokens', 'max_completion_tokens'].includes(customRoute.maxTokensField)) ||
        typeof customRoute.endpoint !== 'string' || !validDeepSeekProviderHeaders(customRoute.headers) ||
        !isDeepSeekSelectionId(modelId)) ||
      usageRoot !== null && (typeof usageRoot !== 'string' || !path.isAbsolute(usageRoot) ||
        usageRoot.length > 4096 || usageRoot !== path.resolve(usageRoot))) {
    throw new TypeError('DeepSeek broker requires exact credentials, route and finite bounds');
  }
  const endpoint = customRoute?.endpoint ?? DEEPSEEK_MESSAGES_URL;
  const upstreamTransport = fetchUpstream === null ? await createDeepSeekUpstream({ endpoint }) : null;
  fetchUpstream ??= upstreamTransport.fetchUpstream;
  const peers = new Set(), active = new Set();
  const counts = { requests: 0, rejected: 0, completed: 0, upstreamErrors: 0 };
  let closing = false, settling = false, closePromise, pendingReservations = 0, promptRequests = 0;
  const revokeRequests = () => {
    closing = true;
    upstreamTransport?.revoke();
    for (const abort of active) abort.abort();
    return { revoked: true, activeRequests: active.size };
  };
  // Let accepted traffic drain at a prompt boundary while denying new
  // requests. Abort lingering traffic, then verify it actually unwound.
  const settleQuiescence = async (timeoutMs = 0, onQuiescent = null) => {
    if (settling) throw Error('DEEPSEEK_PROMPT_BOUNDARY_BUSY');
    settling = true;
    const drain = async () => {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      while ((active.size || pendingReservations) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return !(active.size || pendingReservations);
    };
    try {
      let aborted = 0;
      if (!await drain()) {
        aborted = active.size;
        for (const abort of active) abort.abort();
        if (!await drain()) return { quiescent: false, aborted };
      }
      const value = typeof onQuiescent === 'function' ? await onQuiescent() : undefined;
      return { quiescent: true, aborted, ...(typeof onQuiescent === 'function' ? { value } : {}) };
    } finally { settling = false; }
  };
  const deny = (response, code) => {
    counts.rejected++;
    response.writeHead(code, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { type: 'permission_error', message: 'DeepSeek broker refused this request' } }));
  };
  // Record the usage the provider reported for one request.
  //
  // The record is appended to the host's own usage directory. A failure to
  // record is never a failure of the request: the client still receives
  // exactly the bytes the provider sent, and the usage simply stays absent.
  //
  // The path is opened without following a symlink, and the opened handle is
  // confirmed to be a regular file before anything is written. A path that
  // was replaced by a link, a FIFO or a directory therefore cannot redirect
  // the host's write, and the write itself goes through the descriptor, so a
  // later replacement of the path cannot move it either.
  //
  // The file is bounded. When the bound is reached the recorded usage stops
  // being complete, so the broker leaves a truncation marker in the file
  // instead of dropping the request silently: the reader honors the marker
  // and yields no artifact rather than a total that is missing the requests
  // that no longer fit.
  let usageTruncated = false;
  // The running request publishes its prompt side until it ends.
  //
  // The settled record is written when a request ends, so a request that runs
  // for minutes would leave the panel with nothing to show for the whole
  // time. The companion names the request that is still running, which the
  // provider reports as soon as the request starts.
  const live = createLiveUsageCompanion({ usageRoot });
  const recordUsage = async (usage, durationMs, at) => {
    if (usageRoot === null) return;
    // A response without any measured count is not evidence. Recording it
    // would spend the bounded file on empty lines and could stop a later
    // real record from ever being written.
    const measured = usage && Object.values(usage)
      .some(count => Number.isInteger(count) && count >= 0);
    if (!measured) return;
    const line = JSON.stringify({ usage, durationMs, at }) + '\n';
    let handle = null;
    try {
      // The usage directory is host-owned and is not part of any mount the
      // harness can write. It is still opened without following a link, so a
      // replaced path stays unusable rather than becoming a write target.
      const directory = await open(usageRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      await directory.close();
      handle = await open(path.join(usageRoot, DEEPSEEK_USAGE_FILE),
        constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        0o600);
      const info = await handle.stat();
      if (!info.isFile()) return;
      // A record with a second name is not a record this broker created. The
      // usage directory is host-owned and the harness cannot reach it, so a
      // link there is never legitimate and the write is refused rather than
      // landing in a file the harness names.
      if (info.nlink > 1) return;
      // The marker always has room: the usage records keep a small reserve
      // for it, so the file never grows past the bound.
      if (info.size + Buffer.byteLength(line) + USAGE_TRUNCATION_RESERVE_BYTES > USAGE_MAX_BYTES) {
        if (!usageTruncated) {
          usageTruncated = true;
          await handle.write(JSON.stringify({ truncated: true, at }) + '\n');
        }
        return;
      }
      await handle.write(line);
    } catch {
      // No usage file is no evidence rather than a failed request.
    } finally {
      await handle?.close().catch(() => {});
    }
  };
  const customPath = customRoute === null ? null : `/custom/${encodeURIComponent(customRoute.providerId)}` +
    (customRoute.api === 'openai-completions' ? '/chat/completions' :
      customRoute.api === 'openai-responses' ? '/responses' : '/v1/messages');
  const server = createServer(async (request, response) => {
    if (closing || settling || request.method !== 'POST' || request.url !== (customPath ?? '/v1/messages')) return deny(response, 403);
    if (active.size >= DEEPSEEK_MAX_CONCURRENT_REQUESTS) return deny(response, 429);
    const abort = new AbortController();
    active.add(abort);
    response.on('close', () => { if (!response.writableEnded) abort.abort(); });
    // One provider request is one record. A stream that ends normally and a
    // stream that fails or is abandoned both write it, but only once.
    const scanner = createDeepSeekUsageScanner(customRoute?.api);
    let usageRecorded = false;
    let startedAt = null;
    // The running request publishes its prompt side until it ends.
    let liveEntry = null;
    const recordOnce = async () => {
      if (usageRecorded) return;
      usageRecorded = true;
      try {
        // The request leaves the live companion before the settled record is
        // written, so a reader never counts the same request on both sides.
        await live.end(liveEntry);
        await recordUsage(scanner.usage,
          startedAt === null ? 0 : Math.round(performance.now() - startedAt), Date.now());
      } catch {}
    };
    try {
      const chunks = []; let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > maxBodyBytes) return deny(response, 413);
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks)); } catch { return deny(response, 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return deny(response, 400);
      if (closing || settling || abort.signal.aborted) return deny(response, 403);
      const effort = body.thinking?.type === 'disabled' ? 'off' : body.output_config?.effort ?? 'high';
      const limitFields = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'];
      const acceptedLimits = customRoute?.api === 'openai-responses' ? ['max_output_tokens']
        : customRoute?.api === 'openai-completions' ? ['max_tokens', 'max_completion_tokens'] : ['max_tokens'];
      if (customRoute !== null && !acceptedLimits.some(field => Object.hasOwn(body, field))) {
        // Honor a configured Chat compatibility field; otherwise use the
        // common format for the selected API and the selected model's bound.
        const field = customRoute.api === 'openai-responses' ? 'max_output_tokens'
          : customRoute.api === 'openai-completions' ? customRoute.maxTokensField ?? 'max_tokens' : 'max_tokens';
        body[field] = maxOutputTokens;
      }
      const requestedLimits = customRoute === null ? [body.max_tokens]
        : limitFields.filter(field => Object.hasOwn(body, field)).map(field => body[field]);
      if (!isDeepSeekSelectionId(body.model) || modelId !== null && body.model !== modelId ||
          customRoute === null && effortId !== null && effort !== effortId ||
          requestedLimits.some(limit => !Number.isSafeInteger(limit) || limit < 1 || limit > maxOutputTokens) ||
          body.stream !== true || Object.hasOwn(body, 'dsh_session_log') ||
          (maxRequests !== null && promptRequests + pendingReservations >= maxRequests)) {
        return deny(response, 403);
      }
      pendingReservations++;
      let reserved;
      try { reserved = await reserveRequest(); }
      finally { pendingReservations--; }
      // Cancellation or prompt settlement can start while a reservation is
      // pending. Recheck immediately before the upstream request starts.
      if (reserved !== true || closing || settling || abort.signal.aborted) return deny(response, 403);
      counts.requests++;
      promptRequests++;
      // The measured window covers the whole provider request: connecting,
      // queueing and the time to the first token. A timer that started after
      // the response headers arrived would report a request rate far above
      // what the client actually waited for.
      startedAt = performance.now();
      // The request joins the live companion as soon as it starts, so the
      // panel can show the prompt side the provider reports next.
      liveEntry = live.begin(scanner.usage, startedAt);
      const headers = customRoute === null
        ? { 'content-type': 'application/json', accept: 'text/event-stream',
          'anthropic-version': '2023-06-01', 'x-api-key': key }
        : { 'content-type': 'application/json', accept: 'text/event-stream',
          ...(customRoute.headers ?? {}),
          ...(key ? customRoute.api === 'anthropic-messages' ? { 'x-api-key': key } : { authorization: `Bearer ${key}` } : {}),
          ...(customRoute.api === 'anthropic-messages' ? { 'anthropic-version': '2023-06-01' } : {}) };
      const upstream = await fetchUpstream(endpoint, {
        method: 'POST', redirect: 'error', signal: abort.signal,
        headers,
        body: JSON.stringify(body),
      });
      if (closing || abort.signal.aborted) {
        await upstream.body?.cancel();
        return deny(response, 403);
      }
      if (!upstream.ok || !upstream.body) {
        counts.upstreamErrors++;
        await upstream.body?.cancel();
        return deny(response, upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502);
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      // The provider's stream is copied through unchanged. The scan only reads
      // a bounded copy of the same bytes, so the client still receives
      // exactly what the provider sent.
      await new Promise((resolve, reject) => {
        const stream = Readable.fromWeb(upstream.body);
        stream.on('error', reject); response.on('error', reject);
        response.on('close', () => {
          if (response.writableFinished) return resolve();
          // A client that goes away ends the upstream read with it. The
          // rejection below is what records what the provider had already
          // billed, so a cancelled turn is not reported as no usage at all.
          stream.destroy();
          reject(Error('DeepSeek response closed'));
        });
        response.on('finish', resolve);
        stream.on('data', (chunk) => {
          scanner.push(chunk);
          // The provider reports the prompt side with the first event of the
          // stream. The companion is published when that side changes, so the
          // running request shows what it has been charged so far.
          void live.update(liveEntry);
          if (!response.write(chunk)) stream.pause();
        });
        response.on('drain', () => stream.resume());
        stream.on('end', async () => {
          scanner.flush();
          // The record is written before the response ends, so a client that
          // has seen the whole answer can already read the usage it caused.
          await recordOnce();
          response.end();
        });
      });
      counts.completed++;
    } catch {
      counts.upstreamErrors++;
      // The provider may already have billed the tokens the stream carried
      // before it failed or the client left. The counts the completed events
      // carried are recorded, so a failed or cancelled turn is not reported as
      // no usage at all.
      await recordOnce();
      // Never forward an exception or provider body: either can contain secrets.
      if (!response.headersSent) deny(response, 502); else response.destroy();
    } finally {
      active.delete(abort);
      // A request that never reached the provider, or one that ended without
      // a record, leaves the live companion.
      await live.end(liveEntry);
    }
  });
  server.maxConnections = 16;
  server.on('connection', peer => { peers.add(peer); peer.on('close', () => peers.delete(peer)); });
  let identity;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject); server.listen(socketPath, resolve);
    });
    await chmod(socketPath, 0o600);
    identity = await lstat(socketPath);
  } catch {
    await upstreamTransport?.close();
    for (const peer of peers) peer.destroy();
    await new Promise(resolve => server.close(() => resolve()));
    throw new Error('DeepSeek broker could not establish its private socket');
  }
  return Object.freeze({
    snapshot: () => ({ ...counts, maxOutputTokens, promptRequests, maxRequestsPerPrompt: maxRequests,
      activeRequests: active.size, peers: peers.size,
      ...(upstreamTransport ? { upstream: upstreamTransport.snapshot() } : {}) }),
    resetPromptRequests() {
      if (closing || active.size || pendingReservations) throw Error('DEEPSEEK_PROMPT_NOT_QUIESCENT');
      promptRequests = 0;
    },
    revokeRequests,
    settleQuiescence,
    close() {
      return closePromise ??= (async () => {
        revokeRequests();
        for (const peer of peers) peer.destroy();
        await new Promise(resolve => server.close(resolve));
        const deadline = Date.now() + 5000;
        while ((active.size || peers.size) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
        if (active.size || peers.size) throw new Error('DeepSeek broker still owns active requests or peers');
        const upstream = await upstreamTransport?.close();
        const now = await lstat(socketPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
        if (now && (!now.isSocket() || now.dev !== identity.dev || now.ino !== identity.ino)) {
          throw new Error('DeepSeek broker socket identity changed; cleanup held');
        }
        if (now) await unlink(socketPath);
        return { closed: true, socketRemoved: true, ...counts, activePeers: peers.size,
          ...(upstream ? { upstream } : {}) };
      })();
    },
  });
}
