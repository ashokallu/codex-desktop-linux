#!/usr/bin/env node
// Explicit pre-admission observation of one private Vibe candidate and one
// selected Vibe credential source. Running this command accesses that source
// and contacts the provider; it requires the applicable owner authority and
// guarded admission lane. Its output is private evidence, never an admission.
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { checkSocketWorkspace, checkBackendSocketWorkspace } from '../../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';
import { AcpControlCore } from './core.mjs';
import { StdioJsonRpcTransport } from './stdio-transport.mjs';
import { VIBE_CREDENTIAL_SOURCES, projectVibeObservationCredential } from '../../linux-features/acp-task-ui/host-vibe-credential.mjs';
import { observeVibeSessionAccount } from '../../linux-features/acp-task-ui/host-vibe-acp-session.mjs';
import { verifyVibeCandidate } from '../../linux-features/acp-task-ui/host-vibe-retained-cli.mjs';
import { verifyVibeNativePlatform } from '../../linux-features/acp-task-ui/host-vibe-platform.mjs';
import { resolveSystemExecutable } from '../../linux-features/acp-task-ui/host-system-runtime.mjs';
import { bwrapIdentity, captureVibeNamespace, readLiveVibeSessionCatalog, socatIdentity,
  startVibeNetworkBridge, trackVibeTransport, vibeNetworkCommand, vibeRuntimeDigest, vibeSandboxArgs,
  vibeSourceDigest } from '../../linux-features/acp-task-ui/host-vibe-runtime.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const featureDir = path.join(repository, 'linux-features/acp-task-ui');
const coreDir = path.join(repository, 'scripts/acp');
const HASH = /^[a-f0-9]{64}$/u;

export function vibeCandidateObservationArgs({ closure, bridgeRoot, credentialFile, socat = '/usr/bin/socat' }) {
  return vibeSandboxArgs({ closureRoot: closure.root, bridgeRoot, credentialFile, socat,
    command: vibeNetworkCommand(closure.cli) });
}

// A comparison helper, not an authority: the command below supplies a real
// candidate, projection and host-owned transport. Nothing here signs or admits.
export async function collectVibeCandidateObservation({ transport, core, jobId, projection,
  credentialSource, credentialBindingDigest, runtimeDigest, startedAt } = {}) {
  if (!AcpControlCore.ownsTransport(core, transport) || typeof projection?.matchesCatalogCacheKey !== 'function' ||
      !VIBE_CREDENTIAL_SOURCES.includes(credentialSource) || !HASH.test(credentialBindingDigest ?? '') ||
      !HASH.test(runtimeDigest ?? '')) throw Error('VIBE_ACCOUNT_OBSERVER_UNAVAILABLE');
  const account = await observeVibeSessionAccount({ core, jobId, credentialSource, credentialBindingDigest,
    includePlanDetails: true });
  const catalog = await readLiveVibeSessionCatalog({ transport, startedAt,
    matchesCredentialKey: projection.matchesCatalogCacheKey, runtimeDigest,
    accountBindingDigest: account.accountBindingDigest });
  // Plan details stay in the private observation. They describe the account
  // response, not model entitlement, billing approval or an admission.
  return { accountObservation: { schema: 2, source: 'vibe-account-observer',
    observedAt: new Date().toISOString(), accountBindingDigest: account.accountBindingDigest,
    credentialSource, credentialBindingDigest }, accountPlan: account.accountPlan, catalog };
}

