import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createWriterJobGateFacility, withSharedWriterScope, writerScopeSandboxArgs } from "./host-writer-scope.mjs";

const BWRAP = "/usr/bin/bwrap";
const GATE = "/opt/acp-writer-scope-gate";
const JOB_GATE = "/opt/codex-acp/writer-job-gate";

async function gateFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "writer-gate-boundary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const helperPath = path.join(root, "writer-job-gate");
  await writeFile(helperPath, "fixture static gate", { mode: 0o555 });
  await chmod(helperPath, 0o555);
  return { root, helperPath };
}

async function scopeFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "writer-scope-boundary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateRoot = path.join(root, "state");
  const target = path.join(root, "worktree");
  await mkdir(path.join(target, ".git", "objects"), { recursive: true });
  await writeFile(path.join(root, "host-scope-gate"), "fixture static gate", { mode: 0o555 });
  await chmod(path.join(root, "host-scope-gate"), 0o555);
  const store = createChildTaskStore({ rootDir: stateRoot });
  const child = await store.create({ parentTaskId: "task_1", agentKind: "mcode", targetMode: "isolated-worktree",
    target, actor: "codex", text: "fixture" });
  const identity = async dir => { const info = await stat(dir); return `${info.dev}:${info.ino}`; };
  const worktree = { path: target, creatorChildId: child.childId, ownerEpoch: 1,
    rootIdentity: await identity(target), gitIdentity: await identity(path.join(target, ".git")),
    objectsIdentity: await identity(path.join(target, ".git", "objects")) };
  const scopeOptions = { featureDir: root, rootDir: stateRoot, childId: child.childId, parentTaskId: "task_1",
    target, worktree, authority: { schema: 1, generationId: "grant_fixture", isCurrent: () => true } };
  return { root, target, scopeOptions };
}

function transport(args) {
  return { command: BWRAP, args, env: { PATH: "/usr/bin:/bin" }, cwd: "/", expectedExecutables: [BWRAP] };
}

test("the writer gate sits before the real separator when an option value is \"--\"", () => {
  assert.deepEqual(writerScopeSandboxArgs(["--unshare-pid", "--setenv", "--", "X", "--die-with-parent", "--", "/bin/sh", "-c", "true"],
    "/feature/host-scope-gate"), ["--unshare-pid", "--setenv", "--", "X", "--die-with-parent",
    "--ro-bind", "/feature/host-scope-gate", GATE, "--", GATE, "/bin/sh", "-c", "true"]);
  // Ordinary argv keeps its exact shape.
  assert.deepEqual(writerScopeSandboxArgs(["--unshare-pid", "--", "/bin/true"], "/feature/host-scope-gate"),
    ["--unshare-pid", "--ro-bind", "/feature/host-scope-gate", GATE, "--", GATE, "/bin/true"]);
});

test("the writer job gate sits before the real separator when an option value or command is \"--\"", async (t) => {
  const f = await gateFixture(t);
  const gate = await createWriterJobGateFacility({ helperPath: f.helperPath,
    expectedSha256: createHash("sha256").update(await readFile(f.helperPath)).digest("hex") });
  t.after(() => gate.close());
  assert.deepEqual(gate.sandboxArgs(["--setenv", "--", "X", "--die-with-parent", "--", "/bin/true"]), [
    "--setenv", "--", "X", "--die-with-parent", "--ro-bind-fd", "3", JOB_GATE,
    "--", JOB_GATE, "/bin/true"]);
  assert.deepEqual(gate.sandboxArgs(["--die-with-parent", "--", "/bin/sh", "--", "x"]), [
    "--die-with-parent", "--ro-bind-fd", "3", JOB_GATE, "--", JOB_GATE, "/bin/sh", "--", "x"]);
});

