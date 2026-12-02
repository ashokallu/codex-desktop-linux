import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ControllerError,
  runWorkItem,
  runWorkItems,
  testOnlyFallbackReapOpenCode,
  validateOpenCodeSupervision,
} from "./lib.mjs";
import { openCodeControllerRuntimeConfig } from "../acp/opencode-adapter.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const adapterPath = resolve(here, "adapters/fixture.mjs");

function fixture() {
  const root = mkdtempSync(resolve(tmpdir(), "controller-"));
  const repository = resolve(root, "repo");
  const runRoot = resolve(root, "runs");
  const worktreeRoot = resolve(root, "worktrees");
  mkdirSync(repository);
  execFileSync("git", ["init", "-q", repository]);
  execFileSync("git", ["-C", repository, "config", "user.name", "Controller Fixture"]);
  execFileSync("git", ["-C", repository, "config", "user.email", "fixture@example.invalid"]);
  writeFileSync(resolve(root, "outside.txt"), "outside\n");
  writeFileSync(resolve(repository, "allowed.txt"), "base\n");
  symlinkSync(resolve(root, "outside.txt"), resolve(repository, "outside-link"));
  execFileSync("git", ["-C", repository, "add", "allowed.txt", "outside-link"]);
  execFileSync("git", ["-C", repository, "commit", "-q", "-m", "fixture base"]);
  const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const options = {
    adapterPath,
    adapterRoot: resolve(here, "adapters"),
    repositoryRoot: repository,
    runRoot,
    worktreeRoot,
  };
  const cleanup = () => {
    const registered = execFileSync("git", ["-C", repository, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
    });
    for (const line of registered.split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      const path = line.slice("worktree ".length);
      if (path.startsWith(`${worktreeRoot}/`)) {
        execFileSync("git", ["-C", repository, "worktree", "remove", "--force", path]);
      }
    }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repository, runRoot, worktreeRoot, head, options, cleanup };
}

function item(f, id, prompt = "write: allowed.txt") {
  return {
    id,
    repository: f.repository,
    baseRef: f.head,
    prompt,
    allowedPaths: ["allowed.txt"],
    requestedCapabilities: ["read", "write", "test"],
    timeoutMs: 5000,
  };
}

function lockPath(f, id) {
  return resolve(f.repository, ".git", `codex-controller.work-item.${id}.lock`);
}

function currentProcessIdentity() {
  const raw = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const fields = raw.slice(raw.lastIndexOf(") ") + 2).trim().split(/\s+/);
  return {
    pid: process.pid,
    startTicks: fields[19],
    executable: execFileSync("readlink", ["-f", `/proc/${process.pid}/exe`], { encoding: "utf8" }).trim(),
  };
}

function lockRecord(id, parent, child = null) {
  return { schemaVersion: 1, itemId: id, parent, child };
}

function supervisionExpected() {
  const runtimeConfig = openCodeControllerRuntimeConfig({ model: 'meta/test-model' });
  const parent = currentProcessIdentity();
  return {
    item: { id: "supervised-item", allowedPaths: ["allowed.txt"] },
    parent,
    child: { ...parent, pid: parent.pid + 1 },
    runtimeConfig,
    worktreePath: "/tmp/supervised-worktree",
    worktreeIdentity: { device: 11, inode: 22 },
    launchSha256: "a".repeat(64),
    runtimeIdentitySha256: "b".repeat(64),
    runtimeGroup: {
      pid: 100,
      pgid: 100,
      startTicks: "12000",
      executable: "/usr/bin/bwrap",
    },
  };
}

function successfulSupervision(expected = supervisionExpected()) {
  const selectedAdapter = expected.runtimeConfig.adapter;
  return {
    schemaVersion: 1,
    terminalState: "SUCCEEDED",
    code: "OK",
    bounds: {
      defaultRequestTimeoutMs: 30_000,
      promptRequestTimeoutMs: 90_000,
      releaseRequestTimeoutMs: 30_000,
      processCleanupMaximumMs: 6_000,
      proxyCleanupMaximumMs: 2_000,
      controllerGraceRequiredMs: 135_000,
    },
    controllerBinding: {
      itemId: expected.item.id,
      launchSha256: expected.launchSha256,
      runtimeIdentitySha256: expected.runtimeIdentitySha256,
      parent: expected.parent,
      child: expected.child,
    },
    mode: "run",
    adapter: {
      name: selectedAdapter.name,
      version: selectedAdapter.version,
      binarySha256: selectedAdapter.binarySha256,
      provider: selectedAdapter.provider,
      requestedModel: selectedAdapter.model,
      observedModel: selectedAdapter.model,
      role: selectedAdapter.role,
    },
    attribution: {
      jobIdSha256: "c".repeat(64),
      sessionIdSha256: "d".repeat(64),
      worktreePathSha256: createHash("sha256").update(expected.worktreePath).digest("hex"),
    },
    terminal: {
      outcome: "SUCCEEDED",
      completeness: "COMPLETE",
      cleanup: "NOT_REQUIRED",
      stopReason: "NORMAL_COMPLETION",
      reason: "END_TURN",
      admissible: true,
    },
    updateCount: 1,
    updateBytes: 128,
    updateTypes: ["usage_update"],
    usageCost: { currency: "USD", amount: 0.001 },
    cancellation: null,
    containment: {
      allowedPaths: expected.item.allowedPaths,
      developmentShell: "denied",
      allowedPathMounts: expected.runtimeConfig.sandbox.allowedPathMounts,
      bootstrapNetwork: expected.runtimeConfig.sandbox.bootstrapNetwork,
      directNetwork: "unavailable",
      gitMetadata: expected.runtimeConfig.sandbox.gitMetadata,
      mountPath: expected.runtimeConfig.sandbox.mountPath,
      networkNamespace: {
        isolated: true,
        parentNamespace: "net:[1]",
        payloadNamespace: "net:[2]",
        isolatedMemberCount: 1,
        outerSupervisorCount: 1,
        payloadExecutable: {
          pid: 101,
          processGroupId: expected.runtimeGroup.pgid,
          startTicks: "12345",
          executable: "/opt/opencode",
          sha256: selectedAdapter.binarySha256,
        },
      },
      parentCheckoutMounted: false,
      permissions: expected.runtimeConfig.sandbox.permissions,
      providerEgress: {
        connectAuthority: expected.runtimeConfig.providerEgress.connectAuthority,
      },
      repositoryMounted: true,
      siblingWorktreesMounted: false,
      workspace: expected.runtimeConfig.sandbox.workspace,
      workspaceIdentity: {
        device: expected.worktreeIdentity.device,
        inode: expected.worktreeIdentity.inode,
        pathSha256: createHash("sha256").update(expected.worktreePath).digest("hex"),
      },
      workspaceMount: {
        gitMetadataHidden: true,
        mountPath: expected.runtimeConfig.sandbox.mountPath,
        parentAndSiblingsVisible: false,
        scopedWritableMounts: [{
          kind: "file",
          mountPath: "/workspace/allowed.txt",
          relativePath: "allowed.txt",
          writable: true,
        }],
        writable: false,
      },
    },
    release: { released: true, releaseMode: "wire" },
    cleanup: {
      status: "CONFIRMED_EMPTY",
      remainingMembers: 0,
      escalated: false,
      runRootRemoved: true,
      providerEgress: {
        closed: true,
        socketRemoved: true,
        remainingPeers: 0,
        acceptedConnections: 1,
        upstreamErrors: 0,
        overflow: false,
      },
    },
  };
}

