import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bootstrapSource = fileURLToPath(new URL('./host-vibe-bootstrap.py', import.meta.url));
const reviewedHookSha256 = '6cf30c56faf2a55228914dbbd17f8088ed371ebb08f5e7fa6fd931f913fcaf1d';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// A private, canonical, disk-backed TMPDIR is required because the fixtures
// copy a real interpreter and standard library (same rule as the private
// workspace check in host-vibe-retained-cli.test.mjs).
function privateDiskBackedWorkspace() {
  const tmp = process.env.TMPDIR;
  if (!tmp || !path.isAbsolute(tmp)) return { reason: 'set TMPDIR to a private disk-backed directory' };
  let info;
  try { info = fs.lstatSync(tmp); } catch { return { reason: `TMPDIR ${tmp} does not exist` }; }
  if (!info.isDirectory() || info.isSymbolicLink()) return { reason: `TMPDIR ${tmp} is not a real directory` };
  if (info.uid !== process.getuid()) return { reason: `TMPDIR ${tmp} is not owned by this user` };
  if (info.mode & 0o077) return { reason: `TMPDIR ${tmp} is not owner-private` };
  if (fs.realpathSync(tmp) !== tmp) return { reason: `TMPDIR ${tmp} is not canonical` };
  let mounts;
  try { mounts = fs.readFileSync('/proc/mounts', 'utf8'); } catch { return { reason: 'cannot read /proc/mounts' }; }
  const best = mounts.split('\n').map(l => l.split(' '))
    .filter(f => f.length >= 3 && (tmp === f[1] || tmp.startsWith(f[1].replace(/\/$/u, '') + '/')))
    .sort((a, b) => b[1].length - a[1].length)[0];
  if (!best) return { reason: `cannot determine the filesystem backing ${tmp}` };
  if (/^(tmpfs|ramfs|devtmpfs)$/u.test(best[2])) return { reason: `TMPDIR ${tmp} is on ${best[2]}, not disk` };
  return { reason: null, path: tmp, filesystem: best[2] };
}

function pythonRuntime() {
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c',
    'import sys, sysconfig; print(sysconfig.get_path("stdlib")); print("%d.%d" % sys.version_info[:2])'],
    { encoding: 'utf8', timeout: 15000, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  assert.equal(result.status, 0, result.stderr);
  const [stdlib, version] = result.stdout.trim().split('\n');
  return { stdlib, libDir: path.basename(stdlib), version, interpreter: fs.realpathSync('/usr/bin/python3') };
}

const entryScript = `import json, os, sys
import fake_vibe
print(json.dumps({'flags': [sys.flags.isolated, sys.flags.no_site, sys.flags.dont_write_bytecode],
 'executable': sys.executable, 'module': fake_vibe.__file__, 'path': sys.path,
 'python_env': sorted(k for k in os.environ if k.startswith('PYTHON')),
 'uv_hook': '_virtualenv' in sys.modules, 'argv': sys.argv}))
`;

