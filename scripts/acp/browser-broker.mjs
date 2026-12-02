// Broker-owned shared browser. The broker, outside any browser namespace, starts
// the official Chromium with a fixed argument list inside the two-layer browser
// confinement, drives it over --remote-debugging-pipe with the few protocol
// methods below, and proves its isolation from /proc before each operation.
// The agent supplies only an operation, offline HTML, a workspace path or a
// development server to run: never a CDP method or a launch switch. No
// Playwright runs in this broker. Agent code runs only in the companion beside
// the browser, in a root of its own, and only when the agent asks for a
// development server.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  BROWSER_DEV_ROUTE_UNAVAILABLE, BROWSER_SANDBOX_UNPROVEN, SHARED_BROWSER_EXECUTABLE,
  assertBrowserConfinementAdmission, assertDevelopmentServerRoute, assertSharedBrowserExecutable,
  browserLaunchArguments, buildCompanionPlan, createConfinementRoot, normalizeWriteAuthority,
  removeConfinementRoot, spawnConfinedCommand, stageCompanion,
} from './browser-confinement.mjs';
import { createCdpPipeClient } from './browser-cdp.mjs';
import { proveSharedBrowserIsolation } from './browser-proof.mjs';
import {
  BROWSER_ASSET_LIMIT_BYTES, BROWSER_PAGE_FUNCTIONS, BROWSER_WORKSPACE_IDENTITY_CHANGED,
  assetContentType, boundSnapshot, devServerUrl,
  pinWorkspaceRoot, readWorkspaceBytes, resolveFixture, siteAssetPath, siteUrl, validateDevSource, validateFixturePath,
  validateSelector, validateSitePath, validateValue,
} from './browser-page.mjs';

export { browserLaunchArguments };

export const BROWSER_OPERATIONS = Object.freeze([
  'open', 'text', 'title', 'snapshot', 'click', 'fill', 'screenshot', 'close',
]);
export const BROWSER_HTML_LIMIT_BYTES = 256 * 1024;
export const BROWSER_TEXT_LIMIT_CHARS = 64 * 1024;
export const BROWSER_SCREENSHOT_LIMIT_BYTES = 4 * 1024 * 1024;
export const BROWSER_LAUNCH_TIMEOUT_MS = 20_000;
export const BROWSER_OPERATION_TIMEOUT_MS = 15_000;

const READY_HTML = '<!doctype html><meta charset="utf-8"><title>codex-browser-ready</title><p>ready</p>';

// Every operation names the fields it accepts. An operation that carries an
// extra field is refused before the browser sees it.
const OPERATION_KEYS = Object.freeze({
  open: Object.freeze(['op', 'html', 'fixture', 'site', 'dev']),
  text: Object.freeze(['op']),
  title: Object.freeze(['op']),
  snapshot: Object.freeze(['op']),
  click: Object.freeze(['op', 'selector']),
  fill: Object.freeze(['op', 'selector', 'value']),
  screenshot: Object.freeze(['op', 'selector']),
  close: Object.freeze(['op']),
});

export class BrowserRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BrowserRefusal';
    this.code = code;
    this.reason = code;
  }
}

