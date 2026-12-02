import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const SOURCE = fileURLToPath(new URL("./host-identity.c", import.meta.url));
const DRIVER = fileURLToPath(new URL("./host-identity-test-driver.c", import.meta.url));

async function identity(pid) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  const namespace = await readlink(`/proc/${pid}/ns/net`);
  return { pid, parent: Number(fields[1]), ticks: fields[19],
    net: namespace.slice(5, -1), exe: await readlink(`/proc/${pid}/exe`) };
}

function idleChild() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
    { stdio: "ignore" });
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

test("native issuer returns exactly one host peer only after pidfd lineage", async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "agy-host-identity-"));
  t.after(async () => { await rm(scratch, { recursive: true, force: true }); });
  const binary = path.join(scratch, "identity-test");
  const syntax = spawnSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror",
    "-fsyntax-only", SOURCE], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const built = spawnSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror",
    DRIVER, "-o", binary], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);

  const parent = await identity(process.pid);
  const first = idleChild();
  t.after(async () => { await stop(first); });
  const agent = await identity(first.pid);
  assert.equal(agent.parent, parent.pid);
  const invoke = (overrides = {}) => spawnSync(binary,
    [String(overrides.pid ?? parent.pid), overrides.ticks ?? parent.ticks,
      overrides.agentExe ?? agent.exe, overrides.parentExe ?? parent.exe],
    { encoding: "utf8" });

  const proved = invoke();
  assert.equal(proved.status, 0, proved.stderr);
  assert.equal(proved.stdout.trim(), `${agent.pid} ${agent.ticks} ${agent.net}`);
  assert.equal(invoke({ ticks: String(BigInt(parent.ticks) + 1n) }).status, 1,
    "recycled bwrap analogue must fail");
  assert.equal(invoke({ agentExe: "/bin/sh" }).status, 1,
    "another executable must fail");
  assert.equal(invoke({ parentExe: "/bin/sh" }).status, 1,
    "another ancestor executable must fail");
  assert.equal(invoke({ pid: agent.pid }).status, 1,
    "the inner AGY process cannot be its own bwrap ancestor");

  const second = idleChild();
  t.after(async () => { await stop(second); });
  assert.equal(invoke().status, 1, "two matching inner agents are ambiguous");
  await stop(second);
  await stop(first);
  assert.equal(invoke().status, 1, "a vanished agent cannot yield a receipt");
});
