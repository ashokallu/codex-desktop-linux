// Only the parent holds the real key. The native harness and its shell see a
// non-secret placeholder and a Unix-socket bridge to this bounded Messages API.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createMcodeUpstream } from './host-mcode-upstream.mjs';
import { createDeepSeekUsageScanner } from './host-deepseek-broker.mjs';
import { createLiveUsageCompanion } from './host-live-usage-companion.mjs';
import { summarizeRequestRates } from './host-usage-tokens.mjs';
import { MCODE_XIAOMI_MODEL_IDS, MCODE_XIAOMI_PATH, MCODE_XIAOMI_URL } from './host-mcode-xiaomi.mjs';

export const MCODE_MESSAGES_URL = 'https://agent.minimax.io/mavis/api/v1/llm/v1/messages';
export const MCODE_MAX_OUTPUT_TOKENS = 128000;

// A recovery probe is an independent, tool-free provider request. It never
// receives a task prompt or a workspace and uses the same managed Messages
// endpoint as the confined MiniMax Code broker. An HTTP 200 is not enough:
// the stream must actually complete without a provider error.
export async function probeMcodeProviderHealth({ modelId, effortId, credentialReader,
  signal = null, isCurrent = () => true, timeoutMs = 120_000, createUpstream = createMcodeUpstream } = {}) {
  const model = typeof modelId === 'string' && /^minimax\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(modelId);
  if (!model || typeof effortId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(effortId) ||
      typeof credentialReader !== 'function' || typeof createUpstream !== 'function' || typeof isCurrent !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300_000 ||
      (signal !== null && !(signal instanceof AbortSignal))) return { status: 'unknown' };
  if (signal?.aborted || !isCurrent()) return { status: 'unknown' };
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  timer.unref?.();
  let upstream = null;
  try {
    const credential = await credentialReader();
    if (controller.signal.aborted || !isCurrent()) return { status: 'unknown' };
    if (typeof credential?.key !== 'string' || !credential.key || /[\x00-\x20\x7f]/.test(credential.key))
      return { status: 'auth-required' };
    upstream = await createUpstream();
    if (controller.signal.aborted || !isCurrent()) return { status: 'unknown' };
    const body = { model: model[1], stream: true, max_tokens: 128,
      ...(effortId === 'default' ? {} : { thinking: { type: 'adaptive' }, output_config: { effort: effortId } }),
      messages: [{ role: 'user', content: 'Reply OK.' }] };
    const response = await upstream.fetchUpstream(MCODE_MESSAGES_URL, { method: 'POST', redirect: 'error',
      signal: controller.signal, headers: { 'content-type': 'application/json', accept: 'text/event-stream',
        'anthropic-version': '2023-06-01', authorization: 'Bearer ' + credential.key,
        'x-api-key': 'desktop-parent-broker-placeholder' }, body: JSON.stringify(body) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) return { status: 'auth-required' };
      if (response.status === 429) return { status: 'unavailable', reason: 'rate-limited' };
      if (response.status >= 500 && response.status <= 599) return { status: 'unavailable', reason: 'provider-unavailable' };
      return { status: 'unknown' };
    }
    if (!response.body || typeof response.body.getReader !== 'function') return { status: 'unknown' };
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffered = '', bytes = 0, completed = false, unavailable = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 64 * 1024) return { status: 'unknown' };
        buffered += decoder.decode(value, { stream: true });
        const lines = buffered.split(/\r?\n/); buffered = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          let event; try { event = JSON.parse(line.slice(5).trim()); } catch { continue; }
          if (event?.type === 'message_stop') completed = true;
          if (event?.type === 'error') {
            if (String(event.error?.code ?? '') === '50113') unavailable = true;
            else return { status: 'unknown' };
          }
        }
      }
    } finally { try { await reader.cancel(); } catch {} }
    if (unavailable) return { status: 'unavailable', reason: 'provider-unavailable' };
    return { status: completed ? 'healthy' : 'unknown' };
  } catch (error) {
    if (error?.code === 'MCODE_AUTH_EXPIRED_REFRESH_NEEDED') return { status: 'auth-required' };
    return { status: 'unknown' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (upstream) {
      try {
        if ((await upstream.close())?.confirmedEmpty !== true)
          return { status: 'held', reason: 'probe-cleanup-unconfirmed' };
      } catch { return { status: 'held', reason: 'probe-cleanup-unconfirmed' }; }
    }
  }
}

