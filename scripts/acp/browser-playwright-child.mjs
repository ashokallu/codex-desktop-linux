// Confined Playwright executor for the shared browser.
//
// The host writes this file into the browser confinement root and starts it
// inside the same two-layer namespace that holds Chromium. It owns the browser
// and answers a fixed set of operations over file descriptor 3.
//
// The agent never reaches this process. The host validates and normalizes
// every operation before writing it here, so this executor accepts no URL, no
// script, no CDP method and no launch switch from its peer. Chromium keeps its
// renderer sandbox: Playwright adds --no-sandbox unless chromiumSandbox is
// explicitly true, so this executor always sets it.
import fs from 'node:fs';
import { createRequire } from 'node:module';

const CONFIG_PATH = process.argv[2] ?? '/etc/browser-playwright.json';
const TREE_DIGEST_PATH = '/opt/pi-tree-digest.mjs';
const RESPONSE_FD = 3;
const require = createRequire(import.meta.url);

function writeResponse(value) {
  fs.writeSync(RESPONSE_FD, `${JSON.stringify(value)}\n`);
}

function readConfig() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('BROWSER_PLAYWRIGHT_CONFIG_INVALID');
  }
  if (typeof config.playwrightModule !== 'string' || !config.playwrightModule.startsWith('/opt/')) {
    throw new Error('BROWSER_PLAYWRIGHT_CONFIG_INVALID');
  }
  if (config.executablePath !== '/opt/google/chrome/chrome') {
    throw new Error('BROWSER_PLAYWRIGHT_CONFIG_INVALID');
  }
  if (typeof config.profileDirectory !== 'string' || !config.profileDirectory.startsWith('/tmp/')) {
    throw new Error('BROWSER_PLAYWRIGHT_CONFIG_INVALID');
  }
  if (!Array.isArray(config.args) || config.args.some(arg => typeof arg !== 'string')) {
    throw new Error('BROWSER_PLAYWRIGHT_CONFIG_INVALID');
  }
  if (config.args.some(arg => !arg.startsWith('-') || arg === '--no-sandbox' || arg === '--disable-setuid-sandbox' ||
      arg.startsWith('--user-data-dir') || arg.startsWith('--remote-debugging') || arg.startsWith('--disable-web-security'))) {
    throw new Error('BROWSER_PLAYWRIGHT_CONFIG_INVALID');
  }
  const functions = config.pageFunctions;
  if (functions === null || typeof functions !== 'object' || Array.isArray(functions)) {
    throw new Error('BROWSER_PLAYWRIGHT_CONFIG_INVALID');
  }
  for (const name of ['snapshot', 'fill', 'clickPoint', 'elementRect']) {
    if (typeof functions[name] !== 'string' || functions[name] === '') {
      throw new Error('BROWSER_PLAYWRIGHT_CONFIG_INVALID');
    }
  }
  if (config.moduleSha256 !== null && (typeof config.moduleSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(config.moduleSha256))) {
    throw new Error('BROWSER_PLAYWRIGHT_CONFIG_INVALID');
  }
  return config;
}

let context = null;
let page = null;
let pageFunctions = null;
let chain = Promise.resolve();
let assetId = 0;
let siteRoute = null;
const pendingAssets = new Map();

// Asks the host for one asset of a local site. The host owns the workspace, so
// the bytes travel over the channel and the executor never learns a path.
function requestAsset(url) {
  assetId += 1;
  const id = assetId;
  return new Promise((resolve) => {
    pendingAssets.set(id, resolve);
    writeResponse({ kind: 'asset', id, url });
  });
}

// Every request the page makes is answered by the host. A request for another
// origin is blocked, so the page cannot reach the network.
async function installSiteRoute() {
  if (siteRoute !== null) return;
  siteRoute = async (route) => {
    let answer = null;
    try { answer = await requestAsset(route.request().url()); } catch { answer = null; }
    if (answer?.status === 200) {
      await route.fulfill({
        status: 200,
        contentType: typeof answer.contentType === 'string' ? answer.contentType : 'application/octet-stream',
        body: Buffer.from(typeof answer.body === 'string' ? answer.body : '', 'base64'),
      });
      return;
    }
    if (answer?.status === 404) {
      await route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: '' });
      return;
    }
    await route.abort('blockedbyclient');
  };
  await page.route('**/*', siteRoute);
}

async function removeSiteRoute() {
  if (siteRoute === null) return;
  const handler = siteRoute;
  siteRoute = null;
  try { await page.unroute('**/*', handler); } catch { /* the page is going away anyway */ }
}

// Runs one of the broker's own page functions. The agent's selector and value
// travel as data, so no agent text is ever executed as code.
async function evaluatePage(source, args) {
  const expression = `(${source})(${args === undefined ? '' : JSON.stringify(args)})`;
  return await page.evaluate(expression);
}

// The host verified that the staged tree is root-owned, unwritable, and matches
// the pinned digest before launch, and mounts it read-only into the sandbox.
// This check verifies the digest again from inside the confinement before
// loading the module.
async function verifyStagedModule(config) {
  if (typeof config.moduleSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(config.moduleSha256)) {
    throw new Error('BROWSER_PLAYWRIGHT_INTEGRITY');
  }
  let digest = null;
  try {
    const { piTreeDigest } = await import(`file://${TREE_DIGEST_PATH}`);
    digest = await piTreeDigest(config.playwrightModule);
  } catch {
    // The tree could not be read, so its identity could not be proved.
    throw new Error('BROWSER_PLAYWRIGHT_INTEGRITY');
  }
  if (digest !== config.moduleSha256) throw new Error('BROWSER_PLAYWRIGHT_INTEGRITY');
}

