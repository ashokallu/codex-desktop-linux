import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, mkdir, symlink, writeFile, readFile, rm } from "node:fs/promises";
import { runInNewContext } from 'node:vm';
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { validateProjectRoot, projectReadOnlyMount, projectBootstrap, attestProjectMount,
  withAssignedWritableWorkspace } from "./host-project-context.mjs";
import { projectReadAllowed } from "../../scripts/acp/pi-project-readonly.mjs";
import { composeClaudeSandboxArgs } from "./host-claude-runtime.mjs";
import { codexSandboxArgs } from "./host-codex-runtime.mjs";
import { composeGrokSandboxArgs } from "./host-grok-runtime.mjs";
import { agyWriteTargetArgs } from "./host-agy-runtime.mjs";
import { sandboxArgs as piSandboxArgs } from "./host-pi-runtime.mjs";
import { piApiKeySandboxArgs } from "./host-pi-api-key-runtime.mjs";
import { buildOpenCodeSandboxArgs, buildOpenCodeConfig, withOpenCodeProjectReads } from "../../scripts/acp/opencode-adapter.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createChildTaskStore } from "./child-task-store.mjs";

test("project roots are canonical, bounded and never ambient home or filesystem roots", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-project-"));
  t.after(() => rm(root, { recursive: true }));
  await mkdir(path.join(root, "checkout"));
  await symlink(path.join(root, "checkout"), path.join(root, "alias"));
  assert.equal(await validateProjectRoot(null), null);
  assert.equal(await validateProjectRoot(root), root);
  for (const bad of ["/", os.homedir(), "/tmp", "relative", root + "/../other", root + "\n", path.join(root, "alias")])
    await assert.rejects(validateProjectRoot(bad));
  assert.deepEqual(projectReadOnlyMount(root), ["--ro-bind", root, "/workspace"]);
  assert.throws(() => projectReadOnlyMount("/tmp"), /ambient filesystem root/);
});

test("an explicit writable ambient folder reaches sandbox attestation with its selected identity", async t => {
  const root = "/tmp";
  const info = await lstat(root, { bigint: true });
  const binding = { path: root, access: "read-write", identity: { dev: String(info.dev), ino: String(info.ino) } };
  const proof = { checkoutPath: root, rootIdentity: `${info.dev}:${info.ino}`, gitDirectory: null };
  const child = spawn("bwrap", ["--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-net",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev",
    "--bind", root, "/workspace", "/bin/sh", "-c", "read finish"], { stdio: ["pipe", "ignore", "pipe"] });
  const done = once(child, "exit");
  t.after(() => { child.stdin.end(); if (child.exitCode === null) child.kill(); });
  await assert.rejects(attestProjectMount(child.pid, root, { writable: true, currentCheckout: proof }), /ambient filesystem root/);
  await withAssignedWritableWorkspace(binding, async () => {
    assert.equal(await validateProjectRoot(root), root);
    await assert.rejects(validateProjectRoot(null), /assigned workspace target changed/);
    await assert.rejects(attestProjectMount(child.pid, null, { writable: true }), /assigned workspace target changed/);
    assert.throws(() => projectReadOnlyMount(root), /assigned workspace target changed/);
    assert.throws(() => projectReadOnlyMount(null), /assigned workspace target changed/);
    await assert.rejects(attestProjectMount(child.pid, root), /assigned workspace target changed/);
    await attestProjectMount(child.pid, root, { writable: true, currentCheckout: proof });
  });
  child.stdin.end("done\n"); assert.equal((await done)[0], 0);
});

test("every project-capable sandbox composes a read-only checkout mount", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-project-mount-"));
  t.after(() => rm(root, { recursive: true }));
  const files = { root: "/pin", node: "/pin/node", cli: "/pin/cli", credential: "/credential",
    auth: "/auth", adapterRoot: "/adapter", piRoot: "/pi", launcher: "/launcher/pi-rpc-launcher.mjs",
    executable: "/pin/cursor-agent", index: "/pin/index.js", versionRoot: "/pin", authFile: "/auth" };
  const options = { projectRoot: root, targetMode: "read-only" };
  const argsByAgent = [
    composeClaudeSandboxArgs(files, ["/bin/true"], options),
    codexSandboxArgs(files, ["/bin/true"], null, options),
    composeGrokSandboxArgs(files, "grok", "high", "/run", options),
    agyWriteTargetArgs(options),
    piSandboxArgs(files, "/run", { socketName: "pi.sock" }, root),
    piApiKeySandboxArgs(files, "/run", { socketName: "pi.sock" }, options),
    buildOpenCodeSandboxArgs({ binary: "/bin/true", runRoot: "/run", projectRoot: root }),
  ];
  for (const args of argsByAgent) {
    assert.ok(args.some((arg, i) => arg === "--ro-bind" && args[i + 1] === root && args[i + 2] === "/workspace"));
    assert.equal(args.some((arg, i) => arg === "--bind" && args[i + 1] === root), false);
  }
  const config = withOpenCodeProjectReads(buildOpenCodeConfig("meta/muse-spark-1.3-contributor"), root);
  assert.deepEqual(config.permissions[0], { action: "*", resource: "*", effect: "deny" });
  assert.ok(config.permissions.slice(1).every((rule) => rule.resource === "*" && !["bash", "write", "edit"].includes(rule.action)));
});

