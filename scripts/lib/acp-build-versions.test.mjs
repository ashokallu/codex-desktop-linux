import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const realFeature = path.join(repository, 'linux-features/acp-task-ui');
const gate = pathToFileURL(path.join(repository, 'scripts/lib/acp-build-versions.mjs')).href;
const WRAPPER = '2.4.4';

// The gate resolves through the real Desktop resolver, which also searches
// system directories. Skip rather than report a host installation as a fixture.
const hostHasOpenCode = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/local/lib/node_modules/@opencode',
  '/usr/lib/node_modules/@opencode', '/lib/node_modules/@opencode']
  .some(entry => existsSync(entry.endsWith('@opencode') ? entry : path.join(entry, 'opencode')));

function stubCandidate(name, components) {
  return `export async function ${name}() { return { components: ${JSON.stringify(components)} }; }\n`;
}

// A feature directory with the real OpenCode candidate and resolver, and with
// every other optional runtime absent.
function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acp-build-versions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const feature = path.join(root, 'feature'), home = path.join(root, 'home');
  mkdirSync(feature); mkdirSync(home);
  const tested = { agy: { cli: '1.5.22', server: '1.5.2' }, 'claude-code': { adapter: '1.0.0', cli: '1.0.0' },
    'codex-acp': { adapter: '1.0.0', cli: '1.0.0' }, muse: { adapter: '1.0.0', cli: '1.0.0' },
    opencode: { cli: WRAPPER }, mcode: { cli: '1.0.0' }, deepseek: { cli: '1.0.0' },
    'grok-build': { cli: '1.0.0' }, mimo: { cli: '1.0.0' }, pi: { cli: '1.0.0', adapter: '1.0.0' },
    'qwen-code': { cli: '1.0.0' }, vibe: { cli: '1.0.0' } };
  const realRuntime = pathToFileURL(path.join(realFeature, 'host-system-runtime.mjs')).href;
  writeFileSync(path.join(feature, 'host-system-runtime.mjs'),
    `export { observedOpenCodeCliVersion, observedSystemPackageVersion, resolveSystemExecutable } from ${JSON.stringify(realRuntime)};\n` +
    `export const TESTED_ACP_VERSIONS = ${JSON.stringify(tested)};\n`);
  copyFileSync(path.join(realFeature, 'host-opencode-candidate.mjs'), path.join(feature, 'host-opencode-candidate.mjs'));
  for (const [file, ...constants] of [
    ['grok-runtime', 'CLI_VERSION'], ['mimo-contract', 'MIMO_CLI_VERSION'],
    ['pi-system', 'PI_TESTED_ADAPTER_VERSION', 'PI_TESTED_CLI_VERSION'],
    ['qwen-runtime', 'QWEN_CLI_VERSION'], ['vibe-catalog', 'VIBE_ACP_CLI_VERSION'],
  ]) {
    writeFileSync(path.join(feature, `host-${file}.mjs`),
      constants.map(name => `export const ${name} = '1.0.0';\n`).join(''));
  }
  const absent = kind => Object.fromEntries(Object.entries(tested[kind])
    .map(([component, expectedVersion]) => [component, { expectedVersion, installedVersion: null }]));
  for (const [kind, file, name] of [['claude-code', 'claude', 'describeClaudeCandidate'],
    ['codex-acp', 'codex', 'describeCodexCandidate'], ['muse', 'muse', 'describeMuseCandidate'],
    ['mcode', 'mcode', 'describeMcodeCandidate'], ['deepseek', 'deepseek', 'describeDeepSeekCandidate'],
    ['grok-build', 'grok', 'describeGrokCandidate'], ['mimo', 'mimo', 'describeMimoCandidate'],
    ['pi', 'pi', 'describePiCandidate'], ['qwen-code', 'qwen', 'describeQwenCandidate'],
    ['vibe', 'vibe', 'describeVibeCandidate']])
    writeFileSync(path.join(feature, `host-${file}-candidate.mjs`), stubCandidate(name, absent(kind)));
  writeFileSync(path.join(feature, 'host-agy-candidate.mjs'),
    "export const AGY_TESTED_CLI_VERSION = '1.5.22';\n" +
    "export async function describeAgyCandidate() { return { cliPath: null, serverPath: null, " +
    "components: { server: { expectedVersion: '1.5.2' } } }; }\n");
  return { feature, home };
}

