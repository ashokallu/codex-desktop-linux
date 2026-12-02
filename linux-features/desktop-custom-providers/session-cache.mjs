// Optional provider transport. The signed native CLI remains unmodified.
import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import profiles from "./session-cache-profiles.js";

export const SESSION_CACHE_PROVIDERS = profiles.SESSION_CACHE_PROVIDERS;
export const QWENCLOUD_ENDPOINT = SESSION_CACHE_PROVIDERS.qwencloud.endpoint;
const MAX_BODY = 32 * 1024 * 1024;
const TTL_MS = 240000; // Leave a margin inside the provider's five-minute cache window.
const MAX_SESSIONS = 64;

// Resolve the transport profile for a provider id. The profile owns the
// endpoint and the session header, and records whether the endpoint replays a
// stored response state at all.
export function sessionCacheProfile(id) {
  const profile = Object.prototype.hasOwnProperty.call(SESSION_CACHE_PROVIDERS, id)
    ? SESSION_CACHE_PROVIDERS[id] : null;
  if (!profile) throw Error("unknown session-cache provider");
  return profile;
}


function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort()
    .filter(key => value[key] !== undefined).map(key => [key, stable(value[key])]));
  return value;
}
const digest = value => createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");

function itemHash(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const copy = { ...item };
  // These are transport metadata, not replayed conversation content.
  for (const key of ["id", "status"]) delete copy[key];
  for (const key of Object.keys(copy)) if (copy[key] === null) delete copy[key];
  if (!copy.type && copy.role) copy.type = "message";
  if (copy.type === "message" && typeof copy.content === "string") {
    copy.content = [{ type: copy.role === "assistant" ? "output_text" : "input_text", text: copy.content }];
  }
  if (Array.isArray(copy.content)) copy.content = copy.content.map(part => {
    const result = { ...part };
    if (Array.isArray(result.annotations) && result.annotations.length === 0) delete result.annotations;
    return result;
  });
  return digest(copy);
}

// In-memory checkpoints use hashes instead of prompt content. Nothing is persisted.
export class SessionCache {
  constructor({ now = Date.now } = {}) { this.now = now; this.sessions = new Map(); this.busy = new Set(); }
  begin(body) {
    const scope = typeof body.prompt_cache_key === "string" && body.prompt_cache_key.length <= 256
      ? body.prompt_cache_key : null;
    if (scope && this.busy.has(scope)) throw Error("concurrent session request");
    const hashes = body.input.map(itemHash);
    if (hashes.includes(null)) throw Error("invalid conversation input");
    const { input, store, stream, previous_response_id, client_metadata, prompt_cache_key, ...parameters } = body;
    const signature = digest(parameters);
    for (const [key, value] of this.sessions) if (value.expiresAt <= this.now()) this.sessions.delete(key);
    const previous = scope ? this.sessions.get(scope) : null;
    const matches = previous && previous.signature === signature && previous.history.length < hashes.length &&
      previous.history.every((hash, index) => hash === hashes[index]);
    if (scope) { this.busy.add(scope); this.sessions.delete(scope); }
    const request = { ...body, store: true };
    if (matches) {
      request.previous_response_id = previous.id;
      request.input = body.input.slice(previous.history.length);
    }
    let complete = false;
    return { request,
      accept: response => {
        if (response?.status !== "completed" || typeof response.id !== "string" ||
            !Array.isArray(response.output)) return;
        const output = response.output.map(itemHash);
        if (output.includes(null) || hashes.length + output.length > 16384) return;
        complete = true;
        if (scope) {
          if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
          this.sessions.set(scope, { id: response.id, signature,
            history: [...hashes, ...output], expiresAt: this.now() + TTL_MS });
        }
      },
      release: success => {
        if (scope) { this.busy.delete(scope); if (!success || !complete) this.sessions.delete(scope); }
      },
    };
  }
}

export function normalizeUsage(response) {
  const usage = response?.usage;
  if (!usage || typeof usage !== "object") return response;
  // QwenCloud puts cache creation in the billing details, outside the standard
  // Responses fields. Preserve every original field and expose the native alias.
  const details = Array.isArray(usage.x_details) ? usage.x_details : [];
  const creations = details.map(item => item?.prompt_tokens_details?.cache_write_tokens ??
    item?.prompt_tokens_details?.cache_creation_input_tokens);
  if (creations.length && creations.every(value => Number.isSafeInteger(value) && value >= 0)) {
    const total = creations.reduce((sum, value) => sum + value, 0);
    if (Number.isSafeInteger(total) && total <= usage.input_tokens - (usage.input_tokens_details?.cached_tokens ?? 0) &&
        usage.input_tokens_details?.cache_write_tokens === undefined) {
      usage.input_tokens_details = { ...usage.input_tokens_details, cache_write_tokens: total };
    }
  }
  return response;
}

