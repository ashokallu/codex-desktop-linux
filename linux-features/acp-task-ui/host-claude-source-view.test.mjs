import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareClaudeSourceView } from "./host-claude-source-view.mjs";

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-source-view-test-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  git("init", "-q");
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "src", "module.ts"), "export const value = 1;\n");
  git("add", ".");
  git("-c", "user.name=ACP Test", "-c", "user.email=acp@example.invalid",
    "commit", "-qm", "fixture");
  return { root, head: git("rev-parse", "HEAD") };
}

test("candidate mounts only host-curated committed source for the exact parent", async () => {
  const { root, head } = await fixture();
  let view;
  let mountArgs;
  try {
    await writeFile(path.join(root, "src", "module.ts"), "uncommitted private change\n");
    await writeFile(path.join(root, "src", "untracked.ts"), "untracked\n");
    view = await prepareClaudeSourceView({ parentTaskId: "parent-1",
      resolveTaskSource: async (id) => ({ parentTaskId: id, checkoutPath: root, expectedHead: head }),
      selectFiles: async ({ parentTaskId }) => ({ parentTaskId, relativePaths: ["src/module.ts"] }) });
    await assert.rejects(async () => view.bindForLaunch({ parentTaskId: "other-parent" }),
      /another parent/);
    mountArgs = view.bindForLaunch({ parentTaskId: "parent-1" });
    assert.deepEqual(mountArgs.slice(0, 1), ["--ro-bind"]);
    assert.equal(mountArgs[2], "/workspace");
    assert.equal(view.workspace, "/workspace");
    assert.deepEqual(view.files.map((file) => file.path), ["src/module.ts"]);
    assert.equal(await readFile(path.join(mountArgs[1], "src/module.ts"), "utf8"),
      "export const value = 1;\n");
    await assert.rejects(readFile(path.join(mountArgs[1], "src/untracked.ts")));
    assert.match(view.sourceRevision, /^[0-9a-f]{64}$/);
    await assert.rejects(view.close(), /confirmed process cleanup/);
    await view.close({ processCleanup: { status: "CONFIRMED_EMPTY" } });
    await assert.rejects(readFile(path.join(mountArgs[1], "src/module.ts")));
    assert.throws(() => view.bindForLaunch({ parentTaskId: "parent-1" }), /closed/);
  } finally {
    if (view) await view.close({ processCleanup: { status: "CONFIRMED_EMPTY" } });
    await rm(root, { recursive: true, force: true });
  }
});

test("candidate fails closed on missing host proof or mismatched task binding", async () => {
  const { root, head } = await fixture();
  try {
    const source = async () => ({ parentTaskId: "other-parent", checkoutPath: root,
      expectedHead: head });
    await assert.rejects(prepareClaudeSourceView({ parentTaskId: "parent-2",
      resolveTaskSource: source, selectFiles: async () => ({ parentTaskId: "parent-2",
        relativePaths: ["src/module.ts"] }) }), /exact parent task/);
    await assert.rejects(prepareClaudeSourceView({ parentTaskId: "parent-2",
      resolveTaskSource: async () => ({ parentTaskId: "parent-2", checkoutPath: root,
        expectedHead: head }), selectFiles: async () => ({ parentTaskId: "other-parent",
        relativePaths: ["src/module.ts"] }) }), /exact parent task/);
    await assert.rejects(prepareClaudeSourceView({ parentTaskId: "parent-2",
      resolveTaskSource: async () => ({ parentTaskId: "parent-2", checkoutPath: root,
        expectedHead: head }), selectFiles: async () => ({ parentTaskId: "parent-2",
        relativePaths: ["src/../src/module.ts"] }) }), /unsafe/);
    await assert.rejects(prepareClaudeSourceView({ parentTaskId: "parent-2",
      resolveTaskSource: async () => ({ parentTaskId: "parent-2", checkoutPath: root,
        expectedHead: "0".repeat(40) }), selectFiles: async () => ({ parentTaskId: "parent-2",
        relativePaths: ["src/module.ts"] }) }), /HEAD changed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
