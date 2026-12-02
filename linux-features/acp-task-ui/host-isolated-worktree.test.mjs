import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { access, chmod, lstat, mkdtemp, mkdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { isolatedGit, createIsolatedWorktree, removeRecordedIsolatedWorktree, verifyRecordedIsolatedWorktree, migrateIsolatedWorktreeChanges } from "./host-isolated-worktree.mjs";

const execFile = promisify(execFileCallback);
async function git(cwd, args) { return (await execFile("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout.trim(); }
async function fixture(contents = "base\n") {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-isolated-worktree-"));
  const source = path.join(root, "source");
  await mkdir(source); await git(source, ["init", "-q"]);
  await git(source, ["config", "user.name", "fixture"]); await git(source, ["config", "user.email", "fixture@example.invalid"]);
  await writeFile(path.join(source, "tracked.txt"), contents); await git(source, ["add", "."]); await git(source, ["commit", "-qm", "base"]);
  return { root, source, base: await git(source, ["rev-parse", "HEAD"]) };
}

test("host Git status does not refresh the index as a side effect", async () => {
  const f = await fixture();
  try {
    const tracked = path.join(f.source, "tracked.txt"), index = path.join(f.source, ".git", "index");
    const stale = new Date(Date.now() - 120_000);
    await utimes(tracked, stale, stale);
    const before = await readFile(index);
    assert.equal((await isolatedGit(f.source, ["status", "--porcelain=v1"])).stdout, "");
    const after = await readFile(index);

    // Prove this fixture actually exercises Git's optional index refresh.
    const older = new Date(Date.now() - 240_000);
    await utimes(tracked, older, older);
    const controlBefore = await readFile(index);
    await execFile("git", ["-C", f.source, "status", "--porcelain=v1"], {
      encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "1" },
    });
    const controlAfter = await readFile(index);
    assert.notDeepEqual(controlAfter, controlBefore, "control must refresh the stale index");
    assert.deepEqual(after, before, "read-only host observation must not rewrite the index");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("lifecycle never invokes a repository fsmonitor command", async () => {
  const f = await fixture();
  try {
    const sentinel = path.join(f.root, "executed");
    const monitor = path.join(f.root, "monitor");
    await writeFile(monitor, `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o700 });
    await git(f.source, ["config", "core.fsmonitor", monitor]);
    await createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "monitor",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/monitor" });
    await assert.rejects(access(sentinel), /ENOENT/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("host commits ignore hooks and injected Git environment; filters fail closed", async () => {
  const f = await fixture();
  const previous = process.env.GIT_CONFIG_COUNT;
  const key = process.env.GIT_CONFIG_KEY_0, value = process.env.GIT_CONFIG_VALUE_0;
  try {
    const sentinel = path.join(f.root, "executed");
    await writeFile(path.join(f.source, ".git", "hooks", "pre-commit"),
      `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o700 });
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.worktree";
    process.env.GIT_CONFIG_VALUE_0 = f.root;
    await writeFile(path.join(f.source, "tracked.txt"), "edited\n");
    await isolatedGit(f.source, ["add", "tracked.txt"]);
    await assert.rejects(isolatedGit(f.source, ["commit", "-qm", "missing identity"]), /explicit user.name/);
    await isolatedGit(f.source, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "safe host commit"]);
    await assert.rejects(access(sentinel), /ENOENT/);
    assert.equal((await isolatedGit(f.source, ["status", "--porcelain"])).stdout, "");
    // Configure through an explicit sanitized environment while injection is set.
    await isolatedGit(f.source, ["config", "filter.unsafe.clean", "touch " + sentinel]);
    await assert.rejects(isolatedGit(f.source, ["add", "."]), /executable filters/);
    await assert.rejects(access(sentinel), /ENOENT/);
  } finally {
    for (const [k, v] of [["GIT_CONFIG_COUNT", previous], ["GIT_CONFIG_KEY_0", key], ["GIT_CONFIG_VALUE_0", value]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await rm(f.root, { recursive: true, force: true });
  }
});

test("per-worktree configuration cannot bypass the executable config guard", async () => {
  const f = await fixture();
  try {
    await git(f.source, ["config", "extensions.worktreeConfig", "true"]);
    await writeFile(path.join(f.source, ".git", "config.worktree"), '[filter "attack"]\nclean = false\n');
    await assert.rejects(isolatedGit(f.source, ["status", "--porcelain"]), /executable filters/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("benign worktree configuration supports an independent clone from a linked checkout", async () => {
  const f = await fixture();
  const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  await mkdir(path.join(repository, "tmp/worktrees"), { recursive: true });
  const scratch = await mkdtemp(path.join(repository, "tmp/worktrees/git-clone-test-"));
  const linked = path.join(scratch, "linked");
  try {
    await git(f.source, ["config", "extensions.worktreeConfig", "true"]);
    await git(f.source, ["worktree", "add", "-qb", "linked-fixture", linked, "HEAD"]);
    // No config.worktree exists initially; Git's absent configuration is valid.
    assert.equal((await isolatedGit(linked, ["status", "--porcelain"])).stdout, "");
    await git(linked, ["config", "--worktree", "core.autocrlf", "false"]);
    const copy = await createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "linked",
      sourcePath: linked, baseHead: f.base, branch: "acp/child/linked" });
    assert.equal(await git(copy.worktreePath, ["rev-parse", "HEAD"]), f.base);
    assert.notEqual(copy.objectDirectory, await git(linked, ["rev-parse", "--git-path", "objects"]));
    await writeFile(path.join(copy.worktreePath, "tracked.txt"), "child edit\n");
    assert.equal(await readFile(path.join(linked, "tracked.txt"), "utf8"), "base\n");
  } finally {
    await git(f.source, ["worktree", "remove", "--force", linked]).catch(() => {});
    await rm(scratch, { recursive: true, force: true });
    await rm(f.root, { recursive: true, force: true });
  }
});

test("worktree config includes, diff commands, redirects and symlinks fail closed", async () => {
  const f = await fixture();
  try {
    await git(f.source, ["config", "extensions.worktreeConfig", "true"]);
    const config = path.join(f.source, ".git", "config.worktree");
    for (const text of ['[include]\npath = missing\n', '[diff "attack"]\ntextconv = false\n',
      '[core]\nworktree = ..\n', '[core]\nsshCommand = false\n']) {
      await writeFile(config, text);
      await assert.rejects(isolatedGit(f.source, ["status", "--porcelain"]), /executable filters|unsafe.*configuration/i);
    }
    await rm(config);
    await symlink(path.join(f.source, ".git", "config"), config);
    await assert.rejects(isolatedGit(f.source, ["status", "--porcelain"]), /unsafe.*configuration/i);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("isolated lifecycle creates an independent clone at exact source HEAD and child branch", async () => {
  const f = await fixture();
  try {
    const copy = await createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "child-1",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/child-1" });
    assert.equal(copy.worktreePath, path.join(f.root, "state", "worktrees", "child-1"));
    assert.equal(await git(copy.worktreePath, ["rev-parse", "HEAD"]), f.base);
    assert.equal(await git(copy.worktreePath, ["branch", "--show-current"]), "acp/child/child-1");
    await assert.rejects(readFile(path.join(copy.objectDirectory, "info", "alternates")), /ENOENT/);
    await writeFile(path.join(copy.worktreePath, "child.txt"), "child\n"); await git(copy.worktreePath, ["add", "."]);
    await git(copy.worktreePath, ["commit", "-qm", "child write"]);
    assert.equal(await readFile(path.join(f.source, "tracked.txt"), "utf8"), "base\n");
    assert.equal(await git(f.source, ["rev-parse", "HEAD"]), f.base);
    assert.equal(await git(f.source, ["status", "--porcelain"]), "");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("commit-pinned clones preserve staged, unstaged, untracked and later source edits", async () => {
  const f = await fixture();
  try {
    const tracked = path.join(f.source, "tracked.txt");
    await writeFile(tracked, "staged\n");
    await git(f.source, ["add", "tracked.txt"]);
    await writeFile(tracked, "unstaged\n");
    await writeFile(path.join(f.source, "untracked.txt"), "untracked\n");
    const status = await git(f.source, ["status", "--porcelain"]);
    const index = await readFile(path.join(f.source, ".git", "index"));
    const copy = await createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "dirty",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/dirty" });
    assert.equal(await readFile(path.join(copy.worktreePath, "tracked.txt"), "utf8"), "base\n");
    await assert.rejects(access(path.join(copy.worktreePath, "untracked.txt")), /ENOENT/);
    assert.deepEqual(await readFile(path.join(f.source, ".git", "index")), index);
    assert.equal(await git(f.source, ["status", "--porcelain"]), status);
    assert.equal(await readFile(tracked, "utf8"), "unstaged\n");
    assert.equal(await readFile(path.join(f.source, "untracked.txt"), "utf8"), "untracked\n");
    await writeFile(tracked, "concurrent edit\n");
    await writeFile(path.join(copy.worktreePath, "tracked.txt"), "child edit\n");
    await git(copy.worktreePath, ["add", "."]);
    await git(copy.worktreePath, ["commit", "-qm", "isolated child edit"]);
    assert.equal(await readFile(tracked, "utf8"), "concurrent edit\n");
    assert.equal(await git(f.source, ["show", ":tracked.txt"]), "staged");
    assert.equal(await git(f.source, ["rev-parse", "HEAD"]), f.base);
    assert.deepEqual(await readFile(path.join(f.source, ".git", "index")), index);
    await verifyRecordedIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "dirty",
      ...copy, worktreePath: copy.worktreePath });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("lifecycle rejects changed source HEAD and colliding destinations", async () => {
  const f = await fixture();
  try {
    await assert.rejects(createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "dirty",
      sourcePath: f.source, baseHead: "0".repeat(40), branch: "acp/child/dirty" }), /HEAD no longer matches/);
    await mkdir(path.join(f.root, "state", "worktrees", "collision"), { recursive: true });
    await assert.rejects(createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "collision",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/collision" }), /already exists/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("reconstruction pins the saved base after the authorized source advances", async () => {
  const f = await fixture();
  try {
    const rootDir = path.join(f.source, 'tmp');
    const parent = path.join(rootDir, 'worktrees');
    await mkdir(parent, { recursive: true });
    const info = await lstat(parent, { bigint: true });
    await git(f.source, ['commit', '--allow-empty', '-m', 'advance source']);
    const sourceHead = await git(f.source, ['rev-parse', 'HEAD']);
    await writeFile(path.join(f.source, 'untracked.txt'), 'owner edit');
    const options = {
      rootDir, childId: 'ct_reconstruction', branch: 'acp/child/ct_reconstruction',
      sourcePath: f.source, baseHead: f.base, expectedWorktreesIdentity: `${info.dev}:${info.ino}`,
      reconstructionSourceHead: sourceHead,
    };
    await assert.rejects(createIsolatedWorktree({ ...options, reconstructionSourceHead: f.base }), { code: 'SOURCE_IDENTITY' });
    await assert.rejects(createIsolatedWorktree({ ...options, expectedWorktreesIdentity: null }), { code: 'INVALID_INPUT' });
    const tree = await git(f.source, ['rev-parse', 'HEAD^{tree}']);
    const unrelatedBase = await git(f.source, ['commit-tree', tree, '-m', 'unrelated root']);
    await assert.rejects(createIsolatedWorktree({ ...options, baseHead: unrelatedBase }), { code: 'SOURCE_IDENTITY' });
    const copy = await createIsolatedWorktree(options);
    assert.equal(await git(copy.worktreePath, ['rev-parse', 'HEAD']), f.base);
    await assert.rejects(access(path.join(copy.worktreePath, 'untracked.txt')), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(f.source, 'untracked.txt'), 'utf8'), 'owner edit');
    assert.equal(await git(f.source, ['rev-parse', 'HEAD']), sourceHead);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a failed checkout removes its invocation-owned partial clone", async () => {
  const f = await fixture();
  const rootDir = path.join(f.root, "state");
  try {
    await assert.rejects(createIsolatedWorktree({ rootDir, childId: "partial",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/bad..branch" }), /Git refused/);
    await assert.rejects(access(path.join(rootDir, "worktrees", "partial")), /ENOENT/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("record-bound cleanup refuses mismatched paths and removes only its recorded clone", async () => {
  const f = await fixture();
  try {
    const rootDir = path.join(f.root, "state");
    const copy = await createIsolatedWorktree({ rootDir, childId: "child-2", sourcePath: f.source,
      baseHead: f.base, branch: "acp/child/child-2" });
    const record = { childId: "child-2", targetMode: "isolated-worktree", worktree: { cleanupEligible: true,
      sourcePath: f.source, sourceBranch: copy.sourceBranch, baseHead: f.base,
      branch: copy.branch, path: copy.worktreePath } };
    await writeFile(path.join(copy.worktreePath, "committed.txt"), "child commit\n");
    await git(copy.worktreePath, ["add", "committed.txt"]);
    await git(copy.worktreePath, ["commit", "-qm", "child commit"]);
    await verifyRecordedIsolatedWorktree({ rootDir, childId: record.childId, ...record.worktree, worktreePath: record.worktree.path });
    await assert.rejects(removeRecordedIsolatedWorktree({ ...record, worktree: { ...record.worktree, path: f.source } }, { rootDir }), /not its child-root path/);
    await assert.rejects(removeRecordedIsolatedWorktree({ ...record, childId: "../source" }, { rootDir }), /childId is malformed/);
    const other = await fixture("unrelated\n");
    try {
      await assert.rejects(verifyRecordedIsolatedWorktree({ rootDir, childId: record.childId,
        ...record.worktree, sourcePath: other.source, worktreePath: record.worktree.path }),
      /does not contain the recorded base commit/);
    } finally { await rm(other.root, { recursive: true, force: true }); }
    assert.deepEqual(await removeRecordedIsolatedWorktree(record, { rootDir }), { removed: copy.worktreePath });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("verification and cleanup refuse a symlinked worktrees parent", async () => {
  const f = await fixture();
  try {
    const rootDir = path.join(f.root, "state");
    const copy = await createIsolatedWorktree({ rootDir, childId: "child-parent",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/child-parent" });
    const outside = path.join(f.root, "outside-worktrees");
    await rename(path.join(rootDir, "worktrees"), outside);
    await symlink(outside, path.join(rootDir, "worktrees"), "dir");
    const record = { childId: "child-parent", targetMode: "isolated-worktree", worktree: {
      cleanupEligible: true, sourcePath: f.source, sourceBranch: copy.sourceBranch,
      baseHead: f.base, branch: copy.branch, path: copy.worktreePath } };
    await assert.rejects(verifyRecordedIsolatedWorktree({ rootDir, childId: record.childId,
      ...record.worktree, worktreePath: record.worktree.path }), /worktrees root must be a real directory/);
    await assert.rejects(removeRecordedIsolatedWorktree(record, { rootDir }),
      /worktrees root must be a real directory/);
    await access(path.join(outside, "child-parent", ".git"));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

// Focused checks for the batched readback and the verification chains.
// Each case pins one fail-closed branch that a batching or ordering change
// could disturb.
async function recordedClone(f, childId) {
  const sourceBranch = await git(f.source, ["symbolic-ref", "--short", "HEAD"]);
  const rootDir = path.join(f.root, "state");
  const copy = await createIsolatedWorktree({ rootDir, childId, sourcePath: f.source, baseHead: f.base, branch: `acp/child/${childId}` });
  const verifyArgs = { rootDir, childId, sourcePath: f.source, sourceBranch, baseHead: f.base,
    branch: copy.branch, worktreePath: copy.worktreePath };
  return { copy, verifyArgs };
}

test("recorded verification reports the source identity failure before a clone failure", async () => {
  const f = await fixture();
  try {
    const { copy, verifyArgs } = await recordedClone(f, "both-bad");
    // Source: the recorded base is no longer on the recorded source branch.
    await git(f.source, ["checkout", "-q", "--orphan", "unrelated"]);
    await git(f.source, ["commit", "-q", "--allow-empty", "-m", "unrelated root"]);
    // Clone: its checked-out branch no longer matches the recorded child branch.
    await git(copy.worktreePath, ["checkout", "-q", "-B", "elsewhere"]);
    await assert.rejects(verifyRecordedIsolatedWorktree({ ...verifyArgs, sourceBranch: "unrelated" }),
      /recorded base is not an ancestor of the recorded source branch/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("recorded verification reports a clone branch mismatch while the source is valid", async () => {
  const f = await fixture();
  try {
    const { copy, verifyArgs } = await recordedClone(f, "branch-drift");
    await git(copy.worktreePath, ["checkout", "-q", "-B", "elsewhere"]);
    await assert.rejects(verifyRecordedIsolatedWorktree(verifyArgs), /clone branch differs from its recorded child branch/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("recorded verification refuses redirected, alternate or shared clone storage", async () => {
  const cases = [
    ["objects", async (gitDir, outside) => {
      await rename(path.join(gitDir, "objects"), outside); await symlink(outside, path.join(gitDir, "objects"));
    }, /objects are redirected/],
    ["refs", async (gitDir, outside) => {
      await rename(path.join(gitDir, "refs"), outside); await symlink(outside, path.join(gitDir, "refs"));
    }, /redirects ref writes outside its own/],
    ["alternates", async (gitDir) => {
      await mkdir(path.join(gitDir, "objects", "info"), { recursive: true });
      await writeFile(path.join(gitDir, "objects", "info", "alternates"), "/nonexistent-alternate\n");
    }, /has object alternates/],
    ["shared", async (gitDir, outside, copy) => {
      await git(copy.worktreePath, ["config", "core.sharedRepository", "true"]);
    }, /enables shared Git repository mode/],
  ];
  for (const [name, mutate, message] of cases) {
    const f = await fixture();
    try {
      const { copy, verifyArgs } = await recordedClone(f, `storage-${name}`);
      await mutate(path.join(copy.worktreePath, ".git"), path.join(f.root, `outside-${name}`), copy);
      await assert.rejects(verifyRecordedIsolatedWorktree(verifyArgs), message, name);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test("recorded verification accepts a clone that advanced past its recorded base", async () => {
  const f = await fixture();
  try {
    const { copy, verifyArgs } = await recordedClone(f, "advanced");
    await git(copy.worktreePath, ["-c", "user.name=Clone", "-c", "user.email=clone@example.invalid",
      "commit", "-q", "--allow-empty", "-m", "child work"]);
    const verified = await verifyRecordedIsolatedWorktree(verifyArgs);
    assert.notEqual(verified.head, f.base);
    assert.equal(verified.branch, copy.branch);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("migration preserves old checkout and copies branch commits, edits, deletions, modes and non-ignored untracked files", async () => {
  const f = await fixture();
  try {
    await git(f.source, ["branch", "-M", "main"]);
    await mkdir(path.join(f.source, "sub"));
    await writeFile(path.join(f.source, "sub/keep.txt"), "keep\n");
    await writeFile(path.join(f.source, ".gitignore"), "ignored.log\n");
    await git(f.source, ["add", "."]);
    await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial layout"]);
    const baseHead = await git(f.source, ["rev-parse", "HEAD"]);
    const rootDir = path.join(f.root, "state");

    const oldCopy = await createIsolatedWorktree({
      rootDir, childId: "old-child", sourcePath: f.source, baseHead, branch: "acp/child/old-child",
    });
    await git(oldCopy.worktreePath, ["switch", "-q", "-c", "agent-drift"]);
    await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "committed v1\n");
    await git(oldCopy.worktreePath, ["rm", "-q", "sub/keep.txt"]);
    await git(oldCopy.worktreePath, ["add", "tracked.txt"]);
    await git(oldCopy.worktreePath, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "agent drift commit"]);
    // Further unstaged modification + executable untracked script + ignored artifact.
    await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "working v2\n");
    await mkdir(path.join(oldCopy.worktreePath, "bin"));
    await writeFile(path.join(oldCopy.worktreePath, "bin/run.sh"), "#!/bin/sh\necho ok\n");
    await chmod(path.join(oldCopy.worktreePath, "bin/run.sh"), 0o755);
    await writeFile(path.join(oldCopy.worktreePath, "ignored.log"), "do-not-migrate\n");
    const oldHeadBefore = await git(oldCopy.worktreePath, ["rev-parse", "HEAD"]);
    const oldInoBefore = (await stat(oldCopy.worktreePath)).ino;

    // Advance source checkout cleanly on the same branch.
    await writeFile(path.join(f.source, "upstream.txt"), "from upstream\n");
    await git(f.source, ["add", "upstream.txt"]);
    await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "upstream advance"]);
    const freshHead = await git(f.source, ["rev-parse", "HEAD"]);
    const freshCopy = await createIsolatedWorktree({
      rootDir, childId: "fresh-child", sourcePath: f.source, baseHead: freshHead, branch: "acp/child/fresh-child",
    });

    const receipt = await migrateIsolatedWorktreeChanges({
      rootDir,
      oldWorktree: {
        path: oldCopy.worktreePath, sourcePath: oldCopy.sourcePath, sourceBranch: oldCopy.sourceBranch,
        baseHead: oldCopy.baseHead, rootIdentity: oldCopy.rootIdentity,
        gitIdentity: oldCopy.gitIdentity, objectsIdentity: oldCopy.objectsIdentity,
      },
      freshWorktree: {
        path: freshCopy.worktreePath, sourcePath: freshCopy.sourcePath, sourceBranch: freshCopy.sourceBranch,
        baseHead: freshCopy.baseHead, branch: freshCopy.branch, rootIdentity: freshCopy.rootIdentity,
        gitIdentity: freshCopy.gitIdentity, objectsIdentity: freshCopy.objectsIdentity,
      },
      scopePrefixes: ["tracked.txt", "sub", "bin"],
    });

    assert.equal(receipt.migrated, true);
    assert.deepEqual([...receipt.migratedFiles], ["bin/run.sh", "tracked.txt"]);
    assert.deepEqual([...receipt.deletedFiles], ["sub/keep.txt"]);
    assert.equal(receipt.migratedCount, 3);
    assert.match(receipt.migrationDigest, /^[a-f0-9]{64}$/);

    // Fresh checkout received all in-scope edits, modes and deletions, keeping upstream.txt and omitting ignored.log.
    assert.equal(await readFile(path.join(freshCopy.worktreePath, "tracked.txt"), "utf8"), "working v2\n");
    assert.equal(await readFile(path.join(freshCopy.worktreePath, "bin/run.sh"), "utf8"), "#!/bin/sh\necho ok\n");
    assert.ok(((await lstat(path.join(freshCopy.worktreePath, "bin/run.sh"))).mode & 0o111) !== 0);
    assert.equal(await readFile(path.join(freshCopy.worktreePath, "upstream.txt"), "utf8"), "from upstream\n");
    await assert.rejects(lstat(path.join(freshCopy.worktreePath, "sub/keep.txt")), { code: "ENOENT" });
    await assert.rejects(lstat(path.join(freshCopy.worktreePath, "ignored.log")), { code: "ENOENT" });

    // Old checkout remains untouched.
    assert.equal((await stat(oldCopy.worktreePath)).ino, oldInoBefore);
    assert.equal(await git(oldCopy.worktreePath, ["rev-parse", "HEAD"]), oldHeadBefore);
    assert.equal(await git(oldCopy.worktreePath, ["branch", "--show-current"]), "agent-drift");
    assert.equal(await readFile(path.join(oldCopy.worktreePath, "tracked.txt"), "utf8"), "working v2\n");
    assert.equal(await readFile(path.join(oldCopy.worktreePath, "ignored.log"), "utf8"), "do-not-migrate\n");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("migration handles already-landed edits and fails closed on conflicts, scope, symlinks, staged divergence and bad ancestry", async () => {
  // 1. Already landed upstream change produces empty op list without conflict.
  {
    const f = await fixture();
    try {
      await git(f.source, ["branch", "-M", "main"]);
      const baseHead = f.base;
      const rootDir = path.join(f.root, "state");
      const oldCopy = await createIsolatedWorktree({
        rootDir, childId: "old-landed", sourcePath: f.source, baseHead, branch: "acp/child/old-landed",
      });
      await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "same-edit\n");
      await writeFile(path.join(f.source, "tracked.txt"), "same-edit\n");
      await git(f.source, ["add", "tracked.txt"]);
      await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "upstream same edit"]);
      const freshHead = await git(f.source, ["rev-parse", "HEAD"]);
      const freshCopy = await createIsolatedWorktree({
        rootDir, childId: "fresh-landed", sourcePath: f.source, baseHead: freshHead, branch: "acp/child/fresh-landed",
      });
      const receipt = await migrateIsolatedWorktreeChanges({
        rootDir,
        oldWorktree: {
          path: oldCopy.worktreePath, sourcePath: oldCopy.sourcePath, sourceBranch: oldCopy.sourceBranch,
          baseHead: oldCopy.baseHead, rootIdentity: oldCopy.rootIdentity,
          gitIdentity: oldCopy.gitIdentity, objectsIdentity: oldCopy.objectsIdentity,
        },
        freshWorktree: {
          path: freshCopy.worktreePath, sourcePath: freshCopy.sourcePath, sourceBranch: freshCopy.sourceBranch,
          baseHead: freshCopy.baseHead, branch: freshCopy.branch, rootIdentity: freshCopy.rootIdentity,
          gitIdentity: freshCopy.gitIdentity, objectsIdentity: freshCopy.objectsIdentity,
        },
      });
      assert.deepEqual([...receipt.alreadyLandedFiles], ["tracked.txt"]);
      assert.equal(receipt.migratedCount, 0);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }

  // 2. Conflict vs Out-of-scope vs Symlink vs Staged divergence vs Non-ancestor base.
  for (const kind of ["conflict", "scope", "symlink", "staged", "ancestry"]) {
    const f = await fixture();
    try {
      await git(f.source, ["branch", "-M", "main"]);
      const baseHead = f.base;
      const rootDir = path.join(f.root, "state");
      const oldCopy = await createIsolatedWorktree({
        rootDir, childId: `old-${kind}`, sourcePath: f.source, baseHead, branch: `acp/child/old-${kind}`,
      });
      let freshHead = baseHead;
      if (kind === "conflict") {
        await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "child version\n");
        await writeFile(path.join(f.source, "tracked.txt"), "upstream different\n");
        await git(f.source, ["add", "tracked.txt"]);
        await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "upstream conflict"]);
        freshHead = await git(f.source, ["rev-parse", "HEAD"]);
      } else if (kind === "scope") {
        await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "outside src\n");
      } else if (kind === "symlink") {
        await symlink("/etc/passwd", path.join(oldCopy.worktreePath, "evil-link"));
      } else if (kind === "staged") {
        await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "staged\n");
        await git(oldCopy.worktreePath, ["add", "tracked.txt"]);
        await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "unstaged\n");
      } else if (kind === "ancestry") {
        await git(f.source, ["checkout", "-q", "--orphan", "rewritten"]);
        await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "unrelated"]);
        await git(f.source, ["branch", "-M", "rewritten", "main"]);
        freshHead = await git(f.source, ["rev-parse", "HEAD"]);
      }
      const freshCopy = await createIsolatedWorktree({
        rootDir, childId: `fresh-${kind}`, sourcePath: f.source, baseHead: freshHead, branch: `acp/child/fresh-${kind}`,
      });
      const expectedErr = {
        conflict: { code: "MIGRATION_CONFLICT" },
        scope: { code: "MIGRATION_OUT_OF_SCOPE" },
        symlink: { code: "MIGRATION_UNSUPPORTED_ENTRY" },
        staged: { code: "MIGRATION_STAGED_DIVERGENCE" },
        ancestry: { code: "BASE_NOT_ANCESTOR" },
      }[kind];
      await assert.rejects(migrateIsolatedWorktreeChanges({
        rootDir,
        oldWorktree: {
          path: oldCopy.worktreePath, sourcePath: oldCopy.sourcePath, sourceBranch: oldCopy.sourceBranch,
          baseHead: oldCopy.baseHead, rootIdentity: oldCopy.rootIdentity,
          gitIdentity: oldCopy.gitIdentity, objectsIdentity: oldCopy.objectsIdentity,
        },
        freshWorktree: {
          path: freshCopy.worktreePath, sourcePath: freshCopy.sourcePath, sourceBranch: freshCopy.sourceBranch,
          baseHead: freshCopy.baseHead, branch: freshCopy.branch, rootIdentity: freshCopy.rootIdentity,
          gitIdentity: freshCopy.gitIdentity, objectsIdentity: freshCopy.objectsIdentity,
        },
        ...(kind === "scope" ? { scopePrefixes: ["src"] } : {}),
      }), expectedErr);
      if (kind === "conflict") {
        assert.equal(await readFile(path.join(freshCopy.worktreePath, "tracked.txt"), "utf8"), "upstream different\n");
        assert.equal(await readFile(path.join(oldCopy.worktreePath, "tracked.txt"), "utf8"), "child version\n");
      }
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test("migration preserves staged and committed renames and detects a destination conflict", async () => {
  for (const kind of ["staged", "committed", "conflict"]) {
    const f = await fixture();
    try {
      const rootDir = path.join(f.root, "copies");
      const oldCopy = await createIsolatedWorktree({
        rootDir, childId: "rename-old", sourcePath: f.source, baseHead: f.base, branch: "acp/child/rename-old",
      });
      await git(oldCopy.worktreePath, ["config", "diff.renames", "true"]);
      await git(oldCopy.worktreePath, ["mv", "tracked.txt", "renamed.txt"]);
      if (kind === "committed") {
        await git(oldCopy.worktreePath, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "rename"]);
      }
      let freshHead = f.base;
      if (kind === "conflict") {
        await writeFile(path.join(f.source, "renamed.txt"), "different upstream content");
        await git(f.source, ["add", "renamed.txt"]);
        await git(f.source, ["commit", "-m", "destination exists"]);
        freshHead = await git(f.source, ["rev-parse", "HEAD"]);
      }
      const freshCopy = await createIsolatedWorktree({
        rootDir, childId: "rename-fresh", sourcePath: f.source, baseHead: freshHead, branch: "acp/child/rename-fresh",
      });
      const migrate = () => migrateIsolatedWorktreeChanges({
        rootDir,
        oldWorktree: { ...oldCopy, path: oldCopy.worktreePath },
        freshWorktree: { ...freshCopy, path: freshCopy.worktreePath },
      });
      if (kind === "conflict") {
        await assert.rejects(migrate, { code: "MIGRATION_CONFLICT" });
        assert.equal(await readFile(path.join(freshCopy.worktreePath, "renamed.txt"), "utf8"), "different upstream content");
        await lstat(path.join(freshCopy.worktreePath, "tracked.txt"));
      } else {
        const receipt = await migrate();
        assert.deepEqual(receipt.deletedFiles, ["tracked.txt"]);
        await assert.rejects(lstat(path.join(freshCopy.worktreePath, "tracked.txt")), { code: "ENOENT" });
        assert.deepEqual(await readFile(path.join(freshCopy.worktreePath, "renamed.txt")),
          await readFile(path.join(oldCopy.worktreePath, "renamed.txt")));
      }
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }
});
