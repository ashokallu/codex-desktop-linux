#!/usr/bin/env node
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const decoder = new TextDecoder("utf-8", { fatal: true });
const sampleLimit = 12;

function relativeTarget(name) {
  return typeof name === "string" && !name.includes("\0") && !path.isAbsolute(name)
    && name.split("/").every(part => part && part !== "." && part !== ".." && part !== ".git");
}

function gitPaths(stdout) {
  return decoder.decode(stdout).split("\0").filter(Boolean);
}

async function fileTimes(root, name, env) {
  // A tracked path can have been replaced with a symlink by a running writer.
  let current = root;
  const parts = name.split("/");
  try {
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      if (!(await lstat(current)).isDirectory()) return { state: "parent-not-directory" };
    }
    const file = path.join(current, parts.at(-1));
    const metadata = await lstat(file);
    const { stdout } = await run("stat", ["--format=%w\n%y", "--", file], {
      env, timeout: 2000, maxBuffer: 4096
    });
    const [birth, modified] = stdout.trimEnd().split("\n");
    return { state: metadata.isSymbolicLink() ? "symlink" : "present", createdAt: birth === "-" ? null : birth, modifiedAt: modified };
  } catch (error) {
    if (error.code === "ENOENT") return { state: "missing" };
    return { state: "metadata-unavailable" };
  }
}

export async function inspectWorkspace({ workspace, baseline, targets = [] }) {
  if (typeof workspace !== "string" || !path.isAbsolute(workspace)
      || typeof baseline !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseline)
      || !Array.isArray(targets) || targets.length > 64 || !targets.every(relativeTarget)) {
    return { status: "unverifiable", reason: "invalid-workspace-baseline-or-targets" };
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C", TZ: "UTC0" });
  let root;
  try {
    root = await realpath(workspace);
  } catch {
    return { status: "unverifiable", reason: "workspace-unavailable" };
  }
  const git = async args => (await run("git", [
    "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args
  ], { cwd: root, env, encoding: "buffer", timeout: 5000, maxBuffer: 2 * 1024 * 1024 })).stdout;
  try {
    const top = decoder.decode(await git(["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
    if (await realpath(top) !== root) return { status: "unverifiable", reason: "workspace-is-not-checkout-root" };
    await git(["rev-parse", "--verify", baseline + "^{commit}"]);
    const tracked = gitPaths(await git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames",
      "--ignore-submodules=dirty", "--name-only", "-z", baseline, "--", ...targets]));
    const untracked = gitPaths(await git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...targets]));
    const paths = new Map(tracked.map(name => [name, "tracked"]));
    for (const name of untracked) if (!paths.has(name)) paths.set(name, "untracked");
    if (![...paths.keys()].every(relativeTarget)) return { status: "unverifiable", reason: "invalid-checkout-paths" };
    const files = await Promise.all([...paths].slice(0, sampleLimit).map(async ([name, source]) => ({
      path: name, source, ...await fileTimes(root, name, env)
    })));
    return {
      status: paths.size ? "changes-found" : "no-visible-change",
      changedCount: paths.size,
      unsampledCount: paths.size - files.length,
      files
    };
  } catch {
    return { status: "unverifiable", reason: "checkout-inspection-failed" };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [workspace, baseline, separator, ...targets] = process.argv.slice(2);
  if (workspace === "--help" || !workspace) {
    console.log("Usage: node workspace-progress.mjs ABSOLUTE_CHECKOUT ASSIGNMENT_BASE_COMMIT [-- RELATIVE_PATH ...]");
  } else {
    const result = separator === undefined || (separator === "--" && targets.length)
      ? await inspectWorkspace({ workspace, baseline, targets })
      : { status: "unverifiable", reason: "invalid-target-arguments" };
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "unverifiable") process.exitCode = 2;
  }
}