export async function startSessionCacheProxy({ apiKey, models, provider, fetchImpl = fetch, now }) {
  if (typeof apiKey !== "string" || !apiKey || /\s/.test(apiKey) || !Array.isArray(models) || !models.length)
    throw Error("invalid cache proxy configuration");
  // The registry is the only source of truth for the capability. A caller
  // cannot override it, because the endpoint that cannot restore the stored
  // context would silently truncate the conversation.
  const profile = sessionCacheProfile(provider?.id);
  if (!profile.replaysStoredState) throw Error("provider does not replay stored response state");
  const allowedModels = new Set(models);
  const auth = Buffer.from("Bearer " + apiKey);
  const capability = randomBytes(24).toString("hex");
  const route = "/" + capability + "/v1/responses";
  const cache = new SessionCache({ now });
  const controllers = new Set();
  function fail(res, code) {
    if (!res.headersSent) { res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Session-cache transport rejected the request" } })); }
    else res.destroy();
  }
  const server = http.createServer(async (req, res) => {
    const receivedAuth = Buffer.from(req.headers.authorization ?? "");
    if (req.method !== "POST" || req.url !== route || req.headers.origin ||
        receivedAuth.length !== auth.length || !timingSafeEqual(receivedAuth, auth)) return fail(res, 403);
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 3600000);
    res.on("close", () => { if (!res.writableFinished) controller.abort(); });
    let transaction, success = false;
    try {
      const chunks = []; let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MAX_BODY) { fail(res, 413); return; }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!allowedModels.has(body.model) || !Array.isArray(body.input) || body.previous_response_id != null ||
          body.conversation != null || body.background === true) return fail(res, 400);
      try { transaction = cache.begin(body); } catch { return fail(res, 409); }
      const upstream = await fetchImpl(profile.endpoint + "/responses", { method: "POST",
        headers: { authorization: "Bearer " + apiKey, "content-type": "application/json",
          ...profile.headers },
        body: JSON.stringify(transaction.request), signal: controller.signal, redirect: "error" });
      if (!upstream.ok) { await upstream.body?.cancel(); return fail(res, upstream.status); }
      const streaming = upstream.headers.get("content-type")?.includes("text/event-stream");
      res.writeHead(upstream.status, { "content-type": streaming ? "text/event-stream" : "application/json",
        "cache-control": "no-store" });
      if (!streaming) {
        const response = normalizeUsage(await upstream.json());
        transaction.accept(response);
        res.end(JSON.stringify(response));
      } else {
        const decoder = new TextDecoder(); let pending = "";
        async function send(frame) {
          const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (data && data !== "[DONE]") {
            const event = JSON.parse(data);
            if (event.type === "response.completed") {
              normalizeUsage(event.response);
              transaction.accept(event.response);
              frame = frame.split("\n").filter(line => !line.startsWith("data:")).join("\n") + "\ndata: " + JSON.stringify(event);
            }
          }
          if (!res.write(frame + "\n\n")) await once(res, "drain", { signal: controller.signal });
        }
        for await (const chunk of upstream.body) {
          pending = (pending + decoder.decode(chunk, { stream: true })).replace(/\r\n/g, "\n");
          if (Buffer.byteLength(pending) > MAX_BODY) throw Error("oversized stream frame");
          let boundary;
          while ((boundary = pending.indexOf("\n\n")) !== -1) {
            await send(pending.slice(0, boundary)); pending = pending.slice(boundary + 2);
          }
        }
        pending += decoder.decode();
        if (pending.trim()) await send(pending);
        res.end();
      }
      success = true;
    } catch { fail(res, 502); }
    finally {
      transaction?.release(success); clearTimeout(timer); controllers.delete(controller);
    }
  });
  server.requestTimeout = 3600000;
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/${capability}/v1`,
    close: async () => { for (const controller of controllers) controller.abort();
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

export function routeCacheRequest(message, proxyUrl, provider) {
  if (!["thread/start", "thread/resume", "thread/fork"].includes(message?.method) ||
      message.params?.modelProvider !== provider.id) return message;
  const profile = sessionCacheProfile(provider.id);
  const api = message.params.config?.model_providers?.[provider.id];
  if (!api || api.base_url.replace(/\/$/, "") !== profile.endpoint || api.env_key !== provider.api.env_key ||
      api.wire_api !== "responses") throw Error("unmatched session-cache route");
  return { ...message, params: { ...message.params, config: { ...message.params.config,
    model_providers: { ...message.params.config.model_providers,
      [provider.id]: { ...api, base_url: proxyUrl, supports_websockets: false } } } } };
}
