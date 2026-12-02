#!/usr/bin/env node

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

process.on("SIGTERM", () => {});

if (process.argv.includes("--leaf")) {
  setInterval(() => {}, 60_000);
} else {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--leaf"], {
    stdio: "ignore",
  });
  process.stdout.write(`${JSON.stringify({ ready: true, childPid: child.pid })}\n`);
  setInterval(() => {}, 60_000);
}