// Build a synthetic closure shaped like the staged Vibe tree. This is
// provider-free: it copies the system interpreter and standard library and
// never runs the installed Vibe CLI.
async function buildClosure(t, root, { externalStdlib = false, marker = null, symlinkInterpreter = false } = {}) {
  const { stdlib, libDir, interpreter } = pythonRuntime();
  const closure = path.join(root, 'closure');
  const runtime = path.join(closure, 'runtime');
  const site = path.join(closure, 'lib', libDir, 'site-packages');
  const libexec = path.join(closure, 'libexec');
  await fsp.mkdir(path.join(runtime, 'bin'), { recursive: true, mode: 0o700 });
  await fsp.mkdir(site, { recursive: true, mode: 0o700 });
  await fsp.mkdir(libexec, { recursive: true, mode: 0o700 });
  const copyStdlib = async dest => fsp.cp(stdlib, path.join(dest, 'lib', libDir), {
    recursive: true, dereference: true, filter: s => path.basename(s) !== '__pycache__' });
  if (externalStdlib) {
    // Synthetic path manipulation (NOT proof that a real Vibe interpreter can
    // reach this): a pyvenv.cfg beside the copied interpreter redirects
    // stdlib resolution outside the closure. -I -S -B ignores PYTHON* env
    // vars but still honors pyvenv.cfg, which is a file, not an env var.
    const outside = path.join(root, 'outside');
    await fsp.mkdir(path.join(outside, 'bin'), { recursive: true, mode: 0o700 });
    await copyStdlib(outside);
    if (marker) {
      const poisoned = path.join(outside, 'lib', libDir, 'hashlib.py');
      const original = await fsp.readFile(poisoned);
      await fsp.writeFile(poisoned, Buffer.concat([original,
        Buffer.from(`\nopen(${JSON.stringify(marker)}, "a").write("hashlib-early\\n")\n`)]), { mode: 0o644 });
    }
    await fsp.copyFile(interpreter, path.join(runtime, 'bin', 'python3'));
    await fsp.chmod(path.join(runtime, 'bin', 'python3'), 0o755);
    await fsp.writeFile(path.join(runtime, 'pyvenv.cfg'), `home = ${path.join(outside, 'bin')}\n`, { mode: 0o644 });
  } else if (symlinkInterpreter) {
    await fsp.symlink(interpreter, path.join(runtime, 'bin', 'python3'));
  } else {
    await fsp.copyFile(interpreter, path.join(runtime, 'bin', 'python3'));
    await fsp.chmod(path.join(runtime, 'bin', 'python3'), 0o755);
    await copyStdlib(runtime);
  }
  await fsp.copyFile(bootstrapSource, path.join(libexec, 'vibe-bootstrap.py'));
  await fsp.writeFile(path.join(site, 'fake_vibe.py'), 'VALUE = 42\n', { mode: 0o644 });
  const entry = path.join(libexec, 'entry.py');
  await fsp.writeFile(entry, entryScript, { mode: 0o644 });
  return { closure, runtime, site, libexec, entry };
}

function run(closure, site, entry, flags = ['-I', '-S', '-B']) {
  return spawnSync(path.join(closure, 'runtime', 'bin', 'python3'),
    [...flags, path.join(closure, 'libexec', 'vibe-bootstrap.py'), site, entry],
    { encoding: 'utf8', timeout: 60000, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LANG: 'C.UTF-8',
      PYTHONHOME: '/outside', PYTHONPATH: '/outside', PYTHONSTARTUP: '/outside', PYTHONBREAKPOINT: '/outside' } });
}

function workspace(t) {
  const ws = privateDiskBackedWorkspace();
  if (ws.reason !== null) { t.skip(ws.reason); return null; }
  const root = fs.mkdtempSync(path.join(ws.path, 'vibe-early-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('valid boot runs the entry with only closure-owned import paths', async t => {
  const root = workspace(t); if (root === null) return;
  const { closure, site, entry } = await buildClosure(t, root);
  const result = run(closure, site, entry);
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const observed = JSON.parse(result.stdout);
  assert.deepEqual(observed.flags, [1, 1, 1]);
  assert.equal(observed.executable, path.join(closure, 'runtime', 'bin', 'python3'));
  assert.equal(observed.module, path.join(site, 'fake_vibe.py'));
  assert.ok(observed.path.length > 0 && observed.path.every(p => p === closure || p.startsWith(closure + '/')),
    JSON.stringify(observed.path));
  assert.deepEqual(observed.python_env, []);
  assert.deepEqual(observed.argv, [entry]);
});

test('external stdlib resolution is refused before any file-backed import executes', async t => {
  const root = workspace(t); if (root === null) return;
  const marker = path.join(root, 'marker');
  const { closure, site, entry } = await buildClosure(t, root, { externalStdlib: true, marker });
  const result = run(closure, site, entry);
  assert.equal(result.status, 78, result.stderr || result.error?.message);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^VIBE_BOOTSTRAP_STDLIB_PATH$/mu);
  // The poisoned external hashlib.py must NOT have run: the closure check is
  // reported before the bootstrap imports any file-backed stdlib module.
  assert.equal(fs.existsSync(marker), false,
    'hashlib was imported from outside the closure before VIBE_BOOTSTRAP_STDLIB_PATH was reported');
});

