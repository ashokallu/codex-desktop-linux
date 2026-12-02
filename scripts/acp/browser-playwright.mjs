// Playwright transport for the broker-owned shared browser.
//
// The browser is still the official system Chromium inside the same two-layer
// confinement: a root-mapped outer namespace that builds a narrow root and
// pivots into it, and an inner namespace that maps the browser to uid 1000.
// Playwright runs inside that confinement as the browser's launcher, so
// Chromium's renderer sandbox stays active and no debugging endpoint exists.
//
// Playwright cannot attach to an existing browser: connectOverCDP requires a
// WebSocket endpoint. The route publishes no such endpoint, so Playwright has
// to launch the browser itself, which means the Playwright runtime is staged
// into the confinement and becomes the browser's parent. That is why the
// staged tree is pinned: the launcher is code the host executes inside the
// confinement, and a mutable module directory would be a hole in the same
// chain the root-owned browser executable check protects.
//
// The agent-facing surface does not change. The agent still names only an
// operation and offline HTML; the host still validates every request, and the
// isolated executor still answers a fixed set of operations.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  BROWSER_DEV_ROUTE_UNAVAILABLE, SHARED_BROWSER_EXECUTABLE, assertBrowserConfinementAdmission,
  assertDevelopmentServerRoute, assertSharedBrowserExecutable, buildCompanionPlan, createBindTarget,
  createConfinementRoot, normalizeWriteAuthority, removeConfinementRoot, spawnConfinedCommand, stageCompanion,
} from './browser-confinement.mjs';
import { proveSharedBrowserIsolation } from './browser-proof.mjs';
import { piTreeDigest } from './pi-tree-digest.mjs';
import {
  BROWSER_SCREENSHOT_LIMIT_BYTES, BROWSER_TEXT_LIMIT_CHARS,
  BrowserRefusal, devCommandRefusal, parseBrowserRequest,
} from './browser-broker.mjs';
import {
  BROWSER_ASSET_LIMIT_BYTES, BROWSER_PAGE_FUNCTIONS, BROWSER_WORKSPACE_IDENTITY_CHANGED,
  assetContentType, boundSnapshot, devServerUrl, pinWorkspaceRoot, readWorkspaceBytes,
  resolveFixture, siteAssetPath, siteUrl,
} from './browser-page.mjs';

// The confinement owns the browser's arguments. Playwright adds its own
// defaults on top; the route's offline flags are passed explicitly so the
// browser keeps the same no-network, no-profile-sharing posture.
export const PLAYWRIGHT_OFFLINE_ARGUMENTS = Object.freeze([
  '--headless=new',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-extensions',
  '--disable-default-apps',
  '--no-proxy-server',
  '--mute-audio',
  '--host-resolver-rules=MAP * ~NOTFOUND',
]);
// The resolver applies its rule to a literal address as well, so the loopback
// is excluded from it only when a development server answers there.
const RESOLVER_RULES = '--host-resolver-rules=MAP * ~NOTFOUND';

const CHILD_SCRIPT_NAME = 'browser-playwright-child.mjs';
const CHILD_SCRIPT_PATH = '/opt/browser-playwright-child.mjs';
const TREE_DIGEST_SCRIPT_NAME = 'pi-tree-digest.mjs';
const TREE_DIGEST_SCRIPT_PATH = '/opt/pi-tree-digest.mjs';
const CHILD_CONFIG_PATH = '/etc/browser-playwright.json';
const PLAYWRIGHT_MODULE_TARGET = '/opt/playwright-core';
const NODE_EXECUTABLE = '/usr/bin/node';
const LAUNCH_TIMEOUT_MS = 60_000;
const OPERATION_TIMEOUT_MS = 30_000;
const PROFILE_DIRECTORY = '/tmp/codex-browser-profile';

