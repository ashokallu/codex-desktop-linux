import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { VIBE_PLATFORM_POLICY, verifyVibeNativePlatform } from './host-vibe-platform.mjs';
import { validateVibePlatformPin, vibePublishedPin } from './host-vibe-retained-cli.mjs';

test('only a reviewed platform-policy pin can name a Vibe closure', () => {
  assert.equal(validateVibePlatformPin(null), null);
  assert.equal(validateVibePlatformPin({ sha256: 'a'.repeat(64), policy: VIBE_PLATFORM_POLICY }), 'a'.repeat(64));
  assert.throws(() => validateVibePlatformPin({ sha256: 'a'.repeat(64), policy: 'other' }), /VIBE_PLATFORM_PIN_INVALID/u);
  assert.throws(() => validateVibePlatformPin({ sha256: 'invalid', policy: VIBE_PLATFORM_POLICY }), /VIBE_PLATFORM_PIN_INVALID/u);
  const current = vibePublishedPin();
  if (current !== null) assert.match(current, /^[a-f0-9]{64}$/u);
});

test('the Ubuntu sandbox resolves an actual ELF and holds a missing native file', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-platform-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'bin'));
  await copyFile('/usr/bin/true', path.join(root, 'bin', 'fixture'));
  const nativeArchitecture = process.arch === 'x64' ? 'linux-amd64' : 'linux-arm64';
  const request = { root, nativeArchitecture, nativeFiles: [{ path: 'bin/fixture' }] };
  assert.equal((await verifyVibeNativePlatform(request)).nativeFileCount, 1);
  await assert.rejects(verifyVibeNativePlatform({ ...request, nativeFiles: [{ path: 'bin/missing' }] }),
    /VIBE_PLATFORM_DEPENDENCY_UNAVAILABLE/u);
  await assert.rejects(verifyVibeNativePlatform({ ...request, nativeFiles: [{ path: '../escape' }] }),
    /VIBE_PLATFORM_NATIVE_INVENTORY_INVALID/u);
});