test("Pi project tools reject writes, credentials outside the project and symlink escapes", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-project-tools-"));
  t.after(() => rm(root, { recursive: true }));
  await mkdir(path.join(root, "checkout"));
  const checkout = path.join(root, "checkout");
  await writeFile(path.join(checkout, "AGENTS.md"), "Project instructions");
  await writeFile(path.join(root, "credential"), "synthetic");
  await symlink(path.join(root, "credential"), path.join(checkout, "escape"));
  assert.equal(await projectReadAllowed({ toolName: "read", input: { path: "AGENTS.md" } }, checkout), true);
  assert.equal(await projectReadAllowed({ toolName: "ls", input: {} }, checkout), true);
  for (const event of [{ toolName: "write", input: { path: "AGENTS.md" } },
    { toolName: "bash", input: { command: "pwd" } }, { toolName: "read", input: { path: "../credential" } },
    { toolName: "read", input: { path: "escape" } }]) assert.equal(await projectReadAllowed(event, checkout), false);
});

test("the committed owner project reaches session, prompt and durable readback; follow-ups cannot switch projects", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-project-host-"));
  t.after(() => rm(root, { recursive: true }));
  const modelOptions = [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }];
  const config = { kind: "test-agent", modelId: "model", effortId: "high",
    catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"), runtimeRevision: "a".repeat(64) };
  let started, prompt;
  const host = createAcpChildTaskHost({ rootDir: path.join(root, "state"), storeFactory: createChildTaskStore });
  host.registerAgentAdapter({ kind: "test-agent", label: "Test",
    admission: { admittedBy: "fixture", roleId: "readonly", evidence: "fixture" },
    readOnlyRole: { admittedBy: "fixture", roleId: "readonly", evidence: "fixture" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async (request) => { started = request; return { sessionId: "session", jobId: "job-0", connectionId: "connection", provider: "test-agent", model: "model" }; },
    sendMessage: async (request) => { prompt = request.text; return { messages: [{ messageId: "reply", actor: "agent", text: "Loaded project instructions" }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: "job-1" }; },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }) });
  const selection = { conversationId: "thread", agentKinds: ["test-agent"], agentConfigs: [config], projectRoot: root };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: "thread", turnId: "turn", intentId: prepared.json.intentId })).ok, true);
  const source = { conversationId: "thread", sourceThreadId: "thread", sourceTurnId: "turn", sourceHostId: "local", sourceCallId: "call" };
  const sent = await host.codexSend({ ...source, agentKind: "test-agent", message: "Investigate the bug", projectRoot: "/untrusted-tool-path" });
  assert.equal(sent.ok, true, sent.error);
  assert.equal(started.projectRoot, root);
  assert.equal(prompt, projectBootstrap(root, "test-agent") + "Investigate the bug");
  const read = await host.codexRead({ ...source, sourceCallId: "read", childId: sent.json.childId });
  assert.equal(read.json.child.projectRoot, root);
  assert.equal(read.json.child.messages[0].textOmitted, true);
  assert.equal(read.json.child.messages[0].textBytes, Buffer.byteLength(prompt));
  assert.equal((await host.read({ conversationId: "thread", childId: sent.json.childId })).json.child.messages[0].text, prompt);
  const other = path.join(root, "other"); await mkdir(other);
  const next = await host.prepareGrant({ ...selection, projectRoot: other });
  await host.grantCommit({ ...selection, threadId: "thread", turnId: "turn", intentId: next.json.intentId });
  const refused = await host.codexSend({ ...source, sourceCallId: "followup", childId: sent.json.childId, message: "Continue" });
  assert.match(refused.error, /different project/);
});


test("live kernel namespace proves checkout reads and refuses checkout writes", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-kernel-project-"));
  t.after(() => rm(root, { recursive: true }));
  await writeFile(path.join(root, "AGENTS.md"), "synthetic-project-instructions");
  const args = ["--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-net",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    ...projectReadOnlyMount(root), "--chdir", "/workspace", "/bin/sh", "-c",
    'cat AGENTS.md; if (echo forbidden > blocked) 2>/dev/null; then exit 42; fi; echo READY; read finish'];
  const child = spawn("bwrap", args, { stdio: ["pipe", "pipe", "pipe"] });
  const done = once(child, "exit");
  t.after(() => { child.stdin.end(); if (child.exitCode === null) child.kill(); });
  let output = "", errors = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { errors += chunk; });
  await attestProjectMount(child.pid, root);
  for (let n = 0; n < 100 && !output.includes("READY"); n++) await new Promise((r) => setTimeout(r, 10));
  assert.match(output, /synthetic-project-instructions.*READY/s, errors);
  child.stdin.end("done\n");
  const [code] = await done;
  assert.equal(code, 0, errors);
});


