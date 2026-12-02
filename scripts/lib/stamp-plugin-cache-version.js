"use strict";

// The runtime serves a bundled plugin from
// ~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/ and treats an
// existing directory for that version as current. Nothing compares contents.
// Shipping an edited skill under an unchanged version therefore installs the
// new text and keeps reading the old one, with nothing failing anywhere:
// acp-client sat at 0.1.0-linux-alpha4 through eight rewrites of its
// orchestration skill and computer-use served a six-day-old
// desktop-task-coordination, and in both cases the only symptom was an agent
// that went on obeying rules that had been replaced.
//
// So the cache key is derived rather than remembered. The manifest keeps the
// release version a human chooses. Template plugins hash the repository
// template so the installed tree and update-builder can copy different
// subsets and still agree on the version. The Linux-native plugin hashes its
// complete staged payload, including the native binaries.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function templateFiles(root, prefix = "") {
  const entries = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    // A symlink would digest its target's bytes while shipping the link, so
    // the key would not describe what the runtime reads.
    if (entry.isSymbolicLink()) throw new Error(`plugin template contains a symlink: ${relative}`);
    if (entry.isDirectory()) entries.push(...templateFiles(root, relative));
    else if (entry.isFile()) entries.push(relative);
  }
  return entries;
}

// Paths are hashed with contents so a renamed or removed skill is a different
// plugin, and the order is byte-wise so the digest does not depend on the
// build host's locale or directory order.
function digestTemplate(source, normalizedManifest) {
  const digest = crypto.createHash("sha256");
  const files = templateFiles(source).sort();
  if (!files.length) throw new Error(`plugin template is empty: ${source}`);
  for (const relative of files) {
    digest.update(relative, "utf8");
    digest.update("\0");
    const contents = relative === ".codex-plugin/plugin.json" && normalizedManifest !== undefined
      ? normalizedManifest
      : fs.readFileSync(path.join(source, relative));
    digest.update(contents);
    digest.update("\0");
  }
  return digest.digest("hex").slice(0, 12);
}

function stampPluginCacheVersion(source, manifestPath) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (typeof manifest.version !== "string" || !manifest.version) {
    throw new Error(`plugin manifest has no version: ${manifestPath}`);
  }
  // "c" keeps the appended identifier alphanumeric: an all-digit digest would
  // be a numeric pre-release identifier, where a leading zero is not a valid
  // version.
  manifest.version = `${manifest.version}.c${digestTemplate(source)}`;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest.version;
}

function stampLinuxNativePluginCacheVersion(source) {
  const manifestPath = path.join(source, ".codex-plugin", "plugin.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (typeof manifest.version !== "string" || !manifest.version) {
    throw new Error(`plugin manifest has no version: ${manifestPath}`);
  }
  manifest.version = manifest.version.replace(/-linux-native\.(?:\d+|c[0-9a-f]{12})$/, "");
  // The manifest contributes to the cache key with the previous Linux stamp
  // removed, so repeating the final staging step produces the same version.
  const digest = digestTemplate(source, JSON.stringify(manifest));
  manifest.version = `${manifest.version}-linux-native.c${digest}`;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest.version;
}

module.exports = { digestTemplate, stampPluginCacheVersion, stampLinuxNativePluginCacheVersion };

if (require.main === module) {
  const [source, manifestPath] = process.argv.slice(2);
  if (source === "--linux-native" && manifestPath) {
    stampLinuxNativePluginCacheVersion(manifestPath);
    process.exit(0);
  }
  if (!source || !manifestPath) {
    throw new Error("usage: stamp-plugin-cache-version.js <template-dir> <manifest-path> | --linux-native <staged-plugin-dir>");
  }
  process.stdout.write(`${stampPluginCacheVersion(source, manifestPath)}\n`);
}
