import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { createOpenCodeRegisteredAdapter } from "./host-runtime.mjs";

test("an ACP-advertised model routes through its provider without a per-model allowlist", async () => {
  const root = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "opencode-catalog-"));
  try {
    const featureDir = path.join(root, "feature");
    await mkdir(path.join(featureDir, "acp"), { recursive: true });
    for (const file of ["host-opencode-adapter.mjs", "host-opencode-extended-adapter.mjs",
      "host-opencode-oauth-adapter.mjs", "host-catalog-lease.mjs"]) {
      await cp(path.resolve("linux-features/acp-task-ui", file), path.join(featureDir, file));
    }
    await writeFile(path.join(featureDir, "acp/opencode-adapter.mjs"),
      "export async function waitForOpenCodeSessionConfig(_core, job) { return job; }\n");
    await writeFile(path.join(featureDir, "acp/core.mjs"), `
      export class AcpControlCore {
        async initialize() {}
        async createSession() { return this.job = { jobId: 'j', sessionId: 's', configSelections: [
          { id: 'mode', type: 'select', options: [{ value: 'readonly-contributor' }] },
          { id: 'model', type: 'select', options: [{ value: 'opencode-go/new-model' }] },
          { id: 'effort', type: 'select', options: [{ value: 'high' }] }] }; }
        async setConfigOption(_job, id, value) { this.job.configSelections.find(x => x.id === id).currentValue = value; return this.job; }
        async release() { return { released: true }; } shutdown() {}
      }
      export function appendSessionUpdate() {}
    `);
    const { createOpenCodeExtendedMultiReadOnlyAdapter } = await import(pathToFileURL(
      path.join(featureDir, "host-opencode-extended-adapter.mjs")).href);
    const seed = "opencode-go/deepseek-v4.1-flash", selected = "opencode-go/new-model";
    const revision = "a".repeat(64);
    const proof = { eligible: true, adapterVersion: "2.2.5", cliVersion: "2.2.5",
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
      runtimeRevision: revision };
    let openedModel;
    const runtime = { prerequisite: { modelId: seed, connectAuthority: "opencode.ai:443" },
      verifyRuntime: async () => proof,
      probeModelOptions: async () => ({ runtimeRevision: revision,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
        modelOptions: [seed, selected].map(id => ({ id, label: id,
          effortOptions: [{ id: "high", label: "High" }] })) }),
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async ({ modelId }) => {
        openedModel = modelId;
        return { version: "2.2.5", transport: {},
          attestContainment: async () => ({ workspace: "synthetic-empty-repository-readonly",
            repositoryMounted: false, directNetwork: "unavailable", tools: "denied", permissions: "denied",
            providerEgress: { closed: false, connectAuthority: "opencode.ai:443" } }),
          cleanup: async () => ({ status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: false,
            runRootRemoved: true, providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } }) };
      },
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
    };
    const extended = await createOpenCodeExtendedMultiReadOnlyAdapter({ featureDir,
      existingRoutes: [{ modelId: seed, authority: "opencode.ai:443", providerWide: true,
        runtimeRevision: revision, runtime }] });
    const adapter = createOpenCodeRegisteredAdapter(extended);
    assert.deepEqual(adapter.providerOptions().map((provider) => provider.id), ["opencode-go"]);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.deepEqual(ready.modelOptions.map(model => model.id), [seed, selected]);
    const selection = { modelId: selected, effortId: "high", runtimeRevision: ready.runtimeRevision,
      catalogRevision: ready.catalogRevision };
    const session = await adapter.createSession({ childId: "child", targetMode: "read-only",
      target: "/workspace", selection });
    assert.equal(openedModel, selected);
    assert.equal(session.model, selected);
    await assert.rejects(adapter.createSession({ childId: "other", targetMode: "read-only", target: "/workspace",
      selection: { ...selection, modelId: "deepseek/new-model" } }), /route is unavailable/i);
    assert.equal((await adapter.cancel({ childId: "child", sessionId: session.sessionId, jobId: session.jobId })).reconciled, true);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("an OpenCode provider removed from the current listing drops out instead of becoming unavailable", async () => {
  const root = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "opencode-catalog-"));
  try {
    const featureDir = path.join(root, "feature");
    await mkdir(path.join(featureDir, "acp"), { recursive: true });
    for (const file of ["host-opencode-adapter.mjs", "host-opencode-extended-adapter.mjs",
      "host-opencode-oauth-adapter.mjs", "host-catalog-lease.mjs"]) {
      await cp(path.resolve("linux-features/acp-task-ui", file), path.join(featureDir, file));
    }
    await writeFile(path.join(featureDir, "acp/opencode-adapter.mjs"),
      "export async function waitForOpenCodeSessionConfig(_core, job) { return job; }\n");
    await writeFile(path.join(featureDir, "acp/core.mjs"),
      "export class AcpControlCore {}\nexport function appendSessionUpdate() {}\n");
    const { createOpenCodeExtendedMultiReadOnlyAdapter } = await import(pathToFileURL(
      path.join(featureDir, "host-opencode-extended-adapter.mjs")).href);
    const modelId = "opencode-go/configured-model", revision = "b".repeat(64);
    const model = { id: modelId, label: modelId, effortOptions: [{ id: "high", label: "High" }] };
    const proof = { eligible: true, adapterVersion: "2.2.5", cliVersion: "2.2.5",
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
      runtimeRevision: revision };
    let probes = 0;
    const runtime = { prerequisite: { modelId, connectAuthority: "opencode.ai:443" },
      verifyRuntime: async () => proof,
      probeModelOptions: async () => { probes += 1; return { runtimeRevision: revision,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
        modelOptions: [model] }; },
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => { throw new Error("unexpected start"); },
      drainRetainedInstances: async () => ({ confirmedEmpty: true }) };
    let configured = ["opencode-go"];
    const adapter = await createOpenCodeExtendedMultiReadOnlyAdapter({ featureDir,
      getConfiguredProviderIds: () => configured,
      existingRoutes: [{ modelId, authority: "opencode.ai:443", providerWide: true,
        runtimeRevision: revision, runtime }] });
    assert.deepEqual(adapter.providerOptions().map((provider) => provider.id), ["opencode-go"]);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal((await adapter.readinessCheck()).modelOptions[0].id, modelId);
    assert.equal(probes, 1);
    configured = [];
    const removed = await adapter.readinessCheck();
    assert.equal(removed.eligible, false);
    assert.deepEqual(removed.modelOptions, []);
    assert.deepEqual(removed.routeGaps, []);
    assert.doesNotMatch(removed.reason, /opencode-go/);
    assert.deepEqual(adapter.providerOptions(), []);
    assert.equal((await adapter.discoverModelOptions()).refreshed, false);
    assert.equal(probes, 1, "a removed provider is not probed again");
    configured = [{ id: "deepseek", label: "DeepSeek",
      reason: "Installed OpenCode provider catalog does not publish an HTTPS API endpoint for deepseek" }];
    const unsupported = adapter.providerOptions();
    assert.deepEqual(unsupported.map((provider) => provider.id), ["deepseek"]);
    assert.equal(unsupported[0].eligible, false);
    assert.match(unsupported[0].reason, /does not publish an HTTPS API endpoint/);
    assert.equal((await adapter.readinessCheck()).modelOptions[0]?.id, undefined);
    assert.equal(probes, 1, "an unsupported configured provider is not probed");
    configured = ["opencode-go"];
    assert.equal((await adapter.readinessCheck()).modelOptions[0].id, modelId);
    assert.deepEqual(adapter.providerOptions().map((provider) => provider.id), ["opencode-go"]);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