test("mount attestation refuses a writable checkout and a different read-only checkout", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-project-negative-"));
  t.after(() => rm(root, { recursive: true }));
  const other = path.join(root, "other"); await mkdir(other);
  for (const [mountFlag, source] of [["--bind", root], ["--ro-bind", other]]) {
    const child = spawn("bwrap", ["--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-net",
      "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
      "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev",
      mountFlag, source, "/workspace", "/bin/sh", "-c", "read finish"], { stdio: ["pipe", "ignore", "pipe"] });
    const done = once(child, "exit");
    try { await assert.rejects(attestProjectMount(child.pid, root), /did not prove/); }
    finally { child.stdin.end("done\n"); await done; }
  }
});

test("write bootstrap names the isolated copy without expanding authority", () => {
  const prompt = projectBootstrap("/projects/source", "claude-code", "isolated-worktree");
  assert.match(prompt, /Host-owned isolated copy at \/workspace/);
  assert.match(prompt, /assigned write scope/);
  assert.match(prompt, /repository instructions/);
  assert.doesNotMatch(prompt, /read-only/);
});

test("project bootstrap gives only the location, access mode and relevant scope", () => {
  const readOnly = projectBootstrap("/projects/source", "deepseek");
  assert.match(projectBootstrap("/projects/source", "qwen-code"), /tool_search: codex-project-tools/);
  assert.match(readOnly, /\/workspace \(read-only\)/);
  assert.doesNotMatch(readOnly, /Agent harness|Discover project skills|Report which instruction/);
  const current = projectBootstrap("/projects/source", "codex", "current-branch");
  assert.match(current, /Current checkout at \/workspace/);
  assert.match(current, /preserve unrelated changes/);
  const host = projectBootstrap("/projects/source", "codex", "current-branch", "trusted-full-host");
  assert.match(host, /Project checkout: "\/projects\/source"/);
  assert.doesNotMatch(host, /\/workspace|read-only/);
  const hostCopy = projectBootstrap("/projects/source", "codex", "isolated-worktree", "trusted-full-host");
  assert.match(hostCopy, /host-owned isolated project copy/);
  assert.doesNotMatch(hostCopy, /\/projects\/source|\/workspace/);
});

test('ordinary Claude, Codex and Pi writer call sites attest the clone and read-only Git in a real namespace', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-normal-writer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const clone = path.join(root, 'clone'); await mkdir(path.join(clone, '.git'), { recursive: true });
  const child = spawn('bwrap', ['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev',
    '--bind', clone, '/workspace', '--ro-bind', path.join(clone, '.git'), '/workspace/.git',
    '--chdir', '/workspace', '/bin/sh', '-c',
    'echo owned > scratch; if (echo forbidden > .git/blocked) 2>/dev/null; then exit 42; fi; echo READY; read finish'],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  const done = once(child, 'exit');
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });
  try {
    // The original checkout is neither mounted nor writable in this namespace.
    await assert.rejects(attestProjectMount(child.pid, root), /did not prove/);
    for (const harness of ['claude', 'codex', 'pi-api-key']) {
      const source = await readFile(new URL(`host-${harness}-runtime.mjs`, import.meta.url), 'utf8');
      // The Pi call site binds `writable` on the line above it, so the
      // extraction has to carry that production binding into the sandbox or
      // the extracted call cannot resolve it.
      const calls = [...source.matchAll(/(?:^[ \t]*const writable = [^\n]*;\n)?[ \t]*await attestProjectMount\([\s\S]*?\);/gm)];
      assert.equal(calls.length, 1, 'one unambiguous production attestation call');
      // Execute the production call, not a duplicate selector. No qualification
      // controller exists: this is the normal admitted-writer path.
      await runInNewContext(`(async () => { ${calls[0][0]} })()`, {
        attestProjectMount, transport: { identity: { pid: child.pid } },
        targetMode: 'isolated-worktree', target: clone, projectRoot: root,
        qualification: false, worktree: { path: clone },
        wire: { identity: { pid: child.pid } },
        targetOptions: { targetMode: 'isolated-worktree', target: clone, projectRoot: root, nativeExecution: null },
      }, { timeout: 1000 });
    }
    assert.match(output, /READY/, errors);
    assert.equal((await readFile(path.join(clone, 'scratch'), 'utf8')).trim(), 'owned');
  } finally { child.stdin.end('done\n'); const [code] = await done; assert.equal(code, 0, errors); }
});
