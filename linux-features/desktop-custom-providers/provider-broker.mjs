// Desktop's app-server checks a thread's saved provider against its own
// launch configuration before resume and each turn. Keep one native server per
// selected provider while presenting the existing single stdio connection.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import runtimeModule from "./runtime.js";
import profiles from "./session-cache-profiles.js";
import { routeCacheRequest, sessionCacheProfile, startSessionCacheProxy } from "./session-cache.mjs";

const { createDesktopProviderRuntime } = runtimeModule;
const { SESSION_CACHE_PROVIDERS } = profiles;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
const MAX_PENDING = 4096;
const INTERNAL_TIMEOUT_MS = 20000;
const LOADED_PAGE_LIMIT = 100;
const MAX_LOADED_THREADS = 10000;
const MAX_LOADED_PAGES = 101;
const CURSOR_TTL_MS = 5 * 60 * 1000;
const MAX_CURSORS = 64;
const PRIMARY = Symbol("primary");
const idKey = id => `${typeof id}:${String(id)}`;
const validId = id => typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id));
class RoutingError extends Error {}

function rpcError(id, message, code = -32603) {
  return { id, error: { code, message } };
}

async function loadRouting(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) || info.size > 65536) throw Error();
    const raw = JSON.parse(await handle.readFile("utf8"));
    const runtime = createDesktopProviderRuntime({ rpc: async () => {}, sessionCacheProviders: SESSION_CACHE_PROVIDERS });
    return { raw, normalized: runtime.normalize(raw) };
  } finally { await handle.close(); }
}

function providerArguments(id, api) {
  const base = `model_providers.${id}`;
  return ["-c", `model_provider=${JSON.stringify(id)}`,
    "-c", `${base}.name=${JSON.stringify(api.name)}`,
    "-c", `${base}.base_url=${JSON.stringify(api.base_url)}`,
    "-c", `${base}.env_key=${JSON.stringify(api.env_key)}`,
    "-c", `${base}.wire_api="responses"`,
    "-c", `${base}.requires_openai_auth=false`];
}

function secondaryArguments(args) {
  // These are app-wide actions, not properties of an individual chat. Running
  // them on every provider process would create extra remote-control sessions
  // or sign out the shared account again.
  return args.filter(arg => !["--remote-control", "--startup-sign-out"].some(flag => arg === flag || arg.startsWith(flag + "=")));
}

// App-server stdio is newline-delimited JSON, including messages split across
// arbitrary writes. Preserve a malformed primary line for the native parser.
function readLines(stream, onLine, onEnd, onOverflow) {
  stream.setEncoding("utf8");
  let buffer = "", failed = false;
  stream.on("data", chunk => {
    if (failed) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) { failed = true; stream.pause(); onOverflow(); return; }
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      onLine(line);
    }
  });
  stream.once("end", () => { if (buffer.trim()) onLine(buffer); onEnd?.(); });
}