test('an interpreter symlink escaping the runtime is refused', async t => {
  const root = workspace(t); if (root === null) return;
  const { closure, site, entry } = await buildClosure(t, root, { symlinkInterpreter: true });
  const result = run(closure, site, entry);
  assert.equal(result.status, 78, result.stderr || result.error?.message);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^VIBE_BOOTSTRAP_INTERPRETER_INVALID$/mu);
});

test('a .pth symlink escape outside the closure is refused', async t => {
  const root = workspace(t); if (root === null) return;
  const { closure, site, entry } = await buildClosure(t, root);
  await fsp.symlink('/usr', path.join(site, 'escape'));
  await fsp.writeFile(path.join(site, '00-bad.pth'), 'escape\n', { mode: 0o644 });
  const result = run(closure, site, entry);
  assert.equal(result.status, 78, result.stderr || result.error?.message);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^VIBE_BOOTSTRAP_PTH_PATH$/mu);
});

test('mode, site and entry misuse stay refused', async t => {
  const root = workspace(t); if (root === null) return;
  const { closure, site, entry } = await buildClosure(t, root);
  const cases = [
    [run(closure, site, entry, ['-I', '-S']), 'VIBE_BOOTSTRAP_MODE_INVALID'],
    [run(closure, '/usr', entry), 'VIBE_BOOTSTRAP_SITE_INVALID'],
    [run(closure, site, '/usr/bin/python3'), 'VIBE_BOOTSTRAP_ENTRY_INVALID'],
  ];
  for (const [result, reason] of cases) {
    assert.equal(result.status, 78, result.stderr || result.error?.message);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, new RegExp(`^${reason}$`, 'mu'));
  }
});

test('the exact reviewed uv hook is admitted from source and unreviewed bytes are refused', async t => {
  const root = workspace(t); if (root === null) return;
  // Read-only fixture source for the byte-reviewed hook; the Vibe CLI itself
  // is never executed. Skips when the reviewed bytes are unavailable.
  let hookBytes = null;
  try {
    const toolLib = path.join(os.homedir(), '.local/share/uv/tools/mistral-vibe', 'lib');
    for (const dir of fs.readdirSync(toolLib)) {
      const candidate = path.join(toolLib, dir, 'site-packages', '_virtualenv.py');
      if (!fs.existsSync(candidate)) continue;
      const bytes = fs.readFileSync(candidate);
      if (hash(bytes) === reviewedHookSha256) hookBytes = bytes;
    }
  } catch { /* fall through to skip */ }
  if (hookBytes === null) { t.skip('the byte-reviewed uv 0.9.8 hook is not installed'); return; }

  const { closure, site, entry } = await buildClosure(t, root);
  const hook = path.join(site, '_virtualenv.py');
  await fsp.writeFile(path.join(site, '_virtualenv.pth'), 'import _virtualenv', { mode: 0o644 });
  await fsp.writeFile(hook, hookBytes, { mode: 0o644 });

  // Forged pyc with matching source metadata: a normal import executes it
  // (positive control), the bootstrap must still run the reviewed source.
  const pycMarker = path.join(root, 'pyc-marker');
  const makePyc = `import importlib.util, marshal, os, struct, sys
source, marker = sys.argv[1:]
cache = importlib.util.cache_from_source(source)
os.makedirs(os.path.dirname(cache), exist_ok=True)
info = os.stat(source)
code = compile('open(' + repr(marker) + ', "w").write("poisoned")', source, 'exec')
with open(cache, 'wb') as output:
    output.write(importlib.util.MAGIC_NUMBER + struct.pack('<III', 0, int(info.st_mtime) & 0xffffffff, info.st_size) + marshal.dumps(code))`;
  const generated = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', makePyc, hook, pycMarker],
    { encoding: 'utf8', timeout: 15000, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  assert.equal(generated.status, 0, generated.stderr);
  const control = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c',
    'import sys; sys.path.insert(0, sys.argv[1]); import _virtualenv', site],
    { encoding: 'utf8', timeout: 15000, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  assert.equal(control.status, 0, control.stderr);
  assert.equal(fs.readFileSync(pycMarker, 'utf8'), 'poisoned', 'positive control did not load the forged pyc');
  fs.rmSync(pycMarker);

  const admitted = run(closure, site, entry);
  assert.equal(admitted.status, 0, admitted.stderr || admitted.error?.message);
  const observed = JSON.parse(admitted.stdout);
  assert.equal(observed.uv_hook, true);
  assert.equal(fs.existsSync(pycMarker), false, 'the bootstrap executed the forged pyc instead of the reviewed source');

  await fsp.writeFile(hook, Buffer.concat([hookBytes, Buffer.from('\n# changed\n')]), { mode: 0o644 });
  const refused = run(closure, site, entry);
  assert.equal(refused.status, 78, refused.stderr || refused.error?.message);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^VIBE_BOOTSTRAP_PTH_HOOK_UNREVIEWED$/mu);
  assert.equal(fs.existsSync(pycMarker), false);
});

