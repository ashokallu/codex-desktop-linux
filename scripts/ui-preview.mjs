#!/usr/bin/env node
// Reproducible source UI screenshots in a fresh browser with no network access.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const repository = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const inside = (root, file) => file !== root && file.startsWith(root + path.sep);
const regular = file => fs.lstatSync(file).isFile() && fs.realpathSync(file) === file;

export function planUiPreview(manifest, repo = repository) {
  repo = path.resolve(repo);
  const root = path.join(repo, 'output/playwright');
  if (manifest?.schemaVersion !== 1 || manifest.synthetic !== true || !Array.isArray(manifest.cases) ||
      !manifest.cases.length || manifest.cases.length > 12 || !Array.isArray(manifest.sourceFiles) || !manifest.sourceFiles.length)
    throw Error('UI preview requires synthetic fixtures, source files and 1–12 named cases');
  if (typeof manifest.canvas !== 'string' || !manifest.canvas || manifest.canvas.length > 500)
    throw Error('Name the owned UI canvas selector');
  const html = path.resolve(repo, manifest.html ?? '');
  const output = path.resolve(repo, manifest.output ?? '');
  if (!inside(root, html) || !html.endsWith('.html') || !regular(html) ||
      !inside(root, output) || fs.existsSync(output) || fs.realpathSync(path.dirname(output)) !== path.dirname(output))
    throw Error('Use an authored HTML fixture and a new output directory under output/playwright');
  const sources = {};
  for (const relative of manifest.sourceFiles) {
    const file = path.resolve(repo, relative);
    if (!inside(repo, file) || !regular(file)) throw Error('Preview source must be a canonical repository file');
    sources[path.relative(repo, file)] = hash(fs.readFileSync(file));
  }
  const names = new Set();
  const cases = manifest.cases.map(value => {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(value.id ?? '') || names.has(value.id) ||
        !Number.isInteger(value.width) || value.width < 320 || value.width > 2400 ||
        !Number.isInteger(value.height) || value.height < 480 || value.height > 1800 ||
        !['dark', 'light'].includes(value.theme) || !/^[a-z][a-z0-9-]{0,63}$/.test(value.state ?? ''))
      throw Error('Invalid or duplicate UI preview case');
    for (const key of ['focus', 'hover', 'expectVisible']) if (value[key] !== undefined &&
      (typeof value[key] !== 'string' || value[key].length > 500 || /[\r\n\0]/.test(value[key])))
      throw Error('Invalid owned control selector');
    names.add(value.id); return { ...value };
  });
  return { html, output, sources, cases, htmlSha256: hash(fs.readFileSync(html)) };
}

export async function captureUiPreview({ manifestFile, modules, browserPath, repo = repository }) {
  repo = path.resolve(repo);
  const manifestBytes = fs.readFileSync(manifestFile);
  const manifest = JSON.parse(manifestBytes);
  const plan = planUiPreview(manifest, repo);
  const require = createRequire(import.meta.url);
  const { chromium } = require(modules ? path.join(path.resolve(modules), 'playwright-core') : 'playwright-core');
  const report = { schemaVersion: 1, passed: false, synthetic: true, sourceCommit: execFileSync('git',
    ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), sources: plan.sources,
    htmlSha256: plan.htmlSha256, manifestSha256: hash(manifestBytes), deviceScaleFactor: 1,
    providerModelPrompts: 0, cases: [] };
  fs.mkdirSync(plan.output, { mode: 0o700 });
  let browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true,
      ...(browserPath ? { executablePath: path.resolve(browserPath) } : {}),
      args: ['--disable-component-update', '--disable-background-networking',
        '--disable-features=OptimizationGuideOnDeviceModel,OptimizationGuideModelDownloading,OptimizationGuideOnDeviceModelExecution'] });
    report.browserVersion = browser.version();
    for (const scenario of plan.cases) {
      const context = await browser.newContext({ viewport: { width: scenario.width, height: scenario.height },
        deviceScaleFactor: 1, colorScheme: scenario.theme, serviceWorkers: 'block',
        ...(manifest.timeZone ? { timezoneId: manifest.timeZone } : {}) });
      const attemptedNetwork = [], errors = [];
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.protocol === 'file:' && inside(repo, fileURLToPath(url))) return route.continue();
        if (['data:', 'blob:'].includes(url.protocol)) return route.continue();
        attemptedNetwork.push(url.protocol + '//' + url.hostname); return route.abort();
      });
      await context.routeWebSocket('**/*', route => { attemptedNetwork.push('websocket'); route.close(); });
      try {
        const page = await context.newPage();
        page.on('pageerror', error => errors.push(error.message));
        page.setDefaultTimeout(10_000);
        await page.goto(pathToFileURL(plan.html).href, { waitUntil: 'load', timeout: 15_000 });
        await page.evaluate(async state => {
          if (typeof window.setPreviewState !== 'function') throw Error('Fixture must expose setPreviewState(state)');
          await window.setPreviewState(state);
        }, scenario.state);
        await page.locator(manifest.canvas).first().waitFor({ state: 'visible' });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (scenario.focus) { await page.keyboard.press('Tab'); await page.locator(scenario.focus).focus(); }
        if (scenario.hover) await page.locator(scenario.hover).hover();
        if (scenario.expectVisible) await page.locator(scenario.expectVisible).waitFor({ state: 'visible' });
        const snapshot = await page.locator('body').ariaSnapshot();
        fs.writeFileSync(path.join(plan.output, scenario.id + '.aria.txt'), snapshot);
        const layout = await page.evaluate(() => ({ viewportWidth: innerWidth,
          contentWidth: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }));
        if (layout.contentWidth > layout.viewportWidth + 1) throw Error('Horizontal overflow in ' + scenario.id);
        if (attemptedNetwork.length || errors.length) throw Error('Network request or page error in ' + scenario.id);
        const screenshot = path.join(plan.output, scenario.id + '.png');
        await page.screenshot({ path: screenshot, fullPage: true, animations: 'disabled' });
        report.cases.push({ ...scenario, layout, screenshot, screenshotSha256: hash(fs.readFileSync(screenshot)),
          attemptedNetwork: 0, pageErrors: 0 });
      } finally { await context.close(); }
    }
    for (const [file, digest] of Object.entries(plan.sources))
      if (hash(fs.readFileSync(path.join(repo, file))) !== digest) throw Error('Source changed during UI preview');
    if (hash(fs.readFileSync(plan.html)) !== plan.htmlSha256) throw Error('Fixture changed during UI preview');
    report.passed = true;
  } catch (error) {
    report.error = error.message; throw error;
  } finally {
    await browser?.close();
    fs.writeFileSync(path.join(plan.output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  return { state: 'UI_PREVIEW_RENDERED', report: path.join(plan.output, 'report.json'),
    cases: report.cases.length, sourceFiles: Object.keys(plan.sources).length, providerModelPrompts: 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/ui-preview.mjs --manifest FILE [--modules NODE_MODULES] [--browser CHROME_EXECUTABLE]');
  } else {
    try {
      const options = {};
      for (let i = 0; i < args.length; i += 2) {
        const key = { '--manifest': 'manifestFile', '--modules': 'modules', '--browser': 'browserPath' }[args[i]];
        if (!key || !args[i + 1] || options[key]) throw Error('Use --help for UI preview arguments');
        options[key] = path.resolve(args[i + 1]);
      }
      if (!options.manifestFile) throw Error('An authored preview manifest is required');
      console.log(JSON.stringify(await captureUiPreview(options)));
    } catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
