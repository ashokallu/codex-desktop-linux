#!/usr/bin/env node

// Local task-terminal bridge for a read-only OpenCode ACP session.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { AcpControlCore } from "./core.mjs";
import { startConfiguredOpenCodeAcp } from "./opencode-adapter.mjs";

const MAX_TURNS = 3;
const MAX_PROMPT_BYTES = 8192;
const MAX_RESPONSE_BYTES = 256 * 1024;
const USAGE = "usage: chat-opencode.mjs --opencode-bin /absolute/path --auth-file /private/auth.json [--model meta/model]";
const clock = {
  schedule(callback, delayMs) { return setTimeout(callback, delayMs); },
  cancel(token) { clearTimeout(token); },
};

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!['--opencode-bin', '--auth-file', '--model'].includes(flag) || i + 1 >= argv.length) throw new Error(USAGE);
    const key = flag === '--opencode-bin' ? 'binary' : flag === '--auth-file' ? 'authFile' : 'model';
    if (options[key] !== undefined) throw new Error(USAGE);
    options[key] = argv[++i];
  }
  if (!options.binary?.startsWith('/') || !options.authFile?.startsWith('/')) throw new Error(USAGE);
  return { ...options, binary: realpathSync(options.binary), authFile: options.authFile };
}

function successfulTurn(terminal) {
  return terminal?.outcome === "SUCCEEDED"
    && terminal.completeness === "COMPLETE"
    && terminal.stopReason === "NORMAL_COMPLETION"
    && terminal.reason === "END_TURN"
    && terminal.admissible === true;
}

function confirmedCleanup(result, promptAttempted) {
  return result?.status === "CONFIRMED_EMPTY"
    && result.remainingMembers === 0
    && result.escalated === false
    && result.runRootRemoved === true
    && result.providerEgress?.closed === true
    && result.providerEgress?.socketRemoved === true
    && result.providerEgress?.remainingPeers === 0
    && result.providerEgress?.upstreamErrors === 0
    && result.providerEgress?.overflow === false
    && (!promptAttempted || result.providerEgress?.acceptedConnections >= 1);
}

let adapter = null;
let core = null;
let currentJob = null;
let prompting = false;
let interrupted = false;
let input = null;
let promptAttempted = false;
let exitCode = 0;

function interrupt() {
  interrupted = true;
  exitCode = 1;
  input?.close();
  if (prompting && core && currentJob) {
    try { core.cancel(currentJob.jobId); } catch { adapter?.transport.close(); }
  } else {
    adapter?.transport.close();
  }
}

process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  const options = parseArgs(process.argv.slice(2));
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("OpenCode chat requires a visible interactive terminal");
  }
  adapter = await startConfiguredOpenCodeAcp(options);
  if (interrupted) throw new Error("chat was interrupted during OpenCode startup");
  const requiredCapabilities = ["session.cancel", "session.close", "session.new", "session.prompt", "session.resume", "session.update"];
  const runId = randomUUID();
  let outputBytes = 0;
  let latestCost = null;
  core = new AcpControlCore({
    transport: adapter.transport,
    clock,
    connectionId: `task-terminal:${runId}`,
    coreInstanceId: `task-terminal:core-${runId}`,
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.resume", "session.close"],
    requestTimeoutMs: 120_000,
    onSessionUpdate(update) {
      if (update.sessionUpdate === "usage_update") latestCost = update.cost ?? null;
      if (update.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text") return;
      const chunk = update.content.text;
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > MAX_RESPONSE_BYTES) throw new Error("ACP response exceeded the display bound");
      process.stdout.write(chunk.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ""));
    },
  });
  const initialized = await core.initialize({
    clientInfo: { name: "codex-desktop-task-terminal", version: "0.1.0" },
  });
  if (requiredCapabilities.some((capability) => !initialized.capabilities.includes(capability))) {
    throw new Error("OpenCode omitted a required ACP capability");
  }
  await adapter.attestContainment();
  if (interrupted) throw new Error("chat was interrupted before session creation");
  currentJob = await core.createSession({ cwd: "/workspace", clientJobRef: "task-terminal-turn-1" });
  const selectedModel = currentJob.configSelections.find(({ id }) => id === "model")?.currentValue;
  if (selectedModel !== adapter.config.adapter.model) throw new Error("OpenCode selected a different model");

  process.stdout.write(
    `OpenCode ACP · ${adapter.config.adapter.model} · read-only · up to ${MAX_TURNS} turns\n`
      + `Provider requests can incur charges. Type /quit to close.\n`,
  );
  input = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try {
    let previousTotalCost = 0;
    for (let turn = 1; turn <= MAX_TURNS && !interrupted; turn += 1) {
      const prompt = await input.question("You → OpenCode: ");
      if (prompt === "/quit") break;
      if (prompt.trim().length === 0) { turn -= 1; continue; }
      if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) {
        process.stdout.write(`Prompt exceeds ${MAX_PROMPT_BYTES} bytes.\n`);
        turn -= 1;
        continue;
      }
      if (interrupted) break;
      if (turn > 1) currentJob = core.continueSession(currentJob.jobId, `task-terminal-turn-${turn}`);
          outputBytes = 0;
      latestCost = null;
      process.stdout.write("OpenCode → You: ");
      prompting = true;
      promptAttempted = true;
      const terminal = await core.prompt(currentJob.jobId, prompt);
      prompting = false;
      process.stdout.write("\n");
      if (!successfulTurn(terminal)) throw new Error(`ACP turn ended without an admissible result: ${terminal?.reason}`);
      if (latestCost?.currency === "USD" && Number.isFinite(latestCost.amount)
          && latestCost.amount >= previousTotalCost) {
        const turnCost = latestCost.amount - previousTotalCost;
        previousTotalCost = latestCost.amount;
        process.stdout.write(`Reported cost: USD ${turnCost.toFixed(6)} this turn; USD ${previousTotalCost.toFixed(6)} total.\n`);
      }
    }
  } finally {
    input.close();
  }
} catch (error) {
  exitCode = 1;
  const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
    ? error.code : "CHAT_FAILED";
  process.stderr.write(
    error.message === USAGE
      ? `${USAGE}\n`
      : `OpenCode ACP chat stopped: ${code}; no further prompt will be sent.\n`,
  );
} finally {
  try {
    if (core && currentJob && ["BOUND", "TERMINAL"].includes(core.observe(currentJob.jobId).phase)) {
      await core.release(currentJob.jobId);
    }
    if (core?.state === "READY") core.shutdown();
  } catch (error) {
    exitCode = 1;
    process.stderr.write("ACP release incomplete; process cleanup is required.\n");
    try { adapter?.transport.close(); } catch {}
  }
  if (adapter) {
    try {
      const cleanup = await adapter.cleanup();
      if (!confirmedCleanup(cleanup, promptAttempted)) throw new Error("process or proxy cleanup is incomplete");
        } catch (error) {
      exitCode = 1;
      process.stderr.write("ACP cleanup incomplete; inspect exact owned process and proxy state.\n");
    }
  }
  process.exitCode = exitCode;
}
