import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertSandboxRootExcludesHome, resolveSystemExecutable, systemFileDigest } from './host-system-runtime.mjs';
import { systemCodexAdapterTreeDigest } from './host-codex-system.mjs';

const ADAPTER_PACKAGE = '@agentclientprotocol/claude-agent-acp';

async function packageVersion(entry, expected) {
  let directory = path.dirname(entry);
  for (let depth = 0; depth < 12 && directory !== path.dirname(directory); depth++, directory = path.dirname(directory)) {
    try {
      const file = path.join(directory, 'package.json'), info = await stat(file);
      if (!info.isFile() || info.size > 1024 * 1024) continue;
      const metadata = JSON.parse(await readFile(file, 'utf8'));
      if (metadata?.name === expected && typeof metadata.version === 'string' && metadata.version.length <= 128)
        return metadata.version;
    } catch { /* Metadata is advisory. */ }
  }
  return 'unknown';
}

export function systemClaudeIdentityDigest(system) {
  if (!system || typeof system !== 'object') throw TypeError('Claude system identity is required');
  return createHash('sha256').update(JSON.stringify(system)).digest('hex');
}

// Resolve the installed package from the selected executable, rather than
// assuming a Desktop-owned copy or downloading a version during readiness.
export async function inspectSystemClaude({ home = os.homedir(), env = process.env } = {}) {
  const [adapter, cli, bwrap] = await Promise.all([
    resolveSystemExecutable('claude-agent-acp', { home, env }),
    resolveSystemExecutable('claude', { home, env }),
    resolveSystemExecutable('bwrap', { home, env }),
  ]);
  let socat;
  try { socat = await resolveSystemExecutable('socat', { home, env }); }
  catch { socat = await resolveSystemExecutable('socat1', { home, env }); }
  let adapterPackage = path.dirname(adapter), metadata = null;
  for (let depth = 0; depth < 12 && adapterPackage !== path.dirname(adapterPackage); depth++) {
    try {
      const file = path.join(adapterPackage, 'package.json');
      const info = await stat(file);
      if (info.isFile() && info.size <= 1024 * 1024) {
        const parsed = JSON.parse(await readFile(file, 'utf8'));
        if (parsed?.name === ADAPTER_PACKAGE) { metadata = parsed; break; }
      }
    } catch { /* Try the next parent. */ }
    adapterPackage = path.dirname(adapterPackage);
  }
  if (!metadata || adapter !== path.join(adapterPackage, 'dist/index.js'))
    throw Error('Claude ACP system adapter layout is unsupported');
  const root = path.dirname(path.dirname(path.dirname(adapterPackage)));
  if (path.join(root, 'node_modules', ADAPTER_PACKAGE, 'dist/index.js') !== adapter)
    throw Error('Claude ACP system dependency layout is unsupported');
  await assertSandboxRootExcludesHome(path.join(root, 'node_modules'), home, 'Claude ACP');
  let node;
  try {
    node = await realpath(path.join(path.dirname(root), 'bin/node'));
    const info = await stat(node);
    if (!info.isFile() || !(info.mode & 0o111)) throw Error('not executable');
  } catch { node = await resolveSystemExecutable('node', { home, env }); }
  // Claude's native installer names the resolved executable after its version;
  // it has no npm manifest. Read that known layout without running the CLI
  // with the user's authority during background inventory.
  const nativeVersions = path.join(home, '.local/share/claude/versions');
  const nativeName = path.dirname(cli) === nativeVersions ? path.basename(cli) : '';
  const nativeVersion = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(nativeName) ? nativeName : null;
  const cliVersion = nativeVersion ?? await packageVersion(cli, '@anthropic-ai/claude-code');
  const [nodeSha256, adapterSha256, cliSha256, bwrapSha256, socatSha256, packageSha256, adapterTreeSha256] =
    await Promise.all([...([node, adapter, cli, bwrap, socat, path.join(adapterPackage, 'package.json')]
      .map(systemFileDigest)), systemCodexAdapterTreeDigest(adapterPackage, { mountedModules: path.join(root, 'node_modules') })]);
  return Object.freeze({ root, adapterPackage, adapter, cli, node, bwrap, socat,
    nodeSha256, adapterSha256, cliSha256, bwrapSha256, socatSha256, packageSha256, adapterTreeSha256,
    adapterVersion: typeof metadata.version === 'string' && metadata.version.length <= 128
      ? metadata.version : 'unknown', cliVersion });
}
