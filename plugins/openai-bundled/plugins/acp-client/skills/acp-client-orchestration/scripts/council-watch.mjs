#!/usr/bin/env node
// Block outside model context until an ACP child reaches a terminal state.
// Status oracle only: reads the durable child record but prints nothing except
// child id, lifecycle status, sequence and timestamps. Never prints messages,
// activity, objectives, artifacts or any other record content. A watch result
// never substitutes for an admitted read; final results still require exact
// granted reads through ACP tools. No providers, writes, or child effects.
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Canonical vocabulary lives in linux-features/acp-task-ui/child-task-store.mjs
// (CHILD_TASK_STATUSES / CHILD_TASK_TERMINAL_STATUSES); council-watch.test.mjs
// fails closed if this copy drifts from it.
const STATUSES = new Set(["starting", "running", "cancelling", "reconciliation-required",
  "succeeded", "failed", "cancelled"]);
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
const CHILD_ID_RE = /^ct_[0-9a-f]{32}$/;
const MAX_DEADLINE_S = 1800;
const MIN_POLL_S = 5;
const DEFAULT_DEADLINE_S = 600;
const DEFAULT_POLL_S = 10;

function usage() {
  return "usage: council-watch.mjs --child <ct_id> [--root <dir>] [--deadline-s <n>] [--poll-s <n>] [--any-change]";
}

function parseArgs(argv) {
  const out = { deadlineS: DEFAULT_DEADLINE_S, pollS: DEFAULT_POLL_S, anyChange: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--any-change") { out.anyChange = true; continue; }
    const match = /^(--child|--root|--deadline-s|--poll-s)=?(.*)$/.exec(arg);
    if (!match) throw new Error(`unknown argument: ${arg}`);
    let value = match[2];
    if (value === "" || value === undefined) value = argv[++i];
    if (match[1] === "--child") out.childId = value;
    else if (match[1] === "--root") out.root = value;
    else if (match[1] === "--deadline-s") out.deadlineS = Number(value);
    else out.pollS = Number(value);
  }
  if (typeof out.childId !== "string" || !CHILD_ID_RE.test(out.childId))
    throw new Error("an exact child id (--child ct_<32 hex>) is required");
  if (!Number.isFinite(out.deadlineS) || out.deadlineS <= 0 || out.deadlineS > MAX_DEADLINE_S)
    throw new Error(`--deadline-s must be within (0, ${MAX_DEADLINE_S}]`);
  if (!Number.isFinite(out.pollS) || out.pollS < MIN_POLL_S)
    throw new Error(`--poll-s must be at least ${MIN_POLL_S}`);
  let root = out.root;
  if (root === undefined) {
    const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state");
    root = path.join(base, "codex-desktop/acp-child-tasks");
  }
  if (!path.isAbsolute(root)) throw new Error("--root must be an absolute path");
  out.root = root;
  return out;
}

async function readStatus(root, childId) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path.join(root, "children", `${childId}.json`), "utf8"));
  } catch (error) {
    throw new Error(`cannot read child record: ${error.code || "parse error"}`);
  }
  const status = parsed?.record?.status;
  const seq = parsed?.seq;
  if (parsed?.childId !== childId || !STATUSES.has(status) || !Number.isFinite(seq))
    throw new Error("child record shape is invalid");
  return { status, seq };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function watchChild({ childId, root, deadlineS, pollS, anyChange, now = Date.now }) {
  const deadlineMs = now() + deadlineS * 1000;
  let prior = await readStatus(root, childId);
  const line = (event) => JSON.stringify({ child: childId, status: prior.status,
    seq: prior.seq, at: new Date(now()).toISOString(), event });
  if (TERMINAL_STATUSES.has(prior.status)) return { exitCode: 0, lines: [line("terminal")] };
  const lines = [];
  for (;;) {
    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) return { exitCode: 2, lines: [...lines, line("deadline")] };
    await sleep(Math.min(pollS * 1000, remainingMs));
    const current = await readStatus(root, childId);
    const changed = current.status !== prior.status || current.seq !== prior.seq;
    prior = current;
    if (TERMINAL_STATUSES.has(current.status)) return { exitCode: 0, lines: [...lines, line("terminal")] };
    if (changed && anyChange) lines.push(line("transition"));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n${usage()}\n`);
    process.exit(1);
  }
  try {
    const { exitCode, lines } = await watchChild(options);
    for (const printed of lines) process.stdout.write(`${printed}\n`);
    process.exit(exitCode);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
