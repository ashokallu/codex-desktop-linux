import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { primaryFailure, releaseAfterPrompt } from "./opencode-supervision.mjs";

const entrypoint = fileURLToPath(new URL("./opencode-acp.mjs", import.meta.url));

test("preserves a faulted prompt terminal without attempting wire release", async () => {
  let releaseCalls = 0;
  const job = {
    phase: "TERMINAL",
    released: true,
    releaseMode: "connection-fault",
    terminal: {
      outcome: "FAILED",
      completeness: "INCOMPLETE",
      stopReason: "DEADLINE_EXPIRED",
      reason: "REQUEST_TIMEOUT",
      admissible: false,
    },
    events: [{
      type: "CONNECTION_FAULT",
      evidence: {
        truncated: false,
        preview: JSON.stringify({ code: "REQUEST_TIMEOUT", method: "session/prompt" }),
      },
    }],
  };
  const core = {
    state: "FAULTED",
    observe() { return structuredClone(job); },
    async release() { releaseCalls += 1; throw new Error("must not release"); },
  };
  const release = await releaseAfterPrompt(core, "job-1");
  assert.equal(release.releaseMode, "connection-fault");
  assert.equal(releaseCalls, 0);
  assert.deepEqual(primaryFailure(job), {
    code: "REQUEST_TIMEOUT",
    method: "session/prompt",
    phase: "TERMINAL",
  });
});

function processIdentity(pid) {
  const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = raw.lastIndexOf(") ");
  const fields = raw.slice(close + 2).trim().split(/\s+/);
  return {
    pid,
    startTicks: fields[19],
    executable: realpathSync(`/proc/${pid}/exe`),
  };
}

test("rejects a changed executable after the exact controller launch handshake", async () => {
  const root = mkdtempSync(join(tmpdir(), "controller-opencode-adapter-"));
  try {
    const worktree = join(root, "worktree");
    const binary = join(root, "opencode");
    const artifactDir = join(root, "task-id");
    const prompt = join(artifactDir, "prompt.txt");
    const marker = join(root, "executed");
    const gitdir = join(root, "linked-gitdir");
    const launchFile = join(artifactDir, "adapter-launch.json");
    const runtimeFile = join(artifactDir, "adapter-runtime.json");
    const runtimeRoot = join(artifactDir, "adapter-runtime");
    const supervisionFile = join(artifactDir, "adapter-supervision.json");
    mkdirSync(worktree);
    mkdirSync(gitdir);
    mkdirSync(artifactDir);
    mkdirSync(runtimeRoot, { mode: 0o700 });
    writeFileSync(join(worktree, ".git"), `gitdir: ${gitdir}\n`, { mode: 0o600 });
    writeFileSync(binary, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
    writeFileSync(prompt, "Do nothing.\n", { mode: 0o600 });
    const parentIdentity = processIdentity(process.pid);
    const child = spawn(process.execPath, [
      entrypoint,
      "--worktree", worktree,
      "--prompt-file", prompt,
      "--launch-file", launchFile,
      "--runtime-file", runtimeFile,
      "--runtime-root", runtimeRoot,
      "--supervision-file", supervisionFile,
      "--opencode-bin", binary,
      "--auth-file", join(root, "missing-auth.json"),
      "--model", "meta/test-model",
    ], {
      env: {
        CODEX_CONTROLLER_ALLOWED_PATHS: JSON.stringify(["owned.txt"]),
        CODEX_CONTROLLER_PARENT_IDENTITY: JSON.stringify(parentIdentity),
        CODEX_CONTROLLER_REQUESTED_CAPABILITIES: JSON.stringify(["read", "write"]),
        CODEX_CONTROLLER_BINARY_SHA256: 'a'.repeat(64),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    writeFileSync(launchFile, `${JSON.stringify({
      schemaVersion: 1,
      itemId: "task-id",
      parent: parentIdentity,
      child: processIdentity(child.pid),
    })}\n`, { mode: 0o600 });
    const exit = await new Promise((resolveExit) => child.once("close", (code, signal) => resolveExit({ code, signal })));
    assert.deepEqual(exit, { code: 1, signal: null });
    assert.equal(Buffer.concat(stdout).toString("utf8"), "");
    assert.match(JSON.parse(Buffer.concat(stderr).toString("utf8")).message, /binary changed between selection and launch/);
    const supervision = JSON.parse(readFileSync(supervisionFile, "utf8"));
    assert.equal(supervision.terminalState, "FAILED");
    assert.match(supervision.message, /binary changed between selection and launch/);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects an unknown execution mode before startup", () => {
  const result = spawnSync(process.execPath, [
    entrypoint,
    "--worktree", "/not-used",
    "--prompt-file", "/not-used",
    "--launch-file", "/adapter-launch.json",
    "--runtime-file", "/adapter-runtime.json",
    "--runtime-root", "/adapter-runtime",
    "--supervision-file", "/adapter-supervision.json",
    "--opencode-bin", "/not-used",
    "--auth-file", "/not-used",
    "--mode", "unbounded",
  ], {
    encoding: "utf8",
    env: {
      CODEX_CONTROLLER_ALLOWED_PATHS: JSON.stringify(["owned.txt"]),
      CODEX_CONTROLLER_REQUESTED_CAPABILITIES: JSON.stringify(["read", "write"]),
    },
    timeout: 5_000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(JSON.parse(result.stderr).message, /--mode must be run or cancel/);
});

test("rejects a controller capability set narrower or wider than the admitted writer role", () => {
  for (const capabilities of [["read"], ["read", "test", "write"]]) {
    const result = spawnSync(process.execPath, [
      entrypoint,
      "--worktree", "/not-used",
      "--prompt-file", "/not-used",
      "--launch-file", "/adapter-launch.json",
      "--runtime-file", "/adapter-runtime.json",
      "--runtime-root", "/adapter-runtime",
      "--supervision-file", "/adapter-supervision.json",
      "--opencode-bin", "/not-used",
      "--auth-file", "/not-used",
    ], {
      encoding: "utf8",
      env: {
        CODEX_CONTROLLER_ALLOWED_PATHS: JSON.stringify(["owned.txt"]),
        CODEX_CONTROLLER_REQUESTED_CAPABILITIES: JSON.stringify(capabilities),
      },
      timeout: 5_000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    const failure = JSON.parse(result.stderr);
    assert.equal(failure.code, "CAPABILITY_MISMATCH");
  }
});
