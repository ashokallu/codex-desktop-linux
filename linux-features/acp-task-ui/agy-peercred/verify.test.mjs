import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, readlink, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const TEST_DRIVER = fileURLToPath(new URL("./verify-test-driver.c", import.meta.url));

async function identity(pid) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  const namespace = await readlink(`/proc/${pid}/ns/net`);
  return { pid, parent: Number(fields[1]), startTicks: fields[19],
    netInode: namespace.slice(5, -1) };
}

async function acceptedPeer(socketPath) {
  const server = createServer({ allowHalfOpen: true });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  const connection = new Promise((resolve) => server.once("connection", resolve));
  const child = spawn(process.execPath, ["-e", `
    const net = require("node:net");
    const socket = net.connect(process.argv[1]);
    socket.on("error", () => process.exit(2));
    socket.on("connect", () => setInterval(() => {}, 1000));
  `, socketPath], { stdio: "ignore" });
  const peer = await connection;
  assert.ok(Number.isInteger(peer._handle?.fd), "accepted peer must expose a real fd");
  return { server, child, peer };
}

test("kernel Unix credentials, pidfd lifetime, namespace, and real parent lineage", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-peercred-"));
  const binary = path.join(dir, "verify-test");
  const socketPath = path.join(dir, "agy-connect.sock");
  const built = spawnSync("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror",
    TEST_DRIVER, "-o", binary], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
  const { server, child, peer } = await acceptedPeer(socketPath);
  t.after(async () => {
    peer.destroy(); child.kill("SIGTERM");
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const actual = await identity(child.pid);
  const ancestor = await identity(process.pid);
  assert.equal(actual.parent, ancestor.pid);
  const ancestorExe = await readlink(`/proc/${ancestor.pid}/exe`);
  const peerExe = await readlink(`/proc/${actual.pid}/exe`);
  const args = [socketPath, String(actual.pid), actual.startTicks, actual.netInode,
    String(ancestor.pid), ancestor.startTicks, peerExe, ancestorExe];
  const invoke = (values, fd = peer._handle.fd) => spawnSync(binary, values,
    { stdio: ["ignore", "pipe", "pipe", fd], encoding: "utf8" });

  const permitted = invoke(args);
  assert.equal(permitted.status, 0, permitted.stderr);
  assert.deepEqual(JSON.parse(permitted.stdout), { pid: actual.pid,
    startTicks: actual.startTicks, netNamespace: `net:[${actual.netInode}]` });

  const hostAccepted = once(server, "connection");
  const hostSocket = connect(socketPath);
  await once(hostSocket, "connect");
  const [hostPeer] = await hostAccepted;
  assert.ok(Number.isInteger(hostPeer._handle?.fd));
  assert.equal(invoke(args, hostPeer._handle.fd).status, 1,
    "a real same-UID host connector is not the pinned AGY process");
  hostSocket.destroy(); hostPeer.destroy();

  for (const [name, changed] of [
    ["wrong credential PID", { 1: String(ancestor.pid) }],
    ["stale process start", { 2: String(BigInt(actual.startTicks) + 1n) }],
    ["wrong namespace", { 3: String(BigInt(actual.netInode) + 1n) }],
    ["wrong parent lineage", { 4: String(actual.pid) }],
    ["stale parent start", { 5: String(BigInt(ancestor.startTicks) + 1n) }],
    ["wrong peer executable", { 6: "/bin/sh" }],
    ["wrong ancestor executable", { 7: "/bin/sh" }],
    ["wrong listener path", { 0: path.join(dir, "other.sock") }],
  ]) {
    const values = [...args];
    for (const [index, value] of Object.entries(changed)) values[Number(index)] = value;
    assert.equal(invoke(values).status, 1, name);
  }
  assert.equal(invoke(args, 1).status, 1, "stdout is not an accepted Unix socket");
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
  assert.ok(Number.isInteger(peer._handle?.fd), "retain accepted fd after peer exit");
  assert.equal(invoke(args).status, 1, "an exited credential PID is stale");
});
