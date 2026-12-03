import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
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

// CLIs whose candidate reports the npm wrapper manifest above the executable
// Desktop resolves. A manifest proves only that the wrapper was unpacked: its
// install script can still fail to place the native executable or bin shim.
const NPM_WRAPPED_CLIS = Object.freeze({
  opencode: Object.freeze({
    component: 'cli',
    command: 'opencode',
    packageName: '@opencode/cli',
    nativePackages: Object.freeze({
      x64: '@opencode/cli-linux-x64 (or @opencode/cli-linux-x64-baseline on a CPU without AVX2)',
      arm64: '@opencode/cli-linux-arm64',
    }),
  }),
});
const SEMVER = /(?:^|[^\w.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)(?![\w.])/;
const SCAN_LIMIT = 512;

// Runs only `--version`, with no input, a short timeout and a small output cap.
async function probeVersion(file, pattern) {
  try {
    const { stdout, stderr } = await execute(file, ['--version'],
      { timeout: 5000, maxBuffer: 8192, killSignal: 'SIGKILL' });
    const version = pattern.exec(stdout + stderr)?.[1];
    return version ? { version } : { failure: 'printed no version' };
  } catch (error) {
    if (error?.killed || error?.signal) return { failure: 'did not finish within 5 seconds' };
    if (typeof error?.code === 'number') return { failure: `exited with status ${error.code}` };
    // The file was just resolved, so ENOENT means its program loader is missing,
    // for example a musl native executable on a glibc system.
    if (error?.code === 'ENOENT') return { failure: 'could not start because its program loader is missing ' +
      '(for example, a musl build on a glibc system)' };
    if (error?.code === 'EACCES') return { failure: 'is not permitted to run' };
    return { failure: 'could not be executed' };
  }
}

async function executableVersion(file, pattern) {
  return (await probeVersion(file, pattern)).version ?? 'unknown';
}

const shown = (file, home) =>
  file === home || file.startsWith(home + path.sep) ? '~' + file.slice(home.length) : file;

async function wrapperManifest(dir, packageName) {
  try {
    const manifest = path.join(dir, 'package.json');
    if ((await stat(manifest)).size > 1024 * 1024) return null;
    const data = JSON.parse(await readFile(manifest, 'utf8'));
    return data?.name === packageName && typeof data.version === 'string' ? data.version : null;
  } catch {
    return null;
  }
}

// Look for the wrapper only in the npm prefixes whose bin directories the
// Desktop resolver searches, so an orphaned wrapper is one Desktop would use.
async function orphanedWrappers(spec, home, env) {
  const binDirs = [...(env.PATH ?? '').split(path.delimiter), path.join(home, '.local/bin'),
    '/usr/local/bin', '/usr/bin', '/bin'].filter(path.isAbsolute);
  const prefixes = new Set(binDirs.map(dir => path.dirname(dir)));
  const installs = path.join(home, '.local/share/mise/installs');
  try {
    const tools = (await readdir(installs, { withFileTypes: true })).slice(0, SCAN_LIMIT);
    for (const tool of tools) {
      if (!tool.isDirectory()) continue;
      try {
        const versions = await readdir(path.join(installs, tool.name));
        for (const version of versions.slice(0, SCAN_LIMIT)) prefixes.add(path.join(installs, tool.name, version));
      } catch { /* This tool has no readable installations. */ }
    }
  } catch { /* No mise installations. */ }

  const found = new Map();
  for (const prefix of prefixes) {
    try {
      const dir = await realpath(path.join(prefix, 'lib/node_modules', spec.packageName));
      if (found.has(dir)) continue;
      const version = await wrapperManifest(dir, spec.packageName);
      if (version) found.set(dir, version);
    } catch { /* No wrapper in this prefix. */ }
  }
  return [...found].map(([dir, version]) => ({ dir, version }))
    .sort((left, right) => left.dir.localeCompare(right.dir));
}

function repairHint(spec, version) {
  const native = spec.nativePackages[process.arch] ?? `the ${spec.packageName} native package for ${process.arch}`;
  return `Reinstall ${spec.packageName}@${version ?? '<version>'}, or install ${native} at the same version, ` +
    `then rerun this check. Remove the wrapper instead if this optional agent is not wanted.`;
}

// A present wrapper is verified only after the command Desktop resolves runs
// and reports the manifest's version. An absent CLI is not an error.
async function checkWrappedCli(spec, manifestVersion, resolveSystemExecutable, home, env) {
  let executable = null;
  try {
    executable = await resolveSystemExecutable(spec.command, { home, env });
  } catch (error) {
    if (error?.code === 'SYSTEM_EXECUTABLE_AMBIGUOUS') return { installed: null, status: 'ambiguous',
      diagnostic: 'Desktop found multiple OpenCode launchers behind a mise shim and cannot select one. ' +
        'Put the directory containing your intended working OpenCode v2 launcher on PATH and rerun this check.' };
  }
  if (!executable) {
    const wrappers = await orphanedWrappers(spec, home, env);
    if (!wrappers.length) return null;
    const { dir, version } = wrappers[0];
    const more = wrappers.length > 1 ? ` (and ${wrappers.length - 1} more)` : '';
    return { installed: version, diagnostic: `${spec.packageName} ${version} is installed at ${shown(dir, home)}${more}, ` +
      `but Desktop cannot resolve its ${spec.command} command; the install script probably did not find ` +
      `its native executable. ${repairHint(spec, version)}` };
  }
  const probe = await probeVersion(executable, SEMVER);
  const where = shown(executable, home);
  if (probe.failure) return { installed: manifestVersion, diagnostic: `${spec.command} at ${where} ${probe.failure} ` +
    `when run with --version, so the installation is incomplete. ${repairHint(spec, manifestVersion)}` };
  if (manifestVersion && probe.version !== manifestVersion) return { installed: manifestVersion,
    diagnostic: `${spec.command} at ${where} reports ${probe.version}, but its ${spec.packageName} manifest is ` +
      `${manifestVersion}; the native executable belongs to a different release. ${repairHint(spec, manifestVersion)}` };
  return { installed: probe.version };
}

export async function inspectAcpBuildVersions(featureDir) {
  const load = file => import(pathToFileURL(path.resolve(featureDir, file)).href);
  const { TESTED_ACP_VERSIONS: tested, resolveSystemExecutable } = await load('host-system-runtime.mjs');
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

  const runtime = new Map();
  for (const [kind, spec] of Object.entries(NPM_WRAPPED_CLIS)) {
    const inventory = observed.find(([name]) => name === kind)?.[1];
    if (!inventory || typeof resolveSystemExecutable !== 'function') continue;
    const result = await checkWrappedCli(spec, inventory[spec.component]?.installedVersion ?? null,
      resolveSystemExecutable, os.homedir(), process.env);
    if (result) runtime.set(`${kind}\0${spec.component}`, result);
  }

  const components = observed.flatMap(([kind, inventory]) => {
    const required = Object.entries(tested[kind]).filter(([component]) =>
      kind !== 'agy' || component === agyComponent);
    const installedOf = component => runtime.get(`${kind}\0${component}`)?.installed
      ?? inventory[component]?.installedVersion ?? null;
    const present = required.some(([component]) => installedOf(component) != null);
    return required.map(([component, expected]) => {
      const reported = inventory[component]?.expectedVersion ?? null;
      const installed = installedOf(component);
      const observation = runtime.get(`${kind}\0${component}`);
      if (observation?.diagnostic) return { kind, component, expected, reported, installed,
        status: observation.status ?? 'broken', diagnostic: observation.diagnostic };
      const status = reported !== expected || present && installed !== expected
        ? 'mismatch' : present ? 'verified' : 'not-installed';
      return { kind, component, expected, reported, installed, status };
    });
  });
  return {
    passed: components.every(entry => entry.status === 'verified' || entry.status === 'not-installed'),
    components,
  };
}
