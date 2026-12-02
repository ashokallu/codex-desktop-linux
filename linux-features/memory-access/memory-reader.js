"use strict";

// Read-only, bounded access to the active Codex memory store. The caller owns
// the authenticated turn lease; no caller-provided absolute path is accepted.
const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { definitions } = require("./contracts.js");

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 128;
const MAX_CONTENT_BYTES = 4096;
const MAX_LINE_BYTES = 600;

function fail(code) { throw Object.assign(Error(code), { code }); }
function defaultRoot(env = process.env) {
  const userHome = typeof env.HOME === "string" && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  const home = env.CODEX_HOME || path.join(userHome, ".codex");
  return path.isAbsolute(home) ? path.join(home, "memories") : null;
}
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function redact(text) {
  return text
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, "[redacted private key]")
    .split("\n").map(line => {
      if (/(?:api[_ -]?key|access[_ -]?key|token|password|secret|cookie|authorization|session[_ -]?id)["']?\s*[=:]\s*["']?\S+/i.test(line))
        return "[redacted sensitive line]";
      return line.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, "[redacted credential]")
        .replace(/\bBearer\s+[A-Za-z0-9._~-]{8,}/gi, "[redacted credential]")
        .replace(/\b(?:ct|mvs)_[a-f0-9]{16,}\b/gi, "[redacted session]")
        .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "[redacted identifier]")
        .replace(/\b[a-f0-9]{32,}\b/gi, "[redacted identifier]")
        .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ");
    }).join("\n");
}
function prefix(text, limit) {
  let result = "", used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (used + size > limit) break;
    result += char; used += size;
  }
  return result;
}
function allowedReference(value) {
  if (typeof value !== "string" || Buffer.byteLength(value) > 300 || value.includes("\\") ||
      /[\x00-\x1f\x7f]/.test(value) || value !== redact(value)) return false;
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || part.startsWith("."))) return false;
  if (value === "MEMORY.md" || value === "memory_summary.md") return true;
  if (!value.endsWith(".md") || parts.length > 6) return false;
  return parts[0] === "rollout_summaries" && parts.length === 2 ||
    parts[0] === "skills" && parts.length >= 3 ||
    parts[0] === "extensions" && parts[1] === "ad_hoc" && parts[2] === "notes" && parts.length === 4;
}
function checkArgs(args, allowed) {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(key => !allowed.includes(key)))
    fail("invalid_request");
}
async function memoryRoot(root, check) {
  check();
  if (typeof root !== "string" || !path.isAbsolute(root)) fail("memory_unavailable");
  try {
    const real = await fs.realpath(root);
    const stat = await fs.stat(real);
    check();
    if (!stat.isDirectory() || typeof process.getuid === "function" && stat.uid !== process.getuid()) fail("memory_unavailable");
    return real;
  } catch (error) {
    if (error?.code === "memory_unavailable") throw error;
    fail("memory_unavailable");
  }
}
async function readSource(root, reference, check) {
  if (!allowedReference(reference)) fail("memory_path_refused");
  const file = path.resolve(root, reference);
  if (!inside(root, file)) fail("memory_path_refused");
  let handle;
  try {
    check();
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || typeof process.getuid === "function" && before.uid !== process.getuid())
      fail("memory_path_refused");
    if (before.size > MAX_FILE_BYTES) fail("memory_source_too_large");
    const actual = await fs.realpath(`/proc/self/fd/${handle.fd}`);
    if (actual !== file || !inside(root, actual)) fail("memory_path_refused");
    // Read at most one byte beyond the inspected size. A concurrently growing
    // file must not turn a bounded request into an unbounded allocation.
    const buffer = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== before.size) fail("memory_changed");
    const raw = buffer.subarray(0, offset).toString("utf8");
    const after = await handle.stat();
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) fail("memory_changed");
    check();
    const lines = redact(raw).split("\n");
    if (raw.endsWith("\n")) lines.pop();
    return { bytes: before.size, lines };
  } catch (error) {
    if (typeof error?.code === "string" && error.code.startsWith("memory_")) throw error;
    if (error?.code === "ENOENT") fail("memory_not_found");
    fail("memory_path_refused");
  } finally { await handle?.close(); }
}
async function references(root, check) {
  const result = ["memory_summary.md", "MEMORY.md"];
  let incomplete = false;
  async function walk(relative, depth) {
    if (depth > 5 || result.length >= MAX_FILES) { incomplete = true; return; }
    check();
    let entries;
    try {
      const directory = path.join(root, relative), actual = await fs.realpath(directory);
      if (directory !== actual || !inside(root, actual)) { incomplete = true; return; }
      entries = await fs.readdir(directory, { withFileTypes: true });
    }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (result.length >= MAX_FILES) { incomplete = true; break; }
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const next = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(next, depth + 1);
      else if (entry.isFile() && allowedReference(next)) result.push(next);
    }
  }
  for (const dir of ["rollout_summaries", "skills", "extensions/ad_hoc/notes"]) await walk(dir, 1);
  return { result, incomplete };
}

