// Live proof for the trusted-host Mistral Vibe route. It runs only when
// CODEX_VIBE_TRUSTED_LIVE=1: the installed CLI, the owner's credential, the
// confined runtime that serves the ordinary catalog (its discovery is a provider
// call), and one short read-only prompt in this repository checkout as the real
// target. The credential and the account are never printed. The launch seam and the
// grant handle here stand in for the router's grant-gated seam and the host's grant:
// they spawn the pinned descriptor directly and attest full host access, so this
// proves the CLI path against the ordinary selection, not the grant or the registry.
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createVibeAdapter } from './host-vibe-adapter.mjs';
import { createVibeRuntime } from './host-vibe-runtime.mjs';
import { VIBE_READ_ONLY_TARGET, createVibeTrustedRuntime } from './host-vibe-trusted.mjs';

const enabled = process.env.CODEX_VIBE_TRUSTED_LIVE === '1';
const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const FULL_HOST = Object.freeze({ runHostCommands: true, readHost: true, writeHost: true });
// Processes whose argument vector names the pinned CLI entry script as one whole
// argument. Only the set difference is meaningful: a process this test started
// must not remain. Substring matches are not used, so unrelated shells never count.
async function cliProcesses(entryScript) {
  const found = new Set();
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const argv = (await readFile(`/proc/${entry}/cmdline`)).toString('utf8').split('\0');
      if (argv.includes(entryScript)) found.add(Number(entry));
    } catch { /* a process that exited or is not ours */ }
  }
  return found;
}

