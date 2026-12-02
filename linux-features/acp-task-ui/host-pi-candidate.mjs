// Discovery-only Pi candidate. Model choices come from the installed adapter.
import os from 'node:os';
import path from 'node:path';
import { inspectSystemPi,
  PI_TESTED_ADAPTER_VERSION as EXPECTED_ADAPTER_VERSION,
  PI_TESTED_CLI_VERSION as EXPECTED_CLI_VERSION } from './host-pi-system.mjs';

export async function describePiCandidate(options = {}) {
  const home = typeof options.home === 'string' && path.isAbsolute(options.home) ? options.home : os.homedir();
  let system = null, problem = null;
  try { system = await inspectSystemPi({ home, env: options.env ?? process.env }); }
  catch (error) { problem = error instanceof Error ? error.message : 'System Pi runtime is unavailable'; }
  const installedVersion = system?.adapterVersion ?? null;
  const cliInstalledVersion = system?.cliVersion ?? null;
  const drift = system && (installedVersion !== EXPECTED_ADAPTER_VERSION || cliInstalledVersion !== EXPECTED_CLI_VERSION);
  return Object.freeze({
    kind: 'pi', label: 'Pi', eligible: false,
    status: system ? 'not-ready' : 'adapter-missing',
    reason: system ? (drift ? 'System Pi or its ACP adapter differs from the tested version; checking runtime readiness.'
      : 'System Pi and its ACP adapter are present; checking runtime readiness.')
      : `Pi system runtime is unavailable: ${problem}`,
    expectedVersion: EXPECTED_ADAPTER_VERSION, installedVersion,
    cliInstalledVersion,
    components: Object.freeze({
      adapter: Object.freeze({ expectedVersion: EXPECTED_ADAPTER_VERSION, installedVersion }),
      cli: Object.freeze({ expectedVersion: EXPECTED_CLI_VERSION, installedVersion: cliInstalledVersion }),
    }),
    modelOptions: Object.freeze([]), modelDiscovery: null, catalogRevision: null, runtimeRevision: null,
    capabilities: Object.freeze({ readOnly: false, isolatedWorktree: false, currentBranch: false }),
  });
}
