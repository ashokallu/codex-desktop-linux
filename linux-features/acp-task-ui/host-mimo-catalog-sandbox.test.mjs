import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMimoRuntime, readConfinedMimoCatalog, readConfinedMimoVersion } from './host-mimo-runtime.mjs';

test('MiMo catalog runs without access to the owner home', async t => {
  const probe = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--', '/usr/bin/true'], { timeout: 5000 });
  if (probe.status !== 0) { t.skip('Bubblewrap user namespaces are unavailable'); return; }
  const root = await mkdtemp(path.join(os.tmpdir(), 'mimo-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = path.join(root, 'mimo'), marker = path.join(root, 'executed-on-host');
  await writeFile(binary, `#!/bin/sh\nif [ -e '${root}' ]; then touch '${marker}'; fi\nprintf 'synthetic-catalog\\n'\n`, { mode: 0o755 });
  assert.equal(await readConfinedMimoCatalog(binary, '/usr/bin/bwrap'), 'synthetic-catalog\n');
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('MiMo observes its system version in confinement and shutdown is repeatable', async t => {
  const probe = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--', '/usr/bin/true'], { timeout: 5000 });
  if (probe.status !== 0) { t.skip('Bubblewrap user namespaces are unavailable'); return; }
  const home = await mkdtemp(path.join(os.tmpdir(), 'mimo-version-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const binary = path.join(home, 'mimo');
  await writeFile(binary, `#!/bin/sh
if [ "$1" = "--version" ]; then printf '0.1.16\\n'; exit 0; fi
printf '%s\\n' 'xiaomi/test' '{"providerID":"xiaomi","id":"test","name":"Test","variants":{"high":{"reasoningEffort":"high"}}}'
`, { mode: 0o755 });
  assert.equal(await readConfinedMimoVersion(binary, '/usr/bin/bwrap'), '0.1.16');
  const featureDir = path.dirname(new URL(import.meta.url).pathname);
  const runtime = createMimoRuntime({ featureDir, home, env: { PATH: `${home}:/usr/bin:/bin` } });
  assert.equal((await runtime.verifyRuntime()).cliVersion, '0.1.16');
  assert.equal((await runtime.trustedHostRuntimeDescriptor()).ok, true);
  assert.equal((await runtime.shutdown()).confirmedEmpty, true);
  assert.equal((await runtime.shutdown()).confirmedEmpty, true, 'a second drain keeps the first confirmed result');
});
