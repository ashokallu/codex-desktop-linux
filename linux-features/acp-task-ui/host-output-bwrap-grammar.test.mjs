import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openAgentOutputFolder, withAgentOutputFolder } from './host-output-folder.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';

test('output mount validation parses only bubblewrap options', () => {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), 'acp-output-grammar-')));
  const binding = openAgentOutputFolder({ parentPath: parent, label: 'agent', assertGrant() {} });
  try {
    assert.doesNotThrow(() => binding.assertMountsSafe([
      '--ro-bind', '/usr', '/usr', '--', '/bin/echo', '--bind', '/missing', '/target', '--args',
    ]));
    assert.throws(() => binding.assertMountsSafe([
      '--setenv', 'VALUE', '--', '--ro-bind', parent, '/target', '--', '/bin/true',
    ]), error => error.code === 'ACP_OUTPUT_SIBLING_EXPOSED');
    assert.throws(() => binding.assertMountsSafe(['--args', '3', '--', '/bin/true']),
      error => error.code === 'ACP_OUTPUT_MOUNTS_INVALID');
    for (const flag of ['--bind-data', '--ro-bind-data']) {
      assert.throws(() => binding.assertMountsSafe([flag, '3', '/agent-output', '--', '/bin/true']),
        error => error.code === 'ACP_OUTPUT_MOUNTS_INVALID');
    }
  } finally {
    binding.close();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('output transport accepts a normalized workspace destination', () => {
  for (const destination of ['//workspace', 'workspace']) {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), 'acp-output-grammar-')));
    const binding = openAgentOutputFolder({ parentPath: parent, label: 'agent', assertGrant() {} });
    try {
      const transport = withAgentOutputFolder(binding, () => new StdioJsonRpcTransport({
        command: '/usr/bin/bwrap',
        args: ['--ro-bind', '/usr', destination, '--', '/usr/bin/true'],
        cwd: '/', env: { PATH: '/usr/bin:/bin' },
      }));
      assert.equal(binding.mounted, true);
      transport.close();
    } finally {
      binding.close();
      rmSync(parent, { recursive: true, force: true });
    }
  }
});
