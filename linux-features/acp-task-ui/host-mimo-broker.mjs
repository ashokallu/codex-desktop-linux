// MiMo's key stays in the parent. The guest sees only a bounded loopback API.
import { createServer, request as httpRequest } from "node:http";
import { Agent } from "node:https";
import { once } from "node:events";
import { timingSafeEqual } from "node:crypto";
import { chmod, lstat, unlink } from "node:fs/promises";
import { validMimoModel, MIMO_API_BASE, MIMO_MAX_OUTPUT_TOKENS } from "./host-mimo-contract.mjs";
import { createMimoUpstream } from "./host-mimo-upstream.mjs";

export async function startMimoBroker({
  socketPath,
  key,
  modelId,
  effortId = 'high',
  requestEffort = effortId,
  maxRequests = null,
  maxOutputTokens = MIMO_MAX_OUTPUT_TOKENS,
  reserve = () => false,
  request = null,
} = {}) {
  if (
    !socketPath?.startsWith("/") ||
    Buffer.byteLength(socketPath) > 103 ||
    typeof key !== "string" ||
    !key ||
    /[\x00-\x20\x7f]/.test(key) ||
    !validMimoModel(modelId) || (requestEffort !== null &&
      (typeof requestEffort !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(requestEffort))) ||
    (maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 0)) ||
    !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > MIMO_MAX_OUTPUT_TOKENS ||
    (request !== null && typeof request !== "function")
  )
    throw Error("MIMO_BROKER_OPTIONS_INVALID");
  const upstreamTransport = request === null ? await createMimoUpstream() : null;
  let closing = false,
    accepting = true,
    settlingPrompt = false,
    waitingRequest = false,
    closePromise,
    count = 0,
    promptRequests = 0,
    rejected = 0;
  const upstreamStatuses = {};
  const peers = new Set(),
    active = new Set();
  const deny = (response) => {
    rejected++;
    if (response.destroyed) return;
    response.writeHead(403);
    response.end();
  };
  const canAdmit = () => accepting && !settlingPrompt &&
    (maxRequests === null || promptRequests < maxRequests);
  async function waitWhile(pending, timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    while (pending() && performance.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const server = createServer(async (req, res) => {
    if (
      !canAdmit() ||
      req.method !== "POST" ||
      req.url !== "/v1/chat/completions" ||
      waitingRequest
    )
      return deny(res);
    // MiMo can start a second request before the first stream reaches EOF.
    // One waiting request is sufficient while keeping upstream contact serial.
    if (active.size) {
      // A pipelined response may not have been attached to the peer yet.
      const peerClosed = () => req.socket.destroyed || res.destroyed;
      waitingRequest = true;
      try { await waitWhile(() => active.size && canAdmit() && !peerClosed(), 30_000); }
      finally { waitingRequest = false; }
      if (peerClosed()) return;
      if (active.size || !canAdmit()) return deny(res);
    }
    const abort = new AbortController();
    active.add(abort);
    res.once("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    try {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) return deny(res);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      if (
        body?.model !== modelId.split("/")[1] ||
        body.stream !== true ||
        (requestEffort !== null && body.reasoning_effort !== requestEffort) ||
        !Array.isArray(body.messages) ||
        body.messages.length > 4096
      )
        return deny(res);
      const requestedTokens = body.max_completion_tokens ?? body.max_tokens ?? maxOutputTokens;
      if (!Number.isSafeInteger(requestedTokens) || requestedTokens < 1 ||
          body.max_completion_tokens != null && body.max_tokens != null && body.max_completion_tokens !== body.max_tokens)
        return deny(res);
      // Normalize the legacy harness spelling to Xiaomi's documented API field.
      body.max_completion_tokens = Math.min(requestedTokens, maxOutputTokens);
      delete body.max_tokens;
      if (
        !(await reserve()) ||
        !canAdmit() ||
        abort.signal.aborted
      )
        return deny(res);
      count++;
      promptRequests++;
      if (upstreamTransport) {
        const response = await upstreamTransport.fetchUpstream(MIMO_API_BASE + "/chat/completions", {
          method: "POST", redirect: "error", signal: abort.signal, body: JSON.stringify(body),
          headers: { "content-type": "application/json", authorization: "Bearer " + key },
        });
        upstreamStatuses[response.status] = (upstreamStatuses[response.status] ?? 0) + 1;
        if (!response.ok || closing || abort.signal.aborted) { abort.abort(); return deny(res); }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        let received = 0;
        for await (const chunk of response.body) {
          received += chunk.length;
          if (received > 64 * 1024 * 1024) { abort.abort(); throw Error("MIMO_RESPONSE_LIMIT"); }
          if (!res.write(chunk)) await once(res, "drain", { signal: abort.signal });
        }
        res.end();
        return;
      }
      await new Promise((resolve, reject) => {
        const agent = new Agent({ keepAlive: false, maxSockets: 1 });
        const upstream = request(
          MIMO_API_BASE + "/chat/completions",
          {
            method: "POST",
            agent,
            autoSelectFamily: false,
            rejectUnauthorized: true,
            signal: abort.signal,
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + key,
            },
          },
          (response) => {
            upstreamStatuses[response.statusCode] =
              (upstreamStatuses[response.statusCode] ?? 0) + 1;
            if (
              closing ||
              abort.signal.aborted ||
              response.statusCode !== 200
            ) {
              response.destroy();
              deny(res);
              return;
            }
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "cache-control": "no-store",
            });
            let received = 0;
            response.on("data", (chunk) => {
              received += chunk.length;
              if (received > 64 * 1024 * 1024) abort.abort();
            });
            response.once("error", reject);
            response.once("end", resolve);
            response.once("close", resolve);
            response.pipe(res);
          },
        );
        const finish = () => {
          agent.destroy();
          resolve();
        };
        upstream.once("error", reject);
        upstream.once("close", finish);
        upstream.end(JSON.stringify(body));
      });
    } catch {
      abort.abort();
      if (!res.headersSent) deny(res);
      else res.destroy();
    } finally {
      active.delete(abort);
    }
  });
  server.maxConnections = 8;
  server.on("connection", (peer) => {
    peers.add(peer);
    peer.once("close", () => peers.delete(peer));
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    await chmod(socketPath, 0o600);
  } catch (error) {
    for (const peer of peers) peer.destroy();
    server.close();
    throw error;
  }
  const identity = await lstat(socketPath);
  const revoke = () => {
    accepting = false;
    closing = true;
    for (const abort of active) abort.abort();
    upstreamTransport?.revoke();
  };
  return Object.freeze({
    snapshot: () => ({
      requests: count,
      promptRequests,
      maxRequestsPerPrompt: maxRequests,
      maxOutputTokens,
      rejected,
      upstreamStatuses: { ...upstreamStatuses },
      activeRequests: active.size,
      queuedRequests: Number(waitingRequest),
      peers: peers.size,
      ...(upstreamTransport ? { upstream: upstreamTransport.snapshot() } : {}),
    }),
    resetPromptRequests() {
      if (!accepting || closing || settlingPrompt || active.size || waitingRequest) throw Error("MIMO_PROMPT_NOT_QUIESCENT");
      promptRequests = 0;
    },
    async drainPrompt() {
      settlingPrompt = true;
      try {
        await waitWhile(() => active.size || waitingRequest, 5000);
        if (active.size || waitingRequest) {
          revoke();
          throw Error("MIMO_PROVIDER_REQUEST_STILL_ACTIVE");
        }
      } finally {
        settlingPrompt = false;
      }
    },
    quiesce() {
      accepting = false;
    },
    revoke,
    close() {
      return (closePromise ??= (async () => {
        revoke();
        for (const peer of peers) peer.destroy();
        await new Promise((resolve) => server.close(resolve));
        await waitWhile(() => active.size || peers.size || waitingRequest, 5000);
        if (active.size || peers.size || waitingRequest)
          throw Error("MIMO_BROKER_CLEANUP_UNPROVEN");
        await upstreamTransport?.close();
        try {
          const current = await lstat(socketPath);
          if (current.dev !== identity.dev || current.ino !== identity.ino)
            throw Error("MIMO_BROKER_SOCKET_CHANGED");
          await unlink(socketPath);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        return { activePeers: 0, closed: true, socketRemoved: true };
      })());
    },
  });
}

// A trusted-host MiMo process shares the host network, so it cannot reach the
// per-session Unix-socket broker through a private namespace. This gateway is
// the only endpoint its Desktop-written configuration names. It listens on
// loopback for the runtime's lifetime, so the port named in that pinned
// configuration cannot be taken over between sessions, and it forwards only
// while exactly one session broker is attached. The bearer value is a random
// gateway capability, not the Xiaomi key; the key never leaves the parent.
// It does not separate same-UID processes, which can read the owner's files.
export async function startMimoHostGateway({ token, host = "127.0.0.1" } = {}) {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) || host !== "127.0.0.1")
    throw Error("MIMO_GATEWAY_OPTIONS_INVALID");
  const expected = Buffer.from(token);
  const matches = (value) => {
    const presented = Buffer.from(typeof value === "string" ? value : "");
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  };
  // OpenAI-compatible clients present the key as a bearer value; Xiaomi also
  // documents an api-key header. Either must carry the exact capability.
  const capabilityPresented = (headers) => {
    const bearer = typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ")
      ? headers.authorization.slice(7) : null;
    return matches(bearer) || matches(headers["api-key"]);
  };
  const peers = new Set(), inflight = new Set();
  let target = null, closing = false, closePromise = null, authority = null,
    forwarded = 0, rejected = 0;
  const deny = (res, status = 403) => {
    rejected++;
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) { res.writeHead(status); res.end(); }
    else res.destroy();
  };
  const server = createServer((req, res) => {
    const authorized = capabilityPresented(req.headers);
    // A browser page can reach loopback; it sends Origin and cannot know the
    // capability. A rebinding name fails the exact Host check.
    if (closing || target === null || !authorized || req.headers.origin != null ||
        req.headers.host !== authority || req.method !== "POST" || req.url !== "/v1/chat/completions") {
      req.resume();
      return deny(res);
    }
    const attached = target;
    forwarded++;
    const entry = { attached, upstream: null, res };
    inflight.add(entry);
    const settle = () => inflight.delete(entry);
    const headers = { "content-type": "application/json" };
    if (typeof req.headers["content-length"] === "string") headers["content-length"] = req.headers["content-length"];
    entry.upstream = httpRequest({ socketPath: attached.socketPath, path: "/v1/chat/completions",
      method: "POST", headers }, (response) => {
      if (target !== attached || closing) { response.destroy(); deny(res); return settle(); }
      res.writeHead(response.statusCode, {
        "content-type": typeof response.headers["content-type"] === "string"
          ? response.headers["content-type"] : "application/octet-stream",
        "cache-control": "no-store",
      });
      response.once("error", () => res.destroy());
      response.once("end", settle);
      response.pipe(res);
    });
    entry.upstream.once("error", () => { deny(res, 502); settle(); });
    res.once("close", () => { if (!res.writableFinished) entry.upstream.destroy(); settle(); });
    req.pipe(entry.upstream);
  });
  server.maxConnections = 8;
  server.on("connection", (peer) => {
    peers.add(peer);
    peer.once("close", () => peers.delete(peer));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port: 0, exclusive: true }, resolve);
  });
  // A later accept failure must not become an unhandled event in the host.
  server.on("error", () => { rejected++; });
  const { port } = server.address();
  authority = `${host}:${port}`;
  const drop = (attached) => {
    for (const entry of inflight) if (attached === null || entry.attached === attached) {
      entry.upstream?.destroy();
      entry.res.destroy();
      inflight.delete(entry);
    }
  };
  return Object.freeze({
    host,
    port,
    baseURL: `http://${authority}/v1`,
    snapshot: () => ({ attached: target !== null, forwarded, rejected,
      inflight: inflight.size, peers: peers.size, closed: closing }),
    attach({ socketPath } = {}) {
      if (closing) throw Error("MIMO_GATEWAY_CLOSED");
      if (target !== null) throw Error("MIMO_GATEWAY_BUSY");
      if (typeof socketPath !== "string" || !socketPath.startsWith("/")) throw Error("MIMO_GATEWAY_OPTIONS_INVALID");
      const attached = Object.freeze({ socketPath });
      target = attached;
      return () => {
        if (target === attached) target = null;
        drop(attached);
      };
    },
    close() {
      return closePromise ??= (async () => {
        closing = true;
        target = null;
        drop(null);
        for (const peer of peers) peer.destroy();
        await new Promise((resolve) => server.close(resolve));
        const deadline = Date.now() + 5000;
        while ((peers.size || inflight.size) && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 10));
        if (peers.size || inflight.size) throw Error("MIMO_GATEWAY_CLEANUP_UNPROVEN");
        return { closed: true, activePeers: 0 };
      })();
    },
  });
}
