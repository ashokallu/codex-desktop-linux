// User-local compatibility transport for the Mistral Responses endpoint.
// It never changes paired tool results or sends the provider key to the client.
import https from "node:https";
import { constants, lstatSync, openSync, closeSync, fstatSync, readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { TextDecoder } from "node:util";

const MAX_BODY = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60 * 60 * 1000;
const UPSTREAM_HOST = "api.mistral.ai";
const INJECTED_TOOLS = new Set(["create_thread", "send_message_to_thread"]);

function skipWhitespace(text, index) {
  while (index < text.length && /[\x20\t\n\r]/.test(text[index])) index += 1;
  return index;
}

function skipString(text, index) {
  for (let i = index + 1; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === '"') return i + 1;
  }
  throw Error("invalid JSON string");
}

// JSON.parse validates syntax first. This scanner finds exact spans without
// reserializing unrelated numbers, schemas, messages or tool arguments.
function skipValue(text, index) {
  if (text[index] === '"') return skipString(text, index);
  if (text[index] === "{" || text[index] === "[") {
    const stack = [text[index] === "{" ? "}" : "]"];
    for (let i = index + 1; i < text.length; i += 1) {
      const char = text[i];
      if (char === '"') { i = skipString(text, i) - 1; continue; }
      if (char === "{" || char === "[") stack.push(char === "{" ? "}" : "]");
      else if (char === "}" || char === "]") {
        if (stack.pop() !== char) throw Error("invalid JSON structure");
        if (!stack.length) return i + 1;
      }
    }
    throw Error("invalid JSON structure");
  }
  let end = index;
  while (end < text.length && !/[\x20\t\n\r,\]}]/.test(text[end])) end += 1;
  return end;
}

function inputArrayItems(text, start) {
  const spans = [];
  let i = skipWhitespace(text, start + 1);
  while (text[i] !== "]") {
    const begin = i;
    i = skipValue(text, i);
    spans.push([begin, i]);
    i = skipWhitespace(text, i);
    if (text[i] === ",") i = skipWhitespace(text, i + 1);
    else if (text[i] !== "]") throw Error("invalid input array");
  }
  return spans;
}

export function normalizeMistralRequest(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_BODY) throw Error("invalid request body");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error("invalid request object");
  const start = skipWhitespace(text, 0);
  let i = skipWhitespace(text, start + 1), inputSpans = null, inputCount = 0;
  while (text[i] !== "}") {
    const keyEnd = skipString(text, i);
    const key = JSON.parse(text.slice(i, keyEnd));
    i = skipWhitespace(text, keyEnd);
    if (text[i] !== ":") throw Error("invalid request object");
    const begin = skipWhitespace(text, i + 1);
    const end = skipValue(text, begin);
    if (key === "input") {
      inputCount += 1;
      if (inputCount > 1) throw Error("duplicate input field");
      if (text[begin] === "[") inputSpans = inputArrayItems(text, begin);
    }
    i = skipWhitespace(text, end);
    if (text[i] === ",") i = skipWhitespace(text, i + 1);
    else if (text[i] !== "}") throw Error("invalid request object");
  }
  if (!inputSpans) return { bytes, normalized: 0 };
  const replacements = [];
  for (const [begin, end] of inputSpans) {
    const item = JSON.parse(text.slice(begin, end));
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        item.type !== "function_call_output" || item.namespace !== "codex_app" ||
        !INJECTED_TOOLS.has(item.name) || (item.call_id != null && item.call_id !== "")) continue;
    if (typeof item.output !== "string") throw Error("invalid standalone delegation output");
    replacements.push([begin, end, JSON.stringify({ type: "message", role: "user",
      content: [{ type: "input_text", text: item.output }] })]);
  }
  if (!replacements.length) return { bytes, normalized: 0 };
  let result = "", offset = 0;
  for (const [begin, end, replacement] of replacements) {
    result += text.slice(offset, begin) + replacement;
    offset = end;
  }
  result += text.slice(offset);
  return { bytes: Buffer.from(result, "utf8"), normalized: replacements.length };
}

function readOwnerFile(directory, name, maximum = 4096) {
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink() || dir.uid !== process.getuid() ||
      (dir.mode & 0o777) !== 0o700) throw Error("private directory unavailable");
  const fd = openSync(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid() ||
        ![0o400, 0o600].includes(file.mode & 0o777) || file.size < 1 || file.size > maximum) {
      throw Error("private file unavailable");
    }
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function readPrivateKey(directory, name) {
  const value = readOwnerFile(directory, name).toString("utf8").trim();
  if (!value || /\s/.test(value)) throw Error("provider key unavailable");
  return value;
}

function matchesBearer(header, token) {
  if (typeof header !== "string" || typeof token !== "string") return false;
  const actual = Buffer.from(header), expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function respond(res, status, message) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error: { message } }));
}

const REQUEST_HEADERS = new Set(["accept", "accept-encoding", "content-type", "user-agent", "x-request-id", "idempotency-key"]);
const HOP_HEADERS = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade"]);

