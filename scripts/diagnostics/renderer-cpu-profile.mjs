#!/usr/bin/env node
// Capture where a running desktop renderer spends its CPU.
//
// The renderer speaks the DevTools protocol only when the owner opts in, by
// adding `--remote-debugging-port=<port>` to the launcher flags file. This
// script connects to that endpoint, profiles one renderer target for a fixed
// time and prints the functions that owned the time.
//
//   node scripts/diagnostics/renderer-cpu-profile.mjs --seconds 10
//
// It reads a local debug endpoint and writes one profile file. It never
// changes the app, and it never reads application content.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Functions this project owns inside the renderer. The panel is injected into
// the app bundle, so its URL names the app rather than this repository; the
// function names are what identify it.
export const ACP_PANEL_FUNCTIONS = Object.freeze([
  'renderPage', 'updateCard', 'cardRenderSignature', 'cardViewSignature', 'panelBusy',
  'createCard', 'readChild', 'updateMessageSummary', 'updateWorktreeCopy', 'loadTurnHistory',
  'currentUsage', 'currentSessionContext', 'sessionGroupFor', 'updateSessionGroup',
]);

// The live task list is injected into the same renderer. Its own function
// names identify it in the profile exactly like the panel's do.
export const LIVE_TASK_LIST_FUNCTIONS = Object.freeze([
  'renderTaskList', 'renderTaskListImpl', 'taskListViewFactory', 'createLiveTaskListController',
  'codexLinuxLiveTaskListFetchPage', 'codexLinuxLiveTaskListAcquireController',
  'codexLinuxLiveTaskListGetViewMod',
]);

// Everything this repository injects into the renderer.
export const PROJECT_FUNCTIONS = Object.freeze([...ACP_PANEL_FUNCTIONS, ...LIVE_TASK_LIST_FUNCTIONS]);

function parseArgs(argv) {
  const options = { port: 9222, seconds: 10, interval: 1000, target: '', out: null, names: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    const next = () => { index += 1; return value; };
    if (flag === '--port') options.port = Number(next());
    else if (flag === '--seconds') options.seconds = Number(next());
    else if (flag === '--interval') options.interval = Number(next());
    else if (flag === '--target') options.target = String(next() ?? '');
    else if (flag === '--out') options.out = String(next() ?? '');
    else if (flag === '--names') options.names = String(value ?? '').split(',').map((name) => name.trim()).filter(Boolean);
    else if (flag === '--help' || flag === '-h') options.help = true;
    else throw new Error('Unknown argument: ' + flag);
  }
  if (!Number.isInteger(options.port) || options.port <= 0) throw new Error('--port must be a positive integer');
  if (!Number.isFinite(options.seconds) || options.seconds <= 0) throw new Error('--seconds must be a positive number');
  return options;
}

// Self time is the time a sampled frame spent in that function, not in its
// children. The profile stores one sample per interval and the delta since
// the previous sample, so the self time of a node is the sum of the deltas
// that point at it.
export function summarizeProfile(profile, { names = PROJECT_FUNCTIONS } = {}) {
  const nodes = new Map((profile?.nodes ?? []).map((node) => [node.id, node]));
  const self = new Map();
  const samples = profile?.samples ?? [];
  const deltas = profile?.timeDeltas ?? [];
  for (let index = 0; index < samples.length; index += 1) {
    const node = nodes.get(samples[index]);
    if (!node) continue;
    const frame = node.callFrame ?? {};
    const key = JSON.stringify([frame.functionName || '(anonymous)', frame.url || '', frame.lineNumber ?? -1]);
    const delta = Number.isFinite(deltas[index]) ? deltas[index] / 1000 : 0;
    self.set(key, (self.get(key) ?? 0) + delta);
  }
  const rows = [...self.entries()].map(([key, ms]) => {
    const [functionName, url, line] = JSON.parse(key);
    return { functionName, url, line, ms };
  }).sort((left, right) => right.ms - left.ms);
  const total = rows.reduce((sum, row) => sum + row.ms, 0);
  const owned = new Set(names);
  const acp = rows.filter((row) => owned.has(row.functionName));
  const acpMs = acp.reduce((sum, row) => sum + row.ms, 0);
  const byScript = new Map();
  for (const row of rows) {
    const key = row.url || '(no script)';
    byScript.set(key, (byScript.get(key) ?? 0) + row.ms);
  }
  return { total, rows, acpMs, acp: acp.slice(0, 25),
    byScript: [...byScript.entries()].map(([script, ms]) => ({ script, ms })).sort((a, b) => b.ms - a.ms) };
}

function formatRows(rows, total, limit) {
  const shown = rows.slice(0, limit);
  const width = Math.max(8, ...shown.map((row) => row.functionName.length));
  return shown.map((row) => {
    const percent = total > 0 ? (row.ms / total) * 100 : 0;
    const script = row.url ? row.url.split('/').slice(-1)[0] : '(no script)';
    return row.functionName.padEnd(width) + '  ' + row.ms.toFixed(1).padStart(8) + ' ms  ' +
      percent.toFixed(1).padStart(5) + '%  ' + script;
  }).join('\n');
}