async function launch(config) {
  await verifyStagedModule(config);
  const { chromium } = require(config.playwrightModule);
  pageFunctions = config.pageFunctions;
  // A persistent context keeps the disposable profile directory the route
  // already owns. Playwright refuses a --user-data-dir argument, so the
  // directory travels as the context option instead.
  context = await chromium.launchPersistentContext(config.profileDirectory, {
    executablePath: config.executablePath,
    // Playwright launches Chromium with --no-sandbox unless this is true.
    chromiumSandbox: true,
    headless: true,
    // The route owns the offline argument list; Playwright's own --headless
    // is dropped so the route's --headless=new is the one that applies.
    ignoreDefaultArgs: ['--headless'],
    args: config.args,
  });
  page = context.pages()[0] ?? await context.newPage();
}

async function execute(request) {
  switch (request.op) {
    case 'open': {
      if (typeof request.site === 'string' && request.site !== '') {
        await installSiteRoute();
        await page.goto(request.url, { waitUntil: 'load' });
        return { site: request.site };
      }
      if (request.dev === true) {
        // A development server answers inside this namespace, so the executor
        // opens it directly and its route handler stays off: the namespace is
        // the boundary, and the server is the only thing listening in it.
        await removeSiteRoute();
        await page.goto(request.url, { waitUntil: 'load' });
        return { dev: true };
      }
      await removeSiteRoute();
      await page.setContent(request.html);
      return { bytes: Buffer.byteLength(request.html, 'utf8') };
    }
    case 'text': {
      const value = await page.evaluate(() => (document.body ? document.body.innerText : ''));
      return { text: typeof value === 'string' ? value : '' };
    }
    case 'title': {
      return { title: await page.title() };
    }
    case 'snapshot': {
      return await evaluatePage(pageFunctions.snapshot);
    }
    case 'click': {
      const point = await evaluatePage(pageFunctions.clickPoint, { selector: request.selector });
      if (point?.ok !== true) throw new Error(point?.reason ?? 'BROWSER_SELECTOR_NOT_FOUND');
      // A real pointer click at the element's centre, the same event a user
      // produces.
      await page.mouse.click(point.x, point.y);
      return { clicked: true };
    }
    case 'fill': {
      const filled = await evaluatePage(pageFunctions.fill, { selector: request.selector, value: request.value });
      if (filled?.ok !== true) throw new Error(filled?.reason ?? 'BROWSER_SELECTOR_NOT_FOUND');
      return { value: String(filled.value ?? '') };
    }
    case 'screenshot': {
      let clip = null;
      if (request.selector) {
        const rect = await evaluatePage(pageFunctions.elementRect, { selector: request.selector });
        if (rect?.ok !== true) throw new Error(rect?.reason ?? 'BROWSER_SELECTOR_NOT_FOUND');
        clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }
      const shot = await page.screenshot(clip === null ? { type: 'png' } : { type: 'png', clip });
      return { base64: shot.toString('base64') };
    }
    default:
      throw new Error('BROWSER_OPERATION_UNKNOWN');
  }
}

function handle(line) {
  // The host answers an asset request on the same channel, with its own
  // envelope, so it never looks like an operation.
  let frame = null;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame !== null && typeof frame === 'object' && frame.kind === 'asset-result') {
    const entry = pendingAssets.get(frame.id);
    if (entry !== undefined) {
      pendingAssets.delete(frame.id);
      entry(frame);
    }
    return;
  }
  const task = async () => {
    let request = null;
    try {
      request = frame;
      if (request === null || typeof request !== 'object' || typeof request.id !== 'number') {
        throw new Error('BROWSER_ARGUMENT_INVALID');
      }
      const result = await execute(request);
      writeResponse({ id: request.id, ok: true, result });
    } catch (error) {
      writeResponse({
        id: request?.id ?? null,
        ok: false,
        code: String(error?.message ?? 'BROWSER_OPERATION_FAILED').startsWith('BROWSER_')
          ? String(error.message) : 'BROWSER_OPERATION_FAILED',
      });
    }
  };
  chain = chain.then(task, task);
  return chain;
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim() !== '') handle(line);
    index = buffer.indexOf('\n');
  }
});
// The host closed the channel: retire the browser and leave.
process.stdin.on('end', () => {
  void (async () => {
    try { await context?.close(); } catch { /* the namespace is going away anyway */ }
    process.exit(0);
  })();
});

(async () => {
  let config = null;
  try {
    config = readConfig();
    await launch(config);
    writeResponse({ id: 0, ok: true, result: { ready: true } });
  } catch (error) {
    writeResponse({
      id: 0,
      ok: false,
      code: String(error?.message ?? 'BROWSER_LAUNCH_FAILED').startsWith('BROWSER_')
        ? String(error.message) : 'BROWSER_LAUNCH_FAILED',
    });
    process.exit(1);
  }
})();
