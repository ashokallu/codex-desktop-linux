// Discovery-only system installation metadata; this never sends a model prompt.
import os from 'node:os';
import path from 'node:path';
import { inspectSystemClaude } from './host-claude-system.mjs';
import { TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';

const { adapter: EXPECTED_ADAPTER_VERSION, cli: EXPECTED_CLI_VERSION } = TESTED_ACP_VERSIONS['claude-code'];

export async function describeClaudeCandidate(options = {}) {
  const home = typeof options.home === 'string' && path.isAbsolute(options.home) ? options.home : os.homedir();
  let system = null, problem = null;
  try { system = await inspectSystemClaude({ home, env: options.env ?? process.env }); }
  catch (error) { problem = error instanceof Error ? error.message : 'System Claude runtime is unavailable'; }
  const installedVersion = system?.adapterVersion ?? null;
  const cliInstalledVersion = system?.cliVersion ?? null;
  const drift = system && (installedVersion !== EXPECTED_ADAPTER_VERSION || cliInstalledVersion !== EXPECTED_CLI_VERSION);
  return Object.freeze({
    kind: 'claude-code', label: 'Claude Code', eligible: false,
    status: system ? 'not-ready' : 'adapter-missing',
    reason: system ? (drift ? 'System Claude or its ACP adapter differs from the tested version; checking runtime readiness.'
      : 'System Claude and its ACP adapter are present; checking runtime readiness.')
      : `Claude system runtime is unavailable: ${problem}`,
    expectedVersion: EXPECTED_ADAPTER_VERSION, installedVersion, cliInstalledVersion,
    components: Object.freeze({
      adapter: Object.freeze({ expectedVersion: EXPECTED_ADAPTER_VERSION, installedVersion }),
      cli: Object.freeze({ expectedVersion: EXPECTED_CLI_VERSION, installedVersion: cliInstalledVersion }),
    }),
    modelOptions: Object.freeze([]), modelDiscovery: null, catalogRevision: null, runtimeRevision: null,
    capabilities: Object.freeze({ readOnly: false, isolatedWorktree: false, currentBranch: false }),
  });
}
