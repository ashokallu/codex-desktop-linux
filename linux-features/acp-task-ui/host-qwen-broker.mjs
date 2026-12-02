// The isolated CLI sees only a per-child placeholder. Real credentials and
// inference transport remain in the parent and target one fixed authority.
import { createServer } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { performance } from 'node:perf_hooks';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createQwenUpstream } from './host-qwen-upstream.mjs';
import { summarizeRequestRates } from './host-usage-tokens.mjs';
import { QWEN_CHAT_URL, isQwenEffortId } from './host-qwen-credentials.mjs';
export { isQwenEffortId } from './host-qwen-credentials.mjs';
// Desktop request policy, not a claim of the provider's maximum output size.
export const QWEN_MAX_OUTPUT_TOKENS = 32768;
export const QWEN_CONTEXT_TOKENS = 1000000;

// The OpenAI-compatible stream includes its own completion-token count.
// That count carries the provider's reasoning inside it, so the rate's
// numerator needs no separate reasoning side.
// Inspect only usage lines while forwarding the original bytes unchanged.
function qwenUsageScanner() {
  const decoder = new StringDecoder('utf8');
  let pending = '', dropping = false, outputTokens = null;
  const consume = () => {
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, end).trimEnd();
      pending = pending.slice(end + 1);
      if (dropping) { dropping = false; continue; }
      if (!line.startsWith('data:')) continue;
      try {
        const value = JSON.parse(line.slice(5).trim())?.usage?.completion_tokens;
        if (Number.isSafeInteger(value) && value >= 0) outputTokens = value;
      } catch { /* Non-usage events and [DONE] are normal. */ }
    }
    if (pending.length > 65536) { pending = ''; dropping = true; }
  };
  return {
    push(chunk) { pending += decoder.write(chunk); consume(); },
    finish() { pending += decoder.end() + '\n'; consume(); return outputTokens; },
  };
}

export function validQwenRequest(body, { modelId, effortId, maxOutputTokens }) {
  // Some CLI versions advertise an effort but omit it from the wire request.
  // The broker supplies the selected value below; an explicit mismatch is
  // still refused so the child cannot change the owner's selection.
  const effortMatches = effortId === 'default' ? body?.reasoning_effort == null :
    body?.reasoning_effort == null || body.reasoning_effort === effortId;
  const thinkingMatches = effortId === 'none' ? body?.enable_thinking !== true :
    effortId === 'default' || body?.enable_thinking !== false;
  return body !== null && typeof body === 'object' && !Array.isArray(body) &&
    body.model === modelId && effortMatches && body.stream === true &&
    Array.isArray(body.messages) && body.messages.length > 0 && body.messages.length <= 1024 &&
    Number.isSafeInteger(body.max_tokens) && body.max_tokens > 0 && body.max_tokens <= maxOutputTokens &&
    !Object.hasOwn(body, 'max_completion_tokens') && !Object.hasOwn(body, 'reasoning') &&
    !Object.hasOwn(body, 'thinking_budget') && thinkingMatches;
}

