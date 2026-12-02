"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { once } = require("node:events");
const { createPreviewHtml, writePreview, createPreviewServer } = require("./preview.cjs");

test("source preview uses real factories, isolated bridges and network-denying CSP", () => {
  const html = createPreviewHtml();
  assert.ok(html.includes(require("../../linux-features/acp-task-ui/patch.js").acpTaskInlineFactory.toString()));
  assert.ok(html.includes(require("../../linux-features/composer-stats-bar/patch.js").codexLinuxStatsBarRuntimeSource()));
  assert.match(html, /connect-src &#39;none&#39;/);
  assert.match(html, /window\.previewSources=/);
  assert.match(html, /window\.__codexLinuxAcpTaskUiBridge/);
  assert.doesNotMatch(html, /<(?:script|link|img|iframe|form)\b[^>]*\b(?:src|href|action)\s*=\s*["']https?:\/\//i,
    "a URL in an embedded source comment is not an external resource");
  assert.throws(() => createPreviewHtml("unknown"), /Surface/);
  assert.doesNotMatch(createPreviewHtml("stats"), /acpTaskInlineFactory/);
  assert.doesNotMatch(createPreviewHtml("acp"), /codexLinuxStatsBarV1/);
  const council = createPreviewHtml("council");
  assert.ok(council.includes(require("../../linux-features/acp-task-ui/patch.js").acpTurnPickerFactory.toString()));
  assert.match(council, /Preview never grants access/);
  assert.doesNotMatch(council, /acpTaskInlineFactory|https?:\/\//);
});

test("preview output is disk-backed and does not overwrite prior evidence", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-preview-"));
  try {
    const file = writePreview("both", dir);
    assert.ok(fs.statSync(file).size > 1000);
    assert.throws(() => writePreview("both", dir), /EEXIST/);
    assert.throws(() => writePreview("both", "/tmp/not-allowed"), /disk-backed/);
    assert.throws(() => writePreview("both", "relative"), /absolute/);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test("loopback preview regenerates source on reload and serves no file paths", async () => {
  const server = createPreviewServer("stats");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    const first = await fetch(url + "/");
    const modulePath = require.resolve("../../linux-features/composer-stats-bar/patch.js");
    require.cache[modulePath].exports = { codexLinuxStatsBarRuntimeSource: () => "STALE_SOURCE_CACHE" };
    const second = await fetch(url + "/");
    assert.equal(first.headers.get("cache-control"), "no-store");
    const secondHtml = await second.text();
    assert.equal(await first.text(), secondHtml);
    assert.doesNotMatch(secondHtml, /STALE_SOURCE_CACHE/);
    assert.equal((await fetch(url + "/../../repo.md")).status, 404);
    assert.equal((await fetch(url + "/", { method: "POST" })).status, 404);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