export function parseBrowserRequest(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BrowserRefusal('BROWSER_ARGUMENT_INVALID', 'browser request must be an object');
  }
  if (!BROWSER_OPERATIONS.includes(value.op)) {
    throw new BrowserRefusal('BROWSER_OPERATION_UNKNOWN', 'browser operation is not supported');
  }
  const allowedKeys = OPERATION_KEYS[value.op];
  if (Object.keys(value).some((key) => !allowedKeys.includes(key))) {
    throw new BrowserRefusal('BROWSER_ARGUMENT_INVALID', 'browser operation received an unsupported field');
  }
  if (value.op === 'open') {
    const hasHtml = value.html !== undefined && value.html !== null;
    const hasFixture = value.fixture !== undefined && value.fixture !== null;
    const hasSite = value.site !== undefined && value.site !== null;
    const hasDev = value.dev !== undefined && value.dev !== null;
    if ([hasHtml, hasFixture, hasSite, hasDev].filter(Boolean).length !== 1) {
      throw new BrowserRefusal('BROWSER_ARGUMENT_INVALID',
        'open needs exactly one of HTML text, a fixture, a site or a development server');
    }
    if (hasHtml) {
      if (typeof value.html !== 'string' || value.html.includes('\0') ||
          Buffer.byteLength(value.html, 'utf8') > BROWSER_HTML_LIMIT_BYTES) {
        throw new BrowserRefusal('BROWSER_ARGUMENT_INVALID', 'open needs HTML text within the size limit');
      }
      return { op: 'open', html: value.html, fixture: null, site: null, dev: null };
    }
    if (hasFixture) {
      try {
        return { op: 'open', html: null, fixture: validateFixturePath(value.fixture), site: null, dev: null };
      } catch {
        throw new BrowserRefusal('BROWSER_FIXTURE_INVALID', 'the fixture must be a bounded workspace-relative path');
      }
    }
    if (hasSite) {
      try {
        return { op: 'open', html: null, fixture: null, site: validateSitePath(value.site), dev: null };
      } catch {
        throw new BrowserRefusal('BROWSER_FIXTURE_INVALID', 'the site must be a bounded workspace-relative HTML path');
      }
    }
    try {
      return { op: 'open', html: null, fixture: null, site: null, dev: validateDevSource(value.dev) };
    } catch {
      throw new BrowserRefusal('BROWSER_DEV_INVALID',
        'the development server needs a command, a workspace directory and a port');
    }
  }
  if (value.op === 'click' || value.op === 'fill' || value.op === 'screenshot') {
    const named = value.selector !== undefined && value.selector !== null;
    let selector = null;
    if (named) {
      try {
        selector = validateSelector(value.selector);
      } catch {
        throw new BrowserRefusal('BROWSER_SELECTOR_INVALID', 'the selector must be a bounded CSS selector');
      }
    }
    if (value.op === 'screenshot') return { op: 'screenshot', selector };
    if (selector === null) {
      throw new BrowserRefusal('BROWSER_ARGUMENT_INVALID', 'the operation needs a selector');
    }
    if (value.op === 'click') return { op: 'click', selector };
    let filled = null;
    try {
      filled = validateValue(value.value);
    } catch {
      throw new BrowserRefusal('BROWSER_VALUE_INVALID', 'the value must be within the size limit');
    }
    return { op: 'fill', selector, value: filled };
  }
  return { op: value.op };
}

