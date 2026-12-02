// Provider-free system Grok discovery. Presence and version are observations;
// the adapter still checks the actual session and selected access mode.
import os from 'node:os';
import path from 'node:path';
import { CLI_VERSION, inspectSystemGrok } from './host-grok-runtime.mjs';

export async function describeGrokCandidate(options = {}) {
  const home = typeof options.home === 'string' && path.isAbsolute(options.home) ? options.home : os.homedir();
  let installed = null;
  try { installed = await inspectSystemGrok({ home, env: options.env ?? process.env }); } catch {}
  return Object.freeze({
    kind: 'grok-build', label: 'Grok Build', eligible: false,
    status: installed ? 'not-ready' : 'cli-missing',
    reason: installed ? 'System Grok CLI is installed; checking runtime readiness and sign-in.'
      : 'Grok CLI was not found or cannot be executed; install it and make it available on PATH.',
    expectedVersion: null, installedVersion: null, cliInstalledVersion: installed?.cliVersion ?? null,
    components: Object.freeze({
      adapter: Object.freeze({ expectedVersion: null, installedVersion: null }),
      cli: Object.freeze({ expectedVersion: CLI_VERSION, installedVersion: installed?.cliVersion ?? null }),
    }),
    modelOptions: Object.freeze([]), modelDiscovery: null, catalogRevision: null, runtimeRevision: null,
    capabilities: Object.freeze({ readOnly: false, isolatedWorktree: false, currentBranch: false }),
  });
}