export async function runProviderBroker({ cli, args, env, routingFile, cacheProvider = null, cacheModels = [] }) {
  const listen = args.flatMap((arg, i) => arg === "--listen" ? [args[i + 1]] : arg.startsWith("--listen=") ? [arg.slice(9)] : []);
  if (listen.some(value => value !== "stdio://")) throw Error("Desktop provider routing requires an app-server stdio connection");
  const peers = new Map(), bindings = new Map(), statuses = new Map(), clientRequests = new Set();
  const serverRequests = new Map(), nativeServerRequests = new Map(), cursors = new Map();
  const backpressured = new Set();
  let initialParams, initialized = false, ending = false, outputPaused = false, proxyPromise;

  function sendOutput(message) {
    const line = typeof message === "string" ? message : JSON.stringify(message);
    if (!process.stdout.write(line + "\n") && !outputPaused) {
      outputPaused = true;
      for (const peer of peers.values()) peer.child.stdout.pause();
      process.stdout.once("drain", () => {
        outputPaused = false;
        for (const peer of peers.values()) peer.child.stdout.resume();
      });
    }
  }

  function bindThread(id, peer) {
    if (typeof id !== "string" || !id) return;
    const previous = bindings.get(id);
    if (previous && previous !== peer) throw new RoutingError("The task is already loaded by another provider server.");
    bindings.set(id, peer);
  }

  function clearPeer(peer) {
    backpressured.delete(peer);
    if (!backpressured.size && !ending) process.stdin.resume();
    for (const [id, owner] of bindings) if (owner === peer) {
      bindings.delete(id); statuses.delete(id);
      if (!ending && peer.key !== PRIMARY) sendOutput({ method: "thread/status/changed", params: { threadId: id, status: { type: "systemError" } } });
    }
    for (const [externalId, request] of serverRequests) if (request.peer === peer) {
      serverRequests.delete(externalId); nativeServerRequests.delete(request.nativeKey);
      if (!ending && typeof request.threadId === "string")
        sendOutput({ method: "serverRequest/resolved", params: { threadId: request.threadId, requestId: externalId } });
    }
  }

  function writePeer(peer, text, callback) {
    if (!peer.child.stdin.write(text, callback) && !backpressured.has(peer)) {
      backpressured.add(peer); process.stdin.pause();
      peer.child.stdin.once("drain", () => {
        backpressured.delete(peer);
        if (!backpressured.size && !ending) process.stdin.resume();
      });
    }
  }

  function makePeer(key, launchArgs, launchEnv) {
    const child = spawn(cli, launchArgs, { env: launchEnv, stdio: ["pipe", "pipe", "inherit"] });
    const peer = { key, child, pending: new Map(), ready: false, alive: true };
    peers.set(key, peer);
    if (outputPaused) child.stdout.pause();
    child.stdin.on("error", () => {});
    const terminal = new Promise(resolve => {
      child.once("error", () => resolve({ code: 1, signal: null }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    peer.terminal = terminal.then(result => {
      if (!peer.alive) return result;
      peer.alive = false;
      if (peers.get(key) === peer) peers.delete(key);
      for (const pending of peer.pending.values()) {
        clearTimeout(pending.timer);
        pending.resolve(rpcError(pending.id, "The Desktop provider server disconnected; the request outcome may be unknown."));
      }
      peer.pending.clear(); clearPeer(peer);
      return result;
    });
    readLines(child.stdout, line => {
      let message;
      try { message = JSON.parse(line); } catch {
        if (key === PRIMARY) sendOutput(line); else child.kill("SIGTERM");
        return;
      }
      if (message?.method && validId(message.id)) {
        // Native IDs are only unique within a server. Rewrite them so replies
        // and later resolved notifications return to the correct server.
        const nativeKey = `${String(key)}:${idKey(message.id)}`;
        for (const [externalId, pending] of serverRequests) {
          if (pending.replied && (Date.now() - pending.repliedAt > CURSOR_TTL_MS || serverRequests.size >= MAX_PENDING)) {
            serverRequests.delete(externalId); nativeServerRequests.delete(pending.nativeKey);
          }
        }
        if (nativeServerRequests.has(nativeKey) || serverRequests.size >= MAX_PENDING) return child.kill("SIGTERM");
        const externalId = `desktop-provider:${randomUUID()}`;
        nativeServerRequests.set(nativeKey, externalId);
        serverRequests.set(externalId, { peer, nativeId: message.id, nativeKey, threadId: message.params?.threadId, replied: false });
        sendOutput({ ...message, id: externalId });
        return;
      }
      if (message?.method) {
        if (message.method === "serverRequest/resolved") {
          const nativeKey = `${String(key)}:${idKey(message.params?.requestId)}`;
          const externalId = nativeServerRequests.get(nativeKey);
          if (!externalId) return;
          nativeServerRequests.delete(nativeKey); serverRequests.delete(externalId);
          message = { ...message, params: { ...message.params, requestId: externalId } };
        }
        try {
          if (message.method === "thread/started") bindThread(message.params?.thread?.id, peer);
          if (message.method === "thread/status/changed" && bindings.get(message.params?.threadId) === peer)
            statuses.set(message.params.threadId, message.params.status);
        } catch { child.kill("SIGTERM"); return; }
        // Account and remote-control state belongs to the primary connection.
        if (key !== PRIMARY && /^(?:account\/|remoteControl\/)/.test(message.method)) return;
        sendOutput(message);
        return;
      }
      if (!validId(message?.id)) return;
      const pending = peer.pending.get(idKey(message.id));
      if (!pending) return;
      peer.pending.delete(idKey(message.id)); clearTimeout(pending.timer);
      pending.resolve(message);
    }, null, () => child.kill("SIGTERM"));
    return peer;
  }

  function request(peer, message, internal = false) {
    if (!peer?.alive) return Promise.resolve(rpcError(message.id, "The Desktop provider server is unavailable."));
    const key = idKey(message.id);
    if (peer.pending.has(key) || peer.pending.size >= MAX_PENDING) return Promise.resolve(rpcError(message.id, "Duplicate or excessive app-server requests.", -32600));
    return new Promise(resolve => {
      const timer = internal ? setTimeout(() => {
        peer.pending.delete(key);
        resolve(rpcError(message.id, "The Desktop provider server did not respond."));
      }, INTERNAL_TIMEOUT_MS) : null;
      peer.pending.set(key, { id: message.id, resolve, timer });
      writePeer(peer, JSON.stringify(message) + "\n", error => {
        if (!error) return;
        const pending = peer.pending.get(key);
        if (pending) { peer.pending.delete(key); clearTimeout(timer); resolve(rpcError(message.id, "The Desktop provider server is unavailable.")); }
      });
    });
  }

  async function internal(peer, method, params) {
    const response = await request(peer, { id: `desktop-internal:${randomUUID()}`, method, params }, true);
    if (response.error) throw new RoutingError("Cannot verify Desktop provider server state.");
    return response.result;
  }

  async function selectedProvider(id, params) {
    let routing;
    try { routing = await loadRouting(routingFile); } catch { throw new RoutingError("Cannot load Desktop provider configuration."); }
    const definition = routing.normalized.providers.find(provider => provider.id === id);
    const given = params?.config?.model_providers?.[id];
    if (!definition?.api || !isDeepStrictEqual(given, definition.api) ||
        (typeof params.model === "string" && routing.normalized.mappings[params.model] !== id)) {
      throw new RoutingError("The task's provider no longer matches Desktop provider settings. Restart Desktop after updating them.");
    }
    return { definition, routing };
  }

  async function providerPeer(id, params) {
    const { definition, routing } = await selectedProvider(id, params);
    let peer = peers.get(id);
    if (peer) {
      if (!isDeepStrictEqual(peer.api, definition.api)) throw new RoutingError("Provider settings changed. Restart Desktop before using this provider.");
      await peer.starting;
      if (!peer.alive) throw new RoutingError("The Desktop provider server is unavailable.");
      return peer;
    }
    if (!initialized || !initialParams || ending) throw new RoutingError("The Desktop app-server connection is not initialized.");
    const selectedKeys = new Set(routing.normalized.providers.map(provider => provider.api?.env_key).filter(Boolean));
    const childEnv = { ...env };
    for (const key of selectedKeys) if (key !== definition.api.env_key) delete childEnv[key];
    peer = makePeer(id, [...secondaryArguments(args), ...providerArguments(id, definition.api)], childEnv);
    peer.api = definition.api;
    peer.starting = (async () => {
      const result = await internal(peer, "initialize", initialParams);
      if (!peer.alive || !result) throw new RoutingError("The Desktop provider server failed to initialize.");
      writePeer(peer, JSON.stringify({ method: "initialized" }) + "\n");
      peer.ready = true;
    })().catch(error => { peer.child.kill("SIGTERM"); throw error; });
    await peer.starting;
    return peer;
  }

  async function listLoaded(params) {
    const now = Date.now();
    for (const [key, entry] of cursors) if (entry.expires < now) cursors.delete(key);
    const requestedLimit = params?.limit;
    if (requestedLimit != null && (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1)) throw new RoutingError("Invalid loaded-task page size.");
    const limit = requestedLimit == null ? MAX_LOADED_THREADS : Math.min(requestedLimit, MAX_LOADED_THREADS);
    let ids, offset;
    if (params?.cursor != null) {
      const entry = cursors.get(params.cursor);
      if (!entry) throw new RoutingError("The loaded-task cursor is unavailable. Restart the listing.");
      ({ ids, offset } = entry);
    } else {
      const all = new Set();
      const currentPeers = [...peers.values()].filter(peer => peer.alive);
      await Promise.all(currentPeers.map(peer => peer.starting));
      for (const peer of currentPeers) {
        let cursor = null, pageCount = 0; const seen = new Set();
        do {
          if (++pageCount > MAX_LOADED_PAGES) throw new RoutingError("Loaded-task listing exceeds its bound.");
          const page = await internal(peer, "thread/loaded/list", { cursor, limit: LOADED_PAGE_LIMIT });
          if (!Array.isArray(page?.data) || page.data.some(id => typeof id !== "string") ||
              (page.nextCursor != null && typeof page.nextCursor !== "string")) throw new RoutingError("Invalid loaded-task page.");
          for (const id of page.data) all.add(id);
          if (all.size > MAX_LOADED_THREADS || (page.nextCursor != null && seen.has(page.nextCursor))) throw new RoutingError("Loaded-task listing exceeds its bound.");
          cursor = page.nextCursor;
          if (cursor != null) seen.add(cursor);
        } while (cursor != null);
      }
      ids = [...all]; offset = 0;
    }
    const data = ids.slice(offset, offset + limit);
    let nextCursor = null;
    if (offset + limit < ids.length) {
      if (cursors.size >= MAX_CURSORS) throw new RoutingError("Too many loaded-task listings.");
      nextCursor = `desktop-loaded:${randomUUID()}`;
      cursors.set(nextCursor, { ids, offset: offset + limit, expires: now + CURSOR_TTL_MS });
    }
    return { data, nextCursor };
  }

  async function handle(message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) return sendOutput(rpcError(null, "Invalid app-server message.", -32600));
    if (!message.method && validId(message.id)) {
      const waiting = serverRequests.get(message.id);
      if (!waiting || waiting.replied || !waiting.peer.alive) return;
      waiting.replied = true; waiting.repliedAt = Date.now();
      writePeer(waiting.peer, JSON.stringify({ ...message, id: waiting.nativeId }) + "\n");
      return;
    }
    if (typeof message.method !== "string") return sendOutput(rpcError(message.id ?? null, "Invalid app-server method.", -32600));
    const primary = peers.get(PRIMARY);
    if (!validId(message.id)) {
      if (primary) writePeer(primary, JSON.stringify(message) + "\n");
      return;
    }
    const requestKey = idKey(message.id);
    if (clientRequests.has(requestKey) || clientRequests.size >= MAX_PENDING) return sendOutput(rpcError(message.id, "Duplicate or excessive app-server requests.", -32600));
    clientRequests.add(requestKey);
    try {
      if (message.method === "thread/loaded/list") return sendOutput({ id: message.id, result: await listLoaded(message.params) });
      const threadId = message.params?.threadId;
      let peer = typeof threadId === "string" ? bindings.get(threadId) : null;
      if (!peer && ["thread/start", "thread/resume", "thread/fork"].includes(message.method) &&
          typeof message.params?.modelProvider === "string" && message.params.modelProvider !== "openai") {
        peer = await providerPeer(message.params.modelProvider, message.params);
      }
      peer ??= primary;
      if (!peer?.alive) throw new RoutingError("The Desktop app-server connection is unavailable.");
      if (peer.key !== PRIMARY && ["thread/start", "thread/resume", "thread/fork"].includes(message.method)) {
        const { definition } = await selectedProvider(peer.key, message.params);
        if (!isDeepStrictEqual(peer.api, definition.api) || message.params.modelProvider !== peer.key) throw new RoutingError("The task's provider changed. Restart Desktop before continuing.");
      }
      if (peer.key !== PRIMARY && message.method === "turn/start") {
        let routing;
        try { routing = (await loadRouting(routingFile)).normalized; } catch { throw new RoutingError("Cannot load Desktop provider configuration."); }
        const definition = routing.providers.find(provider => provider.id === peer.key);
        const models = [message.params?.model, message.params?.collaborationMode?.settings?.model].filter(model => typeof model === "string" && model);
        if (!definition?.api || !isDeepStrictEqual(peer.api, definition.api) || models.some(model => routing.mappings[model] !== peer.key))
          throw new RoutingError("The task's provider changed. Restart Desktop before continuing.");
      }
      let routed = message;
      if (cacheProvider && peer.key === cacheProvider.id && ["thread/start", "thread/resume", "thread/fork"].includes(message.method)) {
        if (!proxyPromise) {
          const profile = sessionCacheProfile(cacheProvider.id);
          if (!profile.replaysStoredState || cacheProvider.api?.base_url?.replace(/\/$/, "") !== profile.endpoint) throw new RoutingError("Desktop session caching is unavailable for this provider.");
          proxyPromise = startSessionCacheProxy({ apiKey: env[cacheProvider.api.env_key], models: cacheModels, provider: profile });
        }
        const proxy = await proxyPromise;
        routed = routeCacheRequest(message, proxy.baseUrl, cacheProvider);
      }
      const response = await request(peer, routed);
      // Desktop treats a successful initialize response as ready and does not
      // always send an initialized notification. Bind only successful params.
      if (message.method === "initialize" && peer.key === PRIMARY && !response.error &&
          response.result !== null && typeof response.result === "object" && !Array.isArray(response.result)) {
        initialParams = message.params;
        initialized = true;
      }
      if (!response.error && ["thread/start", "thread/resume", "thread/fork"].includes(message.method)) bindThread(response.result?.thread?.id, peer);
      if (!response.error && message.method === "thread/list" && Array.isArray(response.result?.data)) {
        response.result = { ...response.result, data: response.result.data.map(thread => statuses.has(thread.id) ? { ...thread, status: statuses.get(thread.id) } : thread) };
      }
      sendOutput(response);
    } catch (error) {
      sendOutput(rpcError(message.id, error instanceof RoutingError ? error.message : "Desktop provider routing failed. Check provider settings."));
    } finally { clientRequests.delete(requestKey); }
  }

  const primary = makePeer(PRIMARY, args, env);
  readLines(process.stdin, line => {
    let message;
    try { message = JSON.parse(line); } catch { writePeer(primary, line + "\n"); return; }
    void handle(message);
  }, () => { ending = true; for (const peer of peers.values()) peer.child.stdin.end(); }, () => {
    ending = true; for (const peer of peers.values()) peer.child.kill("SIGTERM");
  });
  const handlers = new Map();
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    const handler = () => { ending = true; for (const peer of peers.values()) peer.child.kill(signal); };
    handlers.set(signal, handler); process.on(signal, handler);
  }
  try {
    const result = await primary.terminal;
    ending = true; process.stdin.destroy();
    const remaining = [...peers.values()];
    for (const peer of remaining) peer.child.kill("SIGTERM");
    let deadline;
    await Promise.race([Promise.all(remaining.map(peer => peer.terminal)), new Promise(resolve => { deadline = setTimeout(resolve, 5000); })]);
    clearTimeout(deadline);
    for (const peer of remaining) if (peer.alive) { peer.child.kill("SIGKILL"); peer.child.stdout.destroy(); }
    await Promise.all(remaining.map(peer => peer.terminal));
    return result.code ?? ({ SIGINT: 130, SIGHUP: 129, SIGTERM: 143 }[result.signal] ?? 1);
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    const proxy = await proxyPromise?.catch(() => null);
    await proxy?.close();
  }
}
