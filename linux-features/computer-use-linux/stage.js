"use strict";
const fs = require("node:fs");
const path = require("node:path");

const target = path.join(process.env.INSTALL_DIR, "resources/plugins/openai-bundled/plugins/unified-computer-use");
const marketplacePath = path.join(target, "../../.agents/plugins/marketplace.json");
const settingsTarget = path.join(target, "../computer-use");
const settingsSource = path.join(process.env.SCRIPT_DIR, "plugins/openai-bundled/plugins/computer-use");
const mcpPath = path.join(target, ".mcp.json");
const manifestPath = path.join(target, ".codex-plugin/plugin.json");
let manifest;
let marketplace;
try {
  marketplace = JSON.parse(fs.readFileSync(marketplacePath, "utf8"));
  if (!Array.isArray(marketplace.plugins) || marketplace.plugins.filter(p => p.name === "unified-computer-use").length !== 1) {
    throw new Error("missing or ambiguous unified marketplace entry");
  }
  // Our injected banner replaces this initialization; reject upstream changes
  // rather than silently omitting them from Linux Computer Use sessions.
  const bannerPath = path.join(process.env.INSTALL_DIR,
    "resources/cua_node/lib/node_modules/@oai/cua-repl/instructions/banner.js");
  if (fs.readFileSync(bannerPath, "utf8").trim() !== 'await import("@oai/cua/tinyskyAlt");') {
    throw new Error("unexpected cua-repl banner");
  }
  const mcp = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
  manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.name !== "unified-computer-use" || typeof manifest.version !== "string" ||
      manifest.mcpServers !== "./.mcp.json" ||
      Object.keys(mcp.mcpServers ?? {}).length !== 1 ||
      mcp.mcpServers?.cua_repl?.command !== "node" ||
      !Array.isArray(mcp.mcpServers.cua_repl.args) || mcp.mcpServers.cua_repl.args.length !== 0 ||
      mcp.mcpServers.cua_repl.enabled !== false) throw new Error("unexpected unified plugin");
} catch (error) {
  throw new Error(`Linux unified Computer Use contract drift: ${error.message}`);
}

fs.mkdirSync(path.join(target, "scripts"), { recursive: true });
for (const name of ["native-client.mjs", "native-service.mjs", "native-backend-service.mjs", "native-protocol.mjs",
  "bulk-text-staging.js", "bulk-text-transaction.mjs"]) {
  fs.copyFileSync(path.join(__dirname, name), path.join(target, "scripts", name));
}
const editorAdapters = {
  vscode: ["extension.js", "package.json"],
  sublime: [".python-version", "Context.sublime-menu", "Default.sublime-commands", "codex_editor_buffer.py"],
};
for (const [editor, files] of Object.entries(editorAdapters)) {
  const adapter = path.join("editor-adapters", editor);
  fs.mkdirSync(path.join(target, adapter), { recursive: true });
  for (const name of files) {
    fs.copyFileSync(path.join(__dirname, adapter, name), path.join(target, adapter, name));
  }
}
fs.mkdirSync(path.join(target, "bin"), { recursive: true });
const mcpLauncherTarget = path.join(target, "bin", "codex-computer-use-mcp");
fs.copyFileSync(path.join(settingsSource, "bin", "codex-computer-use-mcp"), mcpLauncherTarget);
fs.chmodSync(mcpLauncherTarget, 0o755);
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

const stagedAppRoot = fs.realpathSync(process.env.INSTALL_DIR);
const browserCore = path.join(stagedAppRoot,
  "resources", "cua_node", "lib", "node_modules", "@oai", "browser-desktop",
  "scripts", "browser-service-core.mjs");
if (!fs.lstatSync(browserCore).isFile() || !fs.realpathSync(browserCore).startsWith(stagedAppRoot + path.sep)) {
  throw new Error("The browser discovery runtime is outside the staged app");
}
const { patchBrowserDiscovery } = require("./patch-browser-discovery");
const originalBrowserCore = fs.readFileSync(browserCore, "utf8");
const patchedBrowserCore = patchBrowserDiscovery(originalBrowserCore);
if (patchedBrowserCore !== originalBrowserCore) {
  fs.writeFileSync(browserCore, patchedBrowserCore);
}

// Keep the native toggle's existing plugin state, but expose no legacy MCP tools.
fs.mkdirSync(path.join(settingsTarget, ".codex-plugin"), { recursive: true });
fs.copyFileSync(path.join(settingsSource, ".codex-plugin/plugin.json"), path.join(settingsTarget, ".codex-plugin/plugin.json"));
for (const name of ["skills", "assets"]) {
  fs.cpSync(path.join(settingsSource, name), path.join(settingsTarget, name), { recursive: true });
}
fs.rmSync(path.join(settingsTarget, ".mcp.json"), { force: true });
// The runtime caches this plugin by the version in its manifest and never
// compares contents. desktop-task-coordination was served six days stale that
// way, so the cache key follows the template's content instead.
require(path.join(process.env.SCRIPT_DIR, "scripts/lib/stamp-plugin-cache-version.js"))
  .stampPluginCacheVersion(settingsSource, path.join(settingsTarget, ".codex-plugin/plugin.json"));
marketplace.plugins = marketplace.plugins.filter(p => p.name !== "computer-use");
marketplace.plugins.push({ name: "computer-use", source: { source: "local", path: "./plugins/computer-use" },
  policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" });
fs.writeFileSync(marketplacePath, JSON.stringify(marketplace, null, 2) + "\n");
