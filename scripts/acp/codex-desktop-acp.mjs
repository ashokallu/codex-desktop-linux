#!/usr/bin/env node
// `codex-desktop-acp`: the owner's terminal tool for the ACP agents, usable
// from the installed desktop package without a repository checkout. It only
// dispatches to the sibling tools, which resolve the feature and core
// directories themselves (tool-layout.mjs) and accept the same
// --feature-dir / --core-dir overrides.
//
//   codex-desktop-acp doctor       [--json] [--no-router] provider-free, secret-free host diagnosis
//   codex-desktop-acp council-catalog [--project-root <dir>]  refresh ignored model and effort reference
//   codex-desktop-acp council-agents [--project-root <dir>]   select installed agents for this project
//   codex-desktop-acp updates      [--json] [--offline]        read-only version report
//   codex-desktop-acp stage-adapters [--only tools] [--dry-run] stage Desktop project-tool dependencies
//   codex-desktop-acp agy-connect  [--terminal-login] [--trusted-host] [--authorities ...] [--json] owner Google sign-in
//   codex-desktop-acp where                                      print the resolved layout and exit
//
// Exit codes are the dispatched tool's own; 64 means a usage error here.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveToolLayout } from "./tool-layout.mjs";

const COMMANDS = Object.freeze({
  "doctor": "host-doctor.mjs",
  "probe": "installed-inventory-probe.mjs",
  "council-catalog": "council-catalog.mjs",
  "council-agents": "council-agents.mjs",
  "updates": "harness-updates.mjs",
  "stage-adapters": "stage-adapters.mjs",
  "agy-connect": "agy-owner-connect.mjs",
});

function usage() {
  return [
    "usage: codex-desktop-acp <command> [tool options] [--feature-dir <dir>] [--core-dir <dir>]",
    "",
    "commands:",
    "  doctor         provider-free, secret-free host diagnosis: node, installed CLIs, credentials, inventory",
    "  probe          provider-free inventory and model discovery for every ACP agent",
    "  council-catalog refresh .codex-council/model-catalog.jsonc with all host-advertised models and efforts",
    "  council-agents  detect unconfigured commands without changing existing project choices",
    "  updates        read-only version report for installed agent tools",
    "  stage-adapters stage Desktop project-tool dependencies; ACP agents use system installations",
    "  agy-connect    owner Google sign-in (--terminal-login for sandbox CLI, --terminal-login --trusted-host for Trusted full host CLI, --trusted-host for the standalone server)",
    "  where          print the resolved feature and core directories",
    "",
    "Without --feature-dir, updates and stage-adapters use their own checkout or",
    "installed layout. Doctor, probe and council-catalog prefer the installed",
    "feature when available. For evidence, pass both absolute --feature-dir and",
    "--core-dir; where reports its own resolution, not another command's default.",
  ].join("\n");
}

const [command, ...rest] = process.argv.slice(2);
if (command === undefined || command === "--help" || command === "-h" || command === "help") {
  process.stdout.write(`${usage()}\n`);
  process.exitCode = command === undefined ? 64 : 0;
} else if (command === "where") {
  try {
    const layout = resolveToolLayout(import.meta.url, rest);
    process.stdout.write(`${JSON.stringify({ layout: layout.layout, featureDir: layout.featureDir,
      coreDir: layout.coreDir, node: process.version })}\n`);
  } catch (error) {
    process.stderr.write(`codex-desktop-acp: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 64;
  }
} else if (!Object.hasOwn(COMMANDS, command)) {
  process.stderr.write(`codex-desktop-acp: unknown command '${command}'\n\n${usage()}\n`);
  process.exitCode = 64;
} else {
  const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), COMMANDS[command]);
  const child = spawn(process.execPath, [tool, ...rest], { stdio: "inherit" });
  child.on("error", (error) => {
    process.stderr.write(`codex-desktop-acp: could not start ${COMMANDS[command]}: ${error.message}\n`);
    process.exitCode = 70;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 128 : 70);
  });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => { try { child.kill(sig); } catch {} });
  }
}
