import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgyNamespaceCallbackRelay } from "./host-agy-namespace-relay.mjs";

const STATE = "opaque-namespace-state-1234567890";
const CODE = "synthetic-code";

function serverProcess() {
  const code = `const http=require('node:http');const server=http.createServer((q,r)=>{
    if(q.url.startsWith('/?code=synthetic-code&state=')){
      r.writeHead(302,{Location:'/done'});r.end('secret-response');
    }else{r.writeHead(400);r.end();}
  });server.listen(0,'127.0.0.1',()=>process.stdout.write(String(server.address().port)+'\\n'));`;
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let printed = "";
    child.stdout.on("data", (chunk) => {
      printed += chunk;
      const end = printed.indexOf("\n");
      if (end >= 0) resolve({ child, port: Number(printed.slice(0, end)) });
    });
    child.once("error", reject);
    child.once("exit", () => reject(new Error("synthetic callback process exited before listening")));
  });
}

async function startTicks(pid) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[19];
}

function callback(socketPath, host, route, method = "GET") {
  return new Promise((resolve, reject) => {
    const outgoing = request({ socketPath, method, path: route,
      headers: { Host: host }, agent: false }, (incoming) => {
      let body = "";
      incoming.on("data", (chunk) => { body += chunk; });
      incoming.once("end", () => resolve({ status: incoming.statusCode, body }));
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

async function fixture() {
  const bridgeRoot = await mkdtemp(path.join(os.tmpdir(), "agy-namespace-relay-test-"));
  await chmod(bridgeRoot, 0o700);
  const { child, port } = await serverProcess();
  const agentStartTicks = await startTicks(child.pid);
  const binding = { callbackOrigin: `http://127.0.0.1:${port}`,
    callbackPath: "/", state: STATE };
  return { bridgeRoot, child, port, agentStartTicks, binding,
    socketPath: path.join(bridgeRoot, "agy-callback.sock") };
}

async function cleanup(setup, relay) {
  await relay?.close();
  setup.child.kill("SIGTERM");
  await new Promise((resolve) => setup.child.once("exit", resolve));
  await rm(setup.bridgeRoot, { recursive: true });
}

test("one validated Unix callback reaches only the bound AGY-owned loopback listener", async () => {
  const setup = await fixture();
  let relay;
  try {
    relay = new AgyNamespaceCallbackRelay({ bridgeRoot: setup.bridgeRoot,
      binding: setup.binding, agentPid: setup.child.pid,
      agentStartTicks: setup.agentStartTicks, lifetimeMs: 5000, forwardMs: 1000 });
    await relay.start();
    const socket = await lstat(setup.socketPath);
    assert.equal(socket.mode & 0o777, 0o600);
    assert.equal((await callback(setup.socketPath, `127.0.0.1:${setup.port}`,
      `/?code=${CODE}&state=wrong`)).status, 400);
    const accepted = await callback(setup.socketPath, `127.0.0.1:${setup.port}`,
      `/?code=${CODE}&state=${STATE}`);
    assert.equal(accepted.status, 204);
    assert.equal(accepted.body, "");
    assert.deepEqual({ used: relay.status.used, closed: relay.status.closed },
      { used: true, closed: true });
  } finally { await cleanup(setup, relay); }
});

test("simultaneous valid callbacks reserve one use before asynchronous identity checks", async () => {
  const setup = await fixture();
  let relay;
  try {
    relay = new AgyNamespaceCallbackRelay({ bridgeRoot: setup.bridgeRoot,
      binding: setup.binding, agentPid: setup.child.pid,
      agentStartTicks: setup.agentStartTicks, lifetimeMs: 5000, forwardMs: 1000 });
    await relay.start();
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, () =>
      callback(setup.socketPath, `127.0.0.1:${setup.port}`,
        `/?code=${CODE}&state=${STATE}`)));
    assert.equal(attempts.filter((attempt) =>
      attempt.status === "fulfilled" && attempt.value.status === 204).length, 1);
    assert.equal(relay.status.used, true);
  } finally { await cleanup(setup, relay); }
});

test("stale inner AGY identity and non-private bridge root fail before listening", async () => {
  const setup = await fixture();
  try {
    const stale = new AgyNamespaceCallbackRelay({ bridgeRoot: setup.bridgeRoot,
      binding: setup.binding, agentPid: setup.child.pid,
      agentStartTicks: "999999", lifetimeMs: 5000 });
    await assert.rejects(stale.start(), /sandbox callback relay is unavailable/);
    await chmod(setup.bridgeRoot, 0o755);
    const publicRoot = new AgyNamespaceCallbackRelay({ bridgeRoot: setup.bridgeRoot,
      binding: setup.binding, agentPid: setup.child.pid,
      agentStartTicks: setup.agentStartTicks, lifetimeMs: 5000 });
    await assert.rejects(publicRoot.start(), /sandbox callback relay is unavailable/);
    await assert.rejects(lstat(setup.socketPath), { code: "ENOENT" });
  } finally { await cleanup(setup); }
});

test("a different process cannot own the callback port on AGY's behalf", async () => {
  const setup = await fixture();
  const foreign = createServer((_request, response) => response.end("not AGY"));
  await new Promise((resolve) => foreign.listen(0, "127.0.0.1", resolve));
  try {
    const binding = { ...setup.binding,
      callbackOrigin: `http://127.0.0.1:${foreign.address().port}` };
    const relay = new AgyNamespaceCallbackRelay({ bridgeRoot: setup.bridgeRoot,
      binding, agentPid: setup.child.pid, agentStartTicks: setup.agentStartTicks,
      lifetimeMs: 5000 });
    await assert.rejects(relay.start(), /sandbox callback relay is unavailable/);
    await assert.rejects(lstat(setup.socketPath), { code: "ENOENT" });
  } finally {
    await new Promise((resolve) => foreign.close(resolve));
    await cleanup(setup);
  }
});

test("explicit cancellation closes and removes the exact owned Unix socket", async () => {
  const setup = await fixture();
  let relay;
  try {
    relay = new AgyNamespaceCallbackRelay({ bridgeRoot: setup.bridgeRoot,
      binding: setup.binding, agentPid: setup.child.pid,
      agentStartTicks: setup.agentStartTicks, lifetimeMs: 5000 });
    await relay.start();
    await relay.close();
    assert.equal(relay.status.closed, true);
    await assert.rejects(lstat(setup.socketPath), { code: "ENOENT" });
  } finally { await cleanup(setup, relay); }
});
