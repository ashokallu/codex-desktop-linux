#!/usr/bin/env node
// Repository entrypoint; the implementation also ships with the ACP harness.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCouncilConfigCli } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs";
export * from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs";

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCouncilConfigCli();
}
