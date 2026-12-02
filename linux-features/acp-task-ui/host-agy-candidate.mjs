// Discover the user's installed AGY CLI and standalone ACP server without
// launching either. The runtime checks whether the CLI supports ACP and the
// model and effort catalog always comes from its live configOptions wire.
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveSystemExecutable, TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';

export const AGY_TESTED_SERVER_VERSION = TESTED_ACP_VERSIONS.agy.server;
export const AGY_TESTED_CLI_VERSION = TESTED_ACP_VERSIONS.agy.cli;
const components = Object.freeze({
  adapter: Object.freeze({ expectedVersion: null, installedVersion: null }),
  cli: Object.freeze({ expectedVersion: null, installedVersion: null }),
  server: Object.freeze({ expectedVersion: AGY_TESTED_SERVER_VERSION, installedVersion: null }),
});

export async function describeAgyCandidate(options = {}) {
  const home = typeof options.home === 'string' && path.isAbsolute(options.home)
    ? options.home : os.homedir();
  let serverPath = null;
  let helperPath = null;
  let cliPath = null;
  try { cliPath = await resolveSystemExecutable('agy', { home, env: options.env ?? process.env }); }
  catch { /* The standalone server may be installed by itself. */ }
  try {
    serverPath = await resolveSystemExecutable('agy_acp_server.par',
      { home, env: options.env ?? process.env });
    if (path.basename(serverPath) !== 'agy_acp_server.par')
      throw Error('Antigravity ACP server must have its installed executable name');
    const sibling = path.join(path.dirname(serverPath), 'localharness_external');
    helperPath = await realpath(sibling);
    const info = await stat(helperPath);
    if (helperPath !== sibling || !info.isFile() || (info.mode & 0o111) === 0)
      throw Error('Antigravity ACP server companion is missing or not executable');
  } catch (error) {
    serverPath = null;
    helperPath = null;
  }
  if (serverPath === null && cliPath === null) {
    return Object.freeze({ kind: 'agy', label: 'Antigravity CLI', eligible: false,
      status: 'server-missing', reason: 'Install the Antigravity CLI or its standalone ACP server.',
      expectedVersion: AGY_TESTED_SERVER_VERSION, installedVersion: null, cliInstalledVersion: null, components,
      modelOptions: Object.freeze([]), modelDiscovery: null, catalogRevision: null,
      runtimeRevision: null, capabilities: Object.freeze({ readOnly: false,
        isolatedWorktree: false, currentBranch: false }) });
  }
  return Object.freeze({ kind: 'agy', label: 'Antigravity CLI', eligible: false,
    status: 'not-ready', reason: 'Installed Antigravity found; checking ACP runtime readiness.',
    expectedVersion: AGY_TESTED_SERVER_VERSION, installedVersion: null, cliInstalledVersion: null, components,
    serverPath, serverRoot: path.dirname(serverPath ?? cliPath), helperPath, cliPath,
    modelOptions: Object.freeze([]), modelDiscovery: null, catalogRevision: null,
    runtimeRevision: null, capabilities: Object.freeze({ readOnly: false,
      isolatedWorktree: false, currentBranch: false }) });
}