test('live: the trusted Vibe route in this repository discovers the owner catalog and answers one prompt',
  { skip: enabled ? false : 'set CODEX_VIBE_TRUSTED_LIVE=1 to run the installed CLI with the owner credential',
    timeout: 360_000 }, async t => {
    const repoRoot = path.resolve(featureDir, '..', '..');
    assert.equal(realpathSync(repoRoot), repoRoot, 'the target is a canonical checkout path');
    assert.ok(existsSync(path.join(repoRoot, '.agents', 'skills')), 'this checkout carries owner project skills');
    const home = os.homedir();
    // The keyring needs the owner's session bus. The standard socket is used when
    // the shell does not export the address.
    const busSocket = `/run/user/${process.getuid()}/bus`;
    const env = {};
    if (typeof process.env.DBUS_SESSION_BUS_ADDRESS === 'string') env.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS;
    else if (existsSync(busSocket)) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${busSocket}`;
    if (typeof process.env.XDG_RUNTIME_DIR === 'string') env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;

    let trustedRuntime = null, confined = null, adapter = null, cleanupConfirmed = false;
    t.after(async () => {
      if (cleanupConfirmed) return;
      if (adapter) {
        const result = await adapter.shutdown({ deadlineMs: 30_000 });
        assert.equal(result.confirmedEmpty, true, 'the live test cleaned up its adapter after failure');
      } else {
        if (confined) await confined.shutdown();
        if (trustedRuntime) await trustedRuntime.shutdown();
      }
    });
    const createTrustedHostTransport = async () => {
      const { descriptor } = await trustedRuntime.trustedHostRuntimeDescriptor({ fresh: false });
      const { StdioJsonRpcTransport } = await import(pathToFileURL(path.join(coreDir, 'stdio-transport.mjs')).href);
      const transport = new StdioJsonRpcTransport({ command: descriptor.command, args: [...descriptor.args],
        cwd: descriptor.cwd, env: { ...descriptor.env }, maxFrameBytes: 16 * 1024 * 1024 });
      try { await transport.ready(); } catch {
        try { await transport.reap({ allowEscalated: true }); } catch {}
        return { ok: false, reason: 'launch-unavailable' };
      }
      return { ok: true, transport, hostAccess: FULL_HOST };
    };
    trustedRuntime = createVibeTrustedRuntime({ home, env, coreDir, createTrustedHostTransport });
    const descriptor = (await trustedRuntime.trustedHostRuntimeDescriptor({ fresh: true })).descriptor;
    assert.ok(descriptor, 'the pinned descriptor exists');
    const before = await cliProcesses(descriptor.args[0]);

    // The ordinary catalog comes from the confined runtime, as it does in the router.
    confined = createVibeRuntime({ featureDir, coreDir, home });
    adapter = await createVibeAdapter({ featureDir, coreDir, runtime: confined, trustedRuntime });
    const discovered = await adapter.discoverModelOptions();
    assert.equal(discovered.refreshed, true, `discovery refused: ${discovered.reason}`);
    const readiness = await adapter.readinessCheck();
    assert.equal(readiness.eligible, true, readiness.reason);
    const option = readiness.modelOptions.find(model => model.effortOptions.length > 0);
    assert.ok(option, 'the owner catalog offered a selectable model');
    const effortId = option.effortOptions[0].id;

    const selection = { modelId: option.id, effortId, catalogRevision: readiness.catalogRevision,
      runtimeRevision: readiness.runtimeRevision };
    // A stand-in for the host's grant handle, with the fields the adapter checks.
    const grant = Object.freeze({ snapshot: () => Object.freeze({ accessMode: 'trusted-full-host', agentKind: 'vibe',
      routeId: 'vibe', modelId: option.id, effortId, runtimeDigest: descriptor.runtimeDigest, revokedAt: null }),
    assertCurrent: () => true });
    const trustedHost = Object.freeze({ selection: grant, resolveCurrentSelection: () => grant });
    const session = await adapter.createSession({ childId: 'live-child', parentTaskId: 'live-parent', projectRoot: repoRoot,
      targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET, trustedHost, selection });
    assert.equal(session.accessMode, 'trusted-full-host');
    const reply = await adapter.sendMessage({ childId: 'live-child', sessionId: session.sessionId, jobId: session.jobId,
      text: 'Reply with the single word OK and nothing else.' });
    // A completed turn continues the same ACP session under a new job id; the current one is `nextJobId`.
    const closed = await adapter.cancel({ childId: 'live-child', sessionId: session.sessionId,
      jobId: reply?.nextJobId ?? session.jobId });
    const shutdown = await adapter.shutdown({ deadlineMs: 30_000 });
    cleanupConfirmed = shutdown?.confirmedEmpty === true;
    const after = await cliProcesses(descriptor.args[0]);
    const leftovers = [...after].filter(pid => !before.has(pid));
    const outputText = Array.isArray(reply?.messages) ? reply.messages.map(message => message.text ?? '').join('') : '';
    process.stdout.write(`${JSON.stringify({ discovered: discovered.refreshed, modelOptions: readiness.modelOptions.length,
      model: option.id, accessMode: session.accessMode, turnComplete: reply?.turnComplete ?? null,
      promptOutcome: reply?.terminalSummary?.outcome ?? null, promptCompleteness: reply?.terminalSummary?.completeness ?? null,
      replyKeys: reply ? Object.keys(reply).sort() : null, outputChars: outputText.length,
      outputIsOk: /\bOK\b/u.test(outputText), cancelled: closed?.cancelled ?? null,
      cancelWireReleased: closed?.wireReleased ?? null, cancelReapStatus: closed?.reapStatus ?? null,
      cancelReleaseFault: closed?.releaseFault ?? null,
      shutdownConfirmed: shutdown?.confirmedEmpty ?? null, cliProcessesBefore: before.size, cliProcessesAfter: after.size,
      leftoverCliProcesses: leftovers.length })}\n`);
    assert.equal(closed.cancelled, true, 'the trusted session reaped with confirmed cleanup');
    assert.equal(shutdown.confirmedEmpty, true, 'the adapter shut down with nothing unreconciled');
    assert.equal(leftovers.length, 0, 'no CLI process started by this test remains');
    assert.equal(reply?.turnComplete, true, 'the live provider completed the prompt');
    assert.match(outputText, /\bOK\b/u, 'the live provider returned the requested reply');
  });
