import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { SessionCache, startSessionCacheProxy, routeCacheRequest, normalizeUsage, sessionCacheProfile, SESSION_CACHE_PROVIDERS, QWENCLOUD_ENDPOINT } from "./session-cache.mjs";
const require = createRequire(import.meta.url);
const { createDesktopProviderRuntime } = require("./runtime.js");
const fixture = require("./desktop-model-providers.example.json");
const user = text => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const tool = { type: "function_call", id: "fc1", name: "echo", call_id: "call1", arguments: "{}", status: "completed" };
const reasoning = { type: "reasoning", id: "rs1", summary: [{ type: "summary_text", text: "Check the fixture." }],
  content: null, encrypted_content: null, status: null };
const result = { type: "function_call_output", call_id: "call1", output: "fixture value" };
const seed = () => ({ model: "qwen3.8-max", prompt_cache_key: "task-1", stream: true, store: false,
  tools: [{ type: "function", name: "echo" }], input: [user("stable prefix")] });
const completed = () => ({ id: "resp1", status: "completed", output: [reasoning, tool],
  usage: { input_tokens: 4096, input_tokens_details: { cached_tokens: 1024 }, output_tokens: 16,
    x_details: [{ prompt_tokens_details: { cache_creation_input_tokens: 2048 } }] } });
const continuation = () => ({ ...seed(), input: [...seed().input, { ...reasoning, status: undefined },
  { ...tool, id: "another transport id", status: undefined }, result] });

test("only a provider whose endpoint replays stored state can opt into session caching", () => {
  const runtime = createDesktopProviderRuntime({ rpc() {}, sessionCacheProviders: SESSION_CACHE_PROVIDERS });
  for (const value of [true, false]) {
    const config = structuredClone(fixture);
    config.providers.find(p => p.id === "qwencloud").session_cache = value;
    assert.doesNotThrow(() => runtime.normalize(config));
  }
  for (const change of [p => p.session_cache = "true", p => p.api.base_url = "https://example.com/v1"]) {
    const config = structuredClone(fixture); change(config.providers.find(p => p.id === "qwencloud"));
    assert.throws(() => runtime.normalize(config));
  }
  // An endpoint that accepts previous_response_id without restoring the
  // context would truncate the conversation, so it cannot take the transport.
  const minimax = structuredClone(fixture);
  minimax.providers.find(p => p.id === "minimax").session_cache = true;
  assert.throws(() => runtime.normalize(minimax));
  const unregistered = structuredClone(fixture);
  unregistered.providers.find(p => p.id === "mimo").session_cache = true;
  assert.throws(() => runtime.normalize(unregistered));
  // Without the installed registry the option stays closed.
  const closed = createDesktopProviderRuntime({ rpc() {} });
  const config = structuredClone(fixture);
  config.providers.find(p => p.id === "qwencloud").session_cache = true;
  assert.throws(() => closed.normalize(config));
});