// The one bounded refusal vocabulary of this route. Every refusal the broker
// records is one of these tokens, and every consumer of a refusal (the adapter,
// the child record, the diagnostics detail) filters against this same list, so
// a new reason cannot be silently dropped on the way out.
export const MCODE_REFUSAL_REASONS = Object.freeze([
  // route refusals
  'output', 'stream', 'request-cap', 'route',
  // credential refusals
  'credential-unreadable', 'credential-expired', 'credential-replaced', 'credential-generation-gap',
  // request and provider refusals
  'bad-json', 'bad-body', 'body-too-large', 'concurrency', 'aborted',
  'prompt-budget', 'prompt-boundary', 'reserved', 'closing',
  'upstream-status', 'upstream-error',
]);

export async function startMcodeBroker({ socketPath, key, credentialGuard = null, xiaomiModel = null,
  maxRequests = null, maxOutputTokens = 4096,
  maxBodyBytes = 8 * 1024 * 1024, fetchUpstream = null, reserveRequest = () => true,
  onRefusal = null, usageRoot = null, clock = () => performance.now() } = {}) {
  const xiaomi = xiaomiModel !== null;
  if (xiaomi && !Object.hasOwn(MCODE_XIAOMI_MODEL_IDS, xiaomiModel) ||
      !socketPath?.startsWith('/') || Buffer.byteLength(socketPath) > 103 ||
      credentialGuard !== null && (typeof credentialGuard !== 'object' || typeof credentialGuard.admit !== 'function') ||
      credentialGuard === null && (typeof key !== 'string' || !key || /[\r\n\0]/.test(key)) ||
      maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 0) ||
      !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > MCODE_MAX_OUTPUT_TOKENS ||
      !Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 8 * 1024 * 1024 ||
      typeof reserveRequest !== 'function' || typeof clock !== 'function' || fetchUpstream !== null && typeof fetchUpstream !== 'function' ||
      usageRoot !== null && (typeof usageRoot !== 'string' || !path.isAbsolute(usageRoot) ||
        usageRoot.length > 4096 || usageRoot !== path.resolve(usageRoot))) {
    throw new TypeError('Mcode broker requires exact credentials, route and valid resource limits');
  }
  const upstreamTransport = fetchUpstream === null ? await createMcodeUpstream({ xiaomi }) : null;
  fetchUpstream ??= upstreamTransport.fetchUpstream;
  // A guarded route never holds the credential itself: it asks the parent's
  // guard for the current key, and the guard also decides whether the session
  // may keep using it.
  const readProviderKey = async () => {
    if (credentialGuard === null) {
      if (typeof key !== 'string' || !key || key.length > 65536 || /[\x00-\x20\x7f]/.test(key))
        return { ok: false, reason: 'credential-unreadable' };
      return { ok: true, key };
    }
    const decision = await credentialGuard.admit();
    if (!decision?.ok) return { ok: false, reason: decision?.reason ?? 'credential-unreadable' };
    if (typeof decision.key !== 'string' || !decision.key) return { ok: false, reason: 'credential-unreadable' };
    return { ok: true, key: decision.key };
  };
  const peers = new Set(), active = new Set();
  const counts = { requests: 0, rejected: 0, completed: 0, upstreamErrors: 0 };
  const requestRates = [];
  let ratesTruncated = false;
  let lastRejectedRoute = null;
  let lastRefusal = null;
  let closing = false, settling = false, closePromise, pendingReservations = 0, promptRequests = 0;
  // The running request publishes the prompt side of its usage.
  //
  // The MiniMax Code CLI writes its own accounting when the turn ends, so a
  // request that runs for minutes would leave the panel with nothing to show
  // while it runs. The companion names the request that is still running, in a
  // host-owned directory the harness cannot reach.
  const live = createLiveUsageCompanion({ usageRoot });
  const revokeRequests = () => {
    closing = true;
    upstreamTransport?.revoke();
    for (const abort of active) abort.abort();
    return { revoked: true, activeRequests: active.size };
  };
  // Let accepted traffic drain at a prompt boundary while denying new
  // requests. Abort lingering traffic, then verify it actually unwound.
  const settleQuiescence = async (timeoutMs = 0, onQuiescent = null) => {
    if (settling) throw Error('MCODE_PROMPT_BOUNDARY_BUSY');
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
  // Every refusal carries a bounded reason. A refusal without one would leave
  // the previous prompt's reason in place and mislabel the next failure.
  const deny = (response, code, reason) => {
    counts.rejected++;
    if (MCODE_REFUSAL_REASONS.includes(reason)) lastRefusal = reason;
    response.writeHead(code, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { type: 'permission_error', message: 'Mcode broker refused this request' } }));
  };
  const server = createServer(async (request, response) => {
    if (closing) return deny(response, 403, 'closing');
    if (settling) return deny(response, 403, 'prompt-boundary');
    if (request.method !== 'POST' || request.url !== (xiaomi ? MCODE_XIAOMI_PATH : '/v1/messages'))
      return deny(response, 403, 'route');
    if (active.size >= 4) return deny(response, 429, 'concurrency');
    const abort = new AbortController();
    active.add(abort);
    response.on('close', () => { if (!response.writableEnded) abort.abort(); });
    // The running request publishes its prompt side until it ends.
    let liveEntry = null;
    try {
      const chunks = []; let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > maxBodyBytes) return deny(response, 413, 'body-too-large');
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks)); } catch { return deny(response, 400, 'bad-json'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return deny(response, 400, 'bad-body');
      if (closing) return deny(response, 403, 'closing');
      if (settling) return deny(response, 403, 'prompt-boundary');
      if (abort.signal.aborted) return deny(response, 403, 'aborted');
      // The CLI owns model and effort selection. Forward its request without
      // a second, static qualification list. The broker still owns the fixed
      // provider endpoint, credential, output limit and per-prompt budget.
      if (xiaomi && (body.model !== xiaomiModel || Object.hasOwn(body, 'n') && body.n !== 1))
        return deny(response, 403, 'route');
      const outputField = xiaomi && Object.hasOwn(body, 'max_completion_tokens') ? 'max_completion_tokens' : 'max_tokens';
      if (xiaomi && (Object.hasOwn(body, 'max_output_tokens') ||
          outputField === 'max_completion_tokens' && Object.hasOwn(body, 'max_tokens')))
        return deny(response, 403, 'output');
      if (xiaomi && !Object.hasOwn(body, outputField)) body[outputField] = maxOutputTokens;
      const outputValid = Number.isInteger(body[outputField]) && body[outputField] >= 1;
      if (outputValid && body[outputField] > maxOutputTokens) body[outputField] = maxOutputTokens;
      const streamValid = body.stream === true && !Object.hasOwn(body, 'dsh_session_log');
      const budgetAvailable = maxRequests === null || promptRequests + pendingReservations < maxRequests;
      if (!outputValid || !streamValid || !budgetAvailable) {
        lastRejectedRoute = { maxTokens: Number.isSafeInteger(body.max_tokens) ? body.max_tokens : null,
          stream: body.stream === true };
        return deny(response, 403, !outputValid ? 'output' : !streamValid ? 'stream' : 'request-cap');
      }
      pendingReservations++;
      let reserved, admitted;
      try {
        // The parent may have rotated its credential since the route was
        // opened. Ask its guard first: the guard decides both whether the
        // session may keep using the credential and which key to forward.
        admitted = await readProviderKey();
        reserved = admitted.ok && !settling ? await reserveRequest() : false;
      } catch { admitted = { ok: false, reason: 'reserved' }; reserved = false; }
      finally { pendingReservations--; }
      if (!admitted.ok) {
        if (onRefusal) { try { await onRefusal(admitted.reason); } catch { /* the refusal stands */ } }
        return deny(response, 403, admitted.reason);
      }
      if (settling) return deny(response, 403, 'prompt-boundary');
      // Cancellation can retire the broker while a request body is arriving.
      // Recheck after the await, immediately before reserving provider contact.
      if (reserved !== true || closing || abort.signal.aborted) {
        return deny(response, 403, typeof reserved === 'string' ? reserved : closing ? 'closing' : 'reserved');
      }
      counts.requests++;
      promptRequests++;
      const providerKey = admitted.key;
      const requestStartedAt = clock();
      // The provider reports the prompt side with the first event of its
      // stream, so the running request joins the live companion before the
      // response arrives.
      let scanner = createDeepSeekUsageScanner(xiaomi ? 'openai-completions' : 'anthropic-messages');
      liveEntry = live.begin(scanner.usage, requestStartedAt);
      const upstream = await fetchUpstream(xiaomi ? MCODE_XIAOMI_URL : MCODE_MESSAGES_URL, {
        method: 'POST', redirect: 'error', signal: abort.signal,
        headers: { 'content-type': 'application/json', accept: 'text/event-stream',
          authorization: 'Bearer ' + providerKey,
          ...(xiaomi ? {} : { 'anthropic-version': '2023-06-01', 'x-api-key': 'desktop-parent-broker-placeholder' }) },
        body: JSON.stringify(body),
      });
      if (closing || abort.signal.aborted) {
        await upstream.body?.cancel();
        return deny(response, 403, closing ? 'closing' : 'aborted');
      }
      if (!upstream.ok || !upstream.body) {
        counts.upstreamErrors++;
        await upstream.body?.cancel();
        return deny(response, upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502, 'upstream-status');
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      await new Promise((resolve, reject) => {
        const stream = Readable.fromWeb(upstream.body);
        stream.on('data', chunk => {
          try { scanner?.push(chunk); } catch { scanner = null; }
          // The companion is published when the provider's prompt side
          // changes, so the running request shows what it has been charged
          // so far.
          void live.update(liveEntry);
          if (!response.write(chunk)) stream.pause();
        });
        stream.on('error', reject); response.on('error', reject);
        response.on('close', () => response.writableFinished ? resolve() : reject(Error('Mcode response closed')));
        response.on('finish', resolve);
        response.on('drain', () => stream.resume());
        stream.on('end', async () => {
          // The request leaves the live companion before the response ends, so
          // a reader never counts one request on both sides.
          try { await live.end(liveEntry); } catch { /* A companion is no measurement. */ }
          response.end();
        });
      });
      try {
        scanner?.flush();
        // The Anthropic-format count carries the provider's reasoning inside
        // `output_tokens`, so the rate's numerator needs no separate side.
        const outputTokens = scanner?.usage.output_tokens, durationMs = clock() - requestStartedAt;
        if (Number.isSafeInteger(outputTokens) && outputTokens > 0 && Number.isFinite(durationMs) && durationMs > 0) {
          if (requestRates.length < 4096) requestRates.push({ generatedTokens: outputTokens, durationMs });
          else ratesTruncated = true;
        }
      } catch { /* Usage measurement must never affect the response. */ }
      counts.completed++;
    } catch {
      counts.upstreamErrors++;
      // Never forward an exception or provider body: either can contain secrets.
      if (!response.headersSent) deny(response, 502, 'upstream-error'); else response.destroy();
    } finally { active.delete(abort);
      // A request that never reached the provider, or one that ended, leaves
      // the live companion.
      await live.end(liveEntry); }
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
    throw new Error('Mcode broker could not establish its private socket');
  }
  return Object.freeze({
    requestSpeed: () => ratesTruncated ? null : summarizeRequestRates(requestRates),
    snapshot: () => ({ ...counts, lastRejectedRoute, lastRefusal, maxOutputTokens, promptRequests, maxRequestsPerPrompt: maxRequests,
      activeRequests: active.size, peers: peers.size,
      ...(upstreamTransport ? { upstream: upstreamTransport.snapshot() } : {}) }),
    resetPromptRequests() {
      if (closing || active.size || pendingReservations) throw Error('MCODE_PROMPT_NOT_QUIESCENT');
      promptRequests = 0;
      // A refusal belongs to the prompt that caused it. Without this reset a
      // later malformed request would inherit the previous prompt's reason.
      lastRefusal = null;
      lastRejectedRoute = null;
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
        if (active.size || peers.size) throw new Error('Mcode broker still owns active requests or peers');
        const upstream = await upstreamTransport?.close();
        const now = await lstat(socketPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
        if (now && (!now.isSocket() || now.dev !== identity.dev || now.ino !== identity.ino)) {
          throw new Error('Mcode broker socket identity changed; cleanup held');
        }
        if (now) await unlink(socketPath);
        return { closed: true, socketRemoved: true, ...counts, activePeers: peers.size,
          ...(upstream ? { upstream } : {}) };
      })();
    },
  });
}