// Lay out an npm global install the way `npm install -g @opencode/cli` does.
function installWrapper(prefix, { shim = true, native = null } = {}) {
  const wrapper = path.join(prefix, 'lib/node_modules/@opencode/cli');
  mkdirSync(path.join(wrapper, 'bin'), { recursive: true });
  mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  writeFileSync(path.join(wrapper, 'package.json'), JSON.stringify({ name: '@opencode/cli', version: WRAPPER,
    bin: { opencode: './bin/opencode.exe' }, scripts: { postinstall: 'node ./postinstall.mjs' },
    optionalDependencies: { '@opencode/cli-linux-x64': WRAPPER, '@opencode/cli-linux-x64-baseline': WRAPPER } }));
  if (native !== null) writeFileSync(path.join(wrapper, 'bin/opencode.exe'), native, { mode: 0o755 });
  if (shim) symlinkSync('../lib/node_modules/@opencode/cli/bin/opencode.exe', path.join(prefix, 'bin/opencode'));
}

function linkForDesktop(home, prefix) {
  const bin = path.join(home, '.local/bin');
  mkdirSync(bin, { recursive: true });
  const launcher = path.join(bin, 'opencode');
  symlinkSync(path.join(prefix, 'bin/opencode'), launcher);
  return launcher;
}

function inspect({ feature, home }, pathEntries = [], desktopPath) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const { inspectAcpBuildVersions } = await import(${JSON.stringify(gate)});\n` +
    `process.stdout.write(JSON.stringify(await inspectAcpBuildVersions(${JSON.stringify(feature)})));`],
  { env: { HOME: home, PATH: [...pathEntries, '/usr/bin', '/bin'].join(path.delimiter),
    ...(desktopPath === undefined ? {} : { CODEX_BUILD_DESKTOP_PATH: desktopPath }) },
    encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, 'the gate process completes');
  return JSON.parse(result.stdout);
}

const opencode = report => report.components.find(entry => entry.kind === 'opencode' && entry.component === 'cli');

test('a machine with no optional ACP runtime passes', { skip: hostHasOpenCode }, t => {
  const paths = fixture(t);
  for (const [desktopPath, source] of [[undefined, 'fallback'], ['/usr/bin:/bin', 'supplied']]) {
    const report = inspect(paths, [], desktopPath);
    assert.equal(report.desktopPathSource, source);
    assert.equal(report.passed, true);
    assert.ok(report.components.every(entry => entry.status === 'not-installed'));
    assert.ok(report.components.every(entry => !('diagnostic' in entry)));
  }
});

test('a supplied graphical PATH selects and probes OpenCode in Desktop order on a non-mise host', { skip: hostHasOpenCode }, t => {
  const paths = fixture(t);
  const [graphicalBin, shellBin] = ['graphical-bin', 'shell-bin'].map(name => path.join(paths.home, name));
  for (const [dir, version] of [[graphicalBin, WRAPPER], [shellBin, '2.4.3']]) {
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'opencode'), '#!/bin/sh\nexec fixture-opencode-version\n', { mode: 0o755 });
    writeFileSync(path.join(dir, 'fixture-opencode-version'), `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
  }
  const shell = [shellBin, graphicalBin];
  const desktop = [graphicalBin, shellBin].join(path.delimiter);
  const report = inspect(paths, shell, desktop);
  assert.equal(report.desktopPathSource, 'supplied');
  assert.equal(report.passed, true);
  assert.equal(opencode(report).installed, WRAPPER);
  const competing = inspect(paths, shell, [shellBin, graphicalBin].join(path.delimiter));
  assert.equal(competing.passed, false);
  assert.equal(opencode(competing).status, 'mismatch');
  assert.equal(opencode(competing).installed, '2.4.3');
});

