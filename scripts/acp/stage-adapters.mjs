#!/usr/bin/env node
// Project-tool dependencies belong to Desktop; agent CLIs and adapters are
// installed by the user and are never copied into private Desktop runtimes.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveToolLayout } from './tool-layout.mjs';
import { PROJECT_TOOLS_PIN, inspectProjectToolDependencies } from './project-tools.mjs';
import { provisionProjectClient } from './project-tools-provision.mjs';

const execFileAsync = promisify(execFile);

function optionsFor(argv) {
  const options = { dryRun: false, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--only' && argv[++index] === 'tools') { /* explicit project tools */ }
    else throw Error(`Unsupported argument: ${arg}. Agent runtimes use system installations; only --only tools is available.`);
  }
  return options;
}

async function main() {
  const layout = resolveToolLayout(import.meta.url, process.argv.slice(2));
  if (layout.argv.length === 1 && layout.argv[0] === '--help') {
    process.stdout.write('Usage: stage-adapters.mjs [--only tools] [--dry-run] [--json] [--feature-dir <dir>] [--core-dir <dir>]\nStages Desktop project-tool dependencies only; install ACP agents using their vendor instructions.\n');
    return;
  }
  const options = optionsFor(layout.argv);
  const closureDir = path.join(os.homedir(), PROJECT_TOOLS_PIN.closureDir);
  const present = existsSync(closureDir);
  let projectClient = null;
  if (!options.dryRun) {
    if (!present) {
      await mkdir(closureDir, { recursive: true, mode: 0o700 });
      await copyFile(new URL('./project-tools-package.json', import.meta.url), path.join(closureDir, 'package.json'));
      await copyFile(new URL('./project-tools-package-lock.json', import.meta.url), path.join(closureDir, 'package-lock.json'));
      const alongside = path.join(path.dirname(process.execPath), 'npm');
      await execFileAsync(existsSync(alongside) ? alongside : 'npm',
        ['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
        { cwd: closureDir, timeout: 600_000, maxBuffer: 1 << 22,
          env: { ...process.env, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' } });
    }
    await inspectProjectToolDependencies(os.homedir());
    projectClient = await provisionProjectClient(closureDir);
  }
  const result = { name: 'tools', action: present ? 'keep' : 'install',
    performed: !present && !options.dryRun, verified: options.dryRun ? null : true, projectClient };
  if (options.json) process.stdout.write(`${JSON.stringify({ featureDir: layout.featureDir,
    coreDir: layout.coreDir, layout: layout.layout, dryRun: options.dryRun, results: [result], failures: 0 })}\n`);
  else process.stdout.write(`Project tools: ${result.action}${options.dryRun ? ' (dry run)' : ''}. ACP agents use system installations.\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch(error => {
    process.stderr.write(`stage-adapters failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
