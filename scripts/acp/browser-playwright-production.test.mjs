// Production Playwright access.
//
// The Playwright transport is the route's second client. It is implemented and
// proved, but the committed pin keeps it disabled until a host can prove the
// staged tree. These tests cover the operator's path to that state: the
// explicit transport override, the tree the pin names, and the identity the
// executor re-proves inside the confinement before it loads the module.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveBrowserTransport } from '../../linux-features/acp-task-ui/host-browser-access.mjs';
import { SHARED_BROWSER_EXECUTABLE, browserRouteAvailability } from './browser-confinement.mjs';
import {
  createRetryableStop, stagePlaywrightSnapshot, startPlaywrightBrowserBroker, verifyPlaywrightModules,
} from './browser-playwright.mjs';
import { pinWorkspaceRoot, readWorkspaceBytes } from './browser-page.mjs';
import { isImmutableRuntimeTree, piTreeDigest } from './pi-tree-digest.mjs';
import { publishTree, verifySourceDigest } from '../stage-playwright-runtime.mjs';

const CORE = path.dirname(fileURLToPath(import.meta.url));
const PIN = path.resolve(CORE, '../../linux-features/acp-task-ui/browser-playwright.json');
const PINNED = JSON.parse(fs.readFileSync(PIN, 'utf8'));
const STATE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'codex-desktop-dev', 'pw');
fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });

// The staged runtime is host deployment state. The test uses the first install
// it can find and pins it by content, exactly like the route.
function findPlaywrightModules() {
  const override = process.env.CODEX_PLAYWRIGHT_MODULES;
  const candidates = [
    ...(typeof override === 'string' && override !== '' ? [override] : []),
    ...PINNED.moduleRoots,
    path.join(os.homedir(), 'node_modules', 'playwright-core'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory() && fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    } catch { /* try the next candidate */ }
  }
  return null;
}

const modulesRoot = findPlaywrightModules();
// The shared skip predicate: the route that was demonstrated, or a typed reason
// naming the route that could not be. The staged runtime is the second reason,
// because the transport cannot start without a tree it can pin by content.
const availability = await browserRouteAvailability({ temporaryRoot: STATE });
const playwrightMissing = !availability.available
  ? availability.skipReason
  : modulesRoot === null ? 'no Playwright runtime is installed' : false;

function withEnv(values, action) {
  const previous = new Map();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return action();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('the committed configuration keeps the route on its own DevTools client', () => {
  withEnv({ CODEX_PLAYWRIGHT_MODULES: undefined }, () => {
    const transport = resolveBrowserTransport({ configPath: PIN });
    assert.equal(transport.kind, 'cdp');
  });
});

test('the operator selects the Playwright transport and the pin still holds', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-override-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  withEnv({ CODEX_PLAYWRIGHT_MODULES: root }, () => {
    const transport = resolveBrowserTransport({ configPath: PIN });
    assert.equal(transport.kind, 'playwright');
    assert.equal(transport.modulesRoot, root);
    // The override selects the transport; it never relaxes the pin.
    assert.equal(transport.sha256, PINNED.sha256);
  });
});

test('an override that names no tree refuses to fall back to another client', (t) => {
  const missing = path.join(os.tmpdir(), 'pw-absent-tree');
  t.after(() => fs.rmSync(missing, { recursive: true, force: true }));
  withEnv({ CODEX_PLAYWRIGHT_MODULES: missing }, () => {
    const transport = resolveBrowserTransport({ configPath: PIN });
    assert.equal(transport.kind, 'playwright');
    assert.equal(transport.modulesRoot, missing);
  });
});

