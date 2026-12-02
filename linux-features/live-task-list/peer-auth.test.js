"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createNativeMcpPeerAuthority } = require("./peer-auth.js");

test("native MCP witness accepts the real app-server descendant and retires with its socket", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-peer-"));
  const verifier = path.join(root, "peer-witness");
  const build = spawnSync(process.execPath, [path.join(__dirname, "build-peer-witness.mjs"), verifier], { encoding: "utf8" });
  assert.equal(build.status, 0, build.stderr);
  const socketPath = path.join(root, "peer.sock");
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  t.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const accepted = new Promise(resolve => server.once("connection", resolve));
  const child = spawn(process.execPath, ["-e", "require('node:net').connect(process.argv[1]);setInterval(()=>{},1000)", socketPath],
    { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  const socket = await accepted;
  t.after(() => socket.destroy());
  const pipe = { pipePath: socketPath, socketsByClientId: new Map([["1", socket]]), clientIdsBySocket: new Map([[socket, "1"]]) };
  const authority = createNativeMcpPeerAuthority({ verifierPath: verifier });
  const connection = { connection: {}, getLocalProcessId: () => process.pid };
  const signal = new AbortController().signal;
  authority.bind(signal, pipe, { id: '__native_pipe_request_1:"fixture"' });
  const lease = await authority.authenticate({}, connection, signal);
  assert.ok(lease, "kernel peer credentials and process ancestry were verified");
  assert.doesNotThrow(() => lease.assertCurrent());
  assert.equal(await authority.authenticate({}, connection, signal), null, "a pipe binding is single-use");
  authority.dispose();
  assert.throws(() => lease.assertCurrent(), /retired/, "uninstall retires in-flight peer witnesses");
  socket.destroy();
  assert.throws(() => lease.assertCurrent(), /retired/);
  lease.release();
});

test("native MCP witness rejects forged bindings and unrelated process ancestry", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-peer-"));
  const verifier = path.join(root, "peer-witness");
  const build = spawnSync(process.execPath, [path.join(__dirname, "build-peer-witness.mjs"), verifier], { encoding: "utf8" });
  assert.equal(build.status, 0, build.stderr);
  const socketPath = path.join(root, "peer.sock"), server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  t.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const accepted = new Promise(resolve => server.once("connection", resolve));
  const peer = spawn(process.execPath, ["-e", "require('node:net').connect(process.argv[1]);setInterval(()=>{},1000)", socketPath], { stdio: "ignore" });
  const unrelated = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  t.after(() => { peer.kill("SIGKILL"); unrelated.kill("SIGKILL"); });
  const socket = await accepted;
  t.after(() => socket.destroy());
  const pipe = { pipePath: socketPath, socketsByClientId: new Map([["1", socket]]), clientIdsBySocket: new Map([[socket, "1"]]) };
  const authority = createNativeMcpPeerAuthority({ verifierPath: verifier });
  const bad = new AbortController().signal;
  authority.bind(bad, pipe, { id: '__native_pipe_request_2:"fixture"' });
  assert.equal(await authority.authenticate({}, { connection: {}, getLocalProcessId: () => process.pid }, bad), null);
  const foreign = new AbortController().signal;
  authority.bind(foreign, pipe, { id: '__native_pipe_request_1:"fixture"' });
  assert.equal(await authority.authenticate({}, { connection: {}, getLocalProcessId: () => unrelated.pid }, foreign), null);
  const replaced = new AbortController().signal;
  authority.bind(replaced, pipe, { id: '__native_pipe_request_1:"fixture"' });
  pipe.clientIdsBySocket.delete(socket);
  assert.equal(await authority.authenticate({}, { connection: {}, getLocalProcessId: () => process.pid }, replaced), null);
});