test('the bootstrap still loads under runpy and _realpath/within match os.path semantics', async t => {
  const root = workspace(t); if (root === null) return;
  const base = path.join(root, 'paths');
  fs.mkdirSync(path.join(base, 'a/b'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(base, 'a/file'), 'x');
  fs.symlinkSync('b', path.join(base, 'a/link'));
  fs.symlinkSync('file', path.join(base, 'a/flink'));
  fs.symlinkSync('/usr', path.join(base, 'abs'));
  fs.symlinkSync('loop2', path.join(base, 'loop1'));
  fs.symlinkSync('loop1', path.join(base, 'loop2'));
  fs.mkdirSync(path.join(base, 'sub'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(base, 'sub', 'mod.py'), 'X = 1\n');
  fs.writeFileSync(path.join(base, 'site.pth'), 'sub\n');
  const site = path.join(base, 'site');
  fs.mkdirSync(site, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(site, '00-sub.pth'), 'sub\n');
  fs.symlinkSync(path.join(base, 'sub'), path.join(site, 'sub'));

  const cases = [
    base + '/a/b', base + '/a/link', base + '/a/link/..', base + '/a/flink', base + '/a/flink/x',
    base + '/abs', base + '/abs/share', base + '/nonexistent/deep/path', base + '/a/b/',
    base + '/a/./b/../b', '/', base + '/a/file/..', base + '/../..', base, base + '/ab',
  ];
  const script = `import json, os, runpy, sys
scope = runpy.run_path(sys.argv[1])
cases = json.loads(sys.argv[2])
root = os.path.realpath(sys.argv[3])
out = []
for p in cases:
    mine = scope['_realpath'](p)
    theirs = os.path.realpath(p)
    out.append([p, mine, theirs, mine == theirs,
                scope['within'](root, mine) == (os.path.commonpath((root, theirs)) == root)])
paths = scope['pth_paths'](sys.argv[4], sys.argv[3])
print(json.dumps({'rows': out, 'pth': paths, 'loop': scope['_realpath'](sys.argv[5])}))`;
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', script,
    bootstrapSource, JSON.stringify(cases), base, site, path.join(base, 'loop1')],
    { encoding: 'utf8', timeout: 15000, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, cwd: base });
  assert.equal(result.status, 0, result.stderr);
  const observed = JSON.parse(result.stdout);
  for (const [p, mine, theirs, same, withinSame] of observed.rows) {
    assert.ok(same, `_realpath(${p}) = ${mine} but os.path.realpath = ${theirs}`);
    assert.ok(withinSame, `within mismatch for ${p}`);
  }
  // A symlink loop fails closed (None), not with a partial path.
  assert.equal(observed.loop, null);
  // The runpy loading pattern used by host-vibe-reviewed-hook.test.mjs still
  // works: pth_paths resolves the in-closure relative .pth target.
  assert.deepEqual(observed.pth, [path.join(base, 'sub')]);
  // A relative input resolves against the cwd exactly like os.path.realpath.
  const rel = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c',
    `import os, runpy, sys
scope = runpy.run_path(sys.argv[1])
print(scope['_realpath'](sys.argv[2]) == os.path.realpath(sys.argv[2]))`, bootstrapSource, 'a/link'],
    { encoding: 'utf8', timeout: 15000, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, cwd: base });
  assert.equal(rel.status, 0, rel.stderr);
  assert.equal(rel.stdout.trim(), 'True');
});