test("every session-cache profile records its endpoint, header and verified capability", () => {
  for (const [id, profile] of Object.entries(SESSION_CACHE_PROVIDERS)) {
    assert.equal(profile.id, id);
    assert.match(profile.endpoint, /^https:\/\//);
    assert.equal(typeof profile.headers, "object");
    assert.equal(typeof profile.replaysStoredState, "boolean");
    assert.equal(typeof profile.deletesResponses, "boolean");
    assert.match(profile.verifiedOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(typeof profile.probeModel, "string");
    assert.equal(typeof profile.envKey, "string");
    // An eligible profile needs no limitation note; an ineligible one must say why.
    if (profile.replaysStoredState) assert.equal(profile.limitation, undefined);
    else assert.match(profile.limitation, /stored context/);
  }
  // A provider that cannot replay stored state must say why.
  assert.equal(SESSION_CACHE_PROVIDERS.qwencloud.replaysStoredState, true);
  assert.equal(SESSION_CACHE_PROVIDERS.minimax.replaysStoredState, false);
  assert.match(SESSION_CACHE_PROVIDERS.minimax.limitation, /does not give the model the stored context/);
  assert.throws(() => sessionCacheProfile("mimo"), /unknown session-cache provider/);
  assert.equal(sessionCacheProfile("minimax").endpoint, "https://api.minimax.io/v1");
});

test("the transport refuses a provider that cannot replay stored state", async () => {
  await assert.rejects(() => startSessionCacheProxy({ apiKey: "offline-key", models: ["MiniMax-M3.1-Flash"],
    provider: SESSION_CACHE_PROVIDERS.minimax }), /does not replay stored response state/);
  await assert.rejects(() => startSessionCacheProxy({ apiKey: "offline-key", models: ["MiniMax-M3.1-Flash"],
    provider: { ...SESSION_CACHE_PROVIDERS.minimax, replaysStoredState: true } }), /does not replay stored response state/);
});

test("native full-history tool replay becomes one linked delta without duplicated context", () => {
  const cache = new SessionCache();
  const first = cache.begin(seed());
  assert.equal(first.request.store, true);
  assert.equal(first.request.previous_response_id, undefined);
  first.accept(completed()); first.release(true);
  const input = continuation(), original = structuredClone(input);
  const next = cache.begin(input);
  assert.equal(next.request.previous_response_id, "resp1");
  assert.deepEqual(next.request.input, [result]);
  assert.deepEqual(input, original);
  next.release(false);
  assert.equal(cache.begin(input).request.previous_response_id, undefined);
});

test("changed history, model, tools, task and expired state start with full context", () => {
  for (const change of [
    body => body.input[0] = user("compacted or revised history"),
    body => body.model = "qwen3.8-flash",
    body => body.tools = [],
    body => body.prompt_cache_key = "fork-2",
    body => body.instructions = "new instructions",
  ]) {
    const cache = new SessionCache(); const first = cache.begin(seed());
    first.accept(completed()); first.release(true);
    const body = continuation(); change(body);
    const next = cache.begin(body);
    assert.equal(next.request.previous_response_id, undefined);
    assert.deepEqual(next.request.input, body.input); next.release(false);
  }
  let now = 0; const cache = new SessionCache({ now: () => now });
  const first = cache.begin(seed()); first.accept(completed()); first.release(true); now = 240001;
  assert.equal(cache.begin(continuation()).request.previous_response_id, undefined);
  assert.equal(new SessionCache().begin(continuation()).request.previous_response_id, undefined, "restart has no checkpoint");
});

test("concurrent requests cannot advance the same task checkpoint", () => {
  const cache = new SessionCache(); const first = cache.begin(seed());
  assert.throws(() => cache.begin(seed()), /concurrent/);
  const other = cache.begin({ ...seed(), prompt_cache_key: "other-task" }); other.release(false);
  first.accept(completed()); first.release(false);
  assert.equal(cache.begin(continuation()).request.previous_response_id, undefined);
});

test("partial or failed responses never become replay checkpoints", () => {
  for (const response of [{ ...completed(), status: "incomplete" }, { ...completed(), status: "failed" },
    { ...completed(), output: [null] }]) {
    const cache = new SessionCache(); const first = cache.begin(seed()); first.accept(response); first.release(true);
    assert.equal(cache.begin(continuation()).request.previous_response_id, undefined);
  }
});

test("cache creation is mapped from measured billing fields without fabricating unknown counts", () => {
  const response = completed(); normalizeUsage(response);
  assert.equal(response.usage.input_tokens_details.cache_write_tokens, 2048);
  assert.equal(response.usage.input_tokens_details.cached_tokens, 1024);
  for (const details of [[], [{}], [{ prompt_tokens_details: { cache_write_tokens: -1 } }],
    [{ prompt_tokens_details: { cache_write_tokens: 4000 } }]]) {
    const value = completed(); value.usage.x_details = details; normalizeUsage(value);
    assert.equal(value.usage.input_tokens_details.cache_write_tokens, undefined);
  }
});

test("only selected native QwenCloud thread routes use the loopback transport", () => {
  const provider = fixture.providers.find(p => p.id === "qwencloud");
  const proxy = "http://127.0.0.1:1234/cap/v1";
  for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
    const message = { id: 1, method, params: { modelProvider: "qwencloud", config: {
      model_providers: { qwencloud: { ...provider.api, wire_api: "responses" } } } } };
    const routed = routeCacheRequest(message, proxy, provider);
    assert.equal(routed.params.config.model_providers.qwencloud.base_url, proxy);
    assert.equal(message.params.config.model_providers.qwencloud.base_url, QWENCLOUD_ENDPOINT);
    const other = structuredClone(message); other.params.modelProvider = "openai";
    assert.equal(routeCacheRequest(other, proxy, provider), other);
    message.params.config.model_providers.qwencloud.base_url = "https://example.com/v1";
    assert.throws(() => routeCacheRequest(message, proxy, provider));
  }
});

test("real HTTP boundary enforces auth and endpoint, streams chunked SSE and forwards only the new tool result", async () => {
  const calls = [];
  const proxy = await startSessionCacheProxy({ apiKey: "offline-key", models: ["qwen3.8-max"], provider: SESSION_CACHE_PROVIDERS.qwencloud, fetchImpl: async (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body) });
    const event = { type: "response.completed", response: completed() };
    const bytes = new TextEncoder().encode("event: response.completed\r\ndata: " + JSON.stringify(event) + "\r\n\r\n");
    return new Response(new ReadableStream({ start(controller) {
      for (let n = 0; n < bytes.length; n += 7) controller.enqueue(bytes.slice(n, n + 7)); controller.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    const send = (body, key = "offline-key") => fetch(proxy.baseUrl + "/responses", {
      method: "POST", headers: { authorization: "Bearer " + key }, body: JSON.stringify(body) });
    assert.equal((await send(seed(), "wrong-key")).status, 403);
    assert.equal((await send({ ...seed(), model: "unselected-model" })).status, 400);
    assert.equal((await send({ ...seed(), previous_response_id: "manual-id" })).status, 400);
    assert.equal(calls.length, 0);
    const first = await send(seed()); const firstText = await first.text();
    assert.match(firstText, /"cache_write_tokens":2048/);
    const next = await send(continuation()); await next.text();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, QWENCLOUD_ENDPOINT + "/responses");
    assert.equal(calls[0].headers["x-dashscope-session-cache"], "enable");
    assert.equal(calls[0].body.store, true);
    assert.equal(calls[1].body.previous_response_id, "resp1");
    assert.deepEqual(calls[1].body.input, [result]);
  } finally { await proxy.close(); }
});

test("transport failures clear checkpoints without silently replaying a generation", async () => {
  const calls = [];
  const proxy = await startSessionCacheProxy({ apiKey: "offline-key", models: ["qwen3.8-max"], provider: SESSION_CACHE_PROVIDERS.qwencloud, fetchImpl: async (_, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 2) throw Error("synthetic transport failure with private detail");
    return Response.json(completed());
  } });
  try {
    const send = body => fetch(proxy.baseUrl + "/responses", { method: "POST",
      headers: { authorization: "Bearer offline-key" }, body: JSON.stringify(body) });
    await (await send(seed())).text();
    const failed = await send(continuation());
    assert.equal(failed.status, 502);
    assert.doesNotMatch(await failed.text(), /private detail/);
    assert.equal(calls.length, 2, "no bridge retry");
    await (await send(continuation())).text();
    assert.equal(calls[2].previous_response_id, undefined);
    assert.deepEqual(calls[2].input, JSON.parse(JSON.stringify(continuation().input)));
  } finally { await proxy.close(); }
});
