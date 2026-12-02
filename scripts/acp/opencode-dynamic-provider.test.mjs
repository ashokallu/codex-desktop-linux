import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startOpenCode2012DynamicDirectKey,
  startOpenCodeDynamicExactHostWriter } from "./opencode-adapter.mjs";

test("a new installed provider is rejected before spawn without a direct-key credential", async () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-dynamic-provider-"));
  try {
    const route = { provider: "owner-provider", model: "owner-provider/model",
      authority: "api.example.com:443", baseURL: "https://api.example.com/v1",
      credential: "direct-key", dynamic: true };
    await assert.rejects(startOpenCode2012DynamicDirectKey({ ...route,
      authFile: join(root, "missing-auth.json"), dbPath: join(root, "missing.db"),
      binary: "/bin/false" }), /no bounded direct-key credential/);
    await assert.rejects(startOpenCode2012DynamicDirectKey({ ...route,
      baseURL: "http://api.example.com/v1", authFile: join(root, "missing-auth.json"),
      dbPath: join(root, "missing.db"), binary: "/bin/false" }),
    /invalid HTTPS endpoint/);
    await assert.rejects(startOpenCodeDynamicExactHostWriter({ ...route,
      modelId: route.model, authFile: join(root, "missing-auth.json"),
      dbPath: join(root, "missing.db"), binary: "/bin/false" }),
    /active recorded clone/);
    await assert.rejects(startOpenCodeDynamicExactHostWriter({ ...route, modelId: route.model,
      authority: "other.example.com:443" }), /invalid HTTPS endpoint/);
  } finally { rmSync(root, { recursive: true }); }
});

test("an installed OAuth-only provider is never claimed as a direct-key route", async () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-dynamic-oauth-"));
  const dbPath = join(root, "opencode.db");
  try {
    execFileSync("/usr/bin/sqlite3", [dbPath,
      `create table credential(integration_id text, active integer, value text);
       insert into credential values('oauth-provider',1,'{"type":"oauth","access":"synthetic"}');`],
    { stdio: "ignore" });
    await assert.rejects(startOpenCode2012DynamicDirectKey({ provider: "oauth-provider",
      model: "oauth-provider/model", authority: "api.example.com:443",
      baseURL: "https://api.example.com/v1", credential: "direct-key", dynamic: true,
      authFile: join(root, "missing-auth.json"), dbPath, binary: "/bin/false" }),
    /uses OAuth/);
  } finally { rmSync(root, { recursive: true }); }
});