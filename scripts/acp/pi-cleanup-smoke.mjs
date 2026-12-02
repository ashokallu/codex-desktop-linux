// Provider-free Pi cleanup regression: repeated cleanup and failure after
// credential projection must leave no owned process or credential-bearing root.
// Exercises the xAI subscription route; requires a fresh owner xAI OAuth login.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const featureRoot = path.resolve("linux-features/acp-task-ui");
const source = readFileSync(path.join(featureRoot, "host-pi-runtime.mjs"), "utf8");
const inventory = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
if (!inventory) throw new Error("Pi staging inventory is missing");
const files = [...inventory.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
const roots = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("codex-pi-acp-")));
const before = roots();
const result = { repeatedCleanup: false, projectedFailureCleanup: false,
  activeSessionPreserved: false, incompleteReapRetry: false,
  adapterRetainedRetry: false, shutdownRetainedRetry: false,
  runtimeUnboundDrain: false,
  noNewCredentialRoots: false };

async function stagedRuntime({ injectFailure = false } = {}) {
  const stage = mkdtempSync(path.join(tmpdir(), "codex-desktop-pi-cleanup-stage-"));
  for (const relative of files) {
    const origin = relative.startsWith("acp/")
      ? path.resolve("scripts", relative) : path.join(featureRoot, relative);
    const destination = path.join(stage, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(origin, destination);
  }
  if (injectFailure) {
    const runtimeFile = path.join(stage, "host-pi-runtime.mjs");
    const runtimeSource = readFileSync(runtimeFile, "utf8");
    const anchor = "await authModule.projectPiXaiCredential({ authFile: authFile ?? f.auth, runRoot });";
    if (runtimeSource.split(anchor).length !== 2) throw new Error("Pi startup failure injection anchor drifted");
    writeFileSync(runtimeFile, runtimeSource.replace(anchor,
      `${anchor}\n      throw new Error("PI_INJECTED_AFTER_CREDENTIAL");`));
  }
  const { createPiProviderFreeCandidateRuntime } = await import(pathToFileURL(path.join(stage,
    "host-pi-runtime.mjs")).href);
  return { stage, runtime: createPiProviderFreeCandidateRuntime({ featureDir: stage,
    providerId: "xai" }) };
}

let first = null;
let second = null;
let retryInstance = null;
let originalReap = null;
let adapter = null;
try {
  first = await stagedRuntime();
  const proof = await first.runtime.verifyRuntime({ fresh: true });
  if (!proof.eligible) throw new Error(proof.reason ?? "Pi provider-free runtime failed");
  const instance = await first.runtime.createConfinedInstance({
    target: "/workspace", modelId: "xai/grok-4.7" });
  const concurrentProof = await first.runtime.verifyRuntime({ fresh: true });
  result.activeSessionPreserved = concurrentProof.eligible === true &&
    instance.transport.closed === false;
  const cleanup = await instance.cleanup();
  const repeated = await instance.cleanup();
  result.repeatedCleanup = cleanup.status === "CONFIRMED_EMPTY" &&
    cleanup.runRootRemoved === true && cleanup.credentialRemoved === true &&
    cleanup.providerEgress?.closed === true && cleanup.providerEgress?.socketRemoved === true &&
    repeated === cleanup;
  retryInstance = await first.runtime.createConfinedInstance({
    target: "/workspace", modelId: "xai/grok-4.7" });
  originalReap = retryInstance.transport.reap.bind(retryInstance.transport);
  retryInstance.transport.reap = async () => ({ status: "UNPROVEN", remainingMembers: 1,
    escalated: false });
  const incomplete = await retryInstance.cleanup();
  retryInstance.transport.reap = originalReap;
  const completed = await retryInstance.cleanup();
  result.incompleteReapRetry = incomplete.status === "UNPROVEN" &&
    incomplete.runRootRemoved === false && completed.status === "CONFIRMED_EMPTY" &&
    completed.runRootRemoved === true && completed.credentialRemoved === true &&
    completed.providerEgress?.closed === true && completed.providerEgress?.socketRemoved === true;
  retryInstance = null;
  const { createPiReadOnlyAdapter } = await import(pathToFileURL(path.join(first.stage,
    "host-pi-adapter.mjs")).href);
  let injectedAdapterCleanup = false;
  adapter = await createPiReadOnlyAdapter({ featureDir: first.stage, providerId: "xai",
    verifyRuntime: first.runtime.verifyRuntime,
    probeModelOptions: first.runtime.probeModelOptions,
    shutdownRuntime: first.runtime.shutdown,
    async createConfinedInstance(request) {
      const owned = await first.runtime.createConfinedInstance(request);
      const realCleanup = owned.cleanup.bind(owned);
      owned.cleanup = async () => {
        if (!injectedAdapterCleanup) {
          injectedAdapterCleanup = true;
          return { status: "UNPROVEN", remainingMembers: 1, runRootRemoved: false,
            credentialRemoved: false, providerEgress: { closed: false, socketRemoved: false } };
        }
        return realCleanup();
      };
      return owned;
    } });
  const discovered = await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  if (!discovered.refreshed || !ready.eligible) throw new Error("Pi cleanup test adapter was not admitted");
  const childId = "pi-cleanup-fault-child";
  const child = await adapter.createSession({ childId, targetMode: "read-only",
    target: "/workspace", selection: { runtimeRevision: proof.runtimeRevision,
      catalogRevision: ready.catalogRevision, modelId: "xai/grok-4.7",
      effortId: "low" } });
  const firstCancel = await adapter.cancel({ childId, sessionId: child.sessionId,
    jobId: child.jobId });
  const pending = await adapter.readinessCheck();
  const secondCancel = await adapter.cancel({ childId, sessionId: child.sessionId,
    jobId: child.jobId });
  result.adapterRetainedRetry = injectedAdapterCleanup &&
    firstCancel.cancelled === false && firstCancel.reconciled === false &&
    pending.eligible === false && pending.status === "cleanup-required" &&
    secondCancel.cancelled === true && secondCancel.reconciled === true;
  injectedAdapterCleanup = false;
  const shutdownChildId = "pi-shutdown-fault-child";
  const shutdownChild = await adapter.createSession({ childId: shutdownChildId,
    targetMode: "read-only", target: "/workspace",
    selection: { runtimeRevision: proof.runtimeRevision,
      catalogRevision: ready.catalogRevision, modelId: "xai/grok-4.7",
      effortId: "low" } });
  const unbound = await first.runtime.createConfinedInstance({ target: "/workspace",
    modelId: "xai/grok-4.7" });
  const [shutdownRetry, unboundCleanup] = await Promise.all([
    adapter.shutdown(), unbound.cleanup()]);
  result.shutdownRetainedRetry = injectedAdapterCleanup &&
    shutdownRetry.confirmedEmpty === true &&
    shutdownRetry.cleanedChildIds.includes(shutdownChildId) &&
    shutdownRetry.remainingChildIds.length === 0 && shutdownChild.sessionId.length > 0;
  result.runtimeUnboundDrain = shutdownRetry.runtimeConfirmedEmpty === true &&
    shutdownRetry.remainingRuntimeInstances === 0 &&
    unboundCleanup.status === "CONFIRMED_EMPTY" && unboundCleanup.runRootRemoved === true;
  second = await stagedRuntime({ injectFailure: true });
  const rejected = await second.runtime.verifyRuntime({ fresh: true });
  result.projectedFailureCleanup = rejected.eligible === false &&
    rejected.reason === "PI_INJECTED_AFTER_CREDENTIAL";
} catch (error) {
  result.error = error instanceof Error ? error.message : "Pi cleanup smoke failed";
} finally {
  if (adapter) { try { await adapter.shutdown(); } catch {} }
  if (retryInstance) {
    if (originalReap) retryInstance.transport.reap = originalReap;
    try { await retryInstance.cleanup(); } catch {}
  }
  if (first) rmSync(first.stage, { recursive: true, force: false });
  if (second) rmSync(second.stage, { recursive: true, force: false });
  result.noNewCredentialRoots = [...roots()].every((root) => before.has(root));
}
process.stdout.write(`${JSON.stringify(result)}\n`);
if (!result.repeatedCleanup || !result.projectedFailureCleanup ||
    !result.activeSessionPreserved || !result.incompleteReapRetry ||
    !result.adapterRetainedRetry || !result.shutdownRetainedRetry ||
    !result.runtimeUnboundDrain ||
    !result.noNewCredentialRoots)
  process.exitCode = 1;
