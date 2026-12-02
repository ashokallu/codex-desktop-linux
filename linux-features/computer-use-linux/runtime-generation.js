"use strict";

// Embedded in Electron's main bundle. A task's service/banner paths outlive
// plugin reconciliation, so bind the small native JS closure outside that
// disposable cache. Each generation is immutable and addressed by its bytes.
function pinNativeRuntimeGeneration(pluginRoot) {
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");
  const names = ["native-client.mjs", "native-service.mjs", "native-protocol.mjs"];
  const uid = process.getuid();
  function directory(dir) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0 ||
        fs.realpathSync(dir) !== dir) throw new Error("Unsafe Linux CUA runtime directory");
  }
  function read(file) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022) !== 0 ||
          stat.size > 1024 * 1024) throw new Error("Unsafe Linux CUA runtime asset");
      return fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
  }
  if (typeof pluginRoot !== "string" || !path.isAbsolute(pluginRoot) ||
      path.resolve(pluginRoot) !== pluginRoot) throw new Error("Invalid Linux CUA plugin root");
  const plugin = path.dirname(pluginRoot), marketplace = path.dirname(plugin);
  const cache = path.dirname(marketplace), plugins = path.dirname(cache);
  if (path.basename(plugin) !== "unified-computer-use" ||
      path.basename(marketplace) !== "openai-bundled" ||
      path.basename(cache) !== "cache" || path.basename(plugins) !== "plugins")
    throw new Error("Unexpected Linux CUA plugin cache relationship");
  directory(pluginRoot);
  directory(path.join(pluginRoot, "scripts"));
  const bytes = names.map(name => read(path.join(pluginRoot, "scripts", name)));
  const hash = crypto.createHash("sha256");
  names.forEach((name, i) => hash.update(name + "\0" + bytes[i].length + "\0").update(bytes[i]));
  const home = path.dirname(plugins);
  directory(home);
  const root = path.join(home, ".community-cua-runtimes");
  try { fs.mkdirSync(root, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  directory(root);
  const generation = path.join(root, hash.digest("hex"));
  function verify() {
    directory(generation);
    directory(path.join(generation, "scripts"));
    names.forEach((name, i) => {
      if (!read(path.join(generation, "scripts", name)).equals(bytes[i]))
        throw new Error("Linux CUA runtime generation integrity mismatch");
    });
  }
  if (fs.existsSync(generation)) { verify(); return generation; }
  const stage = fs.mkdtempSync(path.join(root, ".stage-"));
  try {
    fs.mkdirSync(path.join(stage, "scripts"), { mode: 0o700 });
    names.forEach((name, i) => fs.writeFileSync(path.join(stage, "scripts", name), bytes[i],
      { flag: "wx", mode: 0o600 }));
    try { fs.renameSync(stage, generation); }
    catch (error) {
      if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
    }
    verify();
    return generation;
  } finally {
    // Only the private temporary directory allocated by this invocation.
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

module.exports = { pinNativeRuntimeGeneration };
