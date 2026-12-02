// Reports the graphics stack that decides how Chromium composites and
// rasterises on this host.
//
// A guest without accelerated 3D falls back to a software rasteriser, and the
// renderer then burns a core on every frame. The measurements in
// docs/linux-desktop-rendering-performance.md show that the Chromium GPU
// switches move such a guest out of the software path but make it much
// slower under load, so the useful thing to know is which path this host
// takes.
//
// This script reports that state. It never writes a configuration file and
// never changes how the app launches.
//
//   node scripts/diagnostics/graphics-backend.mjs
//
// Environment overrides: CODEX_LINUX_APP_DIR (default /opt/codex-desktop),
// CODEX_LINUX_APP_ID (default codex-desktop), XDG_CONFIG_HOME.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const SOFTWARE_RENDERER = /llvmpipe|swiftshader|softpipe|swrast|software rasterizer|Microsoft Basic Render/i;
const HARDWARE_RENDERER = /nvidia|geforce|quadro|radeon|intel|iris|mali|adreno|powervr/i;

// The arguments that decide which rendering path Chromium takes. The report
// names them; it never adds or removes one.
const GPU_FLAG = /^--(disable-gpu|disable-gpu-compositing|disable-software-rasterizer|disable-gpu-rasterization|ignore-gpu-blocklist|enable-gpu-rasterization|use-gl=|use-angle=|use-vulkan=)/;
const GPU_DISABLE_FLAG = /^--(disable-gpu|disable-gpu-compositing|disable-software-rasterizer|disable-gpu-rasterization|use-gl=|use-angle=)/;
const GPU_OVERRIDE_FLAG = /^--(ignore-gpu-blocklist|enable-gpu-rasterization)/;

// The host tooling states whether the renderer is accelerated. That
// statement is the evidence: it knows what the driver does, which the name
// of the renderer does not. The name is only a fallback, and a name that is
// not recognised is reported as unknown rather than guessed.
export function classifyGraphics({ renderer = '', glInfo = '' } = {}) {
  const info = String(glInfo || '');
  const name = String(renderer || '');
  if (/Accelerated:\s*yes/i.test(info)) return { kind: 'hardware', acceleration: 'yes' };
  if (/Accelerated:\s*no/i.test(info)) return { kind: 'software', acceleration: 'no' };
  // SVGA3D can expose a host vendor name in either acceleration mode, so the
  // name alone cannot classify it.
  if (!name || /SVGA3D/i.test(name)) return { kind: 'unknown', acceleration: 'unknown' };
  if (SOFTWARE_RENDERER.test(name)) return { kind: 'software', acceleration: 'unknown' };
  if (HARDWARE_RENDERER.test(name)) return { kind: 'hardware', acceleration: 'unknown' };
  return { kind: 'unknown', acceleration: 'unknown' };
}

// "OpenGL renderer string: ANGLE (VMware SVGA3D ...)" -> the renderer name.
export function parseGlRenderer(glInfo = '') {
  const match = String(glInfo || '').match(/^OpenGL renderer string:\s*(.+)$/m);
  return match ? match[1].trim() : '';
}

// A flags file holds one argument per line. Blank lines and comments do not
// count as arguments.
export function activeFlags(text = '') {
  return String(text || '')
    .split('\n')
    .map((line) => line.replace(/\r$/, '').trim())
    .filter((line) => line && !line.startsWith('#'));
}

export function gpuFlags(flags = []) {
  return flags.filter((flag) => GPU_FLAG.test(flag));
}

// The patch report records each feature patch and whether it was applied.
export function blurStatus(report) {
  const patches = Array.isArray(report?.patches) ? report.patches : [];
  const entry = patches.find((patch) =>
    patch?.name === 'feature:linux-performance-workarounds:backdrop-blur');
  return entry?.status || 'not-applied';
}