function timedOutSupervision(expected = supervisionExpected()) {
  const value = successfulSupervision(expected);
  value.terminalState = "FAILED";
  value.code = "REQUEST_TIMEOUT";
  value.terminal = {
    outcome: "FAILED",
    completeness: "INCOMPLETE",
    cleanup: "NOT_REQUIRED",
    stopReason: "DEADLINE_EXPIRED",
    reason: "REQUEST_TIMEOUT",
    admissible: false,
  };
  value.usageCost = null;
  value.release = { released: true, releaseMode: "connection-fault" };
  value.primaryFailure = {
    code: "REQUEST_TIMEOUT",
    method: "session/prompt",
    phase: "TERMINAL",
  };
  return value;
}

function forcedLossAdapterSource(config) {
  return `
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { createServer } from "node:net";

const args = process.argv.slice(2);
const valueAfter = (name) => args[args.indexOf(name) + 1];
const runtimeFile = valueAfter("--runtime-file");
const runtimeRoot = valueAfter("--runtime-root");
const worktree = valueAfter("--worktree");
const binary = realpathSync(valueAfter("--opencode-bin"));
const launch = JSON.parse(readFileSync(valueAfter("--launch-file"), "utf8"));
const leaderReady = join(runtimeRoot, "leader-ready");
const memberReady = join(runtimeRoot, "descendant-ready");
const releaseLeader = join(runtimeRoot, "release-leader");
mkdirSync(join(runtimeRoot, "bridge"), { mode: 0o700 });
const socket = join(runtimeRoot, "bridge/meta.sock");
const server = createServer();
await new Promise((resolveListen, rejectListen) => {
  server.once("error", rejectListen);
  server.listen(socket, resolveListen);
});
server.unref();
const memberSource = 'const { writeFileSync } = require("node:fs"); process.on("SIGTERM", () => {}); writeFileSync(' + JSON.stringify(memberReady) + ', String(process.pid)); setInterval(() => {}, 1000);';
const leaderSource = 'const { spawn } = require("node:child_process"); const { existsSync, writeFileSync } = require("node:fs"); const memberSource = ' + JSON.stringify(memberSource) + '; const member = spawn(process.execPath, ["-e", memberSource], { stdio: "ignore" }); member.unref(); const wait = () => { if (!existsSync(' + JSON.stringify(memberReady) + ')) return setTimeout(wait, 10); writeFileSync(' + JSON.stringify(leaderReady) + ', String(member.pid)); const release = () => existsSync(' + JSON.stringify(releaseLeader) + ') ? process.exit(0) : setTimeout(release, 10); release(); }; wait();';
const leader = spawn(process.execPath, ["-e", leaderSource], {
  detached: true,
  stdio: "ignore",
});
leader.unref();
while (!existsSync(leaderReady)) await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
const stat = readFileSync(\`/proc/\${leader.pid}/stat\`, "utf8");
const fields = stat.slice(stat.lastIndexOf(") ") + 2).trim().split(/\\s+/);
const groupExecutable = realpathSync(\`/proc/\${leader.pid}/exe\`);
writeFileSync(releaseLeader, "release");
while (existsSync(\`/proc/\${leader.pid}\`)) await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
const worktreeStatus = lstatSync(worktree);
const runtimeConfig = ${JSON.stringify(config)};
const record = {
  schemaVersion: 1,
  itemId: launch.itemId,
  parent: launch.parent,
  child: launch.child,
  group: {
    pid: leader.pid,
    pgid: Number(fields[2]),
    startTicks: fields[19],
    executable: groupExecutable,
  },
  runtime: { root: runtimeRoot, socket },
  binary: {
    path: binary,
    sha256: runtimeConfig.adapter.binarySha256,
    version: runtimeConfig.adapter.version ?? 'unknown',
  },
  provider: runtimeConfig.adapter.provider,
  model: runtimeConfig.adapter.model,
  role: runtimeConfig.adapter.role,
  worktree: {
    path: worktree,
    pathSha256: createHash("sha256").update(worktree).digest("hex"),
    device: worktreeStatus.dev,
    inode: worktreeStatus.ino,
    allowedPaths: JSON.parse(process.env.CODEX_CONTROLLER_ALLOWED_PATHS),
  },
  containment: {
    workspace: runtimeConfig.sandbox.workspace,
    mountPath: runtimeConfig.sandbox.mountPath,
    allowedPathMounts: runtimeConfig.sandbox.allowedPathMounts,
    gitMetadata: runtimeConfig.sandbox.gitMetadata,
    parentCheckoutMounted: runtimeConfig.sandbox.parentCheckoutMounted,
    siblingWorktreesMounted: runtimeConfig.sandbox.siblingWorktreesMounted,
    directNetwork: "unavailable",
    providerEgressAuthority: runtimeConfig.providerEgress.connectAuthority,
  },
};
const bytes = Buffer.from(JSON.stringify(record) + "\\n");
const fd = openSync(runtimeFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
writeSync(fd, bytes);
fsyncSync(fd);
closeSync(fd);
const directoryFd = openSync(dirname(runtimeFile), constants.O_RDONLY | constants.O_DIRECTORY);
fsyncSync(directoryFd);
closeSync(directoryFd);
await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
process.kill(process.pid, "SIGKILL");
`;
}

