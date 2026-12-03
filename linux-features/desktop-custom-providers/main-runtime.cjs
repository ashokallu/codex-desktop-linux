"use strict";

// The app's main-process manager cannot access renderer localStorage directly.
// Bridge its model and Apps preferences under Desktop's own state directory
// instead of writing the shared Codex CLI configuration.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { createDesktopProviderRuntime } = require("./runtime.js");
const { createDesktopAppsControl } = require("./apps-control.js");
const { SESSION_CACHE_PROVIDERS } = require("./session-cache-profiles.js");

function createPreferenceStorage(directory) {
  function filename(key) {
    return directory ? path.join(directory, createHash("sha256").update(key).digest("hex") + ".json") : null;
  }
  return {
    getItem(key) {
      if (!directory) return null;
      try {
        const value = fs.readFileSync(filename(key), "utf8");
        if (value.length > 4096) throw Error("Desktop preference is too large");
        return value;
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    setItem(key, value) {
      if (typeof value !== "string") throw Error("Desktop preference value must be a string");
      if (value.length > 4096) throw Error("Desktop preference is too large");
      if (!directory) throw Error("Desktop preference storage is unavailable");
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const target = filename(key);
      const temporary = target + "." + randomBytes(8).toString("hex") + ".tmp";
      try {
        fs.writeFileSync(temporary, value, { mode: 0o600, flag: "wx" });
        fs.renameSync(temporary, target);
      } finally {
        try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
    },
  };
}

function createMainRuntime({ stateDir, codexHome } = {}) {
  const stateRoot = stateDir ?? path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "codex-desktop");
  const home = codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  const storage = createPreferenceStorage(path.join(stateRoot, "desktop-provider-preferences"));
  // Like the renderer, defer tasks this process has no record of: their own Apps
  // setting lives in the app-server, and a default written here would overwrite it.
  const appsControl = createDesktopAppsControl({ storage, channel: false, deferUnknownTasks: true });
  return createDesktopProviderRuntime({
    storage,
    appsControl,
    sessionCacheProviders: SESSION_CACHE_PROVIDERS,
    rpc: async (method, input, client) => {
      if (method === "codex-home" && input?.params?.hostId === "local") return { codexHome: home };
      if (method === "read-file" && input?.params?.hostId === "local" && client?.hostId === "local") {
        const file = input.params.path;
        let fd;
        try {
          fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          const info = fs.fstatSync(fd);
          if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) || info.size > 65536) {
            throw Error("Unsafe Desktop provider configuration");
          }
          return { contents: fs.readFileSync(fd, "utf8") };
        } catch (error) {
          if (error.code !== "ENOENT" || fs.lstatSync(file, { throwIfNoEntry: false }) ||
              fs.lstatSync(path.join(home, "desktop-models.json"), { throwIfNoEntry: false })) throw error;
          return { absent: true };
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
        }
      }
      throw Error("Desktop provider file access is unavailable");
    },
  });
}

let runtime;
function getRuntime() { return runtime ??= createMainRuntime(); }

module.exports = { createMainRuntime, createPreferenceStorage, getRuntime };