test('the staged tree must be the tree the pin names', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'index.js'), 'export const value = 1;\n');
  const digest = await piTreeDigest(root);
  assert.equal(await verifySourceDigest({ source: root, expected: digest }), digest);
  await assert.rejects(verifySourceDigest({ source: root, expected: 'a'.repeat(64) }),
    (error) => error?.code === 'PLAYWRIGHT_SOURCE_PIN_MISMATCH');
  // A symlinked root is refused: the digest pins content, not a path.
  const link = path.join(root, '..', `pw-link-${process.pid}`);
  fs.symlinkSync(root, link);
  t.after(() => fs.rmSync(link, { recursive: true, force: true }));
  await assert.rejects(verifySourceDigest({ source: link, expected: digest }),
    (error) => error?.code === 'PLAYWRIGHT_SOURCE_INVALID');
});

test('publishing copies the pinned tree and proves the copy', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-publish-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const source = path.join(base, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'index.js'), 'export const value = 1;\n');
  const digest = await piTreeDigest(source);
  const destination = path.join(base, 'staged');
  await publishTree({ source, destination, expected: digest });
  assert.equal(await piTreeDigest(destination), digest);
  // A second publish refuses rather than replacing a tree in place.
  await assert.rejects(publishTree({ source, destination, expected: digest }),
    (error) => error?.code === 'PLAYWRIGHT_DESTINATION_PRESENT');
});

test('the executor refuses a staged tree that does not match its pin', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-child-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const configPath = path.join(base, 'browser-playwright.json');
  const outputPath = path.join(base, 'response.ndjson');
  fs.writeFileSync(configPath, JSON.stringify({
    // The tree the executor would load is absent, so its identity cannot be
    // proved and the executor must refuse before it loads anything.
    playwrightModule: '/opt/playwright-core',
    executablePath: SHARED_BROWSER_EXECUTABLE,
    profileDirectory: '/tmp/codex-browser-profile',
    args: ['--headless=new'],
    moduleSha256: 'a'.repeat(64),
    pageFunctions: { snapshot: '() => 1', fill: '() => 1', clickPoint: '() => 1', elementRect: '() => 1' },
  }));
  const fd = fs.openSync(outputPath, 'w');
  const child = spawn(process.execPath, [path.join(CORE, 'browser-playwright-child.mjs'), configPath],
    { stdio: ['pipe', 'pipe', 'pipe', fd, 'pipe'] });
  fs.closeSync(fd);
  const exit = await new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const frames = fs.readFileSync(outputPath, 'utf8').split('\n').filter(line => line.trim() !== '');
  assert.equal(exit, 1);
  assert.equal(frames.length, 1);
  const frame = JSON.parse(frames[0]);
  assert.equal(frame.ok, false);
  assert.equal(frame.code, 'BROWSER_PLAYWRIGHT_INTEGRITY');
});

test('the transport is admitted and its executor starts inside the confinement',
  { skip: availability.available ? false : availability.skipReason, timeout: 180_000 }, async (t) => {
    // A tree that is not a Playwright runtime, pinned by its own content. The
    // transport must be admitted, stage its executor, prove the staged copy and
    // start the executor inside the confinement. The executor then refuses the
    // module it was given, which is what proves the whole path ran.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-admission-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const tree = path.join(base, 'tree');
    fs.mkdirSync(tree, { recursive: true });
    fs.writeFileSync(path.join(tree, 'package.json'),
      JSON.stringify({ name: 'playwright-core', version: '1.49.1', main: 'index.js' }));
    fs.writeFileSync(path.join(tree, 'index.js'),
      "throw new Error('BROWSER_PLAYWRIGHT_FAKE_RUNTIME');\n");
    const sha256 = await piTreeDigest(tree);
    const state = path.join(base, 'state');
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    await assert.rejects(() => startPlaywrightBrowserBroker({ temporaryRoot: state, modulesRoot: tree, sha256 }),
      (error) => {
        assert.equal(error?.code ?? error?.reason, 'BROWSER_PLAYWRIGHT_FAKE_RUNTIME',
          'the staged executor started and refused the module it was given');
        return true;
      });
    assert.equal(fs.readdirSync(state).some((name) => name.startsWith('browser-pw-')), false,
      'the refused transport removed its confinement root');
  });

