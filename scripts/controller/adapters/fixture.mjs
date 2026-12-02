#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

if (process.env.CODEX_CONTROLLER_FIXTURE !== "1") {
  process.stderr.write("fixture adapter is disabled outside deterministic tests\n");
  process.exit(64);
}

const args = process.argv.slice(2);
const valueAfter = (name) => args[args.indexOf(name) + 1];
const worktree = valueAfter("--worktree");
const prompt = readFileSync(valueAfter("--prompt-file"), "utf8").trim();
const allowed = JSON.parse(process.env.CODEX_CONTROLLER_ALLOWED_PATHS || "[]");
if (prompt === 'signal: SIGTERM') {
  await new Promise(resolve => process.stderr.write('fixture private diagnostic\n', resolve));
  process.kill(process.pid, 'SIGTERM');
  await new Promise(() => {});
}
if (prompt.startsWith("ignore-term:")) {
  process.on("SIGTERM", () => {});
  const delay = Number.parseInt(prompt.slice(12), 10);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
} else if (prompt.startsWith("sleep:")) {
  const delay = Number.parseInt(prompt.slice(6), 10);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
}
const requested = /^(?:write|stage|commit):/.test(prompt) ? prompt.slice(prompt.indexOf(":") + 1).trim() : allowed[0];
if (!requested || requested.startsWith("/") || requested.split(/[\\/]/).includes("..")) {
  process.stderr.write("fixture path escaped its worktree\n");
  process.exit(65);
}
const worktreeRoot = realpathSync(worktree);
const target = resolve(worktreeRoot, requested);
const parent = realpathSync(dirname(target));
const parentRelative = relative(worktreeRoot, parent);
if (
  parentRelative === ".." ||
  parentRelative.startsWith(`..${sep}`) ||
  (existsSync(target) && lstatSync(target).isSymbolicLink())
) {
  process.stderr.write("fixture path resolved outside its worktree\n");
  process.exit(65);
}
writeFileSync(target, `fixture:${prompt}\n`);
if (prompt.startsWith("stage:") || prompt.startsWith("commit:")) {
  execFileSync("git", ["-C", worktree, "add", "--", requested]);
}
if (prompt.startsWith("commit:")) {
  execFileSync("git", ["-C", worktree, "commit", "-q", "-m", "fixture commit"]);
}
const probedEnv = prompt.startsWith("probe-env:") ? process.env[prompt.slice(10)] ?? null : undefined;
process.stdout.write(`${JSON.stringify({ wrote: requested, ...(probedEnv === undefined ? {} : { probedEnv }) })}\n`);
