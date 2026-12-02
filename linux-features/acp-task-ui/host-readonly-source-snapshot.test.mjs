import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createReadonlySourceSnapshot } from "./host-readonly-source-snapshot.mjs";

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-source-test-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  git("init", "-q");
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "src", "module.ts"), "export const value = 1;\n");
  await writeFile(path.join(root, "src", "private-token.ts"), "do not share\n");
  await symlink("module.ts", path.join(root, "src", "linked.ts"));
  git("add", ".");
  git("-c", "user.name=ACP Test", "-c", "user.email=acp@example.invalid", "commit", "-qm", "fixture");
  return { root, head: git("rev-parse", "HEAD"), git };
}

test("snapshot binds explicit committed source and removes only its owned root", async () => {
  const { root, head } = await fixture();
  let snapshot;
  try {
    await writeFile(path.join(root, "src", "module.ts"), "uncommitted private change\n");
    await writeFile(path.join(root, "src", "untracked.ts"), "untracked\n");
    snapshot = await createReadonlySourceSnapshot({ checkoutPath: root,
      expectedHead: head, parentTaskId: "task-1", relativePaths: ["src/module.ts"] });
    assert.deepEqual(snapshot.files.map((file) => file.path), ["src/module.ts"]);
    assert.equal(await readFile(path.join(snapshot.root, "src", "module.ts"), "utf8"),
      "export const value = 1;\n");
    assert.match(snapshot.sourceRevision, /^[0-9a-f]{64}$/);
    await assert.rejects(readFile(path.join(snapshot.root, "src", "untracked.ts")));
    await snapshot.close();
    await snapshot.close();
    await assert.rejects(readFile(path.join(snapshot.root, "src", "module.ts")));
    assert.equal(await readFile(path.join(root, "src", "module.ts"), "utf8"),
      "uncommitted private change\n");
  } finally {
    if (snapshot) await snapshot.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("snapshot rejects symlink blobs, private names, traversal, duplicates, and HEAD drift", async () => {
  const { root, head } = await fixture();
  const request = (relativePaths, expectedHead = head) => createReadonlySourceSnapshot({
    checkoutPath: root, expectedHead, parentTaskId: "task-2", relativePaths,
  });
  try {
    await assert.rejects(request(["src/linked.ts"]), /regular file/);
    await assert.rejects(request(["src/private-token.ts"]), /private/);
    for (const name of ["credentials.json", "tokens.json", "api_keys.json",
      "service-account.json", "id_rsa.txt", "id_ed25519.txt"]) {
      await assert.rejects(request([`src/${name}`]), /private/);
    }
    await assert.rejects(request(["src/../src/module.ts"]), /unsafe/);
    await assert.rejects(request(["src/module.ts", "src/module.ts"]), /duplicate/);
    await assert.rejects(request(["src/module.ts"], "0".repeat(40)), /HEAD changed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("snapshot rejects oversized committed blobs before allocating a snapshot", async () => {
  const { root, git } = await fixture();
  try {
    await writeFile(path.join(root, "src", "large.ts"), "x".repeat(128 * 1024 + 1));
    git("add", "src/large.ts");
    git("-c", "user.name=ACP Test", "-c", "user.email=acp@example.invalid",
      "commit", "-qm", "large fixture");
    await assert.rejects(createReadonlySourceSnapshot({ checkoutPath: root,
      expectedHead: git("rev-parse", "HEAD"), parentTaskId: "task-3",
      relativePaths: ["src/large.ts"] }), /byte limit/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