function createMemoryReader({ root = defaultRoot() } = {}) {
  return Object.freeze({
    tools: Object.freeze(definitions.map(tool => Object.freeze({ ...tool,
      name: tool.name.replace(/^desktop_memory_/, "memory_") }))),
    async call(tool, args, check) {
      if (typeof check !== "function") fail("invalid_request");
      if (tool === "desktop_memory_search") {
        checkArgs(args, ["query", "limit"]);
        if (typeof args.query !== "string" || !args.query.trim() || Buffer.byteLength(args.query) > 256 ||
            args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 8)) fail("invalid_request");
        const query = args.query.trim().toLocaleLowerCase(), limit = args.limit ?? 5;
        const base = await memoryRoot(root, check), hits = [];
        let scanned = 0;
        const listing = await references(base, check);
        let incomplete = listing.incomplete;
        for (const reference of listing.result) {
          let source;
          try { source = await readSource(base, reference, check); }
          catch (error) {
            if (["memory_not_found", "memory_path_refused", "memory_source_too_large"].includes(error?.code)) { incomplete = true; continue; }
            throw error;
          }
          scanned += source.bytes;
          if (scanned > MAX_SCAN_BYTES) { incomplete = true; break; }
          for (let i = 0; i < source.lines.length; i++) {
            if (!source.lines[i].toLocaleLowerCase().includes(query)) continue;
            hits.push({ file: reference, line: i + 1, text: prefix(source.lines[i], MAX_LINE_BYTES) });
            if (hits.length >= limit) { incomplete = true; break; }
          }
          if (hits.length >= limit) break;
        }
        check();
        return { hits, incomplete, scannedBytes: scanned };
      }
      if (tool === "desktop_memory_read") {
        checkArgs(args, ["file", "start_line", "char_offset", "max_lines"]);
        const start = args.start_line ?? 1, offset = args.char_offset ?? 0, limit = args.max_lines ?? 30;
        if (!allowedReference(args.file) || !Number.isSafeInteger(start) || start < 1 ||
            !Number.isSafeInteger(offset) || offset < 0 || offset > MAX_FILE_BYTES ||
            !Number.isInteger(limit) || limit < 1 || limit > 100) fail("invalid_request");
        const base = await memoryRoot(root, check), source = await readSource(base, args.file, check);
        if (start > source.lines.length || offset > [...source.lines[start - 1]].length) fail("invalid_request");
        let content = "", end = start - 1, next = null;
        for (let i = start - 1; i < source.lines.length && i < start - 1 + limit; i++) {
          const initialOffset = i === start - 1 ? offset : 0;
          const remainder = [...source.lines[i]].slice(initialOffset).join("");
          const available = MAX_CONTENT_BYTES - Buffer.byteLength(content);
          const line = prefix(remainder, Math.min(MAX_LINE_BYTES, Math.max(available - 1, 0)));
          if (available < 1 || line.length === 0 && remainder.length > 0) {
            next = { start_line: i + 1, char_offset: initialOffset }; break;
          }
          end = i + 1;
          if (Buffer.byteLength(line) < Buffer.byteLength(remainder)) {
            content += line;
            next = { start_line: i + 1, char_offset: initialOffset + [...line].length }; break;
          }
          content += `${line}\n`;
        }
        if (next === null && end < source.lines.length) next = { start_line: end + 1, char_offset: 0 };
        check();
        return { file: args.file, startLine: start, endLine: end, totalLines: source.lines.length,
          content, next };
      }
      fail("unknown_tool");
    },
  });
}

module.exports = { createMemoryReader, defaultRoot, allowedReference };
