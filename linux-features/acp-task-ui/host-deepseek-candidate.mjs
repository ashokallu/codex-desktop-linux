import { resolveDeepSeekSystemInstall, DEEPSEEK_CLI_VERSION } from './host-deepseek-runtime.mjs';
export async function describeDeepSeekCandidate(options = {}) {
  let version = null, reason = null;
  try {
    const installed = await resolveDeepSeekSystemInstall(options.home, options.env);
    version = installed.cliVersion;
  } catch (error) { reason = error?.message ?? 'DeepSeek system executable is unavailable'; }
  return { kind: 'deepseek', label: 'DeepSeek Harness', eligible: false,
    status: version ? 'not-ready' : 'cli-missing', expectedVersion: DEEPSEEK_CLI_VERSION,
    installedVersion: version, cliInstalledVersion: version,
    components: { adapter: { expectedVersion: null, installedVersion: null },
      cli: { expectedVersion: DEEPSEEK_CLI_VERSION, installedVersion: version } },
    modelOptions: [], catalogRevision: null, runtimeRevision: null,
    reason: version ? 'Official DeepSeek ACP is installed; checking runtime readiness'
      : reason,
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false } };
}