function withTimeout(promise, ms, code, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new BrowserRefusal(code, message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The browser's shutdown is retried after a failed attempt. The active
// attempt is shared, so concurrent callers wait for the same shutdown, and a
// rejected attempt is replaced, so a later close tries again instead of
// returning the same rejection forever. The attempt is observed here, so a
// rejection never becomes an unhandled rejection.
export function createRetryableStop(shutdown) {
  if (typeof shutdown !== 'function') throw new BrowserRefusal('BROWSER_STATE_INVALID', 'the shutdown must be a function');
  let stopping = null;
  return () => {
    if (stopping === null) {
      const attempt = Promise.resolve().then(shutdown);
      stopping = attempt;
      attempt.catch(() => {}).finally(() => { if (stopping === attempt) stopping = null; });
    }
    return stopping;
  };
}

// The staged tree is the only code the host runs inside the confinement, so it
// is pinned the way the route pins every other runtime input. A pin is
// mandatory: the executor refuses a tree that is not pinned by a digest, so
// the host refuses it too and no unpinned tree ever reaches the confinement.
export async function verifyPlaywrightModules({ modulesRoot, sha256 }) {
  if (typeof modulesRoot !== 'string' || !path.isAbsolute(modulesRoot)) {
    throw new BrowserRefusal('BROWSER_PLAYWRIGHT_INVALID', 'the Playwright module root must be absolute');
  }
  let real = null;
  let stats = null;
  try {
    real = fs.realpathSync(modulesRoot);
    stats = fs.statSync(modulesRoot);
  } catch {
    // A root that is not on this host is a refusal with its own reason, not a
    // raw host error the caller would have to interpret.
    throw new BrowserRefusal('BROWSER_PLAYWRIGHT_INVALID', 'the Playwright module root is not present on this host');
  }
  if (real !== modulesRoot) {
    throw new BrowserRefusal('BROWSER_PLAYWRIGHT_INVALID', 'the Playwright module root must not be a symlink');
  }
  if (!stats.isDirectory()) {
    throw new BrowserRefusal('BROWSER_PLAYWRIGHT_INVALID', 'the Playwright module root must be a directory');
  }
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256)) {
    throw new BrowserRefusal('BROWSER_PLAYWRIGHT_INTEGRITY',
      'the staged Playwright tree must be pinned with a sha256 digest');
  }
  let digest = null;
  try { digest = await piTreeDigest(modulesRoot); }
  catch {
    // The tree could not be read, so its identity could not be proved.
    throw new BrowserRefusal('BROWSER_PLAYWRIGHT_INTEGRITY', 'the staged Playwright tree could not be read for verification');
  }
  if (digest !== sha256) {
    throw new BrowserRefusal('BROWSER_PLAYWRIGHT_INTEGRITY', 'the staged Playwright tree does not match its pin');
  }
  return { modulesRoot, sha256, pinned: true };
}

function childScriptSource() {
  // A literal specifier, so the runtime digest closure can see this edge.
  return fs.readFileSync(new URL('./browser-playwright-child.mjs', import.meta.url), 'utf8');
}

// The executor re-proves the staged tree's identity from inside the
// confinement, immediately before it loads the module. The same specifier
// keeps the digest walker inside the runtime closure.
function treeDigestSource() {
  return fs.readFileSync(new URL('./pi-tree-digest.mjs', import.meta.url), 'utf8');
}

// The private copy of the staged tree that the executor loads, and the proof
// of that copy. A relative symlink is copied verbatim, so the copy's digest is
// the digest of the tree the pin names. The copy is proved after it was
// taken, so the tree that is loaded is exactly the tree whose digest matched
// the pin.
export async function stagePlaywrightSnapshot(modulesRoot, snapshotPath, sha256) {
  fs.cpSync(modulesRoot, snapshotPath, { recursive: true, verbatimSymlinks: true, dereference: false });
  let digest = null;
  try { digest = await piTreeDigest(snapshotPath); }
  catch {
    throw new BrowserRefusal('BROWSER_PLAYWRIGHT_INTEGRITY',
      'the staged Playwright copy could not be read for verification');
  }
  if (digest !== sha256) {
    throw new BrowserRefusal('BROWSER_PLAYWRIGHT_INTEGRITY',
      'the staged Playwright copy does not match its pin');
  }
  return digest;
}