test('a shell-only OpenCode launcher fails until Desktop can resolve and verify it', { skip: hostHasOpenCode }, t => {
  const paths = fixture(t), prefix = path.join(paths.home, '.npm-global');
  installWrapper(prefix, { native: `#!/bin/sh\n[ "$1" = --version ] && echo ${WRAPPER} && exit 0\nexit 9\n` });
  const shell = [path.join(prefix, 'bin')];
  const fallback = inspect(paths, shell);
  assert.equal(fallback.desktopPathSource, 'fallback');
  assert.equal(fallback.passed, false);
  assert.equal(opencode(fallback).status, 'desktop-path-unverified');
  assert.match(opencode(fallback).diagnostic, /Set CODEX_BUILD_DESKTOP_PATH/);
  const shellOnly = inspect(paths, shell, '/usr/local/bin:/usr/bin:/bin');
  assert.equal(shellOnly.desktopPathSource, 'supplied');
  assert.equal(shellOnly.passed, false);
  assert.equal(opencode(shellOnly).status, 'shell-only');
  assert.match(opencode(shellOnly).diagnostic, /~\/\.local\/bin\/opencode/);
  linkForDesktop(paths.home, prefix);
  const report = inspect(paths);
  assert.equal(report.desktopPathSource, 'fallback');
  assert.equal(report.passed, true);
  assert.deepEqual(opencode(report), { kind: 'opencode', component: 'cli', expected: WRAPPER,
    reported: WRAPPER, installed: WRAPPER, status: 'verified' });
});

test('a Desktop-only wrapper missing its native executable and bin shim fails', { skip: hostHasOpenCode }, t => {
  const paths = fixture(t), prefix = path.join(paths.home, '.npm-global');
  installWrapper(prefix, { shim: false });
  const report = inspect(paths, [], path.join(prefix, 'bin'));
  const entry = opencode(report);
  assert.equal(report.passed, false);
  assert.equal(entry.status, 'broken');
  assert.equal(entry.installed, WRAPPER);
  assert.match(entry.diagnostic, /^@opencode\/cli 2\.4\.4 is installed at ~\/\.npm-global\/lib\/node_modules\/@opencode\/cli\./);
  assert.match(entry.diagnostic, /cannot resolve its opencode command/);
  assert.match(entry.diagnostic, /Reinstall @opencode\/cli@2\.4\.4, or install @opencode\/cli-linux-/);
  assert.ok(!entry.diagnostic.includes(paths.home), 'the home directory is not printed');
});