test('a staged tree that is not present is refused after the admission, not before it',
  { skip: availability.available ? false : availability.skipReason }, async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-admission-order-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const missing = path.join(base, 'absent');
    // The admission passed on this host, so the refusal is the module's and
    // not the admission's.
    await assert.rejects(() => startPlaywrightBrowserBroker({
      temporaryRoot: base, modulesRoot: missing, sha256: 'a'.repeat(64),
    }), (error) => {
      assert.equal(error?.code ?? error?.reason, 'BROWSER_PLAYWRIGHT_INVALID');
      return true;
    });
  });

test('the production transport starts the browser through the pinned tree',
  { skip: playwrightMissing, timeout: 300_000 }, async (t) => {
    const sha256 = await piTreeDigest(modulesRoot);
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-state-'));
    t.after(() => fs.rmSync(state, { recursive: true, force: true }));
    const broker = await startPlaywrightBrowserBroker({
      temporaryRoot: state, modulesRoot, sha256,
    });
    t.after(() => broker.close());
    const opened = await broker.call({ op: 'open', html: '<p id="p">production</p>' });
    assert.equal(opened.bytes > 0, true);
    const text = await broker.call({ op: 'text' });
    assert.match(text.text, /production/);
  });
test('runtime trust covers descendants and rejects escaping symlinks', (t) => {
  if (typeof process.getuid !== 'function') return t.skip('UID unavailable');
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'playwright-trust-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'runtime');
  fs.mkdirSync(root, { mode: 0o755 });
  const file = path.join(root, 'module.js');
  fs.writeFileSync(file, 'module.exports = 1;', { mode: 0o644 });
  const options = { ownerUid: process.getuid(), checkAncestors: false };
  assert.equal(isImmutableRuntimeTree(root, options), true);
  fs.chmodSync(file, 0o666);
  assert.equal(isImmutableRuntimeTree(root, options), false);
  fs.chmodSync(file, 0o644);
  const outside = path.join(parent, 'outside.js');
  fs.writeFileSync(outside, 'outside');
  fs.symlinkSync(outside, path.join(root, 'escape.js'));
  assert.equal(isImmutableRuntimeTree(root, options), false);
});

test('staging preserves an existing destination and unrelated staging directory', async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'playwright-stage-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const source = path.join(parent, 'source');
  const destination = path.join(parent, 'runtime');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'module.js'), 'module.exports = 1;');
  const digest = await piTreeDigest(source);
  const unrelated = `${destination}.staging-${process.pid}`;
  fs.mkdirSync(unrelated);
  fs.writeFileSync(path.join(unrelated, 'keep'), 'keep');
  fs.chmodSync(parent, 0o777);
  await assert.rejects(publishTree({ source, destination, expected: digest, requireImmutable: true }),
    (error) => error.code === 'PLAYWRIGHT_DESTINATION_NOT_ROOT');
  assert.equal(fs.existsSync(destination), false);
  fs.chmodSync(parent, 0o700);
  await publishTree({ source, destination, expected: digest });
  assert.equal(fs.readFileSync(path.join(unrelated, 'keep'), 'utf8'), 'keep');
  await assert.rejects(publishTree({ source, destination, expected: digest }),
    (error) => error.code === 'PLAYWRIGHT_DESTINATION_PRESENT');
  assert.equal(fs.readFileSync(path.join(destination, 'module.js'), 'utf8'), 'module.exports = 1;');
});

test('an override with missing or unreadable pin fails closed', () => {
  const missingPin = path.join(os.tmpdir(), `pw-missing-pin-${process.pid}.json`);
  withEnv({ CODEX_PLAYWRIGHT_MODULES: '/opt/playwright-core' }, () => {
    assert.throws(
      () => resolveBrowserTransport({ configPath: missingPin }),
      /ACP_PLAYWRIGHT_PIN_MISSING/
    );
  });
});