async function listTargets(port) {
  const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('The debug endpoint answered ' + response.status);
  return response.json();
}

function selectTarget(targets, wanted) {
  const pages = targets.filter((target) => target.type === 'page' && target.webSocketDebuggerUrl);
  if (!pages.length) throw new Error('The debug endpoint exposes no page target');
  if (!wanted) return pages[0];
  const match = pages.find((target) => String((target.url ?? '') + ' ' + (target.title ?? '')).includes(wanted));
  if (!match) throw new Error('No page target matches "' + wanted + '"');
  return match;
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    let nextId = 1;
    socket.addEventListener('open', () => resolve({
      send(method, params = {}) {
        const id = nextId++;
        return new Promise((done, fail) => {
          pending.set(id, { done, fail });
          socket.send(JSON.stringify({ id, method, params }));
        });
      },
      close() { socket.close(); },
    }));
    socket.addEventListener('error', () => reject(new Error('The debug endpoint refused the connection')));
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !pending.has(message.id)) return;
      const { done, fail } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) fail(new Error(message.error.message ?? 'profile failed'));
      else done(message.result);
    });
  });
}

// The live task list publishes its render counters on a renderer global.
// Reading them names what the feature costs without a second profiling run.
async function readLiveTaskListPerf(client) {
  try {
    const result = await client.send('Runtime.evaluate', {
      expression: 'JSON.stringify(globalThis.__codexLinuxLiveTaskListPerfV1 ?? null)',
      returnByValue: true,
    });
    const value = result?.result?.value;
    if (typeof value !== 'string') return null;
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export async function captureProfile({ port, seconds, interval, target }) {
  const targets = await listTargets(port);
  const page = selectTarget(targets, target);
  const client = await connect(page.webSocketDebuggerUrl);
  try {
    await client.send('Profiler.enable');
    await client.send('Profiler.setSamplingInterval', { interval });
    await client.send('Profiler.start');
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    const result = await client.send('Profiler.stop');
    const perf = await readLiveTaskListPerf(client);
    return { profile: result.profile, target: page, perf };
  } finally {
    client.close();
  }
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(error.message + '\n');
    process.exit(2);
  }
  if (options.help) {
    process.stdout.write('Usage: renderer-cpu-profile.mjs [--port 9222] [--seconds 10] [--interval 1000] [--target text] [--out file] [--names a,b]\n');
    return;
  }
  let captured;
  try {
    captured = await captureProfile(options);
  } catch (error) {
    process.stderr.write('Could not profile the renderer: ' + error.message + '\n');
    process.stderr.write('Start the app with --remote-debugging-port in ~/.config/codex-desktop/electron-flags.conf and try again.\n');
    process.exit(1);
  }
  const summary = summarizeProfile(captured.profile, { names: [...PROJECT_FUNCTIONS, ...options.names] });
  const out = options.out ?? path.join(os.tmpdir(), 'renderer-cpu-profile-' + Date.now() + '.cpuprofile');
  fs.writeFileSync(out, JSON.stringify(captured.profile));
  const share = summary.total > 0 ? (summary.acpMs / summary.total) * 100 : 0;
  process.stdout.write('Target: ' + (captured.target.url ?? captured.target.title) + '\n');
  process.stdout.write('Profiled ' + summary.total.toFixed(0) + ' ms of samples; profile written to ' + out + '\n\n');
  process.stdout.write('Top functions by self time:\n' + formatRows(summary.rows, summary.total, 25) + '\n\n');
  process.stdout.write('Scripts by self time:\n' + summary.byScript.slice(0, 10).map((entry) =>
    entry.ms.toFixed(1).padStart(9) + ' ms  ' + entry.script).join('\n') + '\n\n');
  if (summary.acp.length) {
    process.stdout.write('Functions this project owns (' + summary.acpMs.toFixed(1) + ' ms, ' + share.toFixed(1) + '% of samples):\n' +
      formatRows(summary.acp, summary.total, 25) + '\n');
  } else {
    process.stdout.write('No function owned by this project appears in the profile.\n');
  }
  const perf = captured.perf;
  if (perf && typeof perf === 'object') {
    const count = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    process.stdout.write('Live task list counters: ' + count(perf.views) + ' mounted views, ' +
      count(perf.renders) + ' renders (' + count(perf.skipped) + ' skipped as unchanged), ' +
      count(perf.rowsRendered) + ' rows rendered, ' +
      count(perf.renderMs).toFixed(1) + ' ms in render (last ' +
      count(perf.lastRenderMs).toFixed(1) + ' ms), ' + count(perf.refreshes) + ' refreshes, ' +
      count(perf.fetches) + ' host fetches\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
