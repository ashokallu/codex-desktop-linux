#!/usr/bin/env node
// Explicit, bounded provider probe. Never changes the user's live configuration.
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import profiles from "./session-cache-profiles.js";

const { values } = parseArgs({ options: {
  run: { type: "boolean", default: false },
  provider: { type: "string", default: "qwencloud" },
  "key-file": { type: "string" },
  output: { type: "string" },
} });
const profile = Object.prototype.hasOwnProperty.call(profiles.SESSION_CACHE_PROVIDERS, values.provider)
  ? profiles.SESSION_CACHE_PROVIDERS[values.provider] : null;
if (!profile) throw Error(`Unknown session-cache provider: ${values.provider}`);
const endpoint = profile.endpoint;
const plan = { provider: profile.id, endpoint, model: profile.probeModel, effort: "low", generationRequests: 3,
  maxOutputTokensPerRequest: 1024, timeoutMsPerRequest: 120000,
  context: "synthetic only", store: true,
  cleanup: profile.deletesResponses
    ? "DELETE each response created by this probe; no automatic generation retries"
    : "the endpoint does not expose DELETE /responses/{id}; this probe leaves its stored responses in place" };
if (!values.run) {
  console.log(JSON.stringify(plan, null, 2));
} else {
  if (!values.output) throw Error("--output is required with --run");
  let keyPath = values["key-file"];
  if (keyPath === undefined) {
    const appId = process.env.CODEX_LINUX_APP_ID || "rosterloom";
    if (/[^A-Za-z0-9._-]/u.test(appId) || appId === "." || appId === "..") {
      throw Error("Invalid Desktop application ID");
    }
    const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    keyPath = path.join(configHome, appId, "provider-keys", profile.envKey);
  }
  const output = path.resolve(values.output);
  await mkdir(output, { recursive: false, mode: 0o700 });
  const key = (await readFile(keyPath, "utf8")).trim();
  if (!key || /\s/.test(key)) throw Error("Expected a complete single-line API key");
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...profile.headers };
  const created = [];
  const receipt = { plan, startedAt: new Date().toISOString(), calls: [], cleanup: [], passed: false };
  const save = (name, value) => writeFile(path.join(output, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  async function request(body, label) {
    const start = performance.now();
    const response = await fetch(endpoint + "/responses", { method: "POST", headers,
      body: JSON.stringify({ model: plan.model, store: true, stream: false,
        reasoning: { effort: plan.effort }, max_output_tokens: plan.maxOutputTokensPerRequest,
        instructions: "This is a synthetic compatibility test. Follow the requested output format exactly.", ...body }),
      signal: AbortSignal.timeout(plan.timeoutMsPerRequest), redirect: "error" });
    const data = await response.json();
    const call = { label, httpStatus: response.status, elapsedMs: Math.round(performance.now() - start),
      model: data.model ?? null, responseId: data.id ?? null, status: data.status ?? null, usage: data.usage ?? null };
    receipt.calls.push(call);
    if (response.ok && typeof data.id === "string") created.push(data.id);
    await save(label + ".response.json", data);
    if (!response.ok) throw Error(`${label}: HTTP ${response.status}`);
    if (data.status !== "completed" || typeof data.id !== "string") throw Error(`${label}: response did not complete`);
    return data;
  }
  function text(response) {
    return response.output?.flatMap(item => item.content ?? []).filter(part => part.type === "output_text")
      .map(part => part.text).join("").trim();
  }
  try {
    const code = "moss-" + randomUUID();
    const prefix = Array.from({ length: 100 }, (_, n) =>
      `Reference paragraph ${n}: A redwood forest contains trees, ferns, moss, insects, birds, and streams. This synthetic document is used only to measure reuse of an unchanged context prefix.`).join("\n");
    const first = await request({ input: prefix + `\nRemember the verification code ${code}. Reply only READY.` }, "01-seed");
    if (text(first) !== "READY") throw Error("Seed response did not follow the fixture");
    const tools = [{ type: "function", name: "echo_probe", description: "Return a synthetic verification code.",
      parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false } }];
    const second = await request({ previous_response_id: first.id,
      input: "Call echo_probe with the verification code from the earlier context. Do not invent a new code.",
      tools, tool_choice: { type: "function", name: "echo_probe" } }, "02-tool-call");
    const calls = second.output?.filter(item => item.type === "function_call") ?? [];
    if (calls.length !== 1 || calls[0].name !== "echo_probe" || JSON.parse(calls[0].arguments).code !== code)
      throw Error("Stored-context tool call did not preserve the verification code");
    const third = await request({ previous_response_id: second.id, tools, tool_choice: "none",
      input: [{ type: "function_call_output", call_id: calls[0].call_id, output: JSON.stringify({ code }) },
        { role: "user", content: "Reply only with the verification code returned by the tool." }] }, "03-tool-result");
    receipt.contextPreserved = text(third) === code;
    receipt.cacheHitObserved = receipt.calls.slice(1).some(call =>
      (call.usage?.input_tokens_details?.cached_tokens ?? 0) > 0);
    receipt.passed = receipt.contextPreserved && receipt.cacheHitObserved;
    if (!receipt.passed) throw Error("Context or cache-hit acceptance failed");
  } catch (error) {
    // Network/library errors can contain request internals; retain only a closed failure class.
    receipt.failure = /^(01-seed|02-tool-call|03-tool-result): HTTP \d+$/.test(error.message)
      ? error.message : "Session-cache fixture failed; inspect private response artifacts";
    process.exitCode = 1;
  } finally {
    for (const id of created) {
      if (!profile.deletesResponses) {
        receipt.cleanup.push({ responseId: id, deleted: false,
          failure: "the endpoint does not expose DELETE /responses/{id}" });
        continue;
      }
      try {
        const response = await fetch(endpoint + "/responses/" + encodeURIComponent(id), {
          method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(20000) });
        receipt.cleanup.push({ responseId: id, httpStatus: response.status, deleted: response.ok });
        if (!response.ok) process.exitCode = 1;
      } catch {
        receipt.cleanup.push({ responseId: id, deleted: false, failure: "delete transport failure" });
        process.exitCode = 1;
      }
    }
    receipt.finishedAt = new Date().toISOString();
    await save("receipt.json", receipt);
    console.log(JSON.stringify(receipt, null, 2));
  }
}