// Removes paths and identifiers from a launch diagnostic before it is logged
// or turned into user-facing text. The tail is bounded so a noisy browser
// cannot control the size of the message.
export function redactLaunchDiagnostic(value, paths = []) {
  let text = String(value ?? '');
  for (const entry of paths) {
    if (typeof entry === 'string' && entry.length > 1) text = text.split(entry).join('<path>');
  }
  text = text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    .replace(/\/(?:home|tmp|var|run|srv|mnt|media)\/[^\s:'"()[\]]+/gu, '<path>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/giu, '<id>')
    .replace(/\b\d{5,}\b/gu, '<id>');
  return text.slice(-2048);
}

// Maps the sandbox-failure signatures a confined Chromium can print to the
// typed refusal. A genuinely unclassified failure keeps the generic
// BROWSER_LAUNCH_FAILED code. The message is fixed per signature, so it never
// contains a host path, a worktree path or a session identifier.
export function classifyBrowserLaunchFailure({ stderr = '', temporaryRoot = null, root = null } = {}) {
  const text = String(stderr ?? '');
  const redacted = redactLaunchDiagnostic(text, [temporaryRoot, root]);
  const item = /CODEX_CONFINEMENT_UNPROVEN\s+([a-z0-9-]+)/u.exec(text)?.[1] ?? null;
  if (item !== null) {
    return Object.freeze({
      code: BROWSER_SANDBOX_UNPROVEN,
      item,
      message: `the browser's confinement could not prove ${item}`,
      remedy: 'use a host where the selected namespace route can provide the full mount table and an active renderer sandbox',
      diagnostic: redacted,
    });
  }
  if (/setuid_sandbox_host\.cc|SUID sandbox helper binary was found|chrome-sandbox/iu.test(text)) {
    return Object.freeze({
      code: BROWSER_SANDBOX_UNPROVEN,
      item: 'setuid-helper',
      message: 'Chromium found a setuid sandbox helper it could not use inside the confinement',
      remedy: 'remove the setuid chrome-sandbox helper from the bound browser tree, or use a Chromium build whose namespace sandbox works here',
      diagnostic: redacted,
    });
  }
  if (/No usable sandbox|zygote_host_impl_linux\.cc|Failed to move to new namespace/iu.test(text)) {
    return Object.freeze({
      code: BROWSER_SANDBOX_UNPROVEN,
      item: 'namespace-sandbox',
      message: "Chromium's namespace sandbox could not start inside the confinement",
      remedy: 'enable unprivileged user namespaces for the shared browser, or install a Chromium build whose namespace sandbox works here',
      diagnostic: redacted,
    });
  }
  return Object.freeze({
    code: 'BROWSER_LAUNCH_FAILED',
    item: null,
    message: 'shared browser could not be launched inside its isolation',
    remedy: null,
    diagnostic: redacted,
  });
}

const BROWSER_BINARY_NAMES = /^(?:google-chrome(?:-stable)?|chromium(?:-browser)?|chrome|chrome-headless-shell|msedge|microsoft-edge(?:-stable)?|firefox|playwright)$/iu;
const FORBIDDEN_DEV_FLAGS = Object.freeze([
  '--no-sandbox', '--disable-setuid-sandbox', '--disable-namespace-sandbox', '--no-zygote', '--single-process',
]);

// Inspects the full development-server argv, including shell and interpreter
// wrappers such as env, sh -c and npx. A browser binary or an unsafe sandbox
// flag anywhere in the command refuses the route before it starts.
export function devCommandRefusal(command) {
  if (!Array.isArray(command)) {
    return Object.freeze({ code: 'BROWSER_DEV_COMMAND_REFUSED', message: 'the development server needs a command' });
  }
  const tokens = [];
  for (const argument of command) {
    if (typeof argument !== 'string') continue;
    tokens.push(argument);
    const words = argument.match(/"[^"]*"|'[^']*'|[^\s;|&()<>]+/gu) ?? [];
    for (const word of words) {
      const token = word.replace(/^["']|["']$/gu, '');
      tokens.push(token);
      const equals = token.indexOf('=');
      if (equals > 0) tokens.push(token.slice(equals + 1));
    }
  }
  for (const token of tokens) {
    if (FORBIDDEN_DEV_FLAGS.some((flag) => token === flag || token.startsWith(`${flag}=`))) {
      return Object.freeze({ code: 'BROWSER_DEV_COMMAND_REFUSED', message: 'unsafe sandbox flags are forbidden in a development server command' });
    }
    const base = path.basename(token);
    if (BROWSER_BINARY_NAMES.test(base) || /chrome|chromium/iu.test(base)) {
      return Object.freeze({ code: 'BROWSER_DEV_COMMAND_REFUSED', message: 'browser binaries are forbidden in a development server command' });
    }
  }
  return null;
}

function withTimeout(promise, ms, code, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new BrowserRefusal(code, message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startBrowserBroker({
  temporaryRoot, workspaceRoot = null, workspaceIdentity = null, writeAuthority = null, log = () => {},
  launchTimeoutMs = BROWSER_LAUNCH_TIMEOUT_MS, operationTimeoutMs = BROWSER_OPERATION_TIMEOUT_MS,
  stopTimeoutMs = 5_000, removeRoot = removeConfinementRoot,
} = {}) {
  if (typeof temporaryRoot !== 'string' || !path.isAbsolute(temporaryRoot)) {
    throw new BrowserRefusal('BROWSER_STATE_INVALID', 'browser state directory must be an absolute path');
  }
  let admission;
  try {
    // Admission is the capability report and the pre-admission proof: route b
    // is not returned until Chromium has proved its renderer sandbox in the
    // exact production plan.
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

  let root = path.join(temporaryRoot, `browser-${randomUUID()}`);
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
  let cdp = null;
  let sessionId = null;
  let closed = false;
  let stopping = null;
  let loadWaiters = [];

  function markClosed() {
    closed = true;
    cdp?.close();
  }

  // Ends the browser and removes both confinement roots. The browser may be
  // started again afterwards, which is what hosting a development server
  // needs: the server runs beside the browser, so the browser is started
  // again with it.
  async function shutdown() {
    markClosed();
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      try {
        await withTimeout(exited, stopTimeoutMs, 'BROWSER_STOP_TIMEOUT', 'browser did not exit');
      } catch (error) {
        throw new BrowserRefusal('BROWSER_CLEANUP_UNCONFIRMED', 'browser process did not exit within timeout');
      }
    }
    cdp = null;
    sessionId = null;
    if (fs.existsSync(root)) {
      try {
        await removeRoot(root, temporaryRoot);
      } catch (error) {
        log(`browser cleanup refused: ${error?.code ?? 'unknown'}`);
        // Keep the dead child handle until the root is gone: a retry keeps
        // the same ownership evidence, and the caller can see that cleanup
        // did not reach terminal proof.
        throw new BrowserRefusal(error?.code ?? 'BROWSER_CLEANUP_UNCONFIRMED', error?.message ?? 'cleanup unconfirmed');
      }
    }
    child = null;
    closed = false;
  }

  // A failed attempt is replaced by a fresh one on the next close: a
  // transient cleanup failure must not become permanent for this broker.
  // Callers that overlap an in-flight attempt share it. Ownership of the
  // process and root is kept until an attempt reaches terminal proof; the
  // workspace descriptor is closed on every exit path, including a failed
  // one, because no operation may read through it after close was requested.
  function stop() {
    if (stopping !== null) return stopping;
    const attempt = (async () => {
      try {
        await shutdown();
        closed = true;
      } catch (error) {
        closed = false;
        throw error;
      } finally {
        pinnedWorkspace?.close();
        pinnedWorkspace = null;
      }
    })();
    stopping = attempt;
    const settle = () => { if (stopping === attempt) stopping = null; };
    attempt.then(settle, settle);
    return attempt;
  }

  async function setContent(html) {
    const tree = await cdp.send('Page.getFrameTree', {}, sessionId);
    await cdp.send('Page.setDocumentContent', { frameId: tree.frameTree.frame.id, html }, sessionId);
  }

  // Answers one paused request from the session's own workspace. A request for
  // another origin is blocked: the page has no route out of the browser's
  // namespace and nothing else may serve it. A workspace file that cannot be
  // read is answered with a not-found response rather than a leak.
  async function fulfilPaused(params) {
    const requestId = params?.requestId;
    if (typeof requestId !== 'string') return;
    const relative = siteAssetPath(params?.request?.url ?? '');
    if (relative === null) {
      await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId).catch(() => {});
      return;
    }
    try {
      const bytes = readWorkspaceBytes({ workspaceRoot, relative, limitBytes: BROWSER_ASSET_LIMIT_BYTES, pinnedWorkspace });
      await cdp.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [
          { name: 'Content-Type', value: assetContentType(relative) },
          { name: 'Cache-Control', value: 'no-store' },
        ],
        body: bytes.toString('base64'),
      }, sessionId);
    } catch {
      await cdp.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 404,
        responseHeaders: [{ name: 'Content-Type', value: 'text/plain; charset=utf-8' }],
        body: '',
      }, sessionId).catch(() => {});
    }
  }

  function releaseLoadWaiters() {
    const waiting = loadWaiters;
    loadWaiters = [];
    for (const resolve of waiting) resolve();
  }

  function waitForLoad(timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        loadWaiters = loadWaiters.filter((entry) => entry !== onLoad);
        reject(new BrowserRefusal('BROWSER_OPERATION_FAILED', 'the page did not load in time'));
      }, timeoutMs);
      timer.unref?.();
      const onLoad = () => { clearTimeout(timer); resolve(); };
      loadWaiters.push(onLoad);
    });
  }

  // Runs one of the broker's own page functions. The agent's selector and
  // value travel as data, so no agent text is ever executed as code.
  async function callPageFunction(source, args) {
    const evaluated = await cdp.send('Runtime.evaluate', { expression: 'globalThis' }, sessionId);
    if (evaluated.exceptionDetails || typeof evaluated.result?.objectId !== 'string') {
      throw new BrowserRefusal('BROWSER_PAGE_ERROR', 'page could not be read');
    }
    const called = await cdp.send('Runtime.callFunctionOn', {
      functionDeclaration: source,
      objectId: evaluated.result.objectId,
      arguments: args === undefined ? [] : [{ value: args }],
      returnByValue: true,
      awaitPromise: true,
    }, sessionId);
    if (called.exceptionDetails) throw new BrowserRefusal('BROWSER_PAGE_ERROR', 'page could not be read');
    return called.result?.value;
  }

  function pageRefusal(result, fallback) {
    const reason = typeof result?.reason === 'string' ? result.reason : fallback;
    throw new BrowserRefusal(reason, 'the page could not be reached at that selector');
  }

  // Fail-closed: every operation re-reads /proc. A renderer may appear after
  // the first content load, so the launch waits for one; later checks do not.
  async function provenIsolation(timeoutMs) {
    if (!child || child.exitCode !== null || child.signalCode !== null || closed) {
      throw new BrowserRefusal('BROWSER_ISOLATION_UNPROVEN', 'shared browser child is not running');
    }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!child || child.exitCode !== null || child.signalCode !== null || closed) {
        throw new BrowserRefusal('BROWSER_ISOLATION_UNPROVEN', 'shared browser child is not running');
      }
      const result = proveSharedBrowserIsolation({
        leaderPid: child.pid, requireRenderer: true, route: selectedRoute,
        browserExecutable: SHARED_BROWSER_EXECUTABLE,
      });
      if (result.ok) return result.evidence;
      if (!['BROWSER_RENDERER_NOT_FOUND', 'BROWSER_PROCESS_NOT_FOUND'].includes(result.code) || Date.now() >= deadline) {
        log(`browser isolation refused: ${result.code}`);
        throw new BrowserRefusal('BROWSER_ISOLATION_UNPROVEN', 'shared browser isolation could not be proven: ' + result.code);
      }
      await sleep(100);
    }
  }

  async function launch() {
    let stderr = '';
    let stderrDone = Promise.resolve();
    try {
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
      child = spawnConfinedCommand({
        root, route: selectedRoute, command: SHARED_BROWSER_EXECUTABLE,
        args: browserLaunchArguments({ allowLoopback: companionSpec !== null }), companion,
        stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
      });
      if (child.stderr !== null && child.stderr !== undefined) {
        stderrDone = new Promise((resolve) => {
          child.stderr.once('end', resolve);
          child.stderr.once('close', resolve);
          child.stderr.once('error', resolve);
        });
        child.stderr.on('data', (chunk) => {
          stderr = `${stderr}${chunk.toString('utf8')}`.slice(-8192);
        });
      }
      child.on('error', markClosed);
      child.on('exit', markClosed);
      cdp = createCdpPipeClient({ writable: child.stdio[3], readable: child.stdio[4], requestTimeoutMs: operationTimeoutMs });
      cdp.onEvent((message) => {
        if (message?.method === 'Fetch.requestPaused') void fulfilPaused(message.params);
        else if (message?.method === 'Page.loadEventFired') releaseLoadWaiters();
      });
      // The child can exit between spawn and the first protocol frame. Waiting
      // for the exit as well as the timeout keeps a hard sandbox abort from
      // turning into a generic 20-second launch timeout.
      const exited = new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve('exit');
        else child.once('exit', () => resolve('exit'));
      });
      const ready = await Promise.race([
        withTimeout(cdp.send('Browser.getVersion'), launchTimeoutMs, 'BROWSER_LAUNCH_FAILED', 'shared browser did not start')
          .then(() => 'ready'),
        exited,
      ]);
      if (ready !== 'ready') {
        throw new BrowserRefusal('BROWSER_LAUNCH_FAILED', 'shared browser exited before it was ready');
      }
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
      await cdp.send('Page.enable', {}, sessionId);
      await setContent(READY_HTML);
      // The companion writes its ready file before it starts, so the file is
      // there when the browser answers, or the companion never came up.
      companionReady = companion === null || fs.existsSync(path.join(root, 'opt', 'companion-ready'));
      return provenIsolation(launchTimeoutMs);
    } catch (error) {
      await Promise.race([stderrDone, sleep(250)]);
      if (error instanceof BrowserRefusal && error.code !== 'BROWSER_LAUNCH_FAILED') throw error;
      const classified = classifyBrowserLaunchFailure({ stderr, temporaryRoot, root });
      log(`browser launch refused: ${classified.code}${classified.item === null ? '' : ` (${classified.item})`}; ${classified.diagnostic.slice(0, 300)}`);
      throw new BrowserRefusal(classified.code,
        classified.remedy === null ? classified.message : `${classified.message}; ${classified.remedy}`);
    }
  }

  // Opens a development server. The server answers inside the browser's own
  // namespace, so the browser reaches it over that namespace's loopback. The
  // interception stays off for this source: the namespace is the boundary
  // here, and the server is the only thing listening in it.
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
      root = path.join(temporaryRoot, `browser-${randomUUID()}`);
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
    await cdp.send('Fetch.disable', {}, sessionId).catch(() => {});
    const url = devServerUrl(spec);
    const deadline = Date.now() + operationTimeoutMs;
    for (;;) {
      const loaded = waitForLoad(operationTimeoutMs);
      const navigated = await cdp.send('Page.navigate', { url }, sessionId);
      if (typeof navigated?.errorText !== 'string' || navigated.errorText === '') {
        await loaded;
        return { loaded: true, dev: { port: spec.port, path: spec.path }, ...(restarted ? { restarted: true } : {}) };
      }
      // The server may still be starting. The browser is retried until the
      // operation's own deadline, then the refusal names the reason.
      if (Date.now() >= deadline) {
        throw new BrowserRefusal('BROWSER_DEV_UNREACHABLE',
          'the development server did not answer on the port it was given');
      }
      await sleep(250);
    }
  }

  async function run(request) {
    const parsed = parseBrowserRequest(request);
    if (parsed.op === 'close') {
      await stop();
      return { closed: true };
    }
    if (closed || child === null || child.exitCode !== null || cdp === null) {
      throw new BrowserRefusal('BROWSER_CLOSED', 'shared browser is closed');
    }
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
          // origin. Every request the page makes is answered by the host, so
          // the page loads its own assets and reaches nothing else.
          await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
          const loaded = waitForLoad(operationTimeoutMs);
          const navigated = await cdp.send('Page.navigate', { url: siteUrl(parsed.site) }, sessionId);
          if (typeof navigated?.errorText === 'string' && navigated.errorText !== '') {
            throw new BrowserRefusal('BROWSER_OPERATION_FAILED', 'the local site could not be opened');
          }
          await loaded;
          return { loaded: true, site: parsed.site };
        }
        await cdp.send('Fetch.disable', {}, sessionId).catch(() => {});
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
        await setContent(html);
        return { loaded: true, bytes: Buffer.byteLength(html, 'utf8') };
      }
      if (parsed.op === 'snapshot') {
        return boundSnapshot(await callPageFunction(BROWSER_PAGE_FUNCTIONS.snapshot));
      }
      if (parsed.op === 'click') {
        const point = await callPageFunction(BROWSER_PAGE_FUNCTIONS.clickPoint, { selector: parsed.selector });
        if (point?.ok !== true) pageRefusal(point, 'BROWSER_SELECTOR_NOT_FOUND');
        // A real pointer click at the element's centre, the same event a user
        // produces. The broker names every method; the agent names a selector.
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none', clickCount: 0 }, sessionId);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 }, sessionId);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 }, sessionId);
        return { clicked: true };
      }
      if (parsed.op === 'fill') {
        const filled = await callPageFunction(BROWSER_PAGE_FUNCTIONS.fill, { selector: parsed.selector, value: parsed.value });
        if (filled?.ok !== true) pageRefusal(filled, 'BROWSER_SELECTOR_NOT_FOUND');
        return { filled: true, value: String(filled.value ?? '').slice(0, 200) };
      }
      if (parsed.op === 'screenshot') {
        let clip = null;
        if (parsed.selector !== null) {
          const rect = await callPageFunction(BROWSER_PAGE_FUNCTIONS.elementRect, { selector: parsed.selector });
          if (rect?.ok !== true) pageRefusal(rect, 'BROWSER_SELECTOR_NOT_FOUND');
          clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 };
        }
        const shot = await cdp.send('Page.captureScreenshot',
          clip === null ? { format: 'png' } : { format: 'png', clip, captureBeyondViewport: true }, sessionId);
        if (typeof shot.data !== 'string' || Buffer.byteLength(shot.data, 'utf8') > BROWSER_SCREENSHOT_LIMIT_BYTES) {
          throw new BrowserRefusal('BROWSER_RESULT_TOO_LARGE', 'screenshot exceeds the size limit');
        }
        return { mimeType: 'image/png', base64: shot.data };
      }
      const expression = parsed.op === 'text' ? 'document.body ? document.body.innerText : ""' : 'document.title';
      const evaluated = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
      if (evaluated.exceptionDetails) throw new BrowserRefusal('BROWSER_PAGE_ERROR', 'page could not be read');
      const value = typeof evaluated.result?.value === 'string' ? evaluated.result.value : '';
      if (parsed.op === 'title') return { title: value.slice(0, 512) };
      return { text: value.slice(0, BROWSER_TEXT_LIMIT_CHARS), truncated: value.length > BROWSER_TEXT_LIMIT_CHARS };
    } catch (error) {
      if (error instanceof BrowserRefusal && error.code === 'BROWSER_ISOLATION_UNPROVEN') {
        await stop();
        throw error;
      }
      if (error instanceof BrowserRefusal) throw error;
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
      log(`shared browser launched; renderers sandboxed: ${evidence.rendererCount > 0}`);
    });
  } catch (error) {
    await stop();
    if (error instanceof BrowserRefusal) throw error;
    throw new BrowserRefusal('BROWSER_LAUNCH_FAILED', 'shared browser could not be launched inside its isolation');
  }

  return {
    call: (request) => enqueue(() => run(request)),
    // Re-proves isolation now and returns booleans and counts only. A failed proof
    // stops the browser, so no caller can keep using an unproven launch.
    proof: () => enqueue(async () => {
      if (closed) throw new BrowserRefusal('BROWSER_CLOSED', 'shared browser is closed');
      try {
        return await provenIsolation(0);
      } catch (error) {
        await stop();
        throw error;
      }
    }),
    close: () => enqueue(() => stop()),
    get closed() { return closed; },
    get pid() { return child?.pid ?? null; },
    _closePipes: () => {
      child?.stdio[3]?.destroy();
      child?.stdio[4]?.destroy();
    },
    _pinnedWorkspaceFd: () => pinnedWorkspace?.fd ?? null,
  };
}