test('a user-writable pinned tree is accepted by verifyPlaywrightModules and verified by pin', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-writable-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'index.js'), 'export const value = 1;\n');
  const digest = await piTreeDigest(root);
  const verified = await verifyPlaywrightModules({ modulesRoot: root, sha256: digest });
  assert.equal(verified.pinned, true);
  assert.equal(verified.sha256, digest);
  assert.equal(isImmutableRuntimeTree(root), false);
  // An unpinned tree that is user-writable is rejected
  await assert.rejects(
    verifyPlaywrightModules({ modulesRoot: root }),
    (error) => error.reason === 'BROWSER_PLAYWRIGHT_INTEGRITY'
  );
});

test('transactional replace updates destination and respects --replace', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-replace-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const source1 = path.join(base, 'source1');
  fs.mkdirSync(source1);
  fs.writeFileSync(path.join(source1, 'index.js'), 'v1\n');
  const digest1 = await piTreeDigest(source1);

  const destination = path.join(base, 'runtime');
  await publishTree({ source: source1, destination, expected: digest1 });
  assert.equal(fs.readFileSync(path.join(destination, 'index.js'), 'utf8'), 'v1\n');

  // Without replace: throws PLAYWRIGHT_DESTINATION_PRESENT
  await assert.rejects(
    publishTree({ source: source1, destination, expected: digest1 }),
    (error) => error.code === 'PLAYWRIGHT_DESTINATION_PRESENT'
  );

  // With replace: updates successfully
  const source2 = path.join(base, 'source2');
  fs.mkdirSync(source2);
  fs.writeFileSync(path.join(source2, 'index.js'), 'v2\n');
  const digest2 = await piTreeDigest(source2);
  await publishTree({ source: source2, destination, expected: digest2, replace: true });
  assert.equal(fs.readFileSync(path.join(destination, 'index.js'), 'utf8'), 'v2\n');
});

test('committed pin metadata matches the published playwright-core@1.49.1 package', () => {
  assert.equal(PINNED.package, 'playwright-core');
  assert.equal(PINNED.version, '1.49.1');
  assert.equal(PINNED.derivation, 'npm:playwright-core@1.49.1');
  assert.equal(PINNED.sha256, '21092658c9c34bad6bcda162e229027feab30bac6f630be7c29f05f0619a141e');
  assert.equal(PINNED.tarballSha256, 'fc7544a2dbc24341dfc63c4a67c62ce593bc2e7e3257690f2d12d2f7d2b2d636');
  assert.equal(PINNED.integrity, 'sha512-BzmpVcs4kE2CH15rWfzpjzVGhWERJfmnXmniSyKeRZUs9Ws65m+RGIi7mjJK/euCegfn3i7jvqWeWyHe9y3Vgg==');
  assert.equal(PINNED.tarballUrl, 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.49.1.tgz');
  assert.equal(PINNED.derivation, `npm:${PINNED.package}@${PINNED.version}`);
  assert.equal(PINNED.tarballUrl, `https://registry.npmjs.org/${PINNED.package}/-/${PINNED.package}-${PINNED.version}.tgz`);
  assert.equal(PINNED.tarball?.sha256, PINNED.tarballSha256);
  assert.equal(PINNED.tarball?.integrity, PINNED.integrity);
  assert.equal(PINNED.tarball?.url, PINNED.tarballUrl);
});

test('staging runtime verifies derivation from source tree without network access', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-tree-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const pkgDir = path.join(base, 'package');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'playwright-core', version: '1.49.1' }));
  fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export const simulated = true;\n');
  const expectedDigest = await piTreeDigest(pkgDir);

  // 1. Successful verification and publish from verified source tree
  const destination = path.join(base, 'staged-runtime');
  await verifySourceDigest({ source: pkgDir, expected: expectedDigest });
  await publishTree({ source: pkgDir, destination, expected: expectedDigest });
  assert.equal(await piTreeDigest(destination), expectedDigest);
  assert.equal(fs.readFileSync(path.join(destination, 'index.js'), 'utf8'), 'export const simulated = true;\n');

  // 2. Corrupted expected digest fails closed
  await assert.rejects(
    verifySourceDigest({ source: pkgDir, expected: '0'.repeat(64) }),
    (error) => error?.code === 'PLAYWRIGHT_SOURCE_PIN_MISMATCH'
  );
});