// A claim made without a held transport cannot close: the scope reports
// ACP_SHARED_WRITER_SCOPE_NOT_READY after the operation. These tests inspect the
// decision prepare made before that lifecycle error, and clean up in t.after.
async function prepareDecision(t, f, args) {
  let prepared = null;
  let lifecycle = null;
  await withSharedWriterScope(f.scopeOptions, async () => {
    const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
    prepared = await capability.prepare(transport(args), null, null);
  }).catch(error => { lifecycle = error; });
  t.after(async () => { await prepared?.abort?.(); });
  return { prepared, lifecycle };
}

test("the writable checkout is tracked when an option value is \"--\" before its workspace bind", async (t) => {
  const f = await scopeFixture(t);
  const { prepared, lifecycle } = await prepareDecision(t, f, ["--unshare-pid", "--die-with-parent", "--setenv", "--", "X",
    "--bind", f.target, "/workspace", "--", "/bin/sh", "-c", "true"]);
  assert.notEqual(prepared, null, "tracking must not be skipped");
  assert.deepEqual(prepared.options.args, ["--unshare-pid", "--die-with-parent", "--setenv", "--", "X",
    "--bind", f.target, "/workspace", "--ro-bind", path.join(f.root, "host-scope-gate"), GATE,
    "--", GATE, "/bin/sh", "-c", "true"]);
  assert.equal(lifecycle?.code, "ACP_SHARED_WRITER_CLEANUP_UNCONFIRMED");
});

test("the writable checkout is tracked for ordinary argv", async (t) => {
  const f = await scopeFixture(t);
  const { prepared, lifecycle } = await prepareDecision(t, f, ["--unshare-pid", "--die-with-parent", "--bind", f.target,
    "/workspace", "--", "/bin/true"]);
  assert.notEqual(prepared, null);
  assert.deepEqual(prepared.options.args.slice(-6), ["--ro-bind", path.join(f.root, "host-scope-gate"), GATE,
    "--", GATE, "/bin/true"]);
  assert.equal(lifecycle?.code, "ACP_SHARED_WRITER_CLEANUP_UNCONFIRMED");
});

test("a second writable mount of the checkout hidden behind an option value is refused", async (t) => {
  const f = await scopeFixture(t);
  await withSharedWriterScope(f.scopeOptions, async () => {
    const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
    await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent", "--setenv", "--", "X",
      "--bind", f.target, "/workspace", "--bind", f.target, "/workspace/other", "--", "/bin/true"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
  });
});

// A second writable mount at the workspace from another source shadows the
// authorized checkout, so the scope must not be claimed over that sandbox.
test("a second writable mount of the workspace from another source is refused", async (t) => {
  const f = await scopeFixture(t);
  await withSharedWriterScope(f.scopeOptions, async () => {
    const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
    await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent",
      "--bind", f.target, "/workspace", "--bind", path.join(f.root, "elsewhere"), "/workspace", "--", "/bin/true"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
  });
});

// A writable workspace whose source cannot be shown to be the tracked
// checkout still writes it. The launch is refused instead of going untracked.
test("a writable workspace whose source is not the tracked checkout is refused", async (t) => {
  const f = await scopeFixture(t);
  await withSharedWriterScope(f.scopeOptions, async () => {
    const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
    await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent",
      "--bind-fd", "5", "/workspace", "--", "/bin/true"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
    await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent",
      "--bind", path.join(f.root, "elsewhere"), "/workspace", "--", "/bin/true"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
  });
});

