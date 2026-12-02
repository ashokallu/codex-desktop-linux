import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activeFlags,
  blurStatus,
  classifyGraphics,
  describeGraphics,
  gpuFlags,
  parseGlRenderer,
} from './graphics-backend.mjs';

test('the host statement of acceleration is the evidence', () => {
  assert.deepEqual(classifyGraphics({ glInfo: 'Accelerated: yes', renderer: 'VMware SVGA3D' }),
    { kind: 'hardware', acceleration: 'yes' });
  assert.deepEqual(classifyGraphics({ glInfo: 'Accelerated: no', renderer: 'VMware SVGA3D' }),
    { kind: 'software', acceleration: 'no' });
});

test('a renderer name alone cannot classify SVGA3D, which runs in either mode', () => {
  assert.deepEqual(classifyGraphics({ renderer: 'ANGLE (VMware SVGA3D Direct3D11)' }),
    { kind: 'unknown', acceleration: 'unknown' });
  assert.deepEqual(classifyGraphics({ renderer: 'Mesa/X.org, VMware SVGA3D' }),
    { kind: 'unknown', acceleration: 'unknown' });
});

test('a recognised renderer name is a fallback, and an unrecognised one is unknown', () => {
  assert.equal(classifyGraphics({ renderer: 'llvmpipe (LLVM 15.0.7, 256 bits)' }).kind, 'software');
  assert.equal(classifyGraphics({ renderer: 'ANGLE (NVIDIA GeForce RTX 3080)' }).kind, 'hardware');
  assert.equal(classifyGraphics({ renderer: 'Some Renderer Nobody Knows' }).kind, 'unknown');
  assert.equal(classifyGraphics({ renderer: '' }).kind, 'unknown');
});

test('the renderer string is read out of the glxinfo report', () => {
  const glInfo = [
    'direct rendering: Yes',
    'OpenGL renderer string: ANGLE (VMware SVGA3D Direct3D11 vs_5_0 Ps_5_0)',
    'Accelerated: no',
  ].join('\n');
  assert.equal(parseGlRenderer(glInfo), 'ANGLE (VMware SVGA3D Direct3D11 vs_5_0 Ps_5_0)');
  assert.equal(parseGlRenderer('nothing here'), '');
});

test('a flags file contributes only its active lines', () => {
  const text = [
    '# a comment',
    '',
    '--force-prefers-reduced-motion',
    '  --remote-debugging-port=9250  ',
    '#--disable-gpu',
  ].join('\n');
  assert.deepEqual(activeFlags(text), ['--force-prefers-reduced-motion', '--remote-debugging-port=9250']);
  assert.deepEqual(gpuFlags(activeFlags(text)), [], 'no GPU argument is active');
});

test('the GPU arguments are named apart from the other Electron arguments', () => {
  const flags = ['--force-prefers-reduced-motion', '--ignore-gpu-blocklist', '--use-gl=angle', '--ozone-platform=x11'];
  assert.deepEqual(gpuFlags(flags), ['--ignore-gpu-blocklist', '--use-gl=angle']);
});

test('the patch report says whether the backdrop blur workaround was applied', () => {
  assert.equal(blurStatus({ patches: [{ name: 'feature:linux-performance-workarounds:backdrop-blur', status: 'applied' }] }),
    'applied');
  assert.equal(blurStatus({ patches: [{ name: 'feature:linux-performance-workarounds:image-sheet-backdrop', status: 'applied' }] }),
    'not-applied');
  assert.equal(blurStatus({}), 'not-applied');
  assert.equal(blurStatus(null), 'not-applied');
});

test('the report states the host and changes nothing', () => {
  const report = describeGraphics({
    devices: ['card0', 'renderD128'],
    glRenderer: 'ANGLE (VMware SVGA3D)',
    kind: 'software',
    acceleration: 'no',
    flags: ['--force-prefers-reduced-motion'],
    blur: 'applied',
  });
  const text = report.lines.join('\n');
  assert.match(text, /^graphics:/m);
  assert.match(text, /drm-devices:card0 renderD128/);
  assert.match(text, /gl-renderer-kind:software/);
  assert.match(text, /gl-acceleration:no/);
  assert.match(text, /gpu-flags:\(none\)/);
  assert.match(text, /backdrop-blur-workaround:applied/);
  assert.deepEqual(report.warnings, [], 'a software host with no GPU override warns about nothing');
});

test('a GPU-disabling argument is reported as a warning', () => {
  const report = describeGraphics({ kind: 'software', flags: ['--disable-gpu'] });
  assert.match(report.warnings.join('\n'), /GPU-disabling Electron arguments were measured to slow this workload down/);
  assert.match(report.lines.join('\n'), /gpu-flags:--disable-gpu/);
});

test('a hardware host with no override is offered the measurement, not the flag', () => {
  const report = describeGraphics({ kind: 'hardware', glRenderer: 'ANGLE (NVIDIA RTX 3080)', flags: [] });
  assert.match(report.warnings.join('\n'), /only if you re-measure the frame rate/);
  const withOverride = describeGraphics({ kind: 'hardware', flags: ['--ignore-gpu-blocklist'] });
  assert.deepEqual(withOverride.warnings, [], 'an active override is not hinted at');
});