test('inspected published npm tarball and extracted package match committed pin and derivation', async (t) => {
  // The npm provenance cache is named by the operator. Without the variable
  // the check reports a named skip; with it, a missing or partial cache fails
  // instead of silently reducing the assertions.
  const devCheckDir = process.env.PLAYWRIGHT_PIN_CHECK_DIR;
  if (typeof devCheckDir !== 'string' || devCheckDir === '') {
    t.skip('PLAYWRIGHT_PIN_CHECK_DIR is not set: the npm provenance cache is not available on this host');
    return;
  }
  assert.ok(fs.existsSync(devCheckDir), 'the named provenance cache is missing on this host');
  const tarball = path.join(devCheckDir, `${PINNED.package}-${PINNED.version}.tgz`);
  const extracted = path.join(devCheckDir, 'package');
  assert.ok(fs.existsSync(tarball), 'the named provenance cache has no published tarball');
  assert.ok(fs.existsSync(extracted), 'the named provenance cache has no extracted package');

  const bytes = fs.readFileSync(tarball);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const integrity = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;
  assert.equal(sha256, PINNED.tarballSha256);
  assert.equal(integrity, PINNED.integrity);

  const digest = await piTreeDigest(extracted);
  assert.equal(digest, PINNED.sha256);
  const pkgJson = JSON.parse(fs.readFileSync(path.join(extracted, 'package.json'), 'utf8'));
  assert.equal(pkgJson.name, PINNED.package);
  assert.equal(pkgJson.version, PINNED.version);

  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-staged-check-'));
  t.after(() => fs.rmSync(dest, { recursive: true, force: true }));
  const stagedDest = path.join(dest, 'playwright-core');
  await publishTree({ source: extracted, destination: stagedDest, expected: PINNED.sha256 });
  assert.equal(await piTreeDigest(stagedDest), PINNED.sha256);
});

test('a failed shutdown is replaced, so a later close retries it', async () => {
  let attempts = 0;
  const stop = createRetryableStop(async () => {
    attempts += 1;
    if (attempts === 1) throw Error('shutdown refused');
  });
  await assert.rejects(() => stop(), /shutdown refused/);
  // The rejected attempt is not kept: the next close tries the shutdown again.
  await stop();
  assert.equal(attempts, 2, 'the failed attempt was replaced and the retry succeeded');
});

test('the private Playwright copy keeps a relative symlink and is proved after the copy', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-snapshot-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const source = path.join(base, 'source');
  fs.mkdirSync(path.join(source, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(source, 'lib', 'module.js'), 'module.exports = 1;\n');
  fs.symlinkSync('lib/module.js', path.join(source, 'entry.js'));
  const digest = await piTreeDigest(source);
  const snapshot = path.join(base, 'snapshot');
  const proven = await stagePlaywrightSnapshot(source, snapshot, digest);
  assert.equal(proven, digest);
  // The link text is kept, so the copy is the tree the pin names.
  assert.equal(fs.readlinkSync(path.join(snapshot, 'entry.js')), 'lib/module.js');
  assert.equal(await piTreeDigest(snapshot), digest);
  // A copy that does not match the pin is refused.
  await assert.rejects(stagePlaywrightSnapshot(source, path.join(base, 'other'), 'b'.repeat(64)),
    (error) => error?.reason === 'BROWSER_PLAYWRIGHT_INTEGRITY');
});