// Writes the executor and its configuration into the confinement root. The
// root is a plain directory until the confinement script mounts and pivots
// into it, so the host can place both files before the browser starts.
//
// The executor loads the module from a private copy of the staged tree, and
// that copy is proved after it was taken: the digest that matched the pin is
// the digest of the bytes the executor loads. The executor re-proves the
// mounted copy inside the confinement, at the moment the module is loaded.
async function stageChild(root, { modulesRoot, sha256 }, { allowLoopback = false } = {}) {
  fs.mkdirSync(path.join(root, 'opt'), { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(root, 'opt', CHILD_SCRIPT_NAME), childScriptSource(), { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'opt', TREE_DIGEST_SCRIPT_NAME), treeDigestSource(), { mode: 0o644 });
  const moduleSource = path.join(root, 'opt', 'playwright-snapshot');
  const snapshotDigest = await stagePlaywrightSnapshot(modulesRoot, moduleSource, sha256);
  fs.writeFileSync(path.join(root, 'etc', 'browser-playwright.json'), JSON.stringify({
    playwrightModule: PLAYWRIGHT_MODULE_TARGET,
    executablePath: SHARED_BROWSER_EXECUTABLE,
    profileDirectory: PROFILE_DIRECTORY,
    args: PLAYWRIGHT_OFFLINE_ARGUMENTS.map((argument) => (
      allowLoopback && argument === RESOLVER_RULES ? `${RESOLVER_RULES},EXCLUDE 127.0.0.1` : argument
    )),
    // The pin travels with the executor, so the copy can be proved again
    // inside the confinement, at the moment the module is loaded.
    moduleSha256: snapshotDigest,
    // The executor keeps the same page functions the DevTools transport
    // evaluates, so a fixture behaves the same way under either client.
    pageFunctions: { ...BROWSER_PAGE_FUNCTIONS },
  }), { mode: 0o644 });
  return [{ source: moduleSource, target: PLAYWRIGHT_MODULE_TARGET, writable: false }];
}

export async function startPlaywrightBrowserBroker({
  temporaryRoot, modulesRoot, sha256, workspaceRoot = null, workspaceIdentity = null,
  writeAuthority = null, log = () => {},
} = {}) {
  if (typeof temporaryRoot !== 'string' || !path.isAbsolute(temporaryRoot)) {
    throw new BrowserRefusal('BROWSER_STATE_INVALID', 'browser state directory must be an absolute path');
  }
  let admission;
  try {
    // Admission is the capability report and the pre-admission proof: route b
    // is not returned until Chromium has proved its renderer sandbox in the
    // exact production plan. The Playwright transport runs the same browser
    // inside the same confinement, so it is admitted the same way.
    admission = await assertBrowserConfinementAdmission({ temporaryRoot });
    assertSharedBrowserExecutable();
  } catch (error) {
    // The refusal keeps the exact reason: which sandbox tool is missing, or
    // why the shared browser identity could not be proved. Collapsing these
    // into one sentence left the owner with nothing to repair.
    throw new BrowserRefusal(error?.code ?? 'BROWSER_PREREQUISITES_UNAVAILABLE',
      typeof error?.message === 'string' && error.message !== ''
        ? error.message
        : 'shared browser isolation is unavailable on this host');
  }
  const selectedRoute = admission.route;
  const staged = await verifyPlaywrightModules({ modulesRoot, sha256 });

  let root = path.join(temporaryRoot, `browser-pw-${randomUUID()}`);
  let companionSpec = null;
  let companionPlan = null;
  let companionReady = false;
  // The session's write authority. A malformed authority does not break the
  // browser: it refuses the development server, which is the only route that
  // would use it.
  let authorityFailure = null;
  let authority = null;
  try {
    authority = normalizeWriteAuthority(writeAuthority);
  } catch (error) {
    authorityFailure = error;
  }
  let pinnedWorkspace = null;
  if (typeof workspaceRoot === 'string' && path.isAbsolute(workspaceRoot)) {
    try {
      pinnedWorkspace = pinWorkspaceRoot(workspaceRoot, { identity: workspaceIdentity });
    } catch (error) {
      // A workspace the host authorized and the broker cannot pin to the same
      // identity is refused: the browser never reads a directory that
      // replaced the authorized one.
      if (error?.message === BROWSER_WORKSPACE_IDENTITY_CHANGED) {
        throw new BrowserRefusal(BROWSER_WORKSPACE_IDENTITY_CHANGED,
          'the workspace no longer names the directory the host authorized');
      }
    }
  }
  let child = null;
  let closed = false;
  let requestId = 0;
  const pending = new Map();
  let buffer = '';

  function fail(code, message) {
    throw new BrowserRefusal(code, message);
  }

  // Ends the browser and removes both confinement roots. The browser may be
  // started again afterwards, which is what hosting a development server
  // needs: the server runs beside the browser, so the browser is started
  // again with it.
  async function shutdown() {
    for (const [, entry] of pending) entry.reject(new BrowserRefusal('BROWSER_CLOSED', 'shared browser is closed'));
    pending.clear();
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      try {
        await withTimeout(exited, 5_000, 'BROWSER_STOP_TIMEOUT', 'browser did not exit');
      } catch {
        throw new BrowserRefusal('BROWSER_CLEANUP_UNCONFIRMED', 'browser process did not exit within timeout');
      }
    }
    child = null;
    if (fs.existsSync(root)) {
      try {
        removeConfinementRoot(root, temporaryRoot);
      } catch (error) {
        log(`browser cleanup refused: ${error?.code ?? 'unknown'}`);
        throw new BrowserRefusal(error?.code ?? 'BROWSER_CLEANUP_UNCONFIRMED', error?.message ?? 'cleanup unconfirmed');
      }
    }
    closed = false;
  }

  const stop = createRetryableStop(async () => {
    try {
      await shutdown();
      closed = true;
      pinnedWorkspace?.close();
      pinnedWorkspace = null;
    } catch (error) {
      closed = false;
      throw error;
    }
  });

  function onFrame(line) {
    let frame = null;
    try { frame = JSON.parse(line); } catch { return; }
    // The executor asks the host for the assets a local site needs. The host
    // owns the workspace, so the bytes never travel through the browser and
    // the executor never learns a path.
    if (frame?.kind === 'asset') { void serveAsset(frame); return; }
    const entry = pending.get(frame?.id);
    if (entry === undefined) return;
    pending.delete(frame.id);
    if (frame.ok === true) entry.resolve(frame.result);
    else entry.reject(new BrowserRefusal(frame.code ?? 'BROWSER_OPERATION_FAILED', 'browser operation failed'));
  }

  // Answers one asset request from the session's own workspace. A request for
  // another origin is blocked, and a file that cannot be read is answered with
  // a not-found response rather than a leak.
  async function serveAsset(frame) {
    const id = frame?.id;
    if (!Number.isSafeInteger(id)) return;
    const relative = siteAssetPath(frame?.url ?? '');
    if (relative === null) {
      writeToChild({ kind: 'asset-result', id, status: 0 });
      return;
    }
    try {
      const bytes = readWorkspaceBytes({ workspaceRoot, relative, limitBytes: BROWSER_ASSET_LIMIT_BYTES, pinnedWorkspace });
      writeToChild({ kind: 'asset-result', id, status: 200,
        contentType: assetContentType(relative), body: bytes.toString('base64') });
    } catch {
      writeToChild({ kind: 'asset-result', id, status: 404 });
    }
  }

  function writeToChild(value) {
    try {
      child.stdio[0].write(`${JSON.stringify(value)}\n`);
    } catch (error) {
      /* the executor is gone; the operation fails on its own timeout */
    }
  }

  function send(request) {
    if (closed) fail('BROWSER_CLOSED', 'shared browser is closed');
    requestId += 1;
    const id = requestId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        child.stdio[0].write(`${JSON.stringify({ id, ...request })}\n`);
      } catch (error) {
        pending.delete(id);
        reject(new BrowserRefusal('BROWSER_OPERATION_FAILED', 'browser operation failed'));
      }
    });
  }

  async function provenIsolation(timeoutMs) {
    if (!child || child.exitCode !== null || child.signalCode !== null || closed) {
      fail('BROWSER_ISOLATION_UNPROVEN', 'shared browser child is not running');
    }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!child || child.exitCode !== null || child.signalCode !== null || closed) {
        fail('BROWSER_ISOLATION_UNPROVEN', 'shared browser child is not running');
      }
      // The proof is read against the same route the browser was launched on,
      // and against the same shared executable the route pinned.
      const result = proveSharedBrowserIsolation({
        leaderPid: child.pid, requireRenderer: true, route: selectedRoute,
        browserExecutable: SHARED_BROWSER_EXECUTABLE,
      });
      if (result.ok) return result.evidence;
      if (!['BROWSER_RENDERER_NOT_FOUND', 'BROWSER_PROCESS_NOT_FOUND'].includes(result.code) ||
          Date.now() >= deadline) {
        log(`browser isolation refused: ${result.code}`);
        fail('BROWSER_ISOLATION_UNPROVEN', 'shared browser isolation could not be proven: ' + result.code);
      }
      await sleep(100);
    }
  }

  async function launch() {
    createConfinementRoot(root);
    let companion = null;
    if (companionPlan !== null) {
      // The development server gets a mount namespace of its own with the
      // workspace in it, mounted with the session's own write authority. The
      // browser's namespace never holds the workspace, so the browser cannot
      // read the files it is asked to test.
      stageCompanion(root, { command: companionSpec.command, cwd: companionSpec.cwd, plan: companionPlan });
      companion = companionPlan;
    }
    const binds = await stageChild(root, staged, { allowLoopback: companionPlan !== null });
    for (const bind of binds) createBindTarget(root, bind.target);
    child = spawnConfinedCommand({
      root, route: selectedRoute, command: NODE_EXECUTABLE, args: [CHILD_SCRIPT_PATH, CHILD_CONFIG_PATH], binds, companion,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
    });
    child.on('error', (err) => {
      closed = true;
      const readyEntry = pending.get(0);
      if (readyEntry) {
        pending.delete(0);
        readyEntry.reject(new BrowserRefusal('BROWSER_LAUNCH_FAILED', err?.message ?? 'child process failed'));
      }
    });
    child.on('exit', () => {
      closed = true;
      const readyEntry = pending.get(0);
      if (readyEntry) {
        pending.delete(0);
        readyEntry.reject(new BrowserRefusal('BROWSER_LAUNCH_FAILED', 'child exited before ready'));
      }
    });
    child.stdio[3].setEncoding('utf8');
    child.stdio[3].on('data', chunk => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim() !== '') onFrame(line);
        index = buffer.indexOf('\n');
      }
    });
    // The executor answers a readiness frame before it serves operations.
    const ready = new Promise((resolve, reject) => {
      pending.set(0, { resolve, reject });
    });
    await withTimeout(ready, LAUNCH_TIMEOUT_MS, 'BROWSER_LAUNCH_FAILED', 'shared browser did not start');
    // The companion writes its ready file before it starts, so the file is
    // there when the browser answers, or the companion never came up.
    companionReady = companion === null || fs.existsSync(path.join(root, 'opt', 'companion-ready'));
    return provenIsolation(LAUNCH_TIMEOUT_MS);
  }

  // Opens a development server. The server answers inside the browser's own
  // namespace, so the browser reaches it over that namespace's loopback. The
  // executor's route handler stays off for this source: the namespace is the
  // boundary here, and the server is the only thing listening in it.
  async function openDevServer(spec) {
    // Route b has no second mount namespace for the companion and cannot
    // bring its loopback up. Refuse the operation at route selection, before
    // any browser or server starts, instead of failing after a launch with a
    // misleading mount-table reason.
    try {
      assertDevelopmentServerRoute(selectedRoute);
    } catch (error) {
      throw new BrowserRefusal(error?.code ?? BROWSER_DEV_ROUTE_UNAVAILABLE,
        error?.message ?? 'the development server is unavailable on this route');
    }
    // The whole argv is inspected, including shell and interpreter wrappers.
    const commandRefusal = devCommandRefusal(spec.command);
    if (commandRefusal !== null) {
      throw new BrowserRefusal(commandRefusal.code, commandRefusal.message);
    }
    if (workspaceRoot === null) {
      throw new BrowserRefusal('BROWSER_DEV_UNAVAILABLE',
        'this session has no workspace to run a development server in');
    }
    // The development server runs with the session's own write authority. A
    // grant that cannot be expressed against this workspace refuses the route
    // instead of widening it.
    let plan;
    try {
      if (authorityFailure !== null) throw authorityFailure;
      plan = buildCompanionPlan({ authority });
    } catch (error) {
      log(`development server refused: ${error?.code ?? 'BROWSER_DEV_SCOPE_REFUSED'}`);
      throw new BrowserRefusal('BROWSER_DEV_SCOPE_REFUSED',
        typeof error?.message === 'string' && error.message !== ''
          ? error.message
          : 'the development server cannot run with this session write authority');
    }
    let restarted = false;
    if (companionSpec === null || JSON.stringify(companionSpec) !== JSON.stringify(spec)) {
      await shutdown();
      companionSpec = spec;
      companionPlan = plan;
      root = path.join(temporaryRoot, `browser-pw-${randomUUID()}`);
      await launch();
      restarted = true;
      // The companion mounts the session's table before it starts. When it
      // never came up, the table could not be mounted, and the route is
      // refused rather than served from a wider workspace.
      if (!companionReady) {
        throw new BrowserRefusal('BROWSER_DEV_SCOPE_REFUSED',
          'the development server could not be mounted with the session mount table');
      }
    }
    const url = devServerUrl(spec);
    const deadline = Date.now() + OPERATION_TIMEOUT_MS;
    for (;;) {
      try {
        const result = await withTimeout(send({ op: 'open', dev: true, url }),
          OPERATION_TIMEOUT_MS, 'BROWSER_OPERATION_FAILED', 'shared browser operation failed');
        return { loaded: true, dev: { port: spec.port, path: spec.path, ...result }, ...(restarted ? { restarted: true } : {}) };
      } catch (error) {
        // The server may still be starting. The browser is retried until the
        // operation's own deadline, then the refusal names the reason.
        if (Date.now() >= deadline) {
          throw new BrowserRefusal('BROWSER_DEV_UNREACHABLE',
            'the development server did not answer on the port it was given');
        }
        await sleep(250);
      }
    }
  }

  async function run(request) {
    const parsed = parseBrowserRequest(request);
    if (parsed.op === 'close') {
      await stop();
      return { closed: true };
    }
    if (closed || child === null || child.exitCode !== null) fail('BROWSER_CLOSED', 'shared browser is closed');
    try {
      await provenIsolation(0);
      if (parsed.op === 'open') {
        // A fixture is read by the host from the session's own workspace. The
        // browser only ever receives the content, never a path.
        if (parsed.dev !== null) {
          return await openDevServer(parsed.dev);
        }
        if (parsed.site !== null) {
          // A local site is served from the same workspace over one synthetic
          // origin. The executor asks the host for every asset it needs, so
          // the page loads its own files and reaches nothing else.
          const result = await withTimeout(send({ op: 'open', site: parsed.site, url: siteUrl(parsed.site) }),
            OPERATION_TIMEOUT_MS, 'BROWSER_OPERATION_FAILED', 'shared browser operation failed');
          return { loaded: true, site: result.site };
        }
        let html = parsed.html;
        if (parsed.fixture !== null) {
          try {
            html = resolveFixture({ workspaceRoot, fixture: parsed.fixture, pinnedWorkspace });
          } catch (error) {
            const code = typeof error?.message === 'string' && /^BROWSER_[A-Z0-9_]{0,60}$/u.test(error.message)
              ? error.message : 'BROWSER_FIXTURE_INVALID';
            throw new BrowserRefusal(code, 'the fixture could not be read from this session');
          }
        }
        const result = await withTimeout(send({ op: 'open', html }), OPERATION_TIMEOUT_MS,
          'BROWSER_OPERATION_FAILED', 'shared browser operation failed');
        return { loaded: true, bytes: result.bytes };
      }
      if (parsed.op === 'snapshot') {
        const snapshot = await withTimeout(send({ op: 'snapshot' }), OPERATION_TIMEOUT_MS,
          'BROWSER_OPERATION_FAILED', 'shared browser operation failed');
        return boundSnapshot(snapshot);
      }
      if (parsed.op === 'click') {
        await withTimeout(send({ op: 'click', selector: parsed.selector }), OPERATION_TIMEOUT_MS,
          'BROWSER_OPERATION_FAILED', 'shared browser operation failed');
        return { clicked: true };
      }
      if (parsed.op === 'fill') {
        const filled = await withTimeout(send({ op: 'fill', selector: parsed.selector, value: parsed.value }),
          OPERATION_TIMEOUT_MS, 'BROWSER_OPERATION_FAILED', 'shared browser operation failed');
        return { filled: true, value: String(filled.value ?? '').slice(0, 200) };
      }
      if (parsed.op === 'screenshot') {
        const result = await withTimeout(send({ op: 'screenshot', selector: parsed.selector }),
          OPERATION_TIMEOUT_MS, 'BROWSER_OPERATION_FAILED', 'shared browser operation failed');
        if (typeof result.base64 !== 'string' ||
            Buffer.byteLength(result.base64, 'utf8') > BROWSER_SCREENSHOT_LIMIT_BYTES) {
          fail('BROWSER_RESULT_TOO_LARGE', 'screenshot exceeds the size limit');
        }
        return { mimeType: 'image/png', base64: result.base64 };
      }
      const op = parsed.op === 'text' ? 'text' : 'title';
      const result = await withTimeout(send({ op }), OPERATION_TIMEOUT_MS,
        'BROWSER_OPERATION_FAILED', 'shared browser operation failed');
      if (op === 'title') return { title: String(result.title ?? '').slice(0, 512) };
      const text = String(result.text ?? '');
      return { text: text.slice(0, BROWSER_TEXT_LIMIT_CHARS), truncated: text.length > BROWSER_TEXT_LIMIT_CHARS };
    } catch (error) {
      if (error instanceof BrowserRefusal) {
        if (error.code === 'BROWSER_ISOLATION_UNPROVEN') await stop();
        throw error;
      }
      throw new BrowserRefusal('BROWSER_OPERATION_FAILED', 'shared browser operation failed');
    }
  }

  let chain = Promise.resolve();
  function enqueue(task) {
    const next = chain.then(task, task);
    chain = next.then(() => undefined, () => undefined);
    return next;
  }

  try {
    await enqueue(async () => {
      const evidence = await launch();
      log(`shared browser launched with Playwright; renderers sandboxed: ${evidence.rendererCount > 0}`);
    });
  } catch (error) {
    await stop();
    if (error instanceof BrowserRefusal) throw error;
    throw new BrowserRefusal('BROWSER_LAUNCH_FAILED', 'shared browser could not be launched inside its isolation');
  }

  return {
    call: (request) => enqueue(() => run(request)),
    proof: () => enqueue(async () => {
      if (closed) fail('BROWSER_CLOSED', 'shared browser is closed');
      try {
        return await provenIsolation(0);
      } catch (error) {
        await stop();
        throw error;
      }
    }),
    close: () => enqueue(() => stop()),
    get closed() { return closed; },
  };
}
