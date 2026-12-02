import { readFile } from 'node:fs/promises';
import { resolveQwenSystemInstall, QWEN_CLI_VERSION } from './host-qwen-runtime.mjs';
export async function describeQwenCandidate(options = {}) {
  let version = null, found = false;
  try {
    const files = await resolveQwenSystemInstall(options.home, options.env);
    const pkg = JSON.parse(await readFile(files.packageFile, 'utf8'));
    if (pkg.name === '@qwen-code/qwen-code') { found = true; version = typeof pkg.version === 'string' ? pkg.version : 'unknown'; }
  } catch {}
  return { kind: 'qwen-code', label: 'Qwen Code', eligible: false,
    status: found ? 'not-ready' : 'cli-missing', expectedVersion: QWEN_CLI_VERSION,
    installedVersion: version, cliInstalledVersion: version,
    components: { adapter: { expectedVersion: QWEN_CLI_VERSION, installedVersion: version },
      cli: { expectedVersion: QWEN_CLI_VERSION, installedVersion: version } },
    modelOptions: [], catalogRevision: null, runtimeRevision: null,
    reason: found ? 'System Qwen Code is installed; checking runtime readiness'
      : 'System Qwen Code or its required launcher dependencies were not found; install Qwen and make it available on PATH',
    capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false } };
}
