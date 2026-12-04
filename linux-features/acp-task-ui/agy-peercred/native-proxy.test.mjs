import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const DRIVER = fileURLToPath(new URL("./native-proxy-test-driver.c", import.meta.url));
const SOURCE = fileURLToPath(new URL("./native-proxy.c", import.meta.url));

async function identity(pid) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  const namespace = await readlink(`/proc/${pid}/ns/net`);
  return { pid, parent: Number(fields[1]), startTicks: fields[19],
    netInode: namespace.slice(5, -1) };
}

async function waitForSocket(socketPath) {
  for (let attempt = 0; attempt < 100; ++attempt) {
    try { if ((await lstat(socketPath)).isSocket()) return; }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("native test listener did not appear");
}

const CLIENT = `
  const net = require("node:net");
  process.on("message", ({path, request}) => {
    const peer = net.connect(path);
    let response = "";
    peer.on("connect", () => peer.write(request));
    peer.on("data", (chunk) => { response += chunk.toString("utf8"); });
    peer.on("close", () => process.send({response}));
    peer.on("error", () => process.send({response, error: true}));
  });
`;

function client() {
  return spawn(process.execPath, ["-e", CLIENT],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] });
}

function responseFrom(child, socketPath, request) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("native test peer timed out")), 3000);
    child.once("message", (value) => { clearTimeout(timer); resolve(value); });
    child.send({ path: socketPath, request });
  });
}

async function stopProxy(proxy, socketPath) {
  const exited = once(proxy, "exit");
  proxy.kill("SIGTERM");
  const [code] = await exited;
  assert.equal(code, 0, "owned listener/socket must close on SIGTERM");
  await assert.rejects(lstat(socketPath), { code: "ENOENT" });
}

test("native CONNECT listener owns the accepted fd and checks real Unix peer ancestry", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-native-proxy-"));
  const binary = path.join(dir, "native-proxy-test");
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const productionSyntax = spawnSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra",
    "-Werror", "-fsyntax-only", SOURCE], { encoding: "utf8" });
  assert.equal(productionSyntax.status, 0, productionSyntax.stderr);
  const built = spawnSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra",
    "-Werror", DRIVER, "-o", binary], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
  const unit = spawnSync(binary, ["--unit"], { encoding: "utf8" });
  assert.equal(unit.status, 0, "exact Google authority, public IPv4 and strict CONNECT parser");
  const parent = await identity(process.pid);
  const ancestorExe = await readlink(`/proc/${process.pid}/exe`);
  const request = "CONNECT accounts.google.com:443 HTTP/1.1\r\n" +
    "Host: accounts.google.com:443\r\n\r\n";

  async function scenario(name, override = (args) => args, expected = "closed",
                          peerRequest = request) {
    const root = await mkdtemp(path.join(dir, "root-"));
    await chmod(root, 0o700);
    const socketPath = path.join(root, "agy-connect.sock");
    const child = client();
    const actual = await identity(child.pid);
    const peerExe = await readlink(`/proc/${child.pid}/exe`);
    assert.equal(actual.parent, parent.pid, `${name}: real direct ancestry`);
    const args = [socketPath, String(actual.pid), actual.startTicks, actual.netInode,
      String(parent.pid), parent.startTicks, peerExe, ancestorExe,
      "accounts.google.com:443"];
    const proxy = spawn(binary, override(args), { stdio: ["ignore", "ignore", "pipe"] });
    t.after(() => { child.kill("SIGTERM"); proxy.kill("SIGTERM"); });
    await waitForSocket(socketPath);
    const result = await responseFrom(child, socketPath, peerRequest);
    assert.equal(result.response.includes("502 Bad Gateway"), expected === "502", name);
    assert.equal(result.response.includes("403 Forbidden"), expected === "403", name);
    assert.equal(result.response.includes("200 Connection Established"), false,
      "test binary cannot dial upstream");
    if (expected === "closed") assert.equal(result.response, "", name);
    await stopProxy(proxy, socketPath);
    child.kill("SIGTERM");
    await once(child, "exit");
  }

  await scenario("matching kernel credential and pidfd ancestry reaches the no-network resolver",
    (args) => args, "502");
  await scenario("unobserved Google authority is denied before DNS",
    (args) => args, "403", "CONNECT maps.google.com:443 HTTP/1.1\r\n\r\n");
  await scenario("ambiguous request body framing is denied before DNS",
    (args) => args, "403", request.replace("\r\n\r\n", "\r\nContent-Length: 0\r\n\r\n"));
  await scenario("recycled PID start is denied before DNS",
    (args) => { args[2] = String(BigInt(args[2]) + 1n); return args; }, "closed");
  await scenario("wrong peer executable is denied before DNS",
    (args) => { args[6] = "/bin/sh"; return args; }, "closed");
  await scenario("wrong network namespace is denied before DNS",
    (args) => { args[3] = String(BigInt(args[3]) + 1n); return args; }, "closed");
  await scenario("wrong bwrap ancestor start is denied before DNS",
    (args) => { args[5] = String(BigInt(args[5]) + 1n); return args; }, "closed");

  /* A host process with the same uid is not the expected AGY peer. */
  const root = await mkdtemp(path.join(dir, "root-"));
  const socketPath = path.join(root, "agy-connect.sock");
  const child = client();
  const actual = await identity(child.pid);
  const peerExe = await readlink(`/proc/${child.pid}/exe`);
  const proxy = spawn(binary, [socketPath, String(actual.pid), actual.startTicks,
    actual.netInode, String(parent.pid), parent.startTicks, peerExe, ancestorExe,
    "accounts.google.com:443"], { stdio: "ignore" });
  t.after(() => { child.kill("SIGTERM"); proxy.kill("SIGTERM"); });
  await waitForSocket(socketPath);
  const host = connect(socketPath);
  let response = "";
  host.on("data", (chunk) => { response += chunk.toString("utf8"); });
  host.on("error", () => { /* An accept-time denial may close before connect settles. */ });
  const closed = once(host, "close");
  await once(host, "connect");
  await closed;
  assert.equal(response, "", "same-UID host connector must be denied at accept");
  await stopProxy(proxy, socketPath);
  child.kill("SIGTERM");
  await once(child, "exit");
});

