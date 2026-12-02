// Runs only inventory and model-discovery routes, never a prompt or login.
import { pathToFileURL } from "node:url";
import path from "node:path";

export const CATALOG_AGENT_KINDS = Object.freeze([
  "agy", "claude-code", "codex-acp", "deepseek", "grok-build", "mcode", "qwen-code", "mimo", "muse", "opencode", "pi", "vibe",
]);
const nonempty = (value) => typeof value === "string" && value.trim() !== "";
const boundedText = (value) => typeof value === "string" ? value.slice(0, 512) : null;
const STARTUP_RETRY_MESSAGE = "This agent is still starting; try again when its readiness check finishes";
const STARTUP_RETRY_LIMIT = 60;

export async function readSettledInventory(router, { projectRoot, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await router.route("eligibleAgents", projectRoot ? { projectRoot } : {});
    const pending = response?.ok === true && Array.isArray(response.json?.agents) && response.json.agents.some(row =>
      row.kind === "opencode" && row.eligible !== true &&
      /OpenCode (?:selected )?route readiness check is (?:still )?pending/.test(row.reason ?? ""));
    if (!pending || attempt === 2) return response;
    // Join the existing bounded proof work; do not rediscover, relogin or accept an old positive result.
    await wait(1000);
  }
}

export function localIsoTimestamp(value) {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const pad = (number, width = 2) => String(number).padStart(width, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

export function catalogAgent(row, discovery) {
  const models = new Map();
  for (const model of Array.isArray(row?.availableModelCatalog) ? row.availableModelCatalog : []) {
    if (!nonempty(model?.id)) continue;
    models.set(model.id, { slug: model.id, label: boundedText(model.label) ?? model.id,
      reasoningEfforts: null, effortStatus: "unknown", selectable: false,
      verificationStatus: "informational", source: "host-informational-catalog" });
  }
  for (const model of Array.isArray(row?.modelOptions) ? row.modelOptions : []) {
    if (!nonempty(model?.id)) continue;
    const efforts = Array.isArray(model.effortOptions)
      ? model.effortOptions.filter((effort) => typeof effort?.id === "string")
        .map((effort) => ({ id: effort.id, label: boundedText(effort.label) ?? effort.id })) : [];
    const known = efforts.length > 0;
    models.set(model.id, { slug: model.id, label: boundedText(model.label) ?? model.id,
      reasoningEfforts: known ? efforts : null, effortStatus: known ? "advertised" : "unknown",
      selectable: row.eligible === true && known && discovery === "refreshed",
      verificationStatus: boundedText(model.verificationStatus) ?? "not-individually-verified",
      source: "host-model-options" });
  }
  return {
    agent: row.kind,
    status: boundedText(row.status) ?? "unavailable",
    eligible: row.eligible === true,
    discovery,
    freshness: discovery === "refreshed" ? "freshly-discovered" : "cached-or-unverified",
    catalogRevision: boundedText(row.catalogRevision),
    runtimeRevision: boundedText(row.runtimeRevision),
    observedAt: localIsoTimestamp(row.modelDiscovery?.observedAt ?? row.availableModelCatalogObservedAt),
    capabilities: {
      readOnly: row.capabilities?.readOnly === true,
      isolatedWorktree: row.capabilities?.isolatedWorktree === true,
    },
    models: [...models.values()].sort((a, b) => a.slug.localeCompare(b.slug)),
  };
}

export function catalogEnvelope(agents, generatedAt) {
  return { version: 1, generatedAt: localIsoTimestamp(generatedAt), source: "host-inventory-and-model-discovery",
    scope: "enabled and paused ACP agents for this project, independent of the current turn grant",
    authority: "reference only; model visibility, selectable status and write capability are not turn grants or admission proofs",
    unknownEfforts: "null means the host did not advertise reasoning efforts; do not substitute an empty effort or guess",
    agents };
}

export async function discoverCouncilCatalog(router, { projectRoot, now = () => new Date(),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)), onProgress = () => {} } = {}) {
  if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) throw new Error("an exact project root is required");
  const before = await router.route("eligibleAgents", { projectRoot });
  if (before?.ok !== true && typeof before?.error === "string" && before.error.startsWith("ACP agent config:"))
    throw new Error("project agent configuration unavailable");
  if (before?.ok !== true || !Array.isArray(before?.json?.agents)) throw new Error("host inventory unavailable");
  const observedStates = before.json.agentStates;
  if (!observedStates || typeof observedStates !== "object" || CATALOG_AGENT_KINDS.some(kind =>
      !["enabled", "disabled", "paused"].includes(observedStates[kind])))
    throw new Error("project agent configuration unavailable");
  const states = { ...observedStates };
  const kindsWithState = state => CATALOG_AGENT_KINDS.filter(kind => states[kind] === state);
  onProgress({ phase: "plan", enabled: kindsWithState("enabled"), paused: kindsWithState("paused"),
    disabled: kindsWithState("disabled") });
  const discoveries = new Map();
  const remaining = kindsWithState("enabled");
  let inventory = before, waiting = false;
  while (remaining.length) {
    const ready = remaining.filter(kind => !inventory.json.agents.some(row =>
      row?.kind === kind && row.status === "startup-pending"));
    if (!ready.length && inventory.json.startupPending === true) {
      if (!waiting) { onProgress({ phase: "waiting", kinds: [...remaining] }); waiting = true; }
      await wait(500);
      inventory = await router.route("eligibleAgents", { projectRoot });
      if (inventory?.ok !== true || !Array.isArray(inventory.json?.agents)) throw new Error("host inventory unavailable");
      if (!inventory.json.agentStates || CATALOG_AGENT_KINDS.some(kind => inventory.json.agentStates[kind] !== states[kind]))
        throw new Error("project agent configuration changed during discovery");
      continue;
    }
    // Refresh independent ready agents together, while bounding process and
    // provider load. A stale pending row gets one real refresh, not an endless wait.
    const batch = (ready.length ? ready : [remaining[0]]).slice(0, 3);
    for (const kind of batch) remaining.splice(remaining.indexOf(kind), 1);
    waiting = false;
    await Promise.all(batch.map(async kind => {
      onProgress({ phase: "checking", kind, operation: kind === "grok-build" ? "login-and-models" : "models" });
      try {
        // Grok's live-login recheck is also its adapter-registration path. It
        // verifies the existing owner login; it never starts a prompt or login.
        const action = kind === "grok-build" ? "refreshAgentAuth" : "refreshAgentModels";
        let response = await router.route(action, { kind, projectRoot });
        // The inventory can expose a ready adapter before its family leaves
        // startup. Only the host's explicit startup refusal can be retried.
        for (let attempt = 0; response?.ok === false && response.error === STARTUP_RETRY_MESSAGE &&
          attempt < STARTUP_RETRY_LIMIT; attempt++) {
          await wait(500);
          response = await router.route(action, { kind, projectRoot });
        }
        discoveries.set(kind, response?.ok === true ? "refreshed" : "unavailable");
      } catch { discoveries.set(kind, "failed"); }
      onProgress({ phase: "result", kind, status: discoveries.get(kind) });
    }));
  }
  const after = await readSettledInventory(router, { projectRoot, wait });
  if (after?.ok !== true || !Array.isArray(after?.json?.agents)) throw new Error("refreshed host inventory unavailable");
  if (!after.json.agentStates || CATALOG_AGENT_KINDS.some(kind => after.json.agentStates[kind] !== states[kind]))
    throw new Error("project agent configuration changed during discovery");
  const agents = CATALOG_AGENT_KINDS.filter(kind => states[kind] !== "disabled").map((kind) => {
    const rows = after.json.agents.filter((row) => row?.kind === kind);
    const row = rows.length === 1 ? rows[0] : { kind, eligible: false,
      status: rows.length ? "ambiguous-inventory" : "not-configured", modelOptions: [] };
    return catalogAgent(row, states[kind] === "paused" ? "paused" : discoveries.get(kind));
  });
  return catalogEnvelope(agents, now());
}

