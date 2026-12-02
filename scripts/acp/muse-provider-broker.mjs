// Host-owned capability for one Muse session. This module loads no credentials
// and starts no provider itself. Authenticated MSP startup remains gated.
import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { validMuseEffortId, validMuseModelId } from './muse-model-policy.mjs';
import { listenOnPrivateSocketAlias } from './opencode-shell-broker.mjs';

const ORIGIN = 'https://api.meta.ai';
// With `store` refused, every request resends the whole conversation, so the
// body grows with an hours-long session (formerly 1 MiB, about 250k tokens).
const BODY_LIMIT = 32 * 1024 * 1024;
const RESPONSE_LIMIT = 32 * 1024 * 1024;
const BODY_KEYS = new Set(['model', 'input', 'instructions', 'tools', 'tool_choice',
  'parallel_tool_calls', 'stream', 'reasoning', 'max_output_tokens', 'store',
  'previous_response_id', 'include', 'text', 'prompt_cache_key', 'truncation', 'metadata']);
// Non-secret routing/trace headers Muse sends; everything else is dropped.
const FORWARD_HEADERS = new Set(['user-agent', 'x-client-id', 'x-tbh-session-id',
  'x-meta-ai-gateway-session-id', 'traceparent', 'accept-encoding']);
const MAX_OUTPUT_TOKENS = 131072;

const defaultLookupUpstream = (host) => new Promise((resolve, reject) => {
  dnsLookup(host, { all: true }, (error, addresses) =>
    error ? reject(error) : resolve(addresses));
});

