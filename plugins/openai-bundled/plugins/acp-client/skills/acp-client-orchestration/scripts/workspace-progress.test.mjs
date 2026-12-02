import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectWorkspace } from "./workspace-progress.mjs";

async function checkout(t) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "workspace-progress-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args
  ], { cwd: workspace, encoding: "utf8" }).trim();
  git("init", "-q");
  await mkdir(path.join(workspace, "src"));
  for (const name of ["committed", "staged", "edited", "removed"]) {
    await writeFile(path.join(workspace, "src", name), "original\n");
  }
  await writeFile(path.join(workspace, ".gitignore"), "*.cache\n");
  git("add", ".");
  git("commit", "-qm", "baseline");
  return { workspace, baseline: git("rev-parse", "HEAD"), git };
}

test("workspace progress finds committed, staged, unstaged, new and removed files", async t => {
  const { workspace, baseline, git } = await checkout(t);
  assert.deepEqual(await inspectWorkspace({ workspace, baseline }), {
    status: "no-visible-change", changedCount: 0, unsampledCount: 0, files: []
  });
  await writeFile(path.join(workspace, "src/committed"), "committed edit\n");
  git("add", "src/committed");
  git("commit", "-qm", "implementation");
  await writeFile(path.join(workspace, "src/staged"), "staged edit\n");
  git("add", "src/staged");
  await writeFile(path.join(workspace, "src/edited"), "unstaged edit\n");
  await unlink(path.join(workspace, "src/removed"));
  await writeFile(path.join(workspace, "src/new"), "new file\n");
  await writeFile(path.join(workspace, "src/build.cache"), "ignored\n");
  await writeFile(path.join(workspace, "outside"), "out of scope\n");
  const stamp = new Date("2025-01-02T03:04:05Z");
  await utimes(path.join(workspace, "src/new"), stamp, stamp);

  const result = await inspectWorkspace({ workspace, baseline, targets: ["src"] });
  assert.equal(result.status, "changes-found");
  assert.equal(result.changedCount, 5);
  assert.equal(result.unsampledCount, 0);
  const files = new Map(result.files.map(file => [file.path, file]));
  for (const name of ["committed", "staged", "edited"]) {
    assert.equal(files.get("src/" + name).state, "present");
  }
  assert.equal(files.get("src/removed").state, "missing");
  const created = files.get("src/new");
  assert.equal(created.source, "untracked");
  assert.match(created.modifiedAt, /^2025-01-02 03:04:05\./);
  assert.ok(created.createdAt === null || /^\d{4}-\d{2}-\d{2}/.test(created.createdAt));
});

test("workspace progress refuses a nested checkout path and avoids symlink parents", async t => {
  const { workspace, baseline } = await checkout(t);
  const nested = path.join(workspace, "src");
  const wrongRoot = await inspectWorkspace({ workspace: nested, baseline });
  assert.equal(wrongRoot.status, "unverifiable");
  assert.equal(wrongRoot.reason, "workspace-is-not-checkout-root");
  assert.equal((await inspectWorkspace({ workspace, baseline: "HEAD" })).status, "unverifiable");
  assert.equal((await inspectWorkspace({ workspace, baseline, targets: ["../"] })).status, "unverifiable");
  await rm(nested, { recursive: true });
  await symlink(os.tmpdir(), nested);
  const result = await inspectWorkspace({ workspace, baseline, targets: ["src"] });
  assert.equal(result.status, "changes-found");
  assert.equal(result.files.find(file => file.path === "src").state, "symlink");
  for (const file of result.files.filter(file => file.path.startsWith("src/"))) {
    assert.equal(file.state, "parent-not-directory");
    assert.equal(file.createdAt, undefined);
    assert.equal(file.modifiedAt, undefined);
  }
});
