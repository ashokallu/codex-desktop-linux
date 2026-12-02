// Discovery-only system installation metadata; this never sends a model prompt.
import os from 'node:os';
import path from 'node:path';
import { inspectSystemCodex } from './host-codex-system.mjs';
import { TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';

const { adapter: ADAPTER_VERSION, cli: CLI_VERSION } = TESTED_ACP_VERSIONS['codex-acp'];

export async function describeCodexCandidate({ home = os.homedir(), env = process.env } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw new TypeError('Codex ACP candidate requires an absolute home path');
  let system = null, problem = null;
  try { system = await inspectSystemCodex({ home, env }); }
  catch (error) { problem = error instanceof Error ? error.message : 'System Codex runtime is unavailable'; }
  const installedVersion = system?.adapterVersion ?? null;
  const cliInstalledVersion = system?.cliVersion ?? null;
  const drift = system && (installedVersion !== ADAPTER_VERSION || cliInstalledVersion !== CLI_VERSION);
  return Object.freeze({ kind: 'codex-acp', label: 'Codex CLI', eligible: false,
    status: system ? 'not-ready' : 'adapter-missing',
    reason: system ? (drift ? 'System Codex or its ACP adapter differs from the tested version; checking runtime readiness.'
      : 'System Codex and its ACP adapter are present; checking runtime readiness.')
      : `Codex system runtime is unavailable: ${problem}`,
    expectedVersion: ADAPTER_VERSION, installedVersion, cliInstalledVersion,
    components: Object.freeze({
      adapter: Object.freeze({ expectedVersion: ADAPTER_VERSION, installedVersion }),
      cli: Object.freeze({ expectedVersion: CLI_VERSION, installedVersion: cliInstalledVersion, source: 'system' }),
    }),
    modelOptions: Object.freeze([]), modelDiscovery: null, catalogRevision: null, runtimeRevision: null,
    capabilities: Object.freeze({ readOnly: false, isolatedWorktree: false, currentBranch: false }),
  });
}
