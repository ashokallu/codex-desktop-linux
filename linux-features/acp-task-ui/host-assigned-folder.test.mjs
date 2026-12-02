// Provider-free checks for the assigned-folder authority. Fixtures are real Git
// repositories under TMPDIR. Linked worktrees are laid out by hand because
// `git worktree add` is not authorized here. The tests use a fake home directory.
import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  assertAssignedFolderRoute,
  assignedFolderMountArgs,
  validateAssignedFolder,
  verifyAssignedFolderForLaunch,
  writableWorkspaceProof,
} from "./host-assigned-folder.mjs";
import { assignedReadOnlyMountProvider, attestProjectMount, projectReadOnlyMount,
  withAssignedReadOnlyWorkspace } from "./host-project-context.mjs";
import { buildOpenCodeSandboxArgs } from "../../scripts/acp/opencode-adapter.mjs";

const execFile = promisify(execFileCallback);
const GIT_ENV = {
  PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const git = async (cwd, args) =>
  (await execFile("git", ["-C", cwd, ...args], { env: GIT_ENV, encoding: "utf8" })).stdout.trim();

async function fixture(t) {
  const base = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "assigned-folder-test-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  await mkdir(home);
  return { base, home, options: { home, env: {}, uid: process.getuid() } };
}

async function makeRepo(root, name) {
  const repo = path.join(root, name);
  await mkdir(repo, { recursive: true });
  await git(repo, ["init", "-q", "-b", "main"]);
  await writeFile(path.join(repo, "a.txt"), "committed\n");
  await writeFile(path.join(repo, "b.txt"), "committed too\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-q", "-m", "fixture"]);
  return repo;
}

