"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createMemoryReader } = require("./memory-reader.js");
const { definitions, toolRuntimeSource } = require("./native-tools.js");
const vm = require("node:vm");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-access-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "memories");
  fs.mkdirSync(root);
  return { dir, root, reader: createMemoryReader({ root }) };
}
const current = () => true;

test("native catalog advertises only read-only bounded memory tools", () => {
  const context = {};
  vm.runInNewContext(toolRuntimeSource({ parts: "definitions" }) +
    ";globalThis.tools=codexLinuxMemoryAccessToolDefinitions();", context);
  const tools = JSON.parse(JSON.stringify(context.tools));
  assert.deepEqual(tools.map(tool => tool.name), definitions.map(tool => tool.name));
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint === true));
});

test("searches saved memory and redacts sensitive identifiers and credentials", async t => {
  const { root, reader } = fixture(t);
  fs.writeFileSync(path.join(root, "memory_summary.md"), "Browser testing guidance\n");
  fs.writeFileSync(path.join(root, "MEMORY.md"),
    "# Browser\nUse a browser in the sandbox.\n" +
    "Browser session 12345678-1234-1234-1234-123456789abc\n" +
    "Browser api_key=private-value\nBrowser {\"access_token\": \"private-json-value\"}\n");
  const found = await reader.call("desktop_memory_search", { query: "browser", limit: 8 }, current);
  assert.ok(found.hits.some(hit => hit.file === "MEMORY.md" && hit.line === 2));
  assert.equal(JSON.stringify(found).includes("12345678-1234-1234-1234-123456789abc"), false);
  const read = await reader.call("desktop_memory_read", { file: "MEMORY.md", max_lines: 10 }, current);
  assert.match(read.content, /redacted identifier/);
  assert.match(read.content, /redacted sensitive line/);
  assert.equal(read.content.includes("private-value"), false);
  assert.equal(read.content.includes("private-json-value"), false);
  assert.ok(Buffer.byteLength(JSON.stringify(read)) < 8192);
});

test("rejects traversal, symlinked paths and hard-linked files", async t => {
  const { dir, root, reader } = fixture(t);
  const outside = path.join(dir, "outside.md");
  fs.writeFileSync(outside, "outside\n");
  fs.symlinkSync(outside, path.join(root, "MEMORY.md"));
  await assert.rejects(reader.call("desktop_memory_read", { file: "../outside.md" }, current), { code: "invalid_request" });
  await assert.rejects(reader.call("desktop_memory_read", { file: "MEMORY.md" }, current), { code: "memory_path_refused" });
  fs.unlinkSync(path.join(root, "MEMORY.md"));
  fs.linkSync(outside, path.join(root, "MEMORY.md"));
  await assert.rejects(reader.call("desktop_memory_read", { file: "MEMORY.md" }, current), { code: "memory_path_refused" });
  fs.symlinkSync(dir, path.join(root, "rollout_summaries"));
  const found = await reader.call("desktop_memory_search", { query: "outside" }, current);
  assert.deepEqual(found.hits, []);
  assert.equal(found.incomplete, true);
});

test("bounds large sources and reports incomplete search", async t => {
  const { root, reader } = fixture(t);
  fs.writeFileSync(path.join(root, "memory_summary.md"), "small result\n");
  fs.writeFileSync(path.join(root, "MEMORY.md"), "x".repeat(1024 * 1024 + 1));
  await assert.rejects(reader.call("desktop_memory_read", { file: "MEMORY.md" }, current), { code: "memory_source_too_large" });
  const found = await reader.call("desktop_memory_search", { query: "small" }, current);
  assert.equal(found.hits.length, 1);
  assert.equal(found.incomplete, true);
});

test("pages a long Unicode line without losing characters", async t => {
  const { root, reader } = fixture(t);
  const line = "🌍".repeat(800);
  fs.writeFileSync(path.join(root, "MEMORY.md"), `${line}\nnext\n`);
  let cursor = { start_line: 1, char_offset: 0 }, assembled = "";
  while (cursor && cursor.start_line === 1) {
    const page = await reader.call("desktop_memory_read", { file: "MEMORY.md", max_lines: 1, ...cursor }, current);
    assembled += page.content.replace(/\n$/, "");
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 8192);
    cursor = page.next;
  }
  assert.equal(assembled, line);
  assert.deepEqual(cursor, { start_line: 2, char_offset: 0 });
});

test("refuses invalid arguments and retired access", async t => {
  const { root, reader } = fixture(t);
  fs.writeFileSync(path.join(root, "MEMORY.md"), "data\n");
  await assert.rejects(reader.call("desktop_memory_search", { query: "", extra: true }, current), { code: "invalid_request" });
  await assert.rejects(reader.call("desktop_memory_read", { file: "MEMORY.md", max_lines: 101 }, current), { code: "invalid_request" });
  await assert.rejects(reader.call("desktop_memory_read", { file: "MEMORY.md" }, () => { throw Error("retired"); }));
});
