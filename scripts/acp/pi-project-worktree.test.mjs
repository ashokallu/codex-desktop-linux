import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { projectWriteAllowed } from "./pi-project-worktree.mjs";

test("subscription file tools deny credentials, shell, Git metadata and symlink escapes", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "pi-write-boundary-"));
  const root = path.join(temp, "workspace");
  try {
    await mkdir(root); await mkdir(path.join(root, ".git"));
    await writeFile(path.join(temp, "auth.json"), "synthetic credential canary");
    await symlink(temp, path.join(root, "escape"));
    const allowed = (toolName, target) => projectWriteAllowed({ toolName, input: { path: target } }, root);
    assert.equal(await allowed("write", "nested/new.txt"), true);
    assert.equal(await allowed("edit", "ordinary.txt"), true);
    for (const tool of ["read", "ls", "write", "edit"])
      for (const target of ["../auth.json", "escape/auth.json", "/sandbox-home/.pi/agent/auth.json"])
        assert.equal(await allowed(tool, target), false, `${tool}: ${target}`);
    for (const target of [".git/config", "sub/.git/hooks/pre-commit", ".git", "."])
      assert.equal(await allowed("write", target), false);
    assert.equal(await allowed("bash", "."), false);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