export function createMistralCompatibilityServer({ tls, bridgeToken, upstreamKey, requestUpstream = https.request }) {
  if (!tls?.key || !tls?.cert || typeof bridgeToken !== "function" || typeof upstreamKey !== "function") {
    throw Error("invalid bridge configuration");
  }
  const server = https.createServer({ ...tls, minVersion: "TLSv1.2" }, (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      try {
        if (req.headersDistinct?.authorization?.length !== 1 || !matchesBearer(req.headers.authorization, bridgeToken())) {
          respond(res, 401, "Bridge authorization failed"); return;
        }
        upstreamKey();
      } catch { respond(res, 503, "Bridge credential unavailable"); return; }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end('{"ready":true}');
      return;
    }
    let url;
    try {
      if (!req.url?.startsWith("/v1/")) throw Error();
      url = new URL(req.url, `https://${UPSTREAM_HOST}`);
      if (url.origin !== `https://${UPSTREAM_HOST}` || !/^\/v1\/(?:responses|models)(?:\/[A-Za-z0-9._-]+)?$/.test(url.pathname) ||
          !["GET", "POST", "DELETE"].includes(req.method)) throw Error();
    } catch { respond(res, 404, "Unsupported bridge route"); req.resume(); return; }
    try {
      if (req.headersDistinct?.authorization?.length !== 1 || !matchesBearer(req.headers.authorization, bridgeToken())) {
        respond(res, 401, "Bridge authorization failed"); req.resume(); return;
      }
    } catch { respond(res, 503, "Bridge credential unavailable"); req.resume(); return; }
    const chunks = [];
    let size = 0, tooLarge = false;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { tooLarge = true; chunks.length = 0; }
      else if (!tooLarge) chunks.push(chunk);
    });
    req.on("error", () => respond(res, 400, "Bridge request unavailable"));
    req.on("end", () => {
      if (tooLarge) { respond(res, 413, "Bridge request too large"); return; }
      let body = Buffer.concat(chunks);
      if (req.method === "POST" && ["/v1/responses", "/v1/responses/input_tokens"].includes(url.pathname)) {
        if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") {
          respond(res, 415, "Unsupported request encoding"); return;
        }
        try { body = normalizeMistralRequest(body).bytes; }
        catch { respond(res, 400, "Invalid bridge request"); return; }
      }
      let key;
      try { key = upstreamKey(); }
      catch { respond(res, 503, "Provider credential unavailable"); return; }
      const headers = { authorization: `Bearer ${key}` };
      for (const [name, value] of Object.entries(req.headers)) {
        if (REQUEST_HEADERS.has(name) && value !== undefined) headers[name] = value;
      }
      if (body.length || req.method === "POST") headers["content-length"] = String(body.length);
      let outbound;
      try {
        outbound = requestUpstream({ protocol: "https:", hostname: UPSTREAM_HOST, port: 443,
          path: url.pathname + url.search, method: req.method, headers }, response => {
          if (response.statusCode >= 300 && response.statusCode < 400) {
            response.resume();
            respond(res, 502, "Mistral redirect refused");
            return;
          }
          const forwarded = {};
          for (const [name, value] of Object.entries(response.headers)) {
            if (!HOP_HEADERS.has(name.toLowerCase()) && name.toLowerCase() !== "set-cookie" && value !== undefined) {
              forwarded[name] = value;
            }
          }
          if (res.destroyed) { response.destroy(); return; }
          res.writeHead(response.statusCode ?? 502, forwarded);
          response.on("error", () => res.destroy());
          response.pipe(res);
        });
        outbound.setTimeout(REQUEST_TIMEOUT_MS, () => outbound.destroy());
        outbound.on("error", () => respond(res, 502, "Mistral connection failed"));
        res.on("close", () => { if (!res.writableEnded) outbound.destroy(); });
        outbound.end(body);
      } catch { outbound?.destroy(); respond(res, 502, "Mistral connection failed"); }
    });
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 120_000;
  return server;
}

function launch() {
  const state = process.env.CODEX_MISTRAL_COMPAT_STATE;
  const keys = process.env.CODEX_MISTRAL_PROVIDER_KEYS;
  if (!state || !keys || !path.isAbsolute(state) || !path.isAbsolute(keys)) throw Error("missing bridge paths");
  const settings = JSON.parse(readOwnerFile(state, "settings.json").toString("utf8"));
  if (!settings || settings.version !== 1 || Object.keys(settings).sort().join(",") !== "port,version" ||
      !Number.isSafeInteger(settings.port) || settings.port < 1024 || settings.port > 65535) throw Error("invalid bridge port");
  const server = createMistralCompatibilityServer({
    tls: { key: readOwnerFile(state, "key.pem", 16384), cert: readOwnerFile(state, "cert.pem", 16384) },
    bridgeToken: () => readPrivateKey(keys, "MISTRAL_COMPAT_BRIDGE_API_KEY"),
    upstreamKey: () => readPrivateKey(keys, "MISTRAL_API_KEY"),
  });
  server.on("error", () => { console.error("Mistral compatibility bridge could not start."); process.exitCode = 1; });
  server.listen(settings.port, "127.0.0.1");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { if (process.argv[2] !== "serve") throw Error(); launch(); }
  catch { console.error("Mistral compatibility bridge configuration is invalid."); process.exitCode = 1; }
}