test('publishing keeps a relative symlink verbatim', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-publish-link-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const source = path.join(base, 'source');
  fs.mkdirSync(path.join(source, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(source, 'lib', 'module.js'), 'module.exports = 1;\n');
  fs.symlinkSync('lib/module.js', path.join(source, 'entry.js'));
  const digest = await piTreeDigest(source);
  const destination = path.join(base, 'runtime');
  await publishTree({ source, destination, expected: digest });
  assert.equal(fs.readlinkSync(path.join(destination, 'entry.js')), 'lib/module.js');
  assert.equal(await piTreeDigest(destination), digest);
});

test('a failed replace restores the previous destination', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-replace-fail-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const previous = path.join(base, 'source1');
  fs.mkdirSync(previous);
  fs.writeFileSync(path.join(previous, 'index.js'), 'v1\n');
  const destination = path.join(base, 'runtime');
  await publishTree({ source: previous, destination, expected: await piTreeDigest(previous) });
  const source = path.join(base, 'source2');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'index.js'), 'v2\n');
  const digest = await piTreeDigest(source);

  // The publication fails after the previous destination was moved aside.
  const original = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (typeof from === 'string' && from.includes('.runtime.staging-')) {
      const error = new Error('rename refused');
      error.code = 'EIO';
      throw error;
    }
    return original(from, to);
  };
  t.after(() => { fs.renameSync = original; });
  await assert.rejects(publishTree({ source, destination, expected: digest, replace: true }),
    (error) => error?.code === 'PLAYWRIGHT_PUBLISH_FAILED');
  fs.renameSync = original;
  // The previous destination is back, and it still holds the previous tree.
  assert.equal(fs.readFileSync(path.join(destination, 'index.js'), 'utf8'), 'v1\n');
  assert.equal(await piTreeDigest(destination), await piTreeDigest(previous));
});

test('an unpinned staged tree is refused, because the executor refuses it too', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-unpinned-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'index.js'), 'export const value = 1;\n');
  // No digest at all.
  await assert.rejects(verifyPlaywrightModules({ modulesRoot: root }),
    (error) => error?.reason === 'BROWSER_PLAYWRIGHT_INTEGRITY');
  // A digest that is not a sha256.
  await assert.rejects(verifyPlaywrightModules({ modulesRoot: root, sha256: 'not-a-digest' }),
    (error) => error?.reason === 'BROWSER_PLAYWRIGHT_INTEGRITY');
});

// The workspace pin is shared by both transports: it names the directory the
// host authorized, and it is the directory every fixture and site read is
// anchored to.
test('the workspace pin is bound to the identity the host authorized', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-workspace-identity-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(workspace);
  const info = fs.lstatSync(fs.realpathSync(workspace), { bigint: true });
  const identity = { dev: String(info.dev), ino: String(info.ino) };
  const pinned = pinWorkspaceRoot(workspace, { identity });
  t.after(() => pinned.close());
  assert.equal(String(pinned.dev), identity.dev);
  assert.equal(String(pinned.ino), identity.ino);

  // A directory that replaced the workspace after the host's check is
  // refused instead of pinned.
  const replacement = path.join(base, 'replacement');
  fs.mkdirSync(replacement);
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.symlinkSync(replacement, workspace);
  assert.throws(() => pinWorkspaceRoot(workspace, { identity }),
    /BROWSER_WORKSPACE_IDENTITY_CHANGED/);
});

test('a workspace root that is a symlink is read from the directory it names', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-workspace-link-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const real = path.join(base, 'real');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'fixture.html'), '<p>linked workspace</p>');
  const link = path.join(base, 'link');
  fs.symlinkSync(real, link);
  const pinned = pinWorkspaceRoot(link);
  t.after(() => pinned.close());
  const bytes = readWorkspaceBytes({ workspaceRoot: link, relative: 'fixture.html',
    limitBytes: 4096, pinnedWorkspace: pinned });
  assert.equal(bytes.toString('utf8'), '<p>linked workspace</p>');
});