async function workerMain() {
  const [featureDir, rootDir, projectRoot] = process.argv.slice(2);
  // Catalog probes own this temporary router and must not inherit unrelated
  // child-session cleanup obligations from the running Desktop host.
  process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = rootDir;
  let router;
  let catalog;
  let failure = null;
  let interrupted = false;
  let shutdownPromise;
  const shutdown = () => shutdownPromise ??= (async () => {
    try { return (await router?.shutdown({ deadlineMs: 5000 }))?.confirmedEmpty === true; }
    catch { return false; }
  })();
  const finish = (message, code) => {
    if (process.connected) process.send(message, () => { process.disconnect(); process.exit(code); });
    else process.exit(code);
  };
  const onSignal = () => {
    interrupted = true;
    void shutdown().then((confirmedEmpty) => finish({ ok: false,
      error: "catalog discovery interrupted", cleanupConfirmed: confirmedEmpty }, 1));
  };
  process.once("SIGTERM", onSignal); process.once("SIGINT", onSignal);
  try {
    const module = await import(pathToFileURL(path.join(featureDir, "host-runtime.mjs")).href);
    router = await module.createAcpChildTaskRouter({ featureDir, rootDir, projectRoot, requireProjectAgentConfig: true });
    if (!interrupted) catalog = await discoverCouncilCatalog(router, { projectRoot, onProgress: event => {
      if (process.connected) process.send({ type: "progress", event });
    } });
  } catch (error) {
    const known = ["host inventory unavailable", "refreshed host inventory unavailable",
      "project agent configuration unavailable", "project agent configuration changed during discovery"];
    failure = known.includes(error?.message) ? error.message : "catalog discovery failed";
  }
  if (interrupted) return;
  const confirmedEmpty = await shutdown();
  if (interrupted) return;
  process.off("SIGTERM", onSignal); process.off("SIGINT", onSignal);
  if (failure || !confirmedEmpty) {
    finish({ ok: false, cleanupConfirmed: confirmedEmpty,
      error: failure ?? "catalog router cleanup was not confirmed" }, 1);
  } else finish({ ok: true, catalog, cleanupConfirmed: true }, 0);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await workerMain();