export async function observeVibeCandidate({ home = os.homedir(), candidateHome = null, expected, credentialSource } = {}) {
  checkBackendSocketWorkspace(process.env.TMPDIR);
  if (!HASH.test(expected ?? '') || !VIBE_CREDENTIAL_SOURCES.includes(credentialSource)) {
    throw Error('VIBE_OBSERVATION_INPUT_INVALID');
  }
  // The candidate may live in the guard's private run workspace while the
  // credential must still come from the owner's actual selected source.
  const candidateStoreHome = candidateHome === null ? home : checkSocketWorkspace(candidateHome).tmpdir;
  const closure = await verifyVibeCandidate({ home: candidateStoreHome, expected });
  // Check the actual host before opening the selected credential or starting
  // the provider connection. A matching candidate digest is not ABI evidence.
  await verifyVibeNativePlatform(closure);
  const bwrap = await resolveSystemExecutable('bwrap', { home });
  let socat;
  try { socat = await resolveSystemExecutable('socat', { home }); }
  catch { socat = await resolveSystemExecutable('socat1', { home }); }
  const [sourceDigest, bwrapSha256, socatSha256] = await Promise.all([
    vibeSourceDigest({ featureDir, coreDir }), bwrapIdentity(bwrap), socatIdentity(socat),
  ]);
  const runtimeDigest = vibeRuntimeDigest({ closure, sourceDigest, bwrapSha256, socatSha256 });
  const transports = new Set();
  let projection = null, bridge = null, transport = null, core = null, jobId = null;
  let spawnAttempted = false, result = null, cleanupConfirmed = false;
  try {
    const selected = await projectVibeObservationCredential({ home, closureRoot: closure.root, source: credentialSource,
      oidcEnabled: /^(?:1|true)$/iu.test(process.env.VIBE_CLI_OIDC_ENABLED ?? ''),
      busAddress: process.env.DBUS_SESSION_BUS_ADDRESS || null, runtimeDir: process.env.XDG_RUNTIME_DIR || null });
    projection = selected.projection;
    bridge = await startVibeNetworkBridge();
    const startedAt = Date.now();
    spawnAttempted = true;
    transport = new StdioJsonRpcTransport({ command: bwrap,
      args: vibeCandidateObservationArgs({ closure, bridgeRoot: bridge.root, credentialFile: projection.file, socat }),
      cwd: closure.root, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      expectedExecutables: [bwrap], captureBubblewrapInfo: true, maxFrameBytes: 1024 * 1024 });
    trackVibeTransport({ transport, transports, runRoot: bridge.root,
      cleanupNetwork: bridge.close, cleanupCredential: projection.close });
    await transport.ready();
    await captureVibeNamespace({ transport, coreDir, bwrap });
    core = new AcpControlCore({ transport, connectionId: 'vibe-observation', coreInstanceId: 'vibe-observation',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      sessionReadExtensions: ['_identity/read', '_account/read'], requestTimeoutMs: 30_000,
      clock: { schedule: setTimeout, cancel: clearTimeout } });
    await core.initialize();
    const job = await core.createSession({ cwd: '/workspace' });
    jobId = job.jobId;
    const observed = await collectVibeCandidateObservation({ transport, core, jobId, projection,
      credentialSource, credentialBindingDigest: selected.credentialBindingDigest, runtimeDigest, startedAt });
    if ((await core.release(jobId)).released !== true) throw Error('VIBE_OBSERVATION_SESSION_UNCONFIRMED');
    jobId = null;
    result = { schema: 1, candidate: { version: closure.version, sha256: closure.sha256,
      platform: closure.nativeArchitecture }, sourceDigest, runtimeDigest, ...observed };
  } catch (error) {
    if (projection === null && error?.credentialCleanup) projection = error.credentialCleanup;
    throw error;
  } finally {
    if (jobId !== null) { try { await core?.release(jobId); } catch {} }
    try { core?.shutdown(); } catch {}
    if (transport) {
      try { transport.close(); } catch {}
      try {
        const cleanup = await transport.reap({ allowEscalated: true });
        cleanupConfirmed = cleanup?.status === 'CONFIRMED_EMPTY' && cleanup.runRootRemoved === true && transports.size === 0;
      } catch {}
    } else if (!spawnAttempted) {
      let networkClosed = bridge === null, credentialRemoved = projection === null;
      try { if (bridge) networkClosed = (await bridge.close())?.rootRemoved === true; } catch {}
      try { if (projection) credentialRemoved = await projection.close() === true; } catch {}
      cleanupConfirmed = networkClosed && credentialRemoved;
    }
    if (!cleanupConfirmed) throw Error('VIBE_OBSERVATION_CLEANUP_UNCONFIRMED');
  }
  const [afterClosure, afterSource, afterBwrap, afterSocat] = await Promise.all([
    verifyVibeCandidate({ home: candidateStoreHome, expected }), vibeSourceDigest({ featureDir, coreDir }), bwrapIdentity(bwrap), socatIdentity(socat),
  ]);
  if (afterClosure.sha256 !== closure.sha256 || afterSource !== sourceDigest ||
      afterBwrap !== bwrapSha256 || afterSocat !== socatSha256) throw Error('VIBE_OBSERVATION_IDENTITY_CHANGED');
  return result;
}

export function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === '--owner-approved') { options.ownerApproved = true; continue; }
    if (!['--candidate-sha256', '--candidate-home', '--credential-source', '--output'].includes(name) ||
        options[name] !== undefined || !argv[index + 1] || argv[index + 1].startsWith('--')) {
      throw Error('VIBE_OBSERVATION_INPUT_INVALID');
    }
    options[name] = argv[++index];
  }
  if (!options.ownerApproved || !HASH.test(options['--candidate-sha256'] ?? '') ||
      !VIBE_CREDENTIAL_SOURCES.includes(options['--credential-source']) ||
      (options['--candidate-home'] !== undefined && (!path.isAbsolute(options['--candidate-home']) ||
        path.normalize(options['--candidate-home']) !== options['--candidate-home'])) ||
      !path.isAbsolute(options['--output'] ?? '') || path.normalize(options['--output']) !== options['--output']) {
    throw Error('VIBE_OBSERVATION_INPUT_INVALID');
  }
  return { expected: options['--candidate-sha256'], credentialSource: options['--credential-source'],
    ...(options['--candidate-home'] === undefined ? {} : { candidateHome: options['--candidate-home'] }),
    output: options['--output'] };
}

async function assertPrivateOutput(file) {
  const directory = path.dirname(file), info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      (info.mode & 0o077) !== 0 || await realpath(directory) !== directory) {
    throw Error('VIBE_OBSERVATION_OUTPUT_UNSAFE');
  }
  try { await lstat(file); throw Error('VIBE_OBSERVATION_OUTPUT_EXISTS'); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  await assertPrivateOutput(options.output);
  const observation = await observeVibeCandidate(options);
  const file = await open(options.output, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(JSON.stringify(observation) + '\n'); await file.sync(); }
  finally { await file.close(); }
  process.stdout.write(JSON.stringify({ observed: true, cleanup: 'CONFIRMED_EMPTY',
    candidateSha256: observation.candidate.sha256, modelCount: observation.catalog.payload.models.length }) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    const reason = /^VIBE_[A-Z_]+$/u.test(error?.message ?? '') ? error.message : 'VIBE_OBSERVATION_FAILED';
    process.stderr.write(reason + '\n');
    process.exitCode = 1;
  });
}