export async function startQwenBroker({ socketPath, guestToken, credentialReader, modelId, effortId,
  maxRequests = null, maxOutputTokens = QWEN_MAX_OUTPUT_TOKENS, maxBodyBytes = 8 * 1024 * 1024,
  maxResponseBytes = 64 * 1024 * 1024, fetchUpstream = null, reserveRequest = () => true,
  clock = () => performance.now(),
} = {}) {
  if (!socketPath?.startsWith('/') || Buffer.byteLength(socketPath) > 103 ||
      typeof guestToken !== 'string' || !guestToken || /[\x00-\x20\x7f]/.test(guestToken) ||
      typeof credentialReader !== 'function' || typeof modelId !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(modelId) || !isQwenEffortId(effortId) ||
      (maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 1)) ||
      !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > QWEN_MAX_OUTPUT_TOKENS ||
      !Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 8 * 1024 * 1024 ||
      !Number.isInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 64 * 1024 * 1024 ||
      typeof reserveRequest !== 'function' || typeof clock !== 'function' || fetchUpstream !== null && typeof fetchUpstream !== 'function') throw Error('QWEN_BROKER_CONFIGURATION_INVALID');
  const upstreamTransport = fetchUpstream === null ? await createQwenUpstream() : null;
  fetchUpstream ??= upstreamTransport.fetchUpstream;
  const peers = new Set(), active = new Set();
  const counts = { requests: 0, completed: 0, rejected: 0, upstreamErrors: 0 };
  const requestRates = [];
  let ratesTruncated = false;
  let closing = false, settling = false, closePromise, pendingReservations = 0, promptRequests = 0;
  const revokeRequests = () => {
    closing = true; upstreamTransport?.revoke();
    for (const abort of active) abort.abort();
    return { revoked: true, activeRequests: active.size };
  };
  // Let accepted traffic drain at a prompt boundary while denying new
  // requests. Abort lingering traffic, then verify it actually unwound.
  const settleQuiescence = async (timeoutMs = 0, onQuiescent = null) => {
    if (settling) throw Error('QWEN_PROMPT_BOUNDARY_BUSY');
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
    response.end('{"error":{"type":"permission_error","message":"Qwen parent broker refused this request"}}');
  };
  const server = createServer(async (request, response) => {
    if (closing || settling || request.method !== 'POST' || request.url !== '/v1/chat/completions' ||
        request.headers.authorization !== 'Bearer ' + guestToken) return deny(response, 403);
    if (active.size >= 4) return deny(response, 429);
    const abort = new AbortController(); active.add(abort);
    response.on('close', () => { if (!response.writableEnded) abort.abort(); });
    try {
      const chunks = []; let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > maxBodyBytes) return deny(response, 413);
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks)); } catch { return deny(response, 400); }
      if (closing || settling || abort.signal.aborted) return deny(response, 403);
      if (!validQwenRequest(body, { modelId, effortId, maxOutputTokens }) ||
          (maxRequests !== null && promptRequests + pendingReservations >= maxRequests))
        return deny(response, 403);
      const { key } = await credentialReader();
      if (typeof key !== 'string' || !key || /[\r\n\0]/.test(key)) return deny(response, 403);
      if (closing || settling || abort.signal.aborted ||
          (maxRequests !== null && promptRequests + pendingReservations >= maxRequests)) return deny(response, 403);
      pendingReservations++;
      let reserved;
      try { reserved = await reserveRequest(); } finally { pendingReservations--; }
      if (reserved !== true || closing || settling || abort.signal.aborted) return deny(response, 403);
      counts.requests++; promptRequests++;
      const requestStartedAt = clock();
      // The compatible streaming API emits usage only when requested. Keep
      // any other stream options while asking for the final usage event, so
      // the broker can measure more than the subset that happens to report it.
      const streamOptions = body.stream_options && typeof body.stream_options === 'object' &&
        !Array.isArray(body.stream_options) ? body.stream_options : {};
      const selectedEffort = effortId !== 'default' && body.reasoning_effort == null
        ? { reasoning_effort: effortId } : {};
      const upstream = await fetchUpstream(QWEN_CHAT_URL, { method: 'POST', redirect: 'error', signal: abort.signal,
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: 'Bearer ' + key },
        body: JSON.stringify({ ...body, ...selectedEffort, stream_options: { ...streamOptions, include_usage: true } }) });
      if (closing || abort.signal.aborted) { await upstream.body?.cancel(); return deny(response, 403); }
      if (!upstream.ok || !upstream.body) {
        counts.upstreamErrors++; await upstream.body?.cancel();
        return deny(response, upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502);
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      let scanner = qwenUsageScanner();
      await new Promise((resolve, reject) => {
        let received = 0;
        const stream = Readable.fromWeb(upstream.body), limit = new Transform({
          transform(chunk, _encoding, callback) {
            received += chunk.length;
            if (received > maxResponseBytes) { abort.abort(); callback(Error('QWEN_RESPONSE_BOUND')); }
            else {
              try { scanner?.push(chunk); } catch { scanner = null; }
              callback(null, chunk);
            }
          } });
        stream.on('error', reject); limit.on('error', error => { stream.destroy(); reject(error); });
        response.on('error', reject);
        response.on('close', () => response.writableFinished ? resolve() : reject(Error('Qwen response closed')));
        response.on('finish', resolve); stream.pipe(limit).pipe(response);
      });
      try {
        const outputTokens = scanner?.finish(), durationMs = clock() - requestStartedAt;
        if (Number.isSafeInteger(outputTokens) && outputTokens > 0 && Number.isFinite(durationMs) && durationMs > 0) {
          if (requestRates.length < 4096) requestRates.push({ generatedTokens: outputTokens, durationMs });
          else ratesTruncated = true;
        }
      } catch { /* Usage measurement must not affect the response. */ }
      counts.completed++;
    } catch {
      counts.upstreamErrors++;
      if (!response.headersSent) deny(response, 502); else response.destroy();
    } finally { active.delete(abort); }
  });
  server.maxConnections = 16;
  server.on('connection', peer => { peers.add(peer); peer.on('close', () => peers.delete(peer)); });
  let identity;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
    await chmod(socketPath, 0o600); identity = await lstat(socketPath);
  } catch {
    await upstreamTransport?.close(); for (const peer of peers) peer.destroy();
    await new Promise(resolve => server.close(() => resolve())); throw Error('QWEN_BROKER_SOCKET_FAILED');
  }
  return Object.freeze({ snapshot: () => ({ ...counts, promptRequests, maxRequestsPerPrompt: maxRequests,
    maxOutputTokens, activeRequests: active.size, peers: peers.size,
    ...(upstreamTransport ? { upstream: upstreamTransport.snapshot() } : {}) }),
    requestSpeed: () => ratesTruncated ? null : summarizeRequestRates(requestRates), revokeRequests,
    settleQuiescence,
    resetPromptRequests() {
      if (closing || active.size || pendingReservations) throw Error('QWEN_PROMPT_NOT_QUIESCENT'); promptRequests = 0;
    },
    close() {
      return closePromise ??= (async () => {
        revokeRequests(); for (const peer of peers) peer.destroy();
        await new Promise(resolve => server.close(resolve));
        const deadline = Date.now() + 5000;
        while ((active.size || peers.size) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
        if (active.size || peers.size) throw Error('QWEN_BROKER_CLEANUP_UNPROVEN');
        const upstream = await upstreamTransport?.close();
        const now = await lstat(socketPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
        if (now && (!now.isSocket() || now.dev !== identity.dev || now.ino !== identity.ino)) throw Error('QWEN_BROKER_SOCKET_CHANGED');
        if (now) await unlink(socketPath);
        return { closed: true, socketRemoved: true, ...counts, activePeers: 0, ...(upstream ? { upstream } : {}) };
      })();
    } });
}