test("the private listener is 0600 from creation, tears down, and keeps an occupied name", { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-life-"));
  const children = [];
  t.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  });
  const binary = path.join(dir, "driver");
  const built = spawnSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", DRIVER, "-o", binary],
    { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);

  async function privateRoot() {
    const root = await mkdtemp(path.join(dir, "root-"));
    await chmod(root, 0o700);
    return { root, socketPath: path.join(root, "agy-connect.sock") };
  }
  // No peer connects, so placeholder process identities are sufficient.
  function launch(socketPath) {
    // The most permissive inherited mask, so the listener alone sets the mode.
    const inherited = process.umask(0);
    try {
      const proxy = spawn(binary, [socketPath, "999999", "1", "1", "999998", "1", "/usr/bin/true",
        "/usr/bin/true", "oauth2.googleapis.com:443"], { stdio: "ignore" });
      children.push(proxy);
      return { proxy, exited: once(proxy, "exit") };
    } finally { process.umask(inherited); }
  }

  const fresh = await privateRoot();
  const running = launch(fresh.socketPath);
  await waitForSocket(fresh.socketPath);
  assert.equal((await lstat(fresh.socketPath)).mode & 0o7777, 0o600);
  // Descriptor 3 stays reserved for the accepted stream.
  await assert.rejects(readlink(`/proc/${running.proxy.pid}/fd/3`), { code: "ENOENT" });
  running.proxy.kill("SIGTERM");
  assert.deepEqual(await running.exited, [0, null]);
  await assert.rejects(lstat(fresh.socketPath), { code: "ENOENT" });
  assert.deepEqual(await readdir(fresh.root), []);

  const occupied = await privateRoot();
  await writeFile(occupied.socketPath, "existing entry", { mode: 0o640 });
  const before = await lstat(occupied.socketPath);
  assert.deepEqual(await launch(occupied.socketPath).exited, [1, null]);
  const after = await lstat(occupied.socketPath);
  assert.deepEqual([after.ino, after.mode], [before.ino, before.mode]);
  assert.equal(await readFile(occupied.socketPath, "utf8"), "existing entry");
});