test("staged Desktop host reads and updates through a witnessed native MCP request", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-host-"));
  const feature = path.join(root, ".codex-linux/features/live-task-list");
  const features = require("../../scripts/lib/linux-features.js");
  const featuresConfigPath = path.join(root, "features.json");
  fs.writeFileSync(featuresConfigPath, JSON.stringify({ enabled: ["live-task-list"] }));
  const options = { featuresRoot: path.resolve(__dirname, ".."), featuresConfigPath };
  features.stageEnabledLinuxFeatureInstall(root, options);
  const build = spawnSync("bash", [path.join(__dirname, "stage.sh")], { encoding: "utf8",
    env: { ...process.env, SCRIPT_DIR: path.resolve(__dirname, "../.."), INSTALL_DIR: root } });
  assert.equal(build.status, 0, build.stderr);
  features.registerLinuxFeatureStageOutputs(root, options);
  const rebuild = path.join(root, "rebuild"), prebuilt = path.join(rebuild, "prebuilt/task-list-peer-witness");
  fs.mkdirSync(path.dirname(prebuilt), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "build-peer-witness.mjs"), path.join(rebuild, "build-peer-witness.mjs"));
  fs.copyFileSync(path.join(__dirname, "peer-witness.c"), path.join(rebuild, "peer-witness.c"));
  fs.copyFileSync(path.join(feature, "task-list-peer-witness"), prebuilt);
  fs.chmodSync(prebuilt, 0o555);
  const rebuilt = path.join(root, "rebuilt-witness");
  const noCompiler = spawnSync(process.execPath, [path.join(rebuild, "build-peer-witness.mjs"), rebuilt],
    { encoding: "utf8", env: { ...process.env, CC: "/missing/compiler" } });
  assert.equal(noCompiler.status, 0, noCompiler.stderr);
  assert.deepEqual(fs.readFileSync(rebuilt), fs.readFileSync(prebuilt), "updater can reuse the staged verifier");
  const { installTaskListHost } = require(path.join(feature, "host-desktop.js"));
  const host = installTaskListHost({ root: path.join(root, "state"), profile: "test-profile" });
  const socketPath = path.join(root, "peer.sock"), server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  const accepted = new Promise(resolve => server.once("connection", resolve));
  const peer = spawn(process.execPath, ["-e", "require('node:net').connect(process.argv[1]);setInterval(()=>{},1000)", socketPath], { stdio: "ignore" });
  const socket = await accepted;
  t.after(() => { host.uninstall(); socket.destroy(); peer.kill("SIGKILL"); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const pipe = { pipePath: socketPath, socketsByClientId: new Map([["1", socket]]), clientIdsBySocket: new Map([[socket, "1"]]) };
  const connection = { hostId: "local", connection: {}, disposed: false, getLocalProcessId: () => process.pid,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    readThread: async id => ({ id, sessionId: id, parentThreadId: null, source: "vscode", threadSource: null }) };
  host.ingress.observe(connection, { method: "turn/started", params: { threadId: "root", turn: { id: "turn", status: "inProgress" } } });
  async function call(tool, args, callId) {
    const params = { namespace: "codex_app", tool, threadId: "root", turnId: "turn", callId, arguments: args };
    host.ingress.observe(connection, { method: "item/started", params: { threadId: "root", turnId: "turn",
      item: { id: callId, type: "mcpToolCall", server: "codex_app", tool, status: "inProgress", arguments: args } } });
    const signal = new AbortController().signal;
    globalThis.__codexLinuxLiveTaskListBindPipeV1(signal, pipe, { id: '__native_pipe_request_1:"fixture"' });
    return host.ingress.handleMcp(() => connection, { callerSource: "codex", hostId: "local", params }, signal);
  }
  const update = await call("desktop_task_list_update", { expectedGeneration: null, expectedRevision: 0,
    operationId: "operation", operations: [{ type: "add", text: "Test item" }] }, "call-update");
  assert.equal(update.success, true, update.contentItems[0].text);
  const read = await call("desktop_task_list_read", {}, "call-read");
  assert.equal(read.success, true, read.contentItems[0].text);
  assert.equal(JSON.parse(read.contentItems[0].text).items[0].text, "Test item");
});
