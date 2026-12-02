#!/proc/self/exe
// pi-acp invokes this exact staged file from the descriptor-bound system Node.
// Linux resolves /proc/self/exe to that current interpreter at the exec boundary,
// so native, AppImage and Nix relocations need no application-root assumption.
// Neither the adapter nor the CLI is resolved through PATH.
// Full-host mode intentionally keeps Pi's built-in host tools and network, while
// disabling ambient extensions/skills/templates and endpoint-proxy injection.

import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const expected = ["--mode", "rpc", "--no-themes"];
const home = process.env.HOME;
const agentDir = process.env.PI_CODING_AGENT_DIR;
const cli = process.env.PI_ACP_SYSTEM_CLI;
const forbiddenProxy = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy"]
  .some(key => Object.hasOwn(process.env, key));
const valid = process.argv.length === expected.length + 2 &&
  expected.every((value, index) => process.argv[index + 2] === value) &&
  process.env.PI_ACP_TOOL_MODE === "trusted-full-host" &&
  typeof home === "string" && path.isAbsolute(home) && path.normalize(home) === home &&
  agentDir === path.join(home, ".pi/agent") && !forbiddenProxy &&
  process.env.PI_OFFLINE === undefined && process.env.NODE_OPTIONS === undefined &&
  typeof cli === 'string' && path.isAbsolute(cli) && path.normalize(cli) === cli &&
  /^[a-f0-9]{64}$/u.test(process.env.PI_ACP_SYSTEM_CLI_SHA256 ?? '');

let cliMatches = false;
if (valid) {
  try {
    const info = statSync(cli);
    cliMatches = info.isFile() && info.size <= 64 * 1024 * 1024 && realpathSync(cli) === cli &&
      createHash('sha256').update(readFileSync(cli)).digest('hex') === process.env.PI_ACP_SYSTEM_CLI_SHA256;
  } catch { /* Refuse an unavailable or changed system CLI. */ }
}
if (!valid || !cliMatches) {
  process.exitCode = 64;
} else {
  process.argv = [process.execPath, cli, ...expected,
    "--no-extensions", "--no-skills", "--no-prompt-templates"];
  await import(pathToFileURL(cli).href);
}