export async function createMuseProviderBroker({ socketPath, credential,
  maxRequests = 32, lifetimeMs = 300000, request = https.request,
  allowedEfforts = ['max'], maxConcurrent = 1, requestTimeoutMs = 120000,
  modelId = null, allowDefaultEffort = true, requiredRequestEffort = null, allowUpstream = true,
  haltOnUpstreamFailure = false, suspendUntilAuthorized = false, catalogOnly = false,
  lookupUpstream = defaultLookupUpstream, upstreamAttemptTimeoutMs = 5_000 } = {}) {
  if (!path.isAbsolute(socketPath ?? '') || typeof credential !== 'string' ||
      !credential || /[\r\n\0]/.test(credential) || typeof lookupUpstream !== 'function' ||
      !Number.isInteger(upstreamAttemptTimeoutMs) || upstreamAttemptTimeoutMs < 1 ||
      upstreamAttemptTimeoutMs > 60_000 ||
      (maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 1)) || lifetimeMs !== null &&
      (!Number.isInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > 7 * 24 * 3600000) || !Array.isArray(allowedEfforts) ||
      !allowedEfforts.length || allowedEfforts.length > 64 || allowedEfforts.some(e => !validMuseEffortId(e)) ||
      !Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 16 ||
      requestTimeoutMs !== null && (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1000 || requestTimeoutMs > 43200000) ||
      !(validMuseModelId(modelId) || modelId === null && (allowUpstream === false || catalogOnly === true)) || typeof allowDefaultEffort !== 'boolean' || typeof haltOnUpstreamFailure !== 'boolean' ||
      typeof catalogOnly !== 'boolean' || catalogOnly && modelId !== null ||
      typeof allowUpstream !== 'boolean' || typeof suspendUntilAuthorized !== 'boolean' || (requiredRequestEffort !== null &&
        !validMuseEffortId(requiredRequestEffort)))
    throw new Error('Invalid broker capability');
  const efforts = new Set(allowedEfforts);
  const observed = { accepted: 0, refused: 0, upstreamFailures: 0, efforts: Object.create(null), models: Object.create(null), evidence: [] };
  const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_.:/-]{1,128}$/.test(value) ? value : null;
  const errorFields = error => ({ code: identifier(error?.code), type: identifier(error?.type), param: identifier(error?.param) });
  const parent = await lstat(path.dirname(socketPath));
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() ||
      (parent.mode & 0o077)) throw new Error('Broker requires a private owner directory');
  let closed = false, halted = false, requests = 0;
  let forwarding = allowUpstream && !suspendUntilAuthorized;
  const activeOps = new Set();
  const sockets = new Set();
  const server = http.createServer(async (incoming, outgoing) => {
    const refuse = status => { outgoing.writeHead(status, { 'content-type': 'text/plain' }); outgoing.end('Muse broker refused request'); };
    if (!forwarding) { observed.refused++; return refuse(403); }
    if (closed || halted || activeOps.size >= maxConcurrent ||
        (maxRequests !== null && requests >= maxRequests)) { observed.refused++; return refuse(429); }
    const url = incoming.url.replace(/^\/v1(?=\/)/, '');
    const models = incoming.method === 'GET' && url === '/muse-code/models';
    const response = incoming.method === 'POST' && url === '/responses';
    if (!models && (!response || catalogOnly)) { observed.refused++; return refuse(403); }
    // Claim the slot before awaiting body bytes; bounded concurrent authority.
    const operation = { upstream: null, stop: null, evidence: null, failed: false };
    activeOps.add(operation); requests++;
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); activeOps.delete(operation); };
    const fail = () => {
      if (operation.failed || done) return;
      operation.failed = true;
      if (operation.evidence) {
        if (!operation.evidence.failure) observed.upstreamFailures++;
        operation.evidence.failure = true;
        if (haltOnUpstreamFailure) halted = true;
      }
      operation.upstream?.destroy();
      if (!outgoing.headersSent) { observed.refused++; refuse(502); } else outgoing.destroy();
    };
    operation.stop = fail;
    const deadlines = [lifetimeMs, requestTimeoutMs].filter(value => value !== null);
    const timer = deadlines.length ? setTimeout(fail, Math.min(...deadlines)) : null;
    outgoing.once('finish', finish);
    outgoing.once('close', () => { operation.upstream?.destroy(); finish(); });
    try {
      const chunks = []; let size = 0;
      for await (const chunk of incoming) {
        size += chunk.length;
        if (size > BODY_LIMIT || done) throw new Error('Body limit');
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      if (models && body.length) throw new Error('Unexpected GET body');
      let requestedEffort = null;
      if (response) {
        const value = JSON.parse(body.toString('utf8'));
        if (!value || Array.isArray(value) || typeof value !== 'object' ||
            Object.keys(value).some(key => !BODY_KEYS.has(key)) || value.model !== modelId ||
            value.stream !== true || value.store === true ||
            (value.reasoning != null && (Array.isArray(value.reasoning) || typeof value.reasoning !== 'object')) ||
            (!allowDefaultEffort && value.reasoning?.effort == null) ||
            (value.reasoning?.effort != null && !efforts.has(value.reasoning.effort)) ||
            (requiredRequestEffort !== null && (value.reasoning?.effort ?? 'default') !== requiredRequestEffort) ||
            (value.max_output_tokens != null && (!Number.isInteger(value.max_output_tokens) ||
              value.max_output_tokens < 1 || value.max_output_tokens > MAX_OUTPUT_TOKENS))) throw new Error('Request shape refused');
        const effort = value.reasoning?.effort ?? 'default';
        requestedEffort = effort;
        observed.efforts[effort] = (observed.efforts[effort] ?? 0) + 1;
        observed.models[value.model] = (observed.models[value.model] ?? 0) + 1;
      }
      const forwarded = {};
      for (const [key, header] of Object.entries(incoming.headers)) {
        if (FORWARD_HEADERS.has(key) &&
            typeof header === 'string' && header.length <= 512 && !/[\r\n\0]/.test(header)) forwarded[key] = header;
      }
      if (done || closed || halted) throw new Error('Revoked capability');
      const sequence = requests;
      const evidence = { sequence, method: incoming.method, path: models ? '/v1/muse-code/models' : '/v1/responses',
        requestedModelId: response ? modelId : null, requestEffortId: requestedEffort,
        effortPresent: response && requestedEffort !== 'default', status: null, requestId: null,
        responseModelId: null, reportedEffortId: null, reportedEffortPresent: false, reportedEffortMalformed: false,
        terminal: null, completed: false,
        error: null, failure: false, parseComplete: false };
      operation.evidence = evidence;
      observed.evidence.push(evidence);
      if (observed.evidence.length > 128) {
        observed.evidence.shift(); observed.evidenceTruncated = true;
      }
      if (done || closed || halted || !forwarding) throw new Error('Revoked capability');
          // Never forward owner-selected routing, authentication, cookies or headers.
      const upstreamUrl = new URL(models ? '/v1/muse-code/models' : '/v1/responses', ORIGIN);
      const upstreamOptions = { method: incoming.method,
        headers: { ...forwarded, authorization: `Bearer ${credential}`,
          'content-type': 'application/json', accept: models ? 'application/json' : 'text/event-stream' } };
      const handleUpstreamResponse = (result) => {
        if (done) { result.destroy(); return; }
        evidence.status = result.statusCode;
        evidence.requestId = identifier(result.headers['x-request-id'] ?? result.headers['request-id']);
        if (result.statusCode !== 200) {
          if (haltOnUpstreamFailure) halted = true;
          const chunks = []; let bytes = 0;
          result.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > 16 * 1024) { result.destroy(); return fail(); }
            chunks.push(chunk);
          });
          result.once('end', () => {
            try { evidence.error = errorFields(JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error); } catch {}
            evidence.parseComplete = true; fail();
          });
          result.once('error', fail); result.once('aborted', fail);
          return;
        }
        observed.accepted++;
        const contentType = String(result.headers['content-type'] ?? '');
        if (!(models ? contentType.startsWith('application/json') : contentType.startsWith('text/event-stream'))) {
          result.destroy(); return fail();
        }
        outgoing.writeHead(200, { 'content-type': result.headers['content-type'], 'cache-control': 'no-store',
          ...(result.headers['content-encoding'] ? { 'content-encoding': result.headers['content-encoding'] } : {}) });
        let received = 0, pending = '', valid = true;
        const decoder = new StringDecoder('utf8');
        const capture = frame => {
          const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data || data === '[DONE]') return;
          try {
            const event = JSON.parse(data);
            if (!['response.completed', 'response.failed', 'response.incomplete'].includes(event.type)) return;
            if (evidence.terminal !== null) { valid = false; return; }
            evidence.terminal = event.type;
            const value = event.response;
            evidence.responseModelId = validMuseModelId(value?.model) ? value.model : null;
            // This is untyped response data, never an effective-setting claim.
            evidence.reportedEffortId = efforts.has(value?.reasoning?.effort) ? value.reasoning.effort : null;
            const reasoning = value?.reasoning;
            evidence.reportedEffortPresent = reasoning !== undefined && (reasoning === null ||
              typeof reasoning !== 'object' || Array.isArray(reasoning) || Object.hasOwn(reasoning, 'effort'));
            evidence.reportedEffortMalformed = evidence.reportedEffortPresent && evidence.reportedEffortId === null;
            evidence.completed = event.type === 'response.completed' && value?.status === 'completed';
            if (value?.error) evidence.error = errorFields(value.error);
            if (event.type !== 'response.completed') {
              evidence.failure = true; observed.upstreamFailures++;
              if (haltOnUpstreamFailure) halted = true;
            }
          } catch { valid = false; }
        };
        result.on('data', chunk => {
          received += chunk.length;
          if (received > RESPONSE_LIMIT) { result.destroy(); return fail(); }
          if (response && (!result.headers['content-encoding'] || result.headers['content-encoding'] === 'identity')) {
            pending += decoder.write(chunk);
            let boundary;
            while ((boundary = /\r?\n\r?\n/.exec(pending))) {
              capture(pending.slice(0, boundary.index));
              pending = pending.slice(boundary.index + boundary[0].length);
            }
          }
          if (!outgoing.write(chunk)) result.pause();
        });
        outgoing.on('drain', () => result.resume());
        result.once('error', fail);
        result.once('aborted', fail);
        result.once('end', () => {
          pending += decoder.end();
          if (response && pending.trim()) capture(pending);
          evidence.parseComplete = models || (valid && evidence.terminal !== null);
          if (haltOnUpstreamFailure && response && (!evidence.parseComplete || !evidence.completed)) {
            if (!evidence.failure) observed.upstreamFailures++;
            evidence.failure = true; halted = true;
          }
          pending = '';
          outgoing.end();
        });
      };
      // The default dual-stack dial can fail fast without falling back when one
      // family is broken (observed: IPv6 refused while IPv4 served). Dial
      // as-is first; only on dial failure, resolve the origin and retry each
      // address pinned through a single-address lookup, keeping the exact
      // hostname for TLS and Host. The dial bound ends at TLS establishment:
      // a response may legitimately take minutes, and anything transmitted
      // must never retry. A received response (any status) ends dialing.
      const dialAttempt = (overrides) => new Promise((resolve, reject) => {
        let settled = false, timer2 = null, dialed = false;
        const settle = (fn, value) => { if (settled) return; settled = true; if (timer2) clearTimeout(timer2); fn(value); };
        const markFinal = (error) => { if (error instanceof Error) error.noUpstreamRetry = true; return error; };
        let req;
        try { req = request(upstreamUrl, { ...upstreamOptions, ...overrides }, (upstreamResult) => settle(resolve, { req, upstreamResult })); }
        catch (error) { settle(reject, error); return; }
        if (!req || typeof req.once !== 'function' || typeof req.destroy !== 'function' || typeof req.end !== 'function') {
          settle(reject, new Error('Muse upstream dial did not return a request')); return;
        }
        timer2 = setTimeout(() => { req.destroy(); settle(reject, Object.assign(new Error('Muse upstream dial timed out'), { code: 'ETIMEDOUT' })); }, upstreamAttemptTimeoutMs);
        if (typeof timer2.unref === 'function') timer2.unref();
        // The dial phase ends at TLS establishment: a response may legitimately
        // take minutes (inference), and anything transmitted must never retry.
        req.once('socket', (sock) => {
          if (!sock || typeof sock.once !== 'function') return;
          // A pooled socket is fully established: never stack another
          // secureConnect listener on it.
          if (sock.connecting === false) { dialed = true; if (timer2) { clearTimeout(timer2); timer2 = null; } return; }
          sock.once('secureConnect', () => { dialed = true; if (timer2) { clearTimeout(timer2); timer2 = null; } });
        });
        req.once('error', (error) => { req.destroy(); const e = error instanceof Error ? error : new Error('Muse upstream dial failed'); settle(reject, dialed ? markFinal(e) : e); });
        req.once('close', () => settle(reject, dialed ? markFinal(new Error('Muse upstream closed')) : new Error('Muse upstream dial closed')));
        operation.upstream = req;
        req.end(body);
      });
      let dialed = null;
      try { dialed = await dialAttempt({}); }
      catch (firstError) {
        if (firstError?.noUpstreamRetry) throw firstError;
        let resolved = null;
        try { resolved = await lookupUpstream('api.meta.ai'); }
        catch { resolved = null; }
        let lastError = firstError;
        for (const entry of resolved ?? []) {
          if (done || operation.failed) break;
          if (!entry || typeof entry.address !== 'string' || (entry.family !== 4 && entry.family !== 6)) continue;
          const pinned = ((address, family) => function pinnedLookup(host, options, callback) {
            void host;
            const cb = typeof callback === 'function' ? callback : options;
            const opts = typeof callback === 'function' ? options : {};
            if (opts && opts.all) cb(null, [{ address, family }]);
            else cb(null, address, family);
          })(entry.address, entry.family);
          try { dialed = await dialAttempt({ lookup: pinned }); break; }
          catch (error) { if (error?.noUpstreamRetry) throw error; lastError = error; }
        }
        if (!dialed) throw lastError;
      }
      dialed.req.once('error', fail);
      handleUpstreamResponse(dialed.upstreamResult);
    } catch { fail(); }
  });
  server.headersTimeout = 10000;
  // This only bounds receipt of the local HTTP request body, not a slow
  // provider response; broker close and client disconnect still abort both.
  server.requestTimeout = requestTimeoutMs ?? 120_000;
  server.keepAliveTimeout = 65000;
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('connect', (_request, socket) => socket.destroy());
  server.on('upgrade', (_request, socket) => socket.destroy());
  // The host checkout/TMPDIR can be longer than sockaddr_un permits. Bind
  // via a private directory fd, then publish the same socket in the home that
  // is mounted at the short /sandbox-home/bridge path inside the sandbox.
  const socketOwner = await listenOnPrivateSocketAlias({ server, socketPath,
    aliasPrefix: '.muse-socket-', socketChangedCode: 'MUSE_BROKER_SOCKET_CHANGED',
    cleanupCode: 'MUSE_BROKER_SOCKET_CLEANUP_UNCONFIRMED',
    serverCleanupCode: 'MUSE_BROKER_SERVER_CLEANUP_UNCONFIRMED' });
  let closePromise;
  const close = () => closePromise ??= (async () => {
    closed = true; clearTimeout(lifetime); for (const op of activeOps) op.stop?.();
    for (const socket of sockets) socket.destroy();
    await socketOwner.closeListener();
    socketOwner.removePublic();
    credential = ''; // No credential appears in status, logs or error objects.
    return { closed: true, socketRemoved: true, requests, ...structuredClone(observed) };
  })();
  let lifetime;
  try { lifetime = lifetimeMs === null ? null : setTimeout(() => { void close().catch(() => {}); },
    lifetimeMs); }
  catch (error) { await close(); throw error; }
  return Object.freeze({ close,
    authorizeTurn() {
          if (!allowUpstream || closed || halted) throw Error('Muse forwarding cannot be authorized');
      forwarding = true;
    }, revoke() { forwarding = false; for (const op of activeOps) op.stop?.(); },
    snapshot: () => ({ closed, forwarding, active: activeOps.size > 0, activeCount: activeOps.size, requests, ...structuredClone(observed) }) });
}