async function forceCleanupRecordedGroup(runtimeFile) {
  if (!existsSync(runtimeFile)) return;
  let pgid;
  try {
    pgid = JSON.parse(readFileSync(runtimeFile, "utf8")).group?.pgid;
  } catch {
    return;
  }
  if (!Number.isInteger(pgid) || pgid < 1) return;
  try { process.kill(-pgid, "SIGKILL"); } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
  const deadline = performance.now() + 2_000;
  while (performance.now() < deadline) {
    try {
      process.kill(-pgid, 0);
    } catch (error) {
      if (error?.code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
}

test("runs one fixture worker and retains review evidence without committing", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItem(item(f, "success"), f.options);
    assert.equal(result.terminalState, "SUCCEEDED");
    assert.deepEqual(result.changedPaths, ["allowed.txt"]);
    assert.equal(execFileSync("git", ["-C", f.repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), f.head);
    assert.match(readFileSync(resolve(f.runRoot, "success/result.json"), "utf8"), /"patchSha256"/);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("rejects prohibited authority before creating a worktree", async () => {
  const f = fixture();
  try {
    await assert.rejects(
      runWorkItem({ ...item(f, "denied"), requestedCapabilities: ["read", "push"] }, f.options),
      (error) => error instanceof ControllerError && error.code === "AUTHORITY_DENIED",
    );
    assert.throws(() => readFileSync(resolve(f.runRoot, "denied/result.json")));
  } finally { f.cleanup(); }
});

test("rejects a foreign repository before creating run artifacts", async () => {
  const f = fixture();
  try {
    await assert.rejects(
      runWorkItem({ ...item(f, "foreign"), repository: f.root }, f.options),
      (error) => error instanceof ControllerError && error.code === "AUTHORITY_DENIED",
    );
    assert.equal(existsSync(f.runRoot), false);
  } finally { f.cleanup(); }
});

test("rejects an arbitrary adapter root even when its basename is admitted", async () => {
  const f = fixture();
  try {
    const arbitraryRoot = resolve(f.root, "arbitrary-adapters");
    const arbitraryAdapter = resolve(arbitraryRoot, "opencode-acp.mjs");
    mkdirSync(arbitraryRoot, { mode: 0o700 });
    writeFileSync(arbitraryAdapter, "process.exit(0);\n", { mode: 0o600 });
    await assert.rejects(
      runWorkItem(item(f, "arbitrary-adapter"), {
        ...f.options,
        adapterRoot: arbitraryRoot,
        adapterPath: arbitraryAdapter,
      }),
      (error) => error instanceof ControllerError && error.code === "AUTHORITY_DENIED",
    );
    assert.equal(existsSync(f.runRoot), false);
    assert.equal(existsSync(f.worktreeRoot), false);
    assert.equal(existsSync(lockPath(f, "arbitrary-adapter")), false);
  } finally { f.cleanup(); }
});

test("rejects repository and controller-root topology overlap before locks or artifacts", async () => {
  const cases = [
    ["run-equals-repository", (f) => ({ runRoot: f.repository })],
    ["worktree-equals-repository", (f) => ({ worktreeRoot: f.repository })],
    ["run-nested-in-repository", (f) => ({ runRoot: resolve(f.repository, "controller-runs") })],
    ["worktree-nested-in-repository", (f) => ({ worktreeRoot: resolve(f.repository, "controller-worktrees") })],
    ["run-contains-repository", (f) => ({ runRoot: f.root })],
    ["worktree-contains-repository", (f) => ({ worktreeRoot: f.root })],
  ];
  for (const [id, roots] of cases) {
    const f = fixture();
    try {
      const overrides = roots(f);
      await assert.rejects(
        runWorkItem(item(f, id), { ...f.options, ...overrides }),
        (error) => error instanceof ControllerError && error.code === "STORAGE_ROOT_OVERLAP",
      );
      assert.equal(existsSync(lockPath(f, id)), false);
      if (overrides.runRoot && ![f.root, f.repository].includes(overrides.runRoot)) {
        assert.equal(existsSync(overrides.runRoot), false);
      }
      if (overrides.worktreeRoot && ![f.root, f.repository].includes(overrides.worktreeRoot)) {
        assert.equal(existsSync(overrides.worktreeRoot), false);
      }
      assert.equal(existsSync(f.runRoot), false);
      assert.equal(existsSync(f.worktreeRoot), false);
    } finally { f.cleanup(); }
  }
});

test("rejects equal and nested controller roots before locks or artifacts", async () => {
  for (const nested of [false, true]) {
    const f = fixture();
    try {
      const storageRoot = resolve(f.root, "controller-storage");
      mkdirSync(storageRoot, { mode: 0o700 });
      const worktreeRoot = nested ? resolve(storageRoot, "nested-worktrees") : storageRoot;
      const id = nested ? "nested-storage-roots" : "equal-storage-roots";
      await assert.rejects(
        runWorkItem(item(f, id), { ...f.options, runRoot: storageRoot, worktreeRoot }),
        (error) => error instanceof ControllerError && error.code === "STORAGE_ROOT_OVERLAP",
      );
      assert.equal(existsSync(lockPath(f, id)), false);
      if (nested) assert.equal(existsSync(worktreeRoot), false);
      assert.equal(existsSync(resolve(storageRoot, id)), false);
    } finally { f.cleanup(); }
  }
});

test("rejects a storage root with a symlinked owner chain before locks or artifacts", async () => {
  const f = fixture();
  try {
    const realStorage = resolve(f.root, "real-storage");
    const linkedStorage = resolve(f.root, "linked-storage");
    mkdirSync(realStorage, { mode: 0o700 });
    symlinkSync(realStorage, linkedStorage);
    const id = "symlinked-storage-root";
    await assert.rejects(
      runWorkItem(item(f, id), {
        ...f.options,
        runRoot: resolve(linkedStorage, "runs"),
      }),
      (error) => error instanceof ControllerError && error.code === "STORAGE_ROOT_UNPROVEN",
    );
    assert.equal(existsSync(lockPath(f, id)), false);
    assert.equal(existsSync(resolve(realStorage, "runs")), false);
    assert.equal(existsSync(f.runRoot), false);
    assert.equal(existsSync(f.worktreeRoot), false);
  } finally { f.cleanup(); }
});

test("durably records an admitted setup failure after the artifact directory exists", async () => {
  const f = fixture();
  try {
    writeFileSync(resolve(f.repository, "dirty.txt"), "dirty\n");
    const result = await runWorkItem(item(f, "dirty-source"), f.options);
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "SOURCE_DIRTY");
    assert.equal(result.worktreeRetained, false);
    const persisted = JSON.parse(readFileSync(resolve(f.runRoot, "dirty-source/result.json"), "utf8"));
    assert.equal(persisted.terminalState, "FAILED");
    assert.equal(persisted.code, "SOURCE_DIRTY");
  } finally { f.cleanup(); }
});

test("excludes the same work item id across controller roots", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const first = runWorkItem(item(f, "busy-owner", "sleep:200"), f.options);
    const ownership = JSON.parse(readFileSync(lockPath(f, "busy-owner"), "utf8"));
    assert.equal(ownership.parent.pid, process.pid);
    assert.match(ownership.parent.startTicks, /^\d+$/);
    assert.equal(ownership.parent.executable, currentProcessIdentity().executable);
    assert.ok(Number.isInteger(ownership.child.pid));
    assert.match(ownership.child.startTicks, /^\d+$/);
    assert.equal(ownership.child.executable, currentProcessIdentity().executable);
    await assert.rejects(
      runWorkItem(item(f, "busy-owner"), {
        ...f.options,
        runRoot: resolve(f.root, "other-runs"),
        worktreeRoot: resolve(f.root, "other-worktrees"),
      }),
      (error) => error instanceof ControllerError && error.code === "WORK_ITEM_BUSY",
    );
    assert.equal((await first).terminalState, "SUCCEEDED");
    assert.equal(existsSync(lockPath(f, "busy-owner")), false);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("reclaims a valid lock only after its recorded parent and child identities are stale", async () => {
  const f = fixture();
  const id = "stale-owner";
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const staleParent = { ...currentProcessIdentity(), startTicks: "0" };
    const staleChild = { ...currentProcessIdentity(), startTicks: "1" };
    writeFileSync(lockPath(f, id), `${JSON.stringify(lockRecord(id, staleParent, staleChild))}\n`, { mode: 0o600 });
    const result = await runWorkItem(item(f, id), f.options);
    assert.equal(result.terminalState, "SUCCEEDED");
    assert.equal(existsSync(lockPath(f, id)), false);
    assert.equal(existsSync(`${lockPath(f, id)}.reclaim`), false);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("does not reclaim a stale-parent lock while its recorded child identity is live", async () => {
  const f = fixture();
  const id = "live-child";
  try {
    const staleParent = { ...currentProcessIdentity(), startTicks: "0" };
    const liveChild = currentProcessIdentity();
    writeFileSync(lockPath(f, id), `${JSON.stringify(lockRecord(id, staleParent, liveChild))}\n`, { mode: 0o600 });
    await assert.rejects(
      runWorkItem(item(f, id), f.options),
      (error) => error instanceof ControllerError && error.code === "WORK_ITEM_BUSY",
    );
    assert.equal(existsSync(f.runRoot), false);
  } finally { f.cleanup(); }
});

test("fails closed on a malformed or unproved lock record without reclaiming it", async () => {
  const f = fixture();
  const id = "malformed-owner";
  try {
    writeFileSync(lockPath(f, id), "{}\n", { mode: 0o600 });
    await assert.rejects(
      runWorkItem(item(f, id), f.options),
      (error) => error instanceof ControllerError && error.code === "WORK_ITEM_LOCK_UNPROVEN",
    );
    assert.equal(readFileSync(lockPath(f, id), "utf8"), "{}\n");
    assert.equal(existsSync(f.runRoot), false);
  } finally { f.cleanup(); }
});

test("runs distinct work items concurrently in detached registered worktrees", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItems([
      { ...item(f, "parallel-a", "sleep:250"), allowedPaths: ["parallel-a.txt"] },
      { ...item(f, "parallel-b", "sleep:250"), allowedPaths: ["parallel-b.txt"] },
    ], f.options);
    assert.equal(result.terminalState, "SUCCEEDED");
    assert.deepEqual(result.results.map(({ id }) => id), ["parallel-a", "parallel-b"]);
    assert.deepEqual(result.results.map(({ terminalState }) => terminalState), ["SUCCEEDED", "SUCCEEDED"]);
    const journals = ["parallel-a", "parallel-b"].map((id) =>
      readFileSync(resolve(f.runRoot, id, "states.jsonl"), "utf8").trim().split("\n").map(JSON.parse),
    );
    const intervals = journals.map((states) => ({
      started: Date.parse(states.find(({ state }) => state === "RUNNING").at),
      ended: Date.parse(states.find(({ state }) => state === "SUCCEEDED").at),
    }));
    assert.ok(intervals[0].started < intervals[1].ended && intervals[1].started < intervals[0].ended);
    const registered = execFileSync("git", ["-C", f.repository, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
    });
    for (const id of ["parallel-a", "parallel-b"]) {
      assert.match(registered, new RegExp(`worktree ${resolve(f.worktreeRoot, id)}\\nHEAD [0-9a-f]+\\ndetached`));
    }
    assert.equal(execFileSync("git", ["-C", f.repository, "status", "--porcelain=v1"], { encoding: "utf8" }), "");
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("rejects duplicate batch ids before creating run or worktree artifacts", async () => {
  const f = fixture();
  try {
    await assert.rejects(
      runWorkItems([
        { ...item(f, "duplicate"), allowedPaths: ["one.txt"] },
        { ...item(f, "duplicate"), allowedPaths: ["two.txt"] },
      ], f.options),
      (error) => error instanceof ControllerError && error.code === "DUPLICATE_WORK_ITEM",
    );
    assert.equal(existsSync(f.runRoot), false);
    assert.equal(existsSync(f.worktreeRoot), false);
  } finally { f.cleanup(); }
});

test("bounds batch cardinality before creating run or worktree artifacts", async () => {
  for (const count of [1, 5]) {
    const f = fixture();
    try {
      const items = Array.from({ length: count }, (_, index) => ({
        ...item(f, `cardinality-${index}`),
        allowedPaths: [`cardinality-${index}.txt`],
      }));
      await assert.rejects(
        runWorkItems(items, f.options),
        (error) => error instanceof ControllerError && error.code === "INVALID_BATCH",
      );
      assert.equal(existsSync(f.runRoot), false);
      assert.equal(existsSync(f.worktreeRoot), false);
    } finally { f.cleanup(); }
  }
});

test("rejects equal and ancestor-descendant path ownership before creating artifacts", async () => {
  for (const [leftPath, rightPath] of [
    ["shared", "shared"],
    ["shared", "shared/nested"],
    ["shared/./nested", "shared/nested"],
  ]) {
    const f = fixture();
    try {
      await assert.rejects(
        runWorkItems([
          { ...item(f, "owner-a"), allowedPaths: [leftPath] },
          { ...item(f, "owner-b"), allowedPaths: [rightPath] },
        ], f.options),
        (error) => error instanceof ControllerError && error.code === "PATH_OWNERSHIP_CONFLICT",
      );
      assert.equal(existsSync(f.runRoot), false);
      assert.equal(existsSync(f.worktreeRoot), false);
    } finally { f.cleanup(); }
  }
});

test("joins every admitted item and preserves sibling success after one failure", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItems([
      { ...item(f, "failed-item", "write: forbidden.txt"), allowedPaths: ["owned-a.txt"] },
      { ...item(f, "joined-item", "sleep:200"), allowedPaths: ["owned-b.txt"] },
    ], f.options);
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "BATCH_INCOMPLETE");
    assert.deepEqual(
      result.results.map(({ id, terminalState, code }) => ({ id, terminalState, code })),
      [
        { id: "failed-item", terminalState: "FAILED", code: "PATH_AUTHORITY_DENIED" },
        { id: "joined-item", terminalState: "SUCCEEDED", code: "OK" },
      ],
    );
    assert.equal(existsSync(resolve(f.runRoot, "failed-item/result.json")), true);
    assert.equal(existsSync(resolve(f.runRoot, "joined-item/result.json")), true);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("cancels one batch item without cancelling its sibling", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    const result = await runWorkItems([
      { ...item(f, "cancel-one", "sleep:2000"), allowedPaths: ["cancel-one.txt"] },
      { ...item(f, "finish-other", "sleep:250"), allowedPaths: ["finish-other.txt"] },
    ], { ...f.options, itemSignals: new Map([["cancel-one", abort.signal]]) });
    assert.equal(result.terminalState, "FAILED");
    assert.deepEqual(
      result.results.map(({ terminalState }) => terminalState),
      ["CANCELLED", "SUCCEEDED"],
    );
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("fails closed when the adapter writes outside allowed paths", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItem(item(f, "outside", "write: forbidden.txt"), f.options);
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "PATH_AUTHORITY_DENIED");
    assert.deepEqual(result.forbiddenPaths, ["forbidden.txt"]);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("records parent cancellation as a closed terminal state", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    const result = await runWorkItem(item(f, "cancelled", "sleep:2000"), { ...f.options, signal: abort.signal });
    assert.equal(result.terminalState, "CANCELLED");
    assert.equal(result.code, "CANCELLED_BY_PARENT");
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("captures staged changes against the pinned base", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItem(item(f, "staged", "stage: allowed.txt"), f.options);
    assert.equal(result.terminalState, "SUCCEEDED");
    assert.deepEqual(result.changedPaths, ["allowed.txt"]);
    assert.match(readFileSync(resolve(f.runRoot, "staged/changes.patch"), "utf8"), /fixture:stage: allowed\.txt/);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("rejects adapter commits while preserving their review patch", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItem(item(f, "committed", "commit: allowed.txt"), f.options);
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "COMMIT_AUTHORITY_DENIED");
    assert.deepEqual(result.changedPaths, ["allowed.txt"]);
    assert.match(readFileSync(resolve(f.runRoot, "committed/changes.patch"), "utf8"), /fixture:commit: allowed\.txt/);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("stores untracked file content in the binary review patch", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItem(
      { ...item(f, "untracked", "write: new.txt"), allowedPaths: ["new.txt"] },
      f.options,
    );
    assert.equal(result.terminalState, "SUCCEEDED");
    assert.deepEqual(result.changedPaths, ["new.txt"]);
    const patch = readFileSync(resolve(f.runRoot, "untracked/changes.patch"), "utf8");
    assert.match(patch, /new file mode/);
    assert.match(patch, /fixture:write: new\.txt/);
    const applyWorktree = resolve(f.worktreeRoot, "apply");
    execFileSync("git", ["-C", f.repository, "worktree", "add", "-q", "--detach", applyWorktree, f.head]);
    execFileSync("git", ["-C", applyWorktree, "apply", resolve(f.runRoot, "untracked/changes.patch")]);
    assert.equal(readFileSync(resolve(applyWorktree, "new.txt"), "utf8"), "fixture:write: new.txt\n");
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("does not mutate an immutable result bundle when a run id is reused", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    await runWorkItem(item(f, "success"), f.options);
    const before = readFileSync(resolve(f.runRoot, "success/states.jsonl"), "utf8");
    await assert.rejects(
      runWorkItem(item(f, "success"), f.options),
      (error) => error instanceof ControllerError && error.code === "RUN_EXISTS",
    );
    assert.equal(readFileSync(resolve(f.runRoot, "success/states.jsonl"), "utf8"), before);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("records an already-aborted parent signal as cancellation", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const abort = new AbortController();
    abort.abort();
    const result = await runWorkItem(item(f, "pre-cancelled", "sleep:2000"), { ...f.options, signal: abort.signal });
    assert.equal(result.terminalState, "CANCELLED");
    assert.equal(result.code, "CANCELLED_BY_PARENT");
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("bounds adapters that ignore graceful timeout termination", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItem(
      { ...item(f, "timeout", "ignore-term:5000"), timeoutMs: 100 },
      f.options,
    );
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "ADAPTER_TIMEOUT");
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("does not pass ambient parent environment values to the adapter", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    process.env.CONTROLLER_PRIVATE_SENTINEL = "must-not-cross";
    const result = await runWorkItem(item(f, "environment", "probe-env:CONTROLLER_PRIVATE_SENTINEL"), f.options);
    assert.equal(result.terminalState, "SUCCEEDED");
    assert.deepEqual(
      JSON.parse(readFileSync(resolve(f.runRoot, "environment/adapter.stdout"), "utf8")),
      { wrote: "allowed.txt", probedEnv: null },
    );
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    delete process.env.CONTROLLER_PRIVATE_SENTINEL;
    f.cleanup();
  }
});

test("accepts bounded explicit adapter arguments while retaining their digest", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItem(item(f, "adapter-args"), {
      ...f.options,
      adapterArgs: ["--explicit-fixture-argument", "value"],
    });
    assert.equal(result.terminalState, "SUCCEEDED");
    assert.match(result.adapterArgsSha256, /^[0-9a-f]{64}$/);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("rejects adapter arguments that could replace controller-owned paths before artifacts", async () => {
  for (const reserved of [
    "--launch-file",
    "--prompt-file",
    "--runtime-file",
    "--runtime-root",
    "--supervision-file",
    "--worktree",
  ]) {
    const f = fixture();
    try {
      await assert.rejects(
        runWorkItem(item(f, `reserved-${reserved.slice(2)}`), {
          ...f.options,
          adapterArgs: [reserved, resolve(f.root, "other")],
        }),
        (error) => error instanceof ControllerError && error.code === "AUTHORITY_DENIED",
      );
      assert.equal(existsSync(f.runRoot), false);
      assert.equal(existsSync(f.worktreeRoot), false);
    } finally { f.cleanup(); }
  }
});

test("publishes the exact launch identity consumed by the OpenCode adapter before startup", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const id = "opencode-launch";
    execFileSync("git", ["-C", f.repository, "rm", "-q", "outside-link"]);
    execFileSync("git", ["-C", f.repository, "commit", "-q", "-m", "symlink-free adapter fixture"]);
    const symlinkFreeHead = execFileSync("git", ["-C", f.repository, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const result = await runWorkItem(
      { ...item(f, id), baseRef: symlinkFreeHead, requestedCapabilities: ["read", "write"] },
      {
        ...f.options,
        adapterPath: resolve(here, "adapters/opencode-acp.mjs"),
        adapterArgs: [
          "--opencode-bin", process.execPath,
          "--auth-file", resolve(f.root, "unused-auth.json"),
          "--model", "meta/test-model",
        ],
      },
    );
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "ADAPTER_EXIT_1", JSON.stringify(result));
    const launch = JSON.parse(readFileSync(resolve(f.runRoot, id, "adapter-launch.json"), "utf8"));
    assert.deepEqual(Object.keys(launch).sort(), ["child", "itemId", "parent", "schemaVersion"]);
    assert.equal(launch.schemaVersion, 1);
    assert.equal(launch.itemId, id);
    assert.equal(launch.parent.pid, process.pid);
    assert.ok(Number.isInteger(launch.child.pid));
    const failure = JSON.parse(readFileSync(resolve(f.runRoot, id, "adapter.stderr"), "utf8"));
    assert.match(failure.message, /ENOENT.*unused-auth\.json/);
    assert.doesNotMatch(failure.message, /launch|parent identity/i);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("reaps a validated descendant group and runtime after forced adapter loss", async () => {
  const f = fixture();
  const id = "forced-loss";
  const runtimeFile = resolve(f.runRoot, id, "adapter-runtime.json");
  const runtimeRoot = resolve(f.runRoot, id, "adapter-runtime");
  const launchFile = resolve(f.runRoot, id, "adapter-launch.json");
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const runtimeConfig = openCodeControllerRuntimeConfig({ model: 'meta/test-model',
      binarySha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex') });
    mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
    const parent = currentProcessIdentity();
    const child = { ...parent };
    writeFileSync(launchFile, `${JSON.stringify({ schemaVersion: 1, itemId: id, parent, child })}\n`);
    const forcedProcess = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      forcedLossAdapterSource(runtimeConfig),
      "forced-loss-fixture",
      "--runtime-file", runtimeFile,
      "--runtime-root", runtimeRoot,
      "--worktree", f.repository,
      "--opencode-bin", process.execPath,
      "--launch-file", launchFile,
    ], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, CODEX_CONTROLLER_ALLOWED_PATHS: JSON.stringify(["allowed.txt"]) },
    });
    let stderr = "";
    forcedProcess.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    const forcedExit = await new Promise((resolveExit, rejectExit) => {
      forcedProcess.once("error", rejectExit);
      forcedProcess.once("exit", (code, signal) => resolveExit({ code, signal }));
    });
    assert.deepEqual(forcedExit, { code: null, signal: "SIGKILL" }, stderr);
    const worktreeStatus = lstatSync(f.repository);
    const runtimeRootStatus = lstatSync(runtimeRoot);
    const cleanup = await testOnlyFallbackReapOpenCode(runtimeFile, {
      item: { id, allowedPaths: ["allowed.txt"] },
      parent,
      child,
      runtimeConfig,
      binaryPath: realpathSync(process.execPath),
      worktreePath: f.repository,
      worktreeIdentity: { device: worktreeStatus.dev, inode: worktreeStatus.ino },
      runtimeRoot,
      runtimeRootIdentity: { device: runtimeRootStatus.dev, inode: runtimeRootStatus.ino },
      runtimeSocket: resolve(runtimeRoot, "bridge/meta.sock"),
    });
    assert.deepEqual(
      {
        status: cleanup.status,
        code: cleanup.code,
        termSent: cleanup.termSent,
        killSent: cleanup.killSent,
        remainingMembers: cleanup.remainingMembers,
        socketRemoved: cleanup.socketRemoved,
        runRootRemoved: cleanup.runRootRemoved,
      },
      {
        status: "CONFIRMED_EMPTY",
        code: "ADAPTER_FALLBACK_CLEANUP_COMPLETE",
        termSent: true,
        killSent: true,
        remainingMembers: 0,
        socketRemoved: true,
        runRootRemoved: true,
      },
    );
    assert.equal(existsSync(runtimeRoot), false);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    await forceCleanupRecordedGroup(runtimeFile);
    f.cleanup();
  }
});

test("does not start OpenCode after parent authority is already aborted", async () => {
  const f = fixture();
  const id = "aborted-before-start";
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const abort = new AbortController();
    abort.abort();
    const result = await runWorkItem(
      { ...item(f, id), requestedCapabilities: ["read", "write"] },
      {
        ...f.options,
        adapterPath: resolve(here, "adapters/opencode-acp.mjs"),
        adapterArgs: ["--opencode-bin", process.execPath, "--model", "meta/test-model"],
        signal: abort.signal,
      },
    );
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "ADAPTER_START_AUTHORITY_EXPIRED");
    assert.equal(existsSync(resolve(f.runRoot, id, "adapter.stderr")), false);
    assert.equal(existsSync(resolve(f.runRoot, id, "adapter-launch.json")), false);
    assert.equal(existsSync(resolve(f.runRoot, id, "adapter-runtime.json")), false);
    assert.equal(existsSync(resolve(f.runRoot, id, "adapter-runtime")), false);
    assert.equal(result.adapterFallbackCleanup.code, "ADAPTER_NOT_STARTED");
    assert.equal(existsSync(resolve(f.runRoot, id, "result.json")), true);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("validates OpenCode success, cancellation, and bound prompt-timeout failure", () => {
  const expected = supervisionExpected();
  const success = successfulSupervision(expected);
  assert.equal(validateOpenCodeSupervision(success, expected), "SUCCEEDED");
  const cancelled = structuredClone(success);
  cancelled.mode = "external-cancel";
  cancelled.terminal = {
    outcome: "CANCELLED",
    completeness: "COMPLETE",
    cleanup: "NOT_REQUIRED",
    stopReason: "CANCEL_REQUESTED",
    reason: "CANCELLED_BY_PARENT",
    admissible: false,
  };
  cancelled.cancellation = {
    trigger: { status: "PROVIDER_ACTIVITY_OBSERVED" },
    cancelRequested: true,
    stopIntent: "CANCEL_REQUESTED",
  };
  cancelled.usageCost = null;
  assert.equal(validateOpenCodeSupervision(cancelled, expected), "CANCELLED");
  assert.equal(validateOpenCodeSupervision(timedOutSupervision(expected), expected), "FAILED");
});

test("rejects incomplete OpenCode supervision bounds, cancellation, and cleanup", () => {
  const expected = supervisionExpected();
  const invalid = [
    {
      ...successfulSupervision(),
      bounds: { ...successfulSupervision().bounds, controllerGraceRequiredMs: 134_999 },
    },
    {
      ...successfulSupervision(),
      bounds: { ...successfulSupervision().bounds, promptRequestTimeoutMs: 135_001 },
    },
    { ...successfulSupervision(), mode: "external-cancel" },
    {
      ...successfulSupervision(),
      cleanup: {
        ...successfulSupervision().cleanup,
        providerEgress: { ...successfulSupervision().cleanup.providerEgress, acceptedConnections: 0 },
      },
    },
  ];
  const swapped = structuredClone(successfulSupervision(expected));
  swapped.controllerBinding.itemId = "other-item";
  invalid.push(swapped);
  const swappedPayload = structuredClone(successfulSupervision(expected));
  swappedPayload.containment.networkNamespace.payloadExecutable.sha256 = "0".repeat(64);
  invalid.push(swappedPayload);
  const swappedPayloadGroup = structuredClone(successfulSupervision(expected));
  swappedPayloadGroup.containment.networkNamespace.payloadExecutable.processGroupId += 1;
  invalid.push(swappedPayloadGroup);
  const incompleteCancellation = structuredClone(successfulSupervision());
  incompleteCancellation.mode = "external-cancel";
  incompleteCancellation.terminal = {
    outcome: "CANCELLED",
    completeness: "COMPLETE",
    cleanup: "NOT_REQUIRED",
    stopReason: "CANCEL_REQUESTED",
    reason: "CANCELLED_BY_PARENT",
    admissible: true,
  };
  incompleteCancellation.cancellation = {
    trigger: { status: "PROVIDER_ACTIVITY_OBSERVED" },
    cancelRequested: true,
    stopIntent: "CANCEL_REQUESTED",
  };
  invalid.push(incompleteCancellation);
  const maskedTimeout = timedOutSupervision(expected);
  maskedTimeout.code = "INVALID_TRANSITION";
  invalid.push(maskedTimeout);
  const wrongGreenTimeout = timedOutSupervision(expected);
  wrongGreenTimeout.terminalState = "SUCCEEDED";
  delete wrongGreenTimeout.primaryFailure;
  invalid.push(wrongGreenTimeout);
  const unboundTimeoutRelease = timedOutSupervision(expected);
  unboundTimeoutRelease.release = { released: true, releaseMode: "wire" };
  invalid.push(unboundTimeoutRelease);
  for (const value of invalid) {
    assert.throws(
      () => validateOpenCodeSupervision(value, expected),
      (error) => error instanceof ControllerError && error.code === "ADAPTER_SUPERVISION_INCOMPLETE",
    );
  }
});

test("bounds adapter stdout and records an incomplete failed result", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItem(item(f, "stdout-limit"), {
      ...f.options,
      maxAdapterOutputBytes: 8,
    });
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "ADAPTER_OUTPUT_LIMIT");
    assert.deepEqual(result.adapterOutput.overflowedStreams, ["stdout"]);
    assert.equal(readFileSync(resolve(f.runRoot, "stdout-limit/adapter.stdout")).length, 8);
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("bounds adapter stderr and records an incomplete failed result", async () => {
  const f = fixture();
  try {
    const result = await runWorkItem(item(f, "stderr-limit"), {
      ...f.options,
      maxAdapterOutputBytes: 8,
    });
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "ADAPTER_OUTPUT_LIMIT");
    assert.deepEqual(result.adapterOutput.overflowedStreams, ["stderr"]);
    assert.equal(readFileSync(resolve(f.runRoot, "stderr-limit/adapter.stderr")).length, 8);
  } finally { f.cleanup(); }
});

test('records signal and a private stderr tail reference without copying its contents', async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = '1';
    const result = await runWorkItem(item(f, 'signalled', 'signal: SIGTERM'), f.options);
    assert.equal(result.code, 'ADAPTER_SIGNAL_SIGTERM');
    assert.equal(result.signalDiagnostics.signal, 'SIGTERM');
    assert.equal(result.signalDiagnostics.stderrTail.artifact, 'adapter.stderr');
    assert.equal(result.signalDiagnostics.stderrTail.lengthBytes, Buffer.byteLength('fixture private diagnostic\n'));
    assert.equal(result.signalDiagnostics.stderrTail.captureTruncated, false);
    assert.equal(readFileSync(resolve(f.runRoot, 'signalled/adapter.stderr'), 'utf8'), 'fixture private diagnostic\n');
    assert.doesNotMatch(JSON.stringify(result), /fixture private diagnostic/);
    const persisted = JSON.parse(readFileSync(resolve(f.runRoot, 'signalled/result.json'), 'utf8'));
    assert.deepEqual(persisted.signalDiagnostics, result.signalDiagnostics);
  } finally { delete process.env.CODEX_CONTROLLER_FIXTURE; f.cleanup(); }
});

test("records a spawn error instead of waiting indefinitely for exit", async () => {
  const f = fixture();
  const originalExecPath = process.execPath;
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    process.execPath = resolve(f.root, "missing-node");
    const result = await runWorkItem(item(f, "spawn-error"), f.options);
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "ADAPTER_SPAWN_ENOENT");
  } finally {
    process.execPath = originalExecPath;
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});

test("fails closed instead of following an allowed-path symlink outside the worktree", async () => {
  const f = fixture();
  try {
    process.env.CODEX_CONTROLLER_FIXTURE = "1";
    const result = await runWorkItem(
      { ...item(f, "symlink", "write: outside-link"), allowedPaths: ["outside-link"] },
      f.options,
    );
    assert.equal(result.terminalState, "FAILED");
    assert.equal(result.code, "ADAPTER_EXIT_65");
    assert.equal(readFileSync(resolve(f.root, "outside.txt"), "utf8"), "outside\n");
  } finally {
    delete process.env.CODEX_CONTROLLER_FIXTURE;
    f.cleanup();
  }
});
