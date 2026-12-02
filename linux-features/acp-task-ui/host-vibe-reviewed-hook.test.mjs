import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const reviewedSha256 = '6cf30c56faf2a55228914dbbd17f8088ed371ebb08f5e7fa6fd931f913fcaf1d';
const installedTool = path.join(os.homedir(), '.local/share/uv/tools/mistral-vibe');
const bootstrap = fileURLToPath(new URL('./host-vibe-bootstrap.py', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function python(script, ...args) {
  return spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', script, ...args], {
    encoding: 'utf8', timeout: 10_000, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  });
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-hook-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const site = path.join(root, 'site'); fs.mkdirSync(site, { mode: 0o700 });
  fs.writeFileSync(path.join(site, '_virtualenv.pth'), 'import _virtualenv', { mode: 0o644 });
  return { root, site, hook: path.join(site, '_virtualenv.py'), marker: path.join(root, 'marker') };
}

const inspect = `import importlib.util, json, runpy, sys
scope = runpy.run_path(sys.argv[1])
paths = scope['pth_paths'](sys.argv[2], sys.argv[3])
if len(sys.argv) > 4:
    import importlib
    sys.path.append(sys.argv[2])
    importlib.reload(sys.modules['_virtualenv'])
print(json.dumps({'paths': paths, 'loaded': '_virtualenv' in sys.modules,
    'finder': any(getattr(item, '__module__', '') == '_virtualenv' for item in sys.meta_path),
    'origin': importlib.util.find_spec('_virtualenv').origin}))`;

test('the byte-reviewed uv hook runs from source even when a matching pyc is poisoned', t => {
  let bytes;
  try {
    const config = fs.readFileSync(path.join(installedTool, 'pyvenv.cfg'), 'utf8');
    const version = /^(?:version_info|version)\s*=\s*(3\.\d+)(?:\.\d+)?\s*$/mu.exec(config)?.[1];
    if (!version) { t.skip('the installed Vibe tool has no supported Python version metadata'); return; }
    bytes = fs.readFileSync(path.join(installedTool, 'lib', `python${version}`, 'site-packages', '_virtualenv.py'));
  } catch (error) {
    if (error.code === 'ENOENT') { t.skip('the inspected uv 0.9.8 hook is not installed'); return; }
    throw error;
  }
  if (hash(bytes) !== reviewedSha256) { t.skip('the installed uv hook differs from the reviewed bytes'); return; }
  const f = fixture(t); fs.writeFileSync(f.hook, bytes, { mode: 0o644 });
  const makePyc = `import importlib.util, marshal, os, struct, sys
source, marker = sys.argv[1:]
cache = importlib.util.cache_from_source(source)
os.makedirs(os.path.dirname(cache), exist_ok=True)
info = os.stat(source)
code = compile('open(' + repr(marker) + ', "w").write("poisoned")', source, 'exec')
with open(cache, 'wb') as output:
    output.write(importlib.util.MAGIC_NUMBER + struct.pack('<III', 0, int(info.st_mtime) & 0xffffffff, info.st_size) + marshal.dumps(code))`;
  const generated = python(makePyc, f.hook, f.marker);
  assert.equal(generated.status, 0, generated.stderr);
  const control = python('import sys; sys.path.insert(0, sys.argv[1]); import _virtualenv', f.site);
  assert.equal(control.status, 0, control.stderr);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'poisoned', 'positive control did not load the forged pyc');
  fs.unlinkSync(f.marker);
  const result = python(inspect, bootstrap, f.site, f.root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { paths: [], loaded: true, finder: true, origin: f.hook });
  assert.equal(fs.existsSync(f.marker), false, 'bootstrap executed the forged pyc');
  const reloaded = python(inspect, bootstrap, f.site, f.root, 'reload');
  assert.equal(reloaded.status, 0, reloaded.stderr);
  assert.equal(fs.existsSync(f.marker), false, 'hook reload executed the forged pyc');
  const mutateAndReload = `import importlib, runpy, sys
scope = runpy.run_path(sys.argv[1])
scope['pth_paths'](sys.argv[2], sys.argv[3])
sys.path.append(sys.argv[2])
with open(sys.argv[4], 'ab') as target: target.write(b'\\n# changed after first load\\n')
importlib.reload(sys.modules['_virtualenv'])`;
  const changed = python(mutateAndReload, bootstrap, f.site, f.root, f.hook);
  assert.equal(changed.status, 78, changed.stderr);
  assert.match(changed.stderr, /^VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED$/mu);
  assert.equal(fs.existsSync(f.marker), false);
});

test('a changed or symlinked uv hook and arbitrary executable pth stay refused', t => {
  const f = fixture(t);
  fs.writeFileSync(f.hook, `open(${JSON.stringify(f.marker)}, 'w').write('unreviewed')\n`, { mode: 0o644 });
  let result = python(inspect, bootstrap, f.site, f.root);
  assert.equal(result.status, 78);
  assert.match(result.stderr, /^VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED$/mu);
  assert.equal(fs.existsSync(f.marker), false);
  fs.unlinkSync(f.hook); fs.symlinkSync('/usr/share/zoneinfo/UTC', f.hook);
  result = python(inspect, bootstrap, f.site, f.root);
  assert.equal(result.status, 78);
  assert.match(result.stderr, /^VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED$/mu);
  fs.unlinkSync(path.join(f.site, '_virtualenv.pth'));
  fs.writeFileSync(path.join(f.site, 'other.pth'), 'import _virtualenv');
  result = python(inspect, bootstrap, f.site, f.root);
  assert.equal(result.status, 78);
  assert.match(result.stderr, /^VIBE_BOOTSTRAP_PTH_EXECUTABLE$/mu);
});
