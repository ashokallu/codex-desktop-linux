import { execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const candidates = [
  ['claude-code', 'host-claude-candidate.mjs', 'describeClaudeCandidate'],
  ['codex-acp', 'host-codex-candidate.mjs', 'describeCodexCandidate'],
  ['muse', 'host-muse-candidate.mjs', 'describeMuseCandidate'],
  ['opencode', 'host-opencode-candidate.mjs', 'describeOpenCodeCandidate'],
  ['mcode', 'host-mcode-candidate.mjs', 'describeMcodeCandidate'],
  ['deepseek', 'host-deepseek-candidate.mjs', 'describeDeepSeekCandidate'],
];

async function executableVersion(file, pattern) {
  try {
    const { stdout, stderr } = await execute(file, ['--version'],
      { timeout: 5000, maxBuffer: 8192 });
    return pattern.exec(stdout + stderr)?.[1] ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function inspectAcpBuildVersions(featureDir) {
  const load = file => import(pathToFileURL(path.resolve(featureDir, file)).href);
  const { TESTED_ACP_VERSIONS: tested } = await load('host-system-runtime.mjs');
  const observed = await Promise.all(candidates.map(async ([kind, file, describe]) => {
    const candidate = await load(file);
    const inventory = await candidate[describe]();
    return [kind, inventory.components];
  }));

  // AGY inventory discovers paths without running the CLI. The guarded build
  // observes the primary CLI's version, or the standalone server on a CLI-less host.
  const { describeAgyCandidate, AGY_TESTED_CLI_VERSION } = await load('host-agy-candidate.mjs');
  const agy = await describeAgyCandidate();
  const agyComponent = agy.serverPath && !agy.cliPath ? 'server' : 'cli';
  const agyVersion = agyComponent === 'server'
    ? await executableVersion(agy.serverPath, /^Build label: (\S+)\s*$/m)
    : agy.cliPath
      ? await executableVersion(agy.cliPath, /^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\s*$/m)
      : null;
  observed.push(['agy', {
    [agyComponent]: {
      expectedVersion: agyComponent === 'server' ? agy.components.server.expectedVersion : AGY_TESTED_CLI_VERSION,
      installedVersion: agyVersion,
    },
  }]);

  const components = observed.flatMap(([kind, inventory]) => {
    const required = Object.entries(tested[kind]).filter(([component]) =>
      kind !== 'agy' || component === agyComponent);
    const present = required.some(([component]) => inventory[component]?.installedVersion != null);
    return required.map(([component, expected]) => {
      const reported = inventory[component]?.expectedVersion ?? null;
      const installed = inventory[component]?.installedVersion ?? null;
      const status = reported !== expected || present && installed !== expected
        ? 'mismatch' : present ? 'verified' : 'not-installed';
      return { kind, component, expected, reported, installed, status };
    });
  });
  return { passed: components.every(entry => entry.status !== 'mismatch'), components };
}
