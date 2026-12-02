#!/usr/bin/env node
// Set the project's visible ACP agents from locally installed commands. This
// inspects executables only: it does not authenticate, launch an agent or send
// a model prompt. Existing project choices stay unchanged.
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveToolLayout } from './tool-layout.mjs';
import { catalogDestination } from './council-catalog.mjs';

// These names identify programs, never models or model permissions. An
// executable's presence is not proof of credentials or a working ACP session.
export const AGENT_EXECUTABLES = Object.freeze({
  agy: ['agy_acp_server.par'],
  'claude-code': ['claude', 'claude-agent-acp'],
  'codex-acp': ['codex', 'codex-acp'],
  deepseek: ['dsh'],
  'grok-build': ['grok'],
  mcode: ['mcode'],
  mimo: ['mimo'],
  muse: ['muse'],
  opencode: ['opencode'],
  pi: ['pi', 'pi-acp'],
  'qwen-code': ['qwen'],
  vibe: ['vibe-acp'],
});

export async function detectInstalledAgents({ resolveExecutable, home = os.homedir(), env = process.env } = {}) {
  if (typeof resolveExecutable !== 'function') throw new TypeError('executable resolver required');
  const pairs = await Promise.all(Object.entries(AGENT_EXECUTABLES).map(async ([kind, commands]) => {
    for (const command of commands) {
      try { await resolveExecutable(command, { home, env }); }
      catch { return [kind, false]; }
    }
    return [kind, true];
  }));
  return Object.fromEntries(pairs);
}

export async function configureProjectAgents({ projectRoot, parseAgentConfig, resolveExecutable, home, env } = {}) {
  if (typeof parseAgentConfig !== 'function') throw new TypeError('agent config parser required');
  const directory = catalogDestination(projectRoot);
  const target = path.join(directory, 'agents.json');
  let original = null, originalInfo = null;
  try {
    const fd = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      originalInfo = await fd.stat();
      if (!originalInfo.isFile() || originalInfo.size > 16384) throw Error('agent configuration is not a bounded regular file');
      original = await fd.readFile('utf8');
      const after = await fd.stat();
      if (Buffer.byteLength(original) !== originalInfo.size || after.size !== originalInfo.size ||
          after.mtimeMs !== originalInfo.mtimeMs || after.ctimeMs !== originalInfo.ctimeMs)
        throw Error('agent configuration changed while reading; retry');
    } finally { await fd.close(); }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (original !== null) parseAgentConfig(original);
  // The parser fills omitted kinds with disabled for runtime use. Here the
  // distinction between omitted and explicitly disabled is important:
  // detection may choose only entries the owner has not already set.
  const prior = original === null ? {} : JSON.parse(original).agents;
  const detected = await detectInstalledAgents({ resolveExecutable, home, env });
  const agents = Object.fromEntries(Object.entries(detected).map(([kind, installed]) =>
    [kind, Object.hasOwn(prior, kind) ? prior[kind] : installed ? 'enabled' : 'disabled']));
  const temporary = path.join(directory, `.agents-${randomBytes(12).toString('hex')}.tmp`);
  let created = false;
  try {
    const fd = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    created = true;
    try { await fd.writeFile(JSON.stringify({ schemaVersion: 1, agents }, null, 2) + '\n'); } finally { await fd.close(); }
    let current = null;
    try { current = await lstat(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (originalInfo === null ? current !== null : !current || !current.isFile() || current.isSymbolicLink() ||
        current.dev !== originalInfo.dev || current.ino !== originalInfo.ino || current.size !== originalInfo.size ||
        current.mtimeMs !== originalInfo.mtimeMs || current.ctimeMs !== originalInfo.ctimeMs)
      throw Error('agent configuration changed while detecting installations; retry');
    await rename(temporary, target); created = false;
  } finally { if (created) await unlink(temporary); }
  return { path: target, agents };
}

export async function runCouncilAgentsCli(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write('usage: codex-desktop-acp council-agents [--project-root <directory>]\n'); return;
  }
  const layout = resolveToolLayout(import.meta.url, argv);
  let projectRoot = process.cwd();
  for (let i = 0; i < layout.argv.length; i++) {
    if (layout.argv[i] === '--project-root' && layout.argv[i + 1]) projectRoot = layout.argv[++i];
    else throw Error(`unknown or incomplete option: ${layout.argv[i]}`);
  }
  const { parseAgentConfig } = await import(pathToFileURL(path.join(layout.featureDir, 'host-agent-config.mjs')).href);
  const { resolveSystemExecutable } = await import(pathToFileURL(path.join(layout.featureDir, 'host-system-runtime.mjs')).href);
  const result = await configureProjectAgents({ projectRoot, parseAgentConfig, resolveExecutable: resolveSystemExecutable });
  for (const [kind, state] of Object.entries(result.agents)) process.stdout.write(`${kind}: ${state}\n`);
  process.stdout.write(`${result.path}\nExecutable detection does not check sign-in or session readiness. Edit this file to change a project choice.\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  runCouncilAgentsCli().catch(error => { process.stderr.write(`council agents: ${error.message}\n`); process.exitCode = 1; });
