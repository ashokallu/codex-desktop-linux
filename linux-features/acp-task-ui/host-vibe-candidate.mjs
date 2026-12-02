// Discovery descriptor for the system-installed Mistral Vibe ACP command.
import { VIBE_ACP_KIND, VIBE_ACP_LABEL, VIBE_ACP_CLI_VERSION, vibeModelOptions } from './host-vibe-catalog.mjs';
import { inspectSystemVibe } from './host-vibe-system.mjs';

export async function describeVibeCandidate({ home, env } = {}) {
  let installed = null, reason = null;
  try { installed = await inspectSystemVibe({ home, env }); }
  catch (error) { reason = error?.message ?? 'Vibe system executable is unavailable'; }
  const incomplete = reason === 'VIBE_SYSTEM_INSTALLATION_INCOMPLETE';
  const version = installed?.version ?? null;
  return { kind: VIBE_ACP_KIND, label: VIBE_ACP_LABEL, eligible: false,
    status: installed ? 'not-ready' : incomplete ? 'runtime-invalid' : 'cli-missing',
    expectedVersion: VIBE_ACP_CLI_VERSION, installedVersion: version, cliInstalledVersion: version,
    components: { adapter: { expectedVersion: VIBE_ACP_CLI_VERSION, installedVersion: version },
      cli: { expectedVersion: VIBE_ACP_CLI_VERSION, installedVersion: version } },
    modelOptions: [], catalogRevision: null, runtimeRevision: null,
    reason: installed ? 'System Vibe ACP is installed; checking runtime readiness' : incomplete
      ? 'The installed Vibe package is incomplete. Reinstall it and retry the agent.' : reason,
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false } };
}

export function observedModelOptions(models) { return vibeModelOptions(models); }
