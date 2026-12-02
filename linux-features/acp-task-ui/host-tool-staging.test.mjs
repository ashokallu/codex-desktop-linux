// The current runtime no longer uses the retired signed source-qualification
// digests. Check the actual staged inputs needed by tools and usage instead.
import assert from 'node:assert/strict';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');

test('the ACP feature stages the host MCP and usage modules it loads', async () => {
  const descriptor = JSON.parse(await readFile(path.join(featureDir, 'feature.json'), 'utf8'));
  for (const name of ['host-runtime.mjs', 'host-trusted-host-mcp.mjs',
    'host-owner-mcp-broker.mjs', 'host-owner-mcp-config.mjs', 'host-owner-mcp-client.mjs',
    'host-child-task-service.mjs', 'host-usage-tokens.mjs', 'host-live-usage-companion.mjs', 'host-connect-tls.mjs']) {
    const matches = descriptor.resources.filter(resource => resource.source === name);
    assert.equal(matches.length, 1, name);
    assert.equal(matches[0].target, `.codex-linux/features/acp-task-ui/${name}`);
    assert.equal(matches[0].mode, '0644');
    const info = await lstat(path.join(featureDir, name));
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size > 0, name);
  }
  for (const obsolete of ['host-retained-clis.mjs', 'host-vibe-retained-cli.mjs',
    'host-vibe-native-evidence.mjs', 'host-vibe-elf-runtime.cjs', 'host-qwen-retained-cli.mjs',
    'host-mcode-retained-cli.mjs', 'host-cursor-retained-cli.mjs'])
    assert.equal(descriptor.resources.some(resource => resource.source === obsolete), false, `${obsolete} is not shipped`);
});

test('the staged ACP core contains the project-tool transport and its dependencies', async () => {
  const manifest = (await readFile(path.join(featureDir, 'acp-core-files.txt'), 'utf8'))
    .split(/\r?\n/u).filter(Boolean);
  for (const name of ['stdio-transport.mjs', 'project-tools.mjs', 'project-tools-transport.mjs',
    'project-tools-research-transport.mjs', 'project-tools-client.c', 'project-tools-provision.mjs',
    'project-search-worker.mjs', 'research-tools/project-search-worker.mjs',
    'pi-tree-digest.mjs', 'opencode-shell-broker.mjs']) {
    assert.equal(manifest.filter(entry => entry === name).length, 1, name);
    const info = await lstat(path.join(coreDir, name));
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size > 0, name);
  }
  for (const obsolete of ['pi-cli-provision.mjs', 'cursor-cli-provision.mjs', 'mcode-cli-provision.mjs',
    'route-pins.mjs', 'codex-adapter-package-lock.json', 'codex-adapter-package.json',
    'muse-sdk-package-lock.json', 'muse-sdk-package.json', 'claude-agent-package.json',
    'claude-agent-package-lock.json', 'claude-cli-package.json', 'claude-cli-package-lock.json',
    'deepseek-cli-package.json', 'deepseek-cli-package-lock.json', 'mcode-cli-package.json',
    'mcode-cli-package-lock.json', 'opencode-cli-package.json', 'opencode-cli-package-lock.json',
    'pi-adapter-package.json', 'pi-adapter-package-lock.json', 'pi-cli-package.json', 'pi-cli-package-lock.json'])
    assert.ok(!manifest.includes(obsolete), `${obsolete} is not staged for system-installed agents`);
});
