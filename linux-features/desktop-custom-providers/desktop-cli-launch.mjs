// Desktop-only credential selection. Secrets travel only in the exec environment.
import { spawnSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import profiles from "./session-cache-profiles.js";

const SESSION_CACHE_PROVIDERS = profiles.SESSION_CACHE_PROVIDERS;

function execCli(cliPath, cliArgs, cliEnv) {
  if (typeof process.execve === "function") {
    process.execve(cliPath, [cliPath, ...cliArgs], cliEnv);
  } else {
    const res = spawnSync(cliPath, cliArgs, { stdio: "inherit", env: cliEnv });
    if (res.error) {
      process.exit(1);
    }
    if (res.signal) {
      process.exit(128 + (os.constants?.signals?.[res.signal] ?? 1));
    }
    process.exit(res.status ?? 1);
  }
}

try {
  const app = process.env.CODEX_LINUX_APP_DIR;
  if (!app || !path.isAbsolute(app)) throw Error();
  const cli = path.join(app, "resources", "codex");
  const args = process.argv.slice(2);
  // Startup settings are a one-shot JSON command, not an app-server RPC stream.
  // Preserve the native CLI's output and exit status without starting the broker.
  if (args.includes("app-server") && args.includes("--print-startup-config")) {
    execCli(cli, args, process.env);
  }
  const home = process.env.CODEX_HOME || path.join(process.env.HOME, ".codex");
  const file = path.join(home, "desktop-model-providers.json");
  let info;
  try { info = await lstat(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  let env = process.env;
  let cacheProvider, cacheModels, hasCustomProviders = false;
  if (info) {
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || info.size > 65536) throw Error();
    const config = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(config.providers)) throw Error();
    hasCustomProviders = config.providers.some(provider => provider?.id && provider.id !== "openai");
    const cacheChoices = config.providers.filter(provider => provider?.session_cache !== undefined);
    if (cacheChoices.some(provider => !Object.prototype.hasOwnProperty.call(SESSION_CACHE_PROVIDERS, provider.id) ||
        typeof provider.session_cache !== "boolean")) throw Error();
    // At most one provider may use the transport. A provider that merely
    // records the option as off does not occupy it.
    const enabled = cacheChoices.filter(provider => provider.session_cache);
    if (enabled.length > 1) throw Error();
    cacheProvider = enabled[0];
    if (cacheProvider) cacheModels = Object.entries(config.model_providers ?? {})
      .filter(([, provider]) => provider === cacheProvider.id).map(([model]) => model);
    const selected = config.providers.filter(provider => provider?.credential_source !== undefined);
    if (selected.length > 1) throw Error();
    if (selected.length) {
      const provider = selected[0];
      if (provider.id !== "meta" || provider.credential_source !== "muse-cli" ||
          provider.api?.env_key !== "MODEL_API_KEY" ||
          !/^https:\/\/api\.meta\.ai\/v1\/?$/.test(provider.api?.base_url)) throw Error();
      // Staged from the same canonical module used by the ACP host.
      const { loadMuseMetaApiKey } = await import("./muse-credential.mjs");
      env = { ...process.env, MODEL_API_KEY: await loadMuseMetaApiKey() };
    }
  }
  if (hasCustomProviders && args.includes("app-server")) {
    if (cacheProvider && !SESSION_CACHE_PROVIDERS[cacheProvider.id].replaysStoredState) {
      const profile = SESSION_CACHE_PROVIDERS[cacheProvider.id];
      console.error(`Desktop session caching is unavailable for ${cacheProvider.id}: ${profile.limitation}`);
      process.exitCode = 78;
    } else {
      const { runProviderBroker } = await import("./provider-broker.mjs");
      process.exitCode = await runProviderBroker({ cli, args, env,
        routingFile: file, cacheProvider, cacheModels });
    }
  } else {
    // The default path retains the native CLI's PID, stdio and signal handling.
    execCli(cli, args, env);
  }
} catch {
  console.error("Desktop provider launch failed: check routing settings, provider keys and any selected Muse CLI auth file.");
  process.exitCode = 78;
}