// The report body. It states the host and says nothing about changing it.
export function describeGraphics(state = {}) {
  const { devices = [], glRenderer = '', kind = 'unknown', acceleration = 'unknown',
    flags = [], blur = 'not-applied' } = state;
  const gpuOnly = gpuFlags(flags);
  const lines = [
    'graphics:',
    `  drm-devices:${devices.length ? devices.join(' ') : '(none)'}`,
    `  gl-renderer:${glRenderer || '(unavailable)'}`,
    `  gl-renderer-kind:${kind}`,
    `  gl-acceleration:${acceleration}`,
    `  gpu-flags:${gpuOnly.length ? gpuOnly.join(' ') : '(none)'}`,
    `  backdrop-blur-workaround:${blur}`,
  ];
  const warnings = [];
  if (gpuOnly.some((flag) => GPU_DISABLE_FLAG.test(flag))) {
    warnings.push('warning: GPU-disabling Electron arguments were measured to slow this workload down ' +
      '(GPU process 89.8% -> 92.3% of a core, 10.7 -> 8.1 fps); drop them unless you are reproducing that measurement.');
  }
  if (kind === 'hardware' && !gpuOnly.some((flag) => GPU_OVERRIDE_FLAG.test(flag))) {
    warnings.push(`hint: the host exposes a hardware GL renderer ('${glRenderer}') but no GPU override is active. ` +
      "Add '--ignore-gpu-blocklist --enable-gpu-rasterization' to your electron-flags.conf only if you re-measure " +
      'the frame rate; the reference host regressed with the equivalent switches.');
  }
  lines.push('  note:on a software-rasterised guest the measured win is dropping CSS backdrop filters ' +
    '(GPU process 89.8% -> 19.2% of a core, 10.7 -> 52.6 fps), not switching the GPU backend; ' +
    'see docs/linux-desktop-rendering-performance.md');
  return { lines, warnings };
}

function readTextOrEmpty(file) {
  try { return readFileSync(file, 'utf8'); } catch { return ''; }
}

function readJsonOrNull(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

// The feature hooks stage their Electron arguments in the installed app, and
// a hook can carry a GPU argument, so the report reads them too.
function hookArgs(appDir) {
  const dir = path.join(appDir, '.codex-linux', 'electron-args.d');
  let names = [];
  try { names = readdirSync(dir).filter((name) => !name.startsWith('.')).sort(); } catch { return []; }
  return names.flatMap((name) => activeFlags(readTextOrEmpty(path.join(dir, name))));
}

function listDriDevices() {
  try {
    return readdirSync('/dev/dri').filter((name) => /^card\d+$|^renderD\d+$/.test(name)).sort();
  } catch { return []; }
}

// The probe is optional. A host without glxinfo, or one whose glxinfo
// stalls, still gets the rest of the report.
function probeGlInfo() {
  try {
    return execFileSync('glxinfo', ['-B'], {
      encoding: 'utf8',
      timeout: 2000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
    }) || '';
  } catch { return ''; }
}

export function collectGraphics(options = {}) {
  const appDir = options.appDir || process.env.CODEX_LINUX_APP_DIR || '/opt/codex-desktop';
  const appId = options.appId || process.env.CODEX_LINUX_APP_ID || 'codex-desktop';
  const configHome = options.configHome || process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config');
  const flags = [
    ...hookArgs(appDir),
    ...activeFlags(readTextOrEmpty(path.join(configHome, 'electron-flags.conf'))),
    ...activeFlags(readTextOrEmpty(path.join(configHome, appId, 'electron-flags.conf'))),
  ];
  const glInfo = options.glInfo === undefined ? probeGlInfo() : options.glInfo;
  const glRenderer = parseGlRenderer(glInfo);
  const { kind, acceleration } = classifyGraphics({ renderer: glRenderer, glInfo });
  const report = readJsonOrNull(path.join(appDir, '.codex-linux', 'patch-report.json'));
  return {
    devices: options.devices || listDriDevices(),
    glInfo,
    glRenderer,
    kind,
    acceleration,
    flags,
    blur: blurStatus(report),
  };
}

export function main() {
  const { lines, warnings } = describeGraphics(collectGraphics());
  for (const warning of warnings) process.stderr.write(`${warning}\n`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
