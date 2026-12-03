#!/usr/bin/env node
// Provider-free readiness probe for the installed ACP host. It builds the same
// router the Desktop main process builds, lists the agent inventory, runs model
// discovery for the requested kinds through the panel's own route, and lists
// the inventory again. No prompt is sent, no credential is printed, and the
// router is shut down with its cleanup confirmation reported. Run it while the
// Desktop app is closed, on a freshly set-up host, or when a row is missing
// its model choices.
//
// Usage: node scripts/acp/installed-inventory-probe.mjs [--feature-dir <dir>] [--kinds a,b,c] [--json]
//   --feature-dir defaults to the installed feature at
//   /opt/rosterloom/.codex-linux/features/acp-task-ui.
//   --kinds defaults to every kind the inventory reports.
//   --recheck-readiness-timeouts rechecks timed-out agents.

import { pathToFileURL } from "node:url";
import path from "node:path";
import { resolveToolLayout } from "./tool-layout.mjs";
import { readSettledInventory } from "./council-catalog-worker.mjs";

// From a checkout this probes the installed feature when one exists (that is
// what the probe is for); from the installed package it probes itself.
// --feature-dir overrides either.
const layout = resolveToolLayout(import.meta.url, process.argv.slice(2), { preferInstalled: true });

function parseArgs(argv) {
  const options = { featureDir: layout.featureDir, kinds: null, json: false,
    recheckReadinessTimeouts: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--recheck-readiness-timeouts") options.recheckReadinessTimeouts = true;
    else if (arg === "--kinds") {
      options.kinds = String(argv[index + 1] ?? "").split(",").map((item) => item.trim()).filter(Boolean);
      index += 1;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function row(agent) {
  const models = Array.isArray(agent?.modelOptions) ? agent.modelOptions : [];
  return { kind: agent.kind, eligible: agent.eligible === true, status: agent.status ?? null,
    reason: agent.reason ?? null, models: models.length,
    expectedVersion: agent.expectedVersion ?? null, installedVersion: agent.installedVersion ?? null,
    cliInstalledVersion: agent.cliInstalledVersion ?? agent.components?.cli?.installedVersion ?? null,
    capabilities: agent.capabilities ?? null };
}

export function inventoryPassed(report, kinds) {
  return report.router?.available === true && kinds.length > 0 && kinds.every(kind =>
    report.discovery.filter(row => row.kind === kind && row.ok === true).length === 1 &&
    report.after.filter(row => row.kind === kind && row.eligible === true).length === 1) &&
    report.shutdown?.confirmedEmpty === true;
}

// The panel's refresh route performs a fresh per-agent readiness and writer
// check. Recheck only actual inventory timeouts, retaining their original
// rows; an invalid proof or an unrelated unavailable agent is never rescued.
export async function recheckTimedOutReadiness(router, agents, kinds, { timeoutMs = 120_000 } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
    throw new TypeError('Readiness recheck timeout is invalid');
  const result = [...agents], rechecks = [];
  for (const kind of new Set(kinds)) {
    const matches = result.flatMap((agent, index) => agent?.kind === kind ? [index] : []);
    if (matches.length !== 1) continue;
    const index = matches[0], prior = result[index];
    if (prior.eligible === true || prior.status !== 'readiness-check-timed-out') continue;
    const startedAt = Date.now();
    let response, timer, timedOut = false;
    try {
      response = await Promise.race([
        Promise.resolve().then(() => router.route('refreshAgentModels', { kind })).catch(() => null),
        new Promise(resolve => { timer = setTimeout(() => { timedOut = true; resolve(null); }, timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
    const fresh = response?.json?.agent;
    const recovered = response?.ok === true && response?.json?.refreshed === true &&
      fresh?.kind === kind && fresh.eligible === true && fresh.status === 'ready';
    rechecks.push({ kind, prior: row(prior), outcome: recovered ? 'recovered' : timedOut ? 'refresh-timed-out' : 'refresh-failed',
      elapsedMs: Date.now() - startedAt });
    if (recovered) result[index] = fresh;
  }
  return { agents: result, rechecks };
}

async function main() {
  const options = parseArgs(layout.argv);
  const { createAcpChildTaskRouter } = await import(pathToFileURL(`${options.featureDir}/host-runtime.mjs`).href);
  const startedAt = Date.now();
  const router = await createAcpChildTaskRouter({ featureDir: options.featureDir, coreDir: layout.coreDir, readOnlyDiagnostics: true });
  const report = { featureDir: options.featureDir, node: process.version,
    router: { available: router.available === true, reason: router.reason ?? null, ms: Date.now() - startedAt },
    before: [], discovery: [], after: [], shutdown: null };
  try {
    const before = await router.route("eligibleAgents", {});
    report.before = (before?.json?.agents ?? []).map(row);
    const kinds = options.kinds ?? report.before.map((agent) => agent.kind);
    for (const kind of kinds) {
      const t = Date.now();
      const result = await router.route("refreshAgentModels", { kind });
      report.discovery.push({ kind, ok: result?.ok === true, ms: Date.now() - t,
        error: result?.error ?? null, models: result?.json?.modelOptions?.length ?? null });
    }
    const after = await readSettledInventory(router);
    let afterAgents = after?.json?.agents ?? [];
    report.inventoryAfter = afterAgents.map(row);
    if (options.recheckReadinessTimeouts) {
      const rechecked = await recheckTimedOutReadiness(router, afterAgents, kinds);
      afterAgents = rechecked.agents;
      report.readinessTimeoutRechecks = rechecked.rechecks;

    }
    report.after = afterAgents.map(row);
  } finally {
    try { report.shutdown = await router.shutdown(); } catch (error) {
      report.shutdown = { confirmedEmpty: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  process.exitCode = inventoryPassed(report, options.kinds ?? report.before.map(agent => agent.kind)) ? 0 : 1;
  if (options.json) { process.stdout.write(`${JSON.stringify(report)}\n`); return; }
  const pad = (value, width) => String(value ?? "").padEnd(width);
  process.stdout.write(`feature: ${report.featureDir}\nrouter: ${report.router.available ? "available" : `unavailable (${report.router.reason})`} in ${report.router.ms} ms\n\n`);
  process.stdout.write(`${pad("kind", 14)}${pad("discovery", 12)}${pad("ms", 8)}${pad("eligible", 10)}${pad("status", 28)}models  reason\n`);
  for (const agent of report.after) {
    const discovery = report.discovery.find((entry) => entry.kind === agent.kind);
    process.stdout.write(`${pad(agent.kind, 14)}${pad(discovery ? (discovery.ok ? "ok" : "failed") : "skipped", 12)}` +
      `${pad(discovery?.ms ?? "", 8)}${pad(agent.eligible ? "yes" : "no", 10)}${pad(agent.status, 28)}${pad(agent.models, 8)}` +
      `${discovery && !discovery.ok ? discovery.error : agent.reason ?? ""}\n`);
  }
  process.stdout.write(`\nshutdown confirmedEmpty: ${report.shutdown?.confirmedEmpty === true}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log('Usage: installed-inventory-probe.mjs [--feature-dir <dir>] [--core-dir <dir>] [--kinds a,b] [--json] [--recheck-readiness-timeouts]\n' +
      'Provider-free runtime probe; use a checked private TMPDIR. It does not send model prompts.');
  } else main().catch((error) => {
    process.stderr.write(`installed inventory probe failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