// Every file and directory with its metadata and content digest. Used to prove
// that validation and launch verification write nothing.
async function treeSnapshot(root) {
  const entries = [];
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const info = await lstat(full);
      const rel = path.relative(root, full);
      const stamp = `${info.mode}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      if (info.isDirectory()) {
        entries.push(`${rel}/ ${stamp}`);
        await walk(full);
      } else if (info.isSymbolicLink()) {
        entries.push(`${rel} link ${stamp}`);
      } else {
        const digest = createHash("sha256").update(await readFile(full)).digest("hex");
        entries.push(`${rel} ${stamp} ${digest}`);
      }
    }
  };
  await walk(root);
  return entries.sort();
}

const hasBind = (args, source, destination) => args.some((value, index) =>
  value === "--ro-bind" && args[index + 1] === source && args[index + 2] === destination);

// A minimal empty root, built the way the confined launches build theirs: read-only
// system trees, a tmpfs /tmp, and no host home. Assigned-folder mounts go on top.
const SANDBOX_ROOT = ["--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
  "--symlink", "usr/lib64", "/lib64", "--ro-bind", "/etc", "/etc", "--dev", "/dev", "--proc", "/proc",
  "--tmpfs", "/tmp"];
const sandboxAvailable = spawnSync("bwrap", [...SANDBOX_ROOT, "--", "/bin/true"], { timeout: 20_000 }).status === 0;

test("an ordinary directory binds read-only with a single read-only mount", async t => {
  const f = await fixture(t);
  const folder = path.join(f.base, "plain");
  await mkdir(folder);
  await writeFile(path.join(folder, "notes.txt"), "keep\n");
  const binding = await validateAssignedFolder({ path: folder, access: "read-only" }, f.options);
  assert.equal(binding.kind, "directory");
  assert.equal(binding.git, null);
  assert.deepEqual(assignedFolderMountArgs(binding), ["--ro-bind", folder, "/workspace"]);
});

test("a dirty repository binds its state and leaves every file, index and timestamp unchanged", async t => {
  const f = await fixture(t);
  const repo = await makeRepo(f.base, "dirty");
  await writeFile(path.join(repo, "a.txt"), "modified\n");
  await writeFile(path.join(repo, "staged.txt"), "new\n");
  await git(repo, ["add", "staged.txt"]);
  await writeFile(path.join(repo, "untracked.txt"), "scratch\n");
  const before = await treeSnapshot(f.base);
  const binding = await validateAssignedFolder({ path: repo, access: "read-only" }, f.options);
  assert.deepEqual(await treeSnapshot(f.base), before, "validation must not write, clone or create anything");
  assert.equal(binding.kind, "git-repository");
  assert.equal(binding.git.head, await git(repo, ["rev-parse", "HEAD"]));
  assert.equal(binding.git.branch, "main");
  assert.deepEqual(assignedFolderMountArgs(binding), ["--ro-bind", repo, "/workspace"]);
});

test("a linked worktree binds its common Git directory as an extra read-only mount", async t => {
  const f = await fixture(t);
  const main = await makeRepo(f.base, "main");
  const linked = path.join(f.base, "linked");
  const admin = path.join(main, ".git", "worktrees", "linked");
  await mkdir(linked);
  await mkdir(admin, { recursive: true });
  // The admin entry matches what `git worktree add` writes, without creating a worktree.
  await writeFile(path.join(admin, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(path.join(admin, "commondir"), "../..\n");
  await writeFile(path.join(admin, "gitdir"), path.join(linked, ".git") + "\n");
  await writeFile(path.join(linked, ".git"), `gitdir: ${admin}\n`);
  await writeFile(path.join(linked, "dirty.txt"), "uncommitted\n");
  assert.equal(await git(linked, ["rev-parse", "--absolute-git-dir"]), admin, "fixture must match Git's layout");

  const binding = await validateAssignedFolder({ path: linked, access: "read-only" }, f.options);
  const common = path.join(main, ".git");
  assert.equal(binding.kind, "git-worktree");
  assert.equal(binding.git.gitDirectory, admin);
  assert.equal(binding.git.gitCommonDirectory, common);
  const args = assignedFolderMountArgs(binding);
  assert.deepEqual(args.slice(0, 3), ["--ro-bind", linked, "/workspace"]);
  assert.ok(hasBind(args, common, common), "the common Git directory is mounted read-only");
  assert.ok(!args.includes(admin), "the admin entry is covered by the common mount");
  assert.ok(!args.includes("--bind"), "no writable bind is produced");
  assert.deepEqual(withAssignedReadOnlyWorkspace(binding, assignedFolderMountArgs, () => projectReadOnlyMount(linked)),
    args, "the assigned-folder launch uses the bound Git projection");
  const provider = withAssignedReadOnlyWorkspace(binding, assignedFolderMountArgs,
    () => assignedReadOnlyMountProvider(linked));
  const opencode = buildOpenCodeSandboxArgs({ binary: "/bin/true", runRoot: f.base,
    projectRoot: linked, projectMountArgs: provider() });
  assert.ok(hasBind(opencode, common, common), "OpenCode uses the same assigned Git mount");
  assert.deepEqual(projectReadOnlyMount(linked), ["--ro-bind", linked, "/workspace"],
    "ordinary read-only projects do not gain the assigned folder's Git projection");
  await writeFile(path.join(admin, "gitdir"), path.join(f.base, "unrelated", ".git") + "\n");
  assert.throws(() => withAssignedReadOnlyWorkspace(binding, assignedFolderMountArgs, () => projectReadOnlyMount(linked)),
    { code: "ASSIGNED_FOLDER_GIT_IDENTITY_CHANGED" }, "a changed Git backlink refuses the launch");
  assert.throws(() => provider(), { code: "ASSIGNED_FOLDER_GIT_IDENTITY_CHANGED" },
    "the retained OpenCode mount provider rechecks its binding");
});

test("the live mounted folder must still match the selected inode",
  { skip: sandboxAvailable ? false : "bubblewrap cannot create a sandbox here" }, async t => {
  const f = await fixture(t);
  const folder = path.join(f.base, "mounted");
  await mkdir(folder);
  const binding = await validateAssignedFolder({ path: folder, access: "read-only" }, f.options);
  const args = withAssignedReadOnlyWorkspace(binding, assignedFolderMountArgs, () => projectReadOnlyMount(folder));
  const child = spawn("bwrap", [...SANDBOX_ROOT, ...args, "--chdir", "/workspace",
    "--", "/bin/sh", "-c", "echo READY; read finish"], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(() => { child.stdin.end(); if (child.exitCode === null) child.kill(); });
  await withAssignedReadOnlyWorkspace(binding, assignedFolderMountArgs, () => attestProjectMount(child.pid, folder));
  await rename(folder, path.join(f.base, "original"));
  await mkdir(folder);
  await assert.rejects(withAssignedReadOnlyWorkspace(binding, assignedFolderMountArgs,
    () => attestProjectMount(child.pid, folder)), /assigned workspace identity changed/);
  child.stdin.end("done\n");
  await exited;
});

test("a symlinked folder or a symlinked .git entry is refused", async t => {
  const f = await fixture(t);
  const real = await makeRepo(f.base, "real");
  const link = path.join(f.base, "link");
  await symlink(real, link);
  await assert.rejects(validateAssignedFolder({ path: link, access: "read-only" }, f.options),
    { name: "AssignedFolderError", code: "ASSIGNED_FOLDER_ALIAS" });
  const withLink = path.join(f.base, "with-git-link");
  await mkdir(withLink);
  await symlink(path.join(real, ".git"), path.join(withLink, ".git"));
  await assert.rejects(validateAssignedFolder({ path: withLink, access: "read-only" }, f.options),
    { name: "AssignedFolderError", code: "ASSIGNED_FOLDER_GIT_ENTRY_INVALID" });
});

test("malformed paths are refused", async t => {
  const f = await fixture(t);
  const folder = path.join(f.base, "project");
  await mkdir(folder);
  const cases = [
    ["relative/project", "ASSIGNED_FOLDER_PATH_INVALID"],
    [`${folder}/`, "ASSIGNED_FOLDER_PATH_INVALID"],
    [`${folder}/../project`, "ASSIGNED_FOLDER_PATH_INVALID"],
    [`${folder}\nx`, "ASSIGNED_FOLDER_PATH_INVALID"],
  ];
  for (const [value, code] of cases) {
    await assert.rejects(validateAssignedFolder({ path: value, access: "read-only" }, f.options),
      { name: "AssignedFolderError", code }, `path ${JSON.stringify(value)} should be ${code}`);
  }
});

test("owner-selected folders inside or containing app-state directories are allowed", async t => {
  const f = await fixture(t);
  const inside = path.join(f.home, ".codex", "projects", "x");
  await mkdir(inside, { recursive: true });
  const containing = path.join(f.home, ".config");
  await mkdir(path.join(containing, "codex-desktop"), { recursive: true });
  for (const value of [inside, containing]) {
    const binding = await validateAssignedFolder({ path: value, access: "read-only" }, f.options);
    assert.equal(binding.path, value);
  }
  const project = path.join(f.home, "work", "project");
  await mkdir(project, { recursive: true });
  const binding = await validateAssignedFolder({ path: project, access: "read-only" }, f.options);
  assert.equal(binding.kind, "directory");
});

test("missing, non-directory, and broken-Git folders are refused", async t => {
  const f = await fixture(t);
  const file = path.join(f.base, "file.txt");
  await writeFile(file, "x\n");
  await assert.rejects(validateAssignedFolder({ path: file, access: "read-only" }, f.options),
    { code: "ASSIGNED_FOLDER_NOT_DIRECTORY" });
  await assert.rejects(validateAssignedFolder({ path: path.join(f.base, "missing"), access: "read-only" }, f.options),
    { code: "ASSIGNED_FOLDER_NOT_FOUND" });
  const broken = path.join(f.base, "broken");
  await mkdir(path.join(broken, ".git"), { recursive: true });
  await assert.rejects(validateAssignedFolder({ path: broken, access: "read-only" }, f.options),
    { code: "ASSIGNED_FOLDER_GIT_UNAVAILABLE" });
});

test("a repository whose config defines an executable filter is refused", async t => {
  const f = await fixture(t);
  const repo = await makeRepo(f.base, "filtered");
  await git(repo, ["config", "filter.evil.clean", "/bin/false"]);
  await assert.rejects(validateAssignedFolder({ path: repo, access: "read-only" }, f.options),
    { code: "ASSIGNED_FOLDER_GIT_UNSAFE" });
});

test("a subfolder of a repository binds as a plain directory without inspecting the parent repository", async t => {
  const f = await fixture(t);
  const repo = await makeRepo(f.base, "parent-repo");
  const sub = path.join(repo, "src");
  await mkdir(sub);
  await writeFile(path.join(sub, "x.txt"), "x\n");
  const binding = await validateAssignedFolder({ path: sub, access: "read-only" }, f.options);
  assert.equal(binding.kind, "directory");
  assert.equal(binding.git, null);
  assert.deepEqual(assignedFolderMountArgs(binding), ["--ro-bind", sub, "/workspace"]);
});

test("a folder replaced after binding is refused at launch and at mount time", async t => {
  const f = await fixture(t);
  const folder = path.join(f.base, "swap");
  await mkdir(folder);
  const binding = await validateAssignedFolder({ path: folder, access: "read-only" }, f.options);
  // Keep the original directory open so its inode number cannot be reused.
  const pinned = await open(folder, "r");
  t.after(() => pinned.close());
  await rename(folder, path.join(f.base, "swap-old"));
  await mkdir(folder);
  await assert.rejects(verifyAssignedFolderForLaunch(binding, f.options), { code: "ASSIGNED_FOLDER_IDENTITY_CHANGED" });
  assert.throws(() => assignedFolderMountArgs(binding), { code: "ASSIGNED_FOLDER_IDENTITY_CHANGED" });
  assert.throws(() => withAssignedReadOnlyWorkspace(binding, assignedFolderMountArgs, () => projectReadOnlyMount(folder)),
    { code: "ASSIGNED_FOLDER_IDENTITY_CHANGED" }, "the actual launch mount checks the granted inode");
});

test("simultaneous assigned-folder launches keep their own read-only bindings", async t => {
  const f = await fixture(t);
  const first = path.join(f.base, "first"), second = path.join(f.base, "second");
  await mkdir(first); await mkdir(second);
  const [a, b] = await Promise.all([first, second].map(folder =>
    validateAssignedFolder({ path: folder, access: "read-only" }, f.options)));
  const mount = binding => withAssignedReadOnlyWorkspace(binding, assignedFolderMountArgs, async () => {
    await new Promise(resolve => setImmediate(resolve));
    return projectReadOnlyMount(binding.path);
  });
  assert.deepEqual(await Promise.all([mount(a), mount(b)]), [
    ["--ro-bind", first, "/workspace"], ["--ro-bind", second, "/workspace"],
  ]);
  assert.deepEqual(projectReadOnlyMount(first), ["--ro-bind", first, "/workspace"],
    "the assignment does not leak into later ordinary launches");
});

test("launch verification reports live drift for a read-only view without refusing it", async t => {
  const f = await fixture(t);
  const repo = await makeRepo(f.base, "drift");
  const binding = await validateAssignedFolder({ path: repo, access: "read-only" }, f.options);
  await writeFile(path.join(repo, "c.txt"), "second commit\n");
  await git(repo, ["add", "c.txt"]);
  await git(repo, ["commit", "-q", "-m", "second"]);
  await writeFile(path.join(repo, "later.txt"), "appeared after binding\n");
  const verified = await verifyAssignedFolderForLaunch(binding, f.options);
  assert.deepEqual(verified.drift, { headChanged: true });
  assert.deepEqual(verified.mountArgs, ["--ro-bind", repo, "/workspace"]);
});

test("read-write binds a writer proof and runs as a current-branch writer on the same folder", async t => {
  const f = await fixture(t);
  const repo = await makeRepo(f.base, "writable-request");
  const writable = await validateAssignedFolder({ path: repo, access: "read-write" }, f.options);
  assert.equal(writable.access, "read-write");
  assert.equal(assertAssignedFolderRoute(writable, { targetMode: "current-branch" }), true);
  assert.equal(assertAssignedFolderRoute(writable, { targetMode: "current-branch", trustedHost: true }), true);
  assert.throws(() => assertAssignedFolderRoute(writable, { targetMode: "read-only" }), { code: "ASSIGNED_FOLDER_TARGET_MISMATCH" });
  assert.throws(() => assignedFolderMountArgs(writable), { code: "ASSIGNED_FOLDER_TARGET_MISMATCH" });
  const readOnly = await validateAssignedFolder({ path: repo, access: "read-only" }, f.options);
  assert.equal(assertAssignedFolderRoute(readOnly, { targetMode: "read-only" }), true);
  assert.throws(() => assertAssignedFolderRoute(readOnly, { targetMode: "isolated-worktree" }),
    { code: "ASSIGNED_FOLDER_TARGET_MISMATCH" });
  assert.throws(() => assertAssignedFolderRoute(readOnly, { targetMode: "current-branch" }),
    { code: "ASSIGNED_FOLDER_TARGET_MISMATCH" });
});

test("a Git folder's writer proof is the production checkout identity, and its dirty work is untouched", async t => {
  const f = await fixture(t);
  const repo = await makeRepo(f.base, "proof-git");
  await writeFile(path.join(repo, "a.txt"), "dirty\n");
  await writeFile(path.join(repo, "scratch.txt"), "untracked\n");
  const binding = await validateAssignedFolder({ path: repo, access: "read-write" }, f.options);
  const proof = await writableWorkspaceProof(binding);
  assert.equal(proof.checkoutPath, repo);
  assert.equal(proof.headCommit, await git(repo, ["rev-parse", "HEAD"]));
  assert.equal(proof.gitDirectory, path.join(repo, ".git"));
  assert.equal(proof.linkedWorktree, false);
  assert.equal(await readFile(path.join(repo, "a.txt"), "utf8"), "dirty\n");
  assert.equal(await readFile(path.join(repo, "scratch.txt"), "utf8"), "untracked\n");
});

test("a plain directory's writer proof binds its root without Git fields", async t => {
  const f = await fixture(t);
  const folder = path.join(f.base, "plain-writable");
  await mkdir(folder);
  await writeFile(path.join(folder, "notes.txt"), "keep\n");
  const binding = await validateAssignedFolder({ path: folder, access: "read-write" }, f.options);
  const proof = await writableWorkspaceProof(binding);
  assert.equal(proof.checkoutPath, folder);
  assert.equal(proof.headCommit, null);
  assert.equal(proof.gitDirectory, null);
  assert.match(proof.rootIdentity, /^[0-9]+:[0-9]+$/);
});

test("a writable folder with a hard-linked file is refused, because a write could reach outside it", async t => {
  const f = await fixture(t);
  const folder = path.join(f.base, "linked-file");
  await mkdir(folder);
  const outside = path.join(f.base, "outside.txt");
  await writeFile(outside, "shared\n");
  await link(outside, path.join(folder, "inside.txt"));
  const binding = await validateAssignedFolder({ path: folder, access: "read-write" }, f.options);
  await assert.rejects(writableWorkspaceProof(binding), (error) =>
    error.code === "ASSIGNED_FOLDER_WRITE_PROOF_FAILED" && /WRITABLE_ALIAS_UNSAFE/.test(error.details.reason));
});

test("a writable Git folder without a first commit is refused with a clear reason", async t => {
  const f = await fixture(t);
  const repo = path.join(f.base, "unborn");
  await mkdir(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await writeFile(path.join(repo, "draft.txt"), "draft\n");
  const binding = await validateAssignedFolder({ path: repo, access: "read-write" }, f.options);
  await assert.rejects(writableWorkspaceProof(binding), { code: "ASSIGNED_FOLDER_HEAD_UNBORN" });
});

test("a writer grant is re-verified at launch and refused after the owner commits, which changes HEAD", async t => {
  const f = await fixture(t);
  const repo = await makeRepo(f.base, "commit-after-grant");
  const binding = await validateAssignedFolder({ path: repo, access: "read-write" }, f.options);
  const proof = await writableWorkspaceProof(binding);
  const granted = { ...binding, proof };
  const verified = await verifyAssignedFolderForLaunch(granted, f.options);
  assert.deepEqual(verified.proof, proof);
  assert.equal(verified.mountArgs, null);
  await writeFile(path.join(repo, "c.txt"), "new\n");
  await git(repo, ["add", "c.txt"]);
  await git(repo, ["commit", "-q", "-m", "owner commit"]);
  await assert.rejects(verifyAssignedFolderForLaunch(granted, f.options), { code: "ASSIGNED_FOLDER_IDENTITY_CHANGED" });
});

test("requests with extra fields or an unknown access mode are refused before filesystem access", async t => {
  const f = await fixture(t);
  await assert.rejects(validateAssignedFolder({ path: f.home, access: "read-only", targetMode: "current-branch" }, f.options),
    { code: "ASSIGNED_FOLDER_INVALID" });
  await assert.rejects(validateAssignedFolder({ path: f.base, access: "admin" }, f.options), { code: "ASSIGNED_FOLDER_INVALID" });
  await assert.rejects(validateAssignedFolder(null, f.options), { code: "ASSIGNED_FOLDER_INVALID" });
  await assert.rejects(verifyAssignedFolderForLaunch({ schema: "other" }, f.options), { code: "ASSIGNED_FOLDER_INVALID" });
});

test("a sandbox built from the mount arguments refuses writes to the folder and its Git directory; reads and Git work",
  { skip: sandboxAvailable ? false : "bubblewrap cannot create a sandbox here" }, async t => {
  const f = await fixture(t);
  const main = await makeRepo(f.base, "sandboxed-main");
  const linked = path.join(f.base, "sandboxed-linked");
  const admin = path.join(main, ".git", "worktrees", "linked");
  const common = path.join(main, ".git");
  await mkdir(linked);
  await mkdir(admin, { recursive: true });
  await writeFile(path.join(admin, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(path.join(admin, "commondir"), "../..\n");
  await writeFile(path.join(admin, "gitdir"), path.join(linked, ".git") + "\n");
  await writeFile(path.join(linked, ".git"), `gitdir: ${admin}\n`);
  await writeFile(path.join(linked, "dirty.txt"), "uncommitted\n");
  const binding = await validateAssignedFolder({ path: linked, access: "read-only" }, f.options);
  const out = path.join(f.base, "out");
  await mkdir(out);
  const probes = [
    "cat /workspace/dirty.txt > /out/read.txt",
    "if (echo x > /workspace/new.txt) 2>/dev/null; then echo ALLOWED; else echo DENIED; fi > /out/new.txt",
    "if (echo x > /workspace/dirty.txt) 2>/dev/null; then echo ALLOWED; else echo DENIED; fi > /out/overwrite.txt",
    'if (echo x > "$COMMON/probe") 2>/dev/null; then echo ALLOWED; else echo DENIED; fi > /out/common.txt',
    "echo ok > /out/control.txt",
    "GIT_OPTIONAL_LOCKS=0 git -C /workspace log -1 --format=%s > /out/log.txt 2>&1",
    "GIT_OPTIONAL_LOCKS=0 git -C /workspace status --porcelain=v1 > /out/status.txt 2>&1",
  ].join("; ");
  const mountArgs = withAssignedReadOnlyWorkspace(binding, assignedFolderMountArgs, () => projectReadOnlyMount(binding.path));
  const run = spawnSync("bwrap", [...SANDBOX_ROOT, "--dir", "/out", "--bind", out, "/out", ...mountArgs,
    "--chdir", "/workspace", "--setenv", "HOME", "/nonexistent", "--setenv", "GIT_CONFIG_GLOBAL", "/dev/null",
    "--setenv", "GIT_CONFIG_NOSYSTEM", "1", "--setenv", "COMMON", common, "--die-with-parent",
    "--", "/bin/sh", "-c", probes], { encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  const read = name => readFile(path.join(out, name), "utf8");
  assert.equal(await read("read.txt"), "uncommitted\n", "the folder is readable");
  assert.equal(await read("new.txt"), "DENIED\n", "new files cannot be created in the folder");
  assert.equal(await read("overwrite.txt"), "DENIED\n", "existing files cannot be overwritten");
  assert.equal(await read("common.txt"), "DENIED\n", "the common Git directory is read-only");
  assert.equal(await read("control.txt"), "ok\n", "the sandbox is otherwise writable, so the refusals come from the mounts");
  assert.equal(await read("log.txt"), "fixture\n", "Git history is readable through the read-only mounts");
  assert.match(await read("status.txt"), /dirty\.txt/, "Git status sees the dirty file");
});
