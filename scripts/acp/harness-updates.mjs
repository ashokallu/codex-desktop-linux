#!/usr/bin/env node
// Read-only inventory of user-installed agent commands. Version differences
// are informational and never authorize a provider call or block a route.
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { resolveToolLayout } from './tool-layout.mjs';

const execFileAsync = promisify(execFile);
const AGENTS = Object.freeze([
  { kind: 'agy', command: 'agy' },
  { kind: 'claude-code', command: 'claude' },
  { kind: 'claude-code-adapter', command: 'claude-agent-acp', npm: '@agentclientprotocol/claude-agent-acp' },
  { kind: 'codex', command: 'codex', npm: '@openai/codex' },
  { kind: 'codex-adapter', command: 'codex-acp', npm: '@agentclientprotocol/codex-acp' },
  { kind: 'deepseek', command: 'dsh', npm: '@deepseek-ai/dsh' },
  { kind: 'grok-build', command: 'grok' },
  { kind: 'mcode', command: 'mcode', npm: '@minimax-ai/code' },
  { kind: 'mimo', command: 'mimo' },
  { kind: 'muse', command: 'muse' },
  { kind: 'opencode', command: 'opencode', npm: '@opencode/cli' },
  { kind: 'pi', command: 'pi', npm: '@earendil-works/pi-coding-agent' },
  { kind: 'pi-adapter', command: 'pi-acp', npm: 'pi-acp', versionCommand: false },
  { kind: 'qwen-code', command: 'qwen', npm: '@qwen-code/qwen-code' },
  { kind: 'vibe', command: 'vibe-acp' },
]);

export async function inspectInstalledCommand(spec, { resolve, runVersion, readPackageVersion } = {}) {
  let executable;
  try { executable = await resolve(spec.command); }
  catch { return { kind: spec.kind, command: spec.command, status: 'missing', installed: null }; }
  let installed = spec.npm && readPackageVersion ? await readPackageVersion(executable, spec.npm) : null;
  if (installed === null && spec.versionCommand !== false) {
    try {
      const output = await runVersion(executable);
      installed = output.match(/(?:^|[^0-9])(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/)?.[1] ?? null;
    } catch { /* An unavailable version is not an unavailable executable. */ }
  }
  return { kind: spec.kind, command: spec.command, status: installed ? 'installed' : 'version-unreported',
    installed, executable };
}

async function main() {
  const layout = resolveToolLayout(import.meta.url, process.argv.slice(2));
  if (layout.argv.length === 1 && layout.argv[0] === '--help') {
    process.stdout.write('Usage: harness-updates.mjs [--json] [--offline] [--feature-dir <dir>] [--core-dir <dir>]\nReports installed system agent versions and, where available, npm versions.\n');
    return;
  }
  let json = false, offline = false;
  for (const arg of layout.argv) {
    if (arg === '--json') json = true;
    else if (arg === '--offline') offline = true;
    else throw Error(`Unknown argument: ${arg}`);
  }
  const { resolveSystemExecutable, observedSystemPackageVersion } =
    await import(pathToFileURL(path.join(layout.featureDir, 'host-system-runtime.mjs')).href);
  const home = os.homedir();
  const rows = await Promise.all(AGENTS.map(async spec => {
    const row = await inspectInstalledCommand(spec, {
      resolve: name => resolveSystemExecutable(name, { home }),
      readPackageVersion: observedSystemPackageVersion,
      runVersion: async executable => (await execFileAsync(executable, ['--version'],
        { timeout: 5_000, maxBuffer: 4096, env: { ...process.env, NO_COLOR: '1' } })).stdout,
    });
    let latest = null;
    if (!offline && spec.npm) {
      try {
        const result = await execFileAsync('npm', ['view', spec.npm, 'version'],
          { timeout: 15_000, maxBuffer: 4096, env: { ...process.env, npm_config_update_notifier: 'false' } });
        const version = result.stdout.trim();
        if (/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version)) latest = version;
      } catch { /* A failed vendor query leaves latest unknown. */ }
    }
    return { ...row, latest };
  }));
  if (json) process.stdout.write(`${JSON.stringify({ featureDir: layout.featureDir, offline, rows })}\n`);
  else {
    process.stdout.write('Installed ACP commands (version differences are advisory):\n');
    for (const row of rows) process.stdout.write(`  ${row.kind}: ${row.installed ?? row.status}${row.latest ? `; npm latest ${row.latest}` : ''}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch(error => { process.stderr.write(`harness-updates failed: ${error.message}\n`); process.exitCode = 1; });
}
