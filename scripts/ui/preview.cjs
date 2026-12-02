#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { createHash } = require("node:crypto");
const ROOT = path.resolve(__dirname, "../..");
const SURFACES = ["acp", "stats", "both", "council"];

function fresh(relative) {
  const file = path.join(ROOT, relative);
  delete require.cache[require.resolve(file)];
  return require(file);
}

function createPreviewHtml(surface = "both") {
  if (!SURFACES.includes(surface)) throw new Error("Surface must be acp, stats, both, or council");
  const acp = surface === "acp" || surface === "both", stats = surface === "stats" || surface === "both", sources = {};
  let script = "";
  const add = (file, code) => {
    sources[file] = createHash("sha256").update(fs.readFileSync(path.join(ROOT, file))).digest("hex");
    script += code + "\n";
  };
  if (acp) {
    add("linux-features/acp-task-ui/patch.js",
      "window.__codexLinuxAcpMarkdown=(" + fresh("linux-features/acp-task-ui/patch.js").acpMarkdownFactory.toString() + ")();" +
      "window.acpTaskInlineFactory=" + fresh("linux-features/acp-task-ui/patch.js").acpTaskInlineFactory.toString() + ";");
    add("linux-features/acp-task-ui/preview.cjs", "(" + fresh("linux-features/acp-task-ui/preview.cjs").toString() + ")();");
  }
  if (stats) {
    add("linux-features/composer-stats-bar/patch.js", fresh("linux-features/composer-stats-bar/patch.js").codexLinuxStatsBarRuntimeSource());
    add("linux-features/composer-stats-bar/preview.cjs", "(" + fresh("linux-features/composer-stats-bar/preview.cjs").toString() + ")();");
  }
  if (surface === "council") {
    add("linux-features/acp-task-ui/patch.js", "window.acpTurnPickerFactory=" +
      fresh("linux-features/acp-task-ui/patch.js").acpTurnPickerFactory.toString() + ";");
    add("linux-features/acp-task-ui/council-preview.cjs", "(" + fresh("linux-features/acp-task-ui/council-preview.cjs").toString() + ")();");
  }
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;unsafe-inline&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; connect-src &#39;none&#39;; frame-src &#39;none&#39;; form-action &#39;none&#39;; base-uri &#39;none&#39;">' +
    '<title>Community source UI preview</title><style>:root{color-scheme:dark}body{margin:0;background:#181818;color:#ededed;font:14px Arial,sans-serif;letter-spacing:0}' +
    'main{max-width:960px;margin:20px auto;padding:0 16px}p{margin:8px 0}button,summary{font:inherit}' +
    '[data-preview-upstream]{min-height:110px;border-radius:24px;background:#333;padding:16px;margin-bottom:8px;box-sizing:border-box}' +
    '[data-preview-upstream] textarea{width:100%;background:transparent;color:inherit;border:0;resize:none;font:inherit;box-sizing:border-box}' +
    '</style></head><body><main>' + (surface === "council" ? '<div id="council"></div>' : '') + (acp ? '<div id="activity"></div>' : '') +
    (stats ? '<form data-preview-upstream data-codex-composer-root data-conversation-id="fixture-task"><textarea aria-label="Mock upstream composer" placeholder="Work with Codex"></textarea></form>' : '') +
    '</main><script>window.previewSources=' + JSON.stringify(sources) + ';\n' + script.replace(/<\/script/gi, "<\\/script") + '</script></body></html>';
}

function writePreview(surface, dir) {
  if (!path.isAbsolute(dir) || dir === "/tmp" || dir.startsWith("/tmp/")) throw new Error("Use an absolute disk-backed output directory, not /tmp");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "preview.html");
  fs.writeFileSync(file, createPreviewHtml(surface), { flag: "wx", mode: 0o600 });
  return file;
}

function createPreviewServer(surface = "both") {
  if (!SURFACES.includes(surface)) throw new Error("Unknown surface");
  return http.createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/") { res.writeHead(404); res.end(); return; }
    try {
      const html = createPreviewHtml(surface);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
    } catch (error) { res.writeHead(500, { "Content-Type": "text/plain" }); res.end(error.message); }
  });
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    let surface = "both", out = null, serve = false, port = 0;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--surface") surface = args[++i];
      else if (args[i] === "--out") out = args[++i];
      else if (args[i] === "--serve") serve = true;
      else if (args[i] === "--port") port = Number(args[++i]);
      else throw new Error("Usage: node scripts/ui/preview.cjs [--surface acp|stats|both|council] --out <absolute-dir> OR --serve [--port 0]");
    }
    if (serve === !!out || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Choose exactly one of --out and --serve; port must be 0..65535");
    if (out) console.log(writePreview(surface, out));
    else {
      const server = createPreviewServer(surface);
      server.on("error", error => { console.error(error.message); process.exitCode = 1; });
      server.listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${server.address().port}/`));
      for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { createPreviewHtml, writePreview, createPreviewServer };
