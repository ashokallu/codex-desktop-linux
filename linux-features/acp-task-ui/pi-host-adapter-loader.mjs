// Load the selected system pi-acp bundle without changing vendor bytes. The
// synchronous hook transforms only that entrypoint, preserving import paths.

import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { preparePiAcpSource } from "./pi-acp-reply-source.mjs";

const home = process.env.HOME;
const agentDir = process.env.PI_CODING_AGENT_DIR;
const launcher = path.join(path.dirname(fileURLToPath(import.meta.url)), "acp/pi-host-launcher.mjs");
const adapter = process.env.PI_ACP_SYSTEM_ADAPTER;
const cli = process.env.PI_ACP_SYSTEM_CLI;
const exactPath = value => typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value;
const valid = typeof home === "string" && path.isAbsolute(home) && path.normalize(home) === home &&
  home === os.homedir() && agentDir === path.join(home, ".pi/agent") &&
  process.env.PI_ACP_TOOL_MODE === "trusted-full-host" &&
  process.env.PI_ACP_PI_COMMAND === launcher && process.env.PI_OFFLINE === undefined &&
  process.env.NODE_OPTIONS === undefined && typeof registerHooks === "function" &&
  exactPath(adapter) && exactPath(cli) && /^[a-f0-9]{64}$/u.test(process.env.PI_ACP_SYSTEM_ADAPTER_SHA256 ?? '') &&
  /^[a-f0-9]{64}$/u.test(process.env.PI_ACP_SYSTEM_CLI_SHA256 ?? '');

if (!valid) {
  throw Object.assign(new Error("Pi trusted-host adapter environment or Desktop Node is unavailable"),
    { code: "PI_HOST_ADAPTER_REFUSED" });
}

let adapterSource;
try {
  const info = statSync(adapter);
  if (!info.isFile() || info.size > 16 * 1024 * 1024 || realpathSync(adapter) !== adapter ||
      realpathSync(cli) !== cli) throw Error('changed');
  adapterSource = readFileSync(adapter, 'utf8');
  if (createHash('sha256').update(adapterSource).digest('hex') !== process.env.PI_ACP_SYSTEM_ADAPTER_SHA256)
    throw Error('changed');
} catch {
  throw Object.assign(new Error('Pi system adapter identity changed'), { code: 'PI_HOST_ADAPTER_REFUSED' });
}
const adapterUrl = pathToFileURL(adapter).href;
registerHooks({
  load(url, context, nextLoad) {
    if (url !== adapterUrl) return nextLoad(url, context);
    return { format: "module", source: preparePiAcpSource(adapterSource),
      shortCircuit: true };
  },
});
await import(adapterUrl);