test('an orphaned wrapper in a mise Node installation fails', { skip: hostHasOpenCode }, t => {
  const paths = fixture(t);
  installWrapper(path.join(paths.home, '.local/share/mise/installs/node/24.18.0'), { shim: false });
  const entry = opencode(inspect(paths));
  assert.equal(entry.status, 'broken');
  assert.match(entry.diagnostic, /installed at ~\/\.local\/share\/mise\/installs\/node\/24\.18\.0\//);
});

test('a managed npm native executable is verified against its own package with no shell PATH entry or shim', {
  skip: hostHasOpenCode || !['x64', 'arm64'].includes(process.arch),
}, t => {
  const paths = fixture(t);
  const prefix = path.join(paths.home, '.local/share/mise/installs/node/24.18.0');
  const packageName = '@opencode/cli-linux-' + process.arch;
  const native = path.join(prefix, 'lib/node_modules', packageName);
  const executable = path.join(native, 'bin/opencode');
  mkdirSync(path.dirname(executable), { recursive: true });
  mkdirSync(path.join(prefix, 'bin'));
  writeFileSync(path.join(native, 'package.json'), JSON.stringify({ name: packageName, version: WRAPPER }));
  writeFileSync(executable, `#!/bin/sh\nprintf '%s\\n' '${WRAPPER}'\n`, { mode: 0o755 });
  symlinkSync(executable, path.join(prefix, 'bin/opencode'));
  const report = inspect(paths);
  assert.equal(report.passed, true);
  assert.equal(opencode(report).status, 'verified');
  assert.equal(opencode(report).installed, WRAPPER);

  writeFileSync(executable, '#!/bin/sh\necho 2.4.3\n', { mode: 0o755 });
  const mismatched = inspect(paths);
  assert.equal(mismatched.passed, false);
  assert.equal(opencode(mismatched).status, 'broken');
  assert.match(opencode(mismatched).diagnostic, /reports 2\.4\.3\. The selected executable’s package manifest reports 2\.4\.4/);
  assert.doesNotMatch(opencode(mismatched).diagnostic, /@opencode\/cli manifest|Reinstall @opencode\/cli@/);
});

test('two working OpenCode installations require explicit launcher selection', { skip: hostHasOpenCode }, t => {
  const f = fixture(t);
  const miseRoot = path.join(f.home, '.local/share/mise');
  const shim = path.join(miseRoot, 'shims');
  mkdirSync(shim, { recursive: true });
  const mise = path.join(miseRoot, 'mise');
  writeFileSync(mise, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  symlinkSync(mise, path.join(shim, 'opencode'));
  const prefixes = ['22.12.0', '24.18.0'].map(version => path.join(miseRoot, 'installs/node', version));
  for (const prefix of prefixes)
    installWrapper(prefix, { native: `#!/bin/sh\nprintf '%s\\n' '${WRAPPER}'\n` });

  const report = inspect(f, [shim]);
  assert.equal(report.passed, false);
  assert.equal(opencode(report).status, 'ambiguous');
  assert.equal(opencode(report).installed, null);
  assert.match(opencode(report).diagnostic, /Select the intended native executable/);
  assert.doesNotMatch(opencode(report).diagnostic, /reinstall|remove the wrapper/i);

  for (const prefix of prefixes) {
    const launcher = linkForDesktop(f.home, prefix);
    const selected = inspect(f, [shim]);
    rmSync(launcher);
    assert.equal(selected.passed, true);
    assert.equal(opencode(selected).status, 'verified');
  }
});

test('a resolved command whose native executable fails is not verified', { skip: hostHasOpenCode }, t => {
  const paths = fixture(t), prefix = path.join(paths.home, '.npm-global');
  installWrapper(prefix, { native: '#!/bin/sh\necho "failed to find the native executable" >&2\nexit 1\n' });
  linkForDesktop(paths.home, prefix);
  const report = inspect(paths);
  const entry = opencode(report);
  assert.equal(report.passed, false);
  assert.equal(entry.status, 'broken');
  assert.match(entry.diagnostic, /^opencode at ~\/\.npm-global\/lib\/node_modules\/@opencode\/cli\/bin\/opencode\.exe exited with status 1 when run with --version/);
});

test('a native executable whose program loader is missing is not verified', { skip: hostHasOpenCode }, t => {
  const paths = fixture(t), prefix = path.join(paths.home, '.npm-global');
  // A missing interpreter fails exactly like a musl ELF on a glibc host.
  installWrapper(prefix, { native: `#!${path.join(paths.home, 'missing/ld-musl-x86_64.so.1')}\n` });
  linkForDesktop(paths.home, prefix);
  const report = inspect(paths);
  assert.equal(report.passed, false);
  assert.equal(opencode(report).status, 'broken');
  assert.match(opencode(report).diagnostic, /could not start because its program loader is missing/);
});

test('a native executable from another release is not verified by the wrapper manifest', { skip: hostHasOpenCode }, t => {
  const paths = fixture(t), prefix = path.join(paths.home, '.npm-global');
  installWrapper(prefix, { native: '#!/bin/sh\necho 2.4.3\n' });
  linkForDesktop(paths.home, prefix);
  const entry = opencode(inspect(paths));
  assert.equal(entry.status, 'broken');
  assert.match(entry.diagnostic, /reports 2\.4\.3\. The selected executable’s package manifest reports 2\.4\.4/);
});

test('a command that prints no version is not verified', { skip: hostHasOpenCode }, t => {
  const paths = fixture(t), prefix = path.join(paths.home, '.npm-global');
  installWrapper(prefix, { native: '#!/bin/sh\necho ready\n' });
  linkForDesktop(paths.home, prefix);
  const entry = opencode(inspect(paths));
  assert.equal(entry.status, 'broken');
  assert.match(entry.diagnostic, /printed no version when run with --version/);
});
