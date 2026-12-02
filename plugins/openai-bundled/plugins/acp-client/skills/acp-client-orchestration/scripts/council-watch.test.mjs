import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { watchChild } from "./council-watch.mjs";

const execFileAsync = promisify(execFile);
const SECRET = "watch-must-never-print-this-9f31";
const childFile = (root, id) => path.join(root, "children", `${id}.json`);

async function fixture(status = "running", seq = 7) {
  const root = await mkdtemp(path.join(os.tmpdir(), "council-watch-"));
  await mkdir(path.join(root, "children"), { recursive: true });
  const id = "ct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const write = (patch = {}) => writeFile(childFile(root, id), JSON.stringify({
    childId: id, seq, record: { status, progress: "half" },
    messages: [{ role: "agent", text: SECRET }], activity: [{ detail: SECRET }],
    objective: SECRET, ...patch,
  }));
  await write();
  return { root, id, write, done: () => rm(root, { recursive: true, force: true }) };
}

test("a terminal child resolves immediately with status fields only", async () => {
  const f = await fixture("succeeded", 42);
  try {
    const { exitCode, lines } = await watchChild({ childId: f.id, root: f.root,
      deadlineS: 600, pollS: 10, anyChange: false });
    assert.equal(exitCode, 0);
    assert.equal(lines.length, 1);
    const row = JSON.parse(lines[0]);
    assert.deepEqual(Object.keys(row).sort(), ["at", "child", "event", "seq", "status"]);
    assert.equal(row.status, "succeeded");
    assert.equal(row.seq, 42);
    assert.equal(row.event, "terminal");
    assert.doesNotMatch(lines.join("\n"), /9f31/);
  } finally { await f.done(); }
});

test("a pending child reports deadline state without content", async () => {
  const f = await fixture("running", 3);
  try {
    const started = Date.now();
    const { exitCode, lines } = await watchChild({ childId: f.id, root: f.root,
      deadlineS: 1, pollS: 5, anyChange: false });
    assert.equal(exitCode, 2);
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).event, "deadline");
    assert.ok(Date.now() - started < 30_000);
    assert.doesNotMatch(lines.join("\n"), /9f31/);
  } finally { await f.done(); }
});

test("a mid-watch transition is reported once content-free", async () => {
  const f = await fixture("running", 3);
  try {
    setTimeout(() => { f.write({ seq: 4 }); }, 300).unref();
    const { exitCode, lines } = await watchChild({ childId: f.id, root: f.root,
      deadlineS: 2, pollS: 5, anyChange: true });
    assert.equal(exitCode, 2);
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).event, "transition");
    assert.equal(JSON.parse(lines[0]).seq, 4);
    assert.equal(JSON.parse(lines[1]).event, "deadline");
    assert.doesNotMatch(lines.join("\n"), /9f31/);
  } finally { await f.done(); }
});

test("invalid identity, missing records and unknown statuses fail closed", async () => {
  const f = await fixture();
  try {
    await assert.rejects(watchChild({ childId: "nope", root: f.root, deadlineS: 1, pollS: 5 }),
      /exact child id|child record/);
    await assert.rejects(watchChild({ childId: "ct_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      root: f.root, deadlineS: 1, pollS: 5 }), /cannot read child record/);
    await f.write({ record: { status: "dreaming", progress: "half" } });
    await assert.rejects(watchChild({ childId: f.id, root: f.root, deadlineS: 1, pollS: 5 }),
      /shape is invalid/);
  } finally { await f.done(); }
});

test("the CLI validates bounds and resolves the same terminal child", async () => {
  const f = await fixture("failed", 9);
  try {
    const script = new URL("./council-watch.mjs", import.meta.url);
    const run = (args) => execFileAsync(process.execPath, [script.pathname, ...args]);
    const fails = async (args, pattern) => {
      try {
        await run(args);
        assert.fail(`expected failure for ${args.join(" ")}`);
      } catch (error) {
        assert.match(String(error.stderr || error.message), pattern);
      }
    };
    await fails(["--child", "ct_short"], /exact child id/);
    await fails(["--child", f.id, "--deadline-s", "9999"], /deadline-s/);
    await fails(["--child", f.id, "--poll-s", "1"], /poll-s/);
    const { stdout } = await run(["--child", f.id, "--root", f.root]);
    const row = JSON.parse(stdout.trim());
    assert.equal(row.status, "failed");
    assert.equal(row.event, "terminal");
    assert.doesNotMatch(stdout, /9f31/);
    await f.write({ record: { status: "running", progress: "half" } });
    try {
      await run(["--child", f.id, "--root", f.root, "--deadline-s", "10", "--poll-s", "30"]);
      assert.fail("expected deadline exit code");
    } catch (error) {
      assert.equal(error.code, 2);
      assert.match(String(error.stdout), /"event":"deadline"/);
    }
  } finally { await f.done(); }
});

test("watch vocabulary matches the canonical child-task store", async () => {
  const store = await import("../../../../../../../linux-features/acp-task-ui/child-task-store.mjs");
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("./council-watch.mjs", import.meta.url), "utf8"));
  for (const status of store.CHILD_TASK_STATUSES) assert.match(source, new RegExp(`"${status}"`));
  assert.deepEqual(
    source.match(/TERMINAL_STATUSES = new Set\(\[(.*?)\]\)/s)[1].match(/"[a-z-]+"/g).sort(),
    [...store.CHILD_TASK_TERMINAL_STATUSES].map((s) => `"${s}"`).sort());
});