// The lifecycle options have to be real options. A command argument that
// spells one of them is not the option.
test("the lifecycle options must be real options, not command arguments", async (t) => {
  const f = await scopeFixture(t);
  await withSharedWriterScope(f.scopeOptions, async () => {
    const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
    await assert.rejects(capability.prepare(transport(["--bind", f.target, "/workspace", "--",
      "/bin/sh", "-c", "--unshare-pid --die-with-parent"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
  });
});

// A writable descriptor can be the checkout under another name, beside the
// tracked workspace or alone. Refusing it keeps the write from going untracked.
test("a writable descriptor mount beside the tracked workspace is refused", async (t) => {
  const f = await scopeFixture(t);
  await withSharedWriterScope(f.scopeOptions, async () => {
    const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
    await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent",
      "--bind", f.target, "/workspace", "--bind-fd", "7", "/elsewhere", "--", "/bin/true"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
  });
});

test("a writable descriptor mount of the checkout alone is refused rather than left untracked", async (t) => {
  const f = await scopeFixture(t);
  await withSharedWriterScope(f.scopeOptions, async () => {
    const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
    await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent",
      "--bind-fd", "7", "/elsewhere", "--", "/bin/true"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
  });
});

test("a writable ancestor or subtree of the checkout is refused beside the tracked workspace", async (t) => {
  const f = await scopeFixture(t);
  await withSharedWriterScope(f.scopeOptions, async () => {
    const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
    await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent",
      "--bind", f.target, "/workspace", "--bind", f.root, "/mnt/root", "--", "/bin/true"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
    await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent",
      "--bind", f.target, "/workspace", "--bind", path.join(f.target, ".git"), "/mnt/git", "--", "/bin/true"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
  });
});

test("a writable symlink that resolves to the checkout is refused", async (t) => {
  const f = await scopeFixture(t);
  const alias = path.join(f.root, "alias");
  await symlink(f.target, alias);
  await withSharedWriterScope(f.scopeOptions, async () => {
    const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
    await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent",
      "--bind", f.target, "/workspace", "--bind", alias, "/mnt/alias", "--", "/bin/true"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
  });
});

// The output folder's descriptor is supplied by the host and is not the checkout.
test("an unverified output descriptor cannot bypass writer tracking", async (t) => {
  const f = await scopeFixture(t);
  await withSharedWriterScope(f.scopeOptions, async () => {
    const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
    await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent",
      "--bind", f.target, "/workspace", "--bind-fd", "7", "/agent-output", "--", "/bin/true"]), null, null),
      /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/);
  });
});

test("an unrelated writable directory and an absent try-mount stay allowed", async (t) => {
  const f = await scopeFixture(t);
  const scratch = path.join(f.root, "scratch");
  await mkdir(scratch);
  const { prepared, lifecycle } = await prepareDecision(t, f, ["--unshare-pid", "--die-with-parent",
    "--bind", f.target, "/workspace", "--bind", scratch, "/scratch",
    "--bind-try", path.join(f.root, "absent"), "/absent", "--", "/bin/true"]);
  assert.notEqual(prepared, null);
  assert.equal(lifecycle?.code, "ACP_SHARED_WRITER_CLEANUP_UNCONFIRMED");
});

// Bubblewrap resolves a destination from the sandbox root, so a second
// spelling of the workspace is the same mount point. A second writable mount
// there from another source shadows the authorized checkout.
test("a second writable mount under another spelling of the workspace is refused", async (t) => {
  const f = await scopeFixture(t);
  const elsewhere = path.join(f.root, "elsewhere");
  await mkdir(elsewhere);
  for (const spelling of ["//workspace", "/workspace/", "/workspace/."]) {
    await withSharedWriterScope(f.scopeOptions, async () => {
      const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
      await assert.rejects(capability.prepare(transport(["--unshare-pid", "--die-with-parent",
        "--bind", f.target, "/workspace", "--bind", elsewhere, spelling, "--", "/bin/true"]), null, null),
        /ACP_SHARED_WRITER_SCOPE_UNAVAILABLE/, spelling);
    });
  }
});

// A lone non-canonical spelling of the workspace, from the tracked checkout
// itself, is the same mount point and stays allowed.
test("a lone non-canonical spelling of the workspace from the checkout is allowed", async (t) => {
  const f = await scopeFixture(t);
  for (const spelling of ["//workspace", "/workspace/", "/workspace/."]) {
    const { prepared, lifecycle } = await prepareDecision(t, f, ["--unshare-pid", "--die-with-parent",
      "--bind", f.target, spelling, "--", "/bin/true"]);
    assert.notEqual(prepared, null, spelling);
    assert.equal(lifecycle?.code, "ACP_SHARED_WRITER_CLEANUP_UNCONFIRMED", spelling);
  }
});
