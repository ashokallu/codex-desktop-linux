import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createOpenCode2012RouteRuntime } from "./host-opencode-runtime.mjs";

const MODEL = "openrouter/test/model";

test("OpenRouter CLI-listed route can create a confined session without a signed model record", async () => {
  const featureRoot = path.resolve("linux-features/acp-task-ui");
  const source = readFileSync(path.join(featureRoot, "host-opencode-runtime.mjs"), "utf8");
  const body = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
  assert.ok(body);
  const files = [...body.matchAll(/(["'])([^"']+)\1/g)].map((match) => match[2]);
  const stage = mkdtempSync(path.join(os.tmpdir(), "codex-desktop-opencode-openrouter-exp-"));
  const home = path.join(stage, "home");
  let runtime;
  try {
    for (const relative of files) {
      const original = relative.startsWith("acp/")
        ? path.resolve("scripts", relative) : path.join(featureRoot, relative);
      const destination = path.join(stage, relative);
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(original, destination);
    }
    const database = path.join(home, ".local/share/opencode/opencode.db");
    mkdirSync(path.dirname(database), { recursive: true, mode: 0o700 });
    execFileSync("/usr/bin/sqlite3", [database,
      `CREATE TABLE credential(integration_id TEXT, active INTEGER, value TEXT);
       INSERT INTO credential VALUES('openrouter', 1, '{"type":"key","key":"synthetic-fixture"}');`],
    { stdio: "ignore" });
    chmodSync(database, 0o600);
    assert.throws(() => createOpenCode2012RouteRuntime({ featureDir: stage,
      home, modelId: MODEL, listedModelIds: ["openrouter/other/model"] }), /configured provider route/);
    runtime = createOpenCode2012RouteRuntime({ featureDir: stage,
      home, modelId: MODEL, listedModelIds: [MODEL] });
    assert.equal(runtime.prerequisite.connectAuthority, "openrouter.ai:443");
    assert.equal(runtime.prerequisite.candidateOnly, true);
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, true, proof.reason);
    const options = await runtime.probeModelOptions();
    assert.equal(options.modelOptions.length, 1);
    assert.equal(options.modelOptions[0].id, MODEL);
    assert.equal(options.modelDiscovery.source, "acp-session-config-experimental");
    assert.equal(options.liveVerified, false);
    const instance = await runtime.createConfinedInstance({ target: "/workspace", modelId: MODEL });
    instance.transport.close();
    const cleanup = await instance.cleanup();
    assert.equal(cleanup.runRootRemoved, true);
    assert.equal((await runtime.drainRetainedInstances()).confirmedEmpty, true);
  } finally {
    if (runtime) {
      const drained = await runtime.drainRetainedInstances();
      if (!drained.confirmedEmpty) {
        throw new Error("OpenRouter experimental test retains an unconfirmed ACP process");
      }
    }
    rmSync(stage, { recursive: true, force: false });
  }
});
