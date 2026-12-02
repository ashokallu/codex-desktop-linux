#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ControllerError, runWorkItem, runWorkItems } from "./lib.mjs";

function valueAfter(args, name) {
  const index = args.indexOf(name);
  if (index === -1 || !args[index + 1]) throw new ControllerError("INVALID_CLI", `${name} is required`);
  return args[index + 1];
}

function valuesAfter(args, name) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index].startsWith(`${name}=`)) {
      const value = args[index].slice(name.length + 1);
      if (!value) throw new ControllerError("INVALID_CLI", `${name} requires a value`);
      values.push(value);
    } else if (args[index] === name) {
      if (!args[index + 1]) throw new ControllerError("INVALID_CLI", `${name} requires a value`);
      values.push(args[index + 1]);
      index += 1;
    }
  }
  return values;
}

function withoutAdapterArgs(args) {
  const remaining = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index].startsWith("--adapter-arg=")) continue;
    if (args[index] === "--adapter-arg") {
      index += 1;
      continue;
    }
    remaining.push(args[index]);
  }
  return remaining;
}

const args = process.argv.slice(2);
const controllerArgs = withoutAdapterArgs(args);
const here = dirname(fileURLToPath(import.meta.url));
const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.once("SIGTERM", () => abort.abort());

try {
  const hasWorkItem = controllerArgs.includes("--work-item");
  const hasWorkItems = controllerArgs.includes("--work-items");
  if (hasWorkItem === hasWorkItems) {
    throw new ControllerError("INVALID_CLI", "exactly one of --work-item or --work-items is required");
  }
  const inputPath = resolve(valueAfter(controllerArgs, hasWorkItem ? "--work-item" : "--work-items"));
  const input = JSON.parse(readFileSync(inputPath, "utf8"));
  const options = {
    adapterPath: resolve(valueAfter(controllerArgs, "--adapter")),
    adapterArgs: valuesAfter(args, "--adapter-arg"),
    adapterRoot: resolve(here, "adapters"),
    repositoryRoot: resolve(here, "../.."),
    runRoot: resolve(valueAfter(controllerArgs, "--run-root")),
    worktreeRoot: resolve(valueAfter(controllerArgs, "--worktree-root")),
    signal: abort.signal,
  };
  const result = hasWorkItem ? await runWorkItem(input, options) : await runWorkItems(input, options);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.terminalState === "SUCCEEDED" ? 0 : 1;
} catch (error) {
  const code = error instanceof ControllerError ? error.code : "CONTROLLER_ERROR";
  process.stderr.write(`${JSON.stringify({ terminalState: "BLOCKED", code, message: error.message })}\n`);
  process.exitCode = 1;
}
