import { resolveMcodeSystemInstall, MCODE_CLI_VERSION } from './host-mcode-runtime.mjs';
export async function describeMcodeCandidate(options = {}) {
  let version = null, reason = null;
  try {
    const installed = await resolveMcodeSystemInstall(options.home, options.env);
    version = installed.cliVersion;
  } catch (error) { reason = error?.message ?? 'Mcode system executable is unavailable'; }
  return { kind: 'mcode', label: 'MiniMax Code', eligible: false,
    status: version ? 'not-ready' : 'cli-missing', expectedVersion: MCODE_CLI_VERSION,
    installedVersion: version, cliInstalledVersion: version,
    components: { adapter: { expectedVersion: null, installedVersion: null },
      cli: { expectedVersion: MCODE_CLI_VERSION, installedVersion: version } },
    modelOptions: [], catalogRevision: null, runtimeRevision: null,
    reason: version ? 'Official Mcode ACP is installed; checking runtime readiness'
      : reason,
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false } };
}
