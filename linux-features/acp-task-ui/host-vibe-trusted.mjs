// Trusted-host route for the installed Mistral Vibe CLI.
//
// The route runs the owner's installed `vibe-acp` as the desktop user, with the
// owner's Vibe home and credential sources, through a descriptor minted by the
// shared trusted-host launcher. A session's model, effort and catalogue are the
// ones the host selected from the ordinary catalogue, and the adapter revalidates
// them there. This module supplies the trusted descriptor identity, the owner's
// credential observation and the launch seam. The installed release is advisory:
// the version the CLI reports is observed, bound into the descriptor and reported.
// A session refuses to start, and refuses every prompt, while the repository holds
// Vibe or agent configuration that the CLI could load. Confined sessions never
// reach this module.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { lstat, mkdir, readdir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { mintTrustedHostRuntimeDescriptor } from './host-trusted-host-launch.mjs';
import { systemFileDigest } from './host-system-runtime.mjs';
import { inspectSystemVibe } from './host-vibe-system.mjs';
import { VIBE_ACP_CLI_VERSION, VIBE_ACP_KIND, normalizeVibeEffortCapabilities } from './host-vibe-catalog.mjs';
import { observeVibeTrustedCredential } from './host-vibe-credential.mjs';

export const VIBE_TRUSTED_TARGET_MODES = Object.freeze(['read-only', 'isolated-worktree']);
export const VIBE_TRUSTED_WORKSPACE_RELATIVE = path.join('.local', 'state', 'codex-desktop', 'acp-vibe-trusted');
export const VIBE_READ_ONLY_TARGET = '/workspace';
const SHARED_PATH = '/usr/local/bin:/usr/bin:/bin';
const MAX_TREE_ENTRIES = 250_000;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/u;
const EFFORT_PROBE = 'import sys,typing,json;sys.path[:0]=sys.argv[1:];' +
  'from vibe.config_values import THINKING_LEVELS,DEFAULT_THINKING_LEVELS;' +
  'from mistralai.client.models import ReasoningEffort;' +
  'print(json.dumps({"standardLevels":list(THINKING_LEVELS),"defaultLevels":list(DEFAULT_THINKING_LEVELS),' +
  '"wireEfforts":sorted({v for m in typing.get_args(ReasoningEffort) for v in typing.get_args(m) if isinstance(v,str)})}))';

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value;
const refusal = reason => Object.freeze({ ok: false, reason, value: null });
const accepted = value => Object.freeze({ ok: true, reason: null, value });

// Only the fixed, owner-pinned environment reaches the CLI. Nothing else from
// the desktop environment is inherited, so no VIBE_* or MISTRAL_* variable from
// the shell can redirect the endpoint or the account.
export function vibeTrustedEnv({ home, env = {} } = {}) {
  if (!absolute(home)) throw Error('VIBE_TRUSTED_HOME_INVALID');
  const pinned = { PATH: SHARED_PATH, LANG: 'C.UTF-8', HOME: home, NO_COLOR: '1', PYTHONNOUSERSITE: '1',
    PYTHONSAFEPATH: '1', VIBE_EXPERIMENTAL_ENABLE_MODEL_CATALOG: 'true' };
  for (const key of ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) {
    const value = env?.[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value)) {
      pinned[key] = value;
    }
  }
  return Object.freeze(pinned);
}

// Installed trees hold symlinks and bytecode caches. A symlink is bound by its
// target text. `__pycache__` is derived and rewritten by imports, so it is not
// bound. A group- or world-writable entry is refused: the owner's tree must be
// replaceable only by the owner.
export async function vibeTrustedTreeDigest(root, { maxEntries = MAX_TREE_ENTRIES } = {}) {
  if (!absolute(root) || await realpath(root) !== root) throw Error('VIBE_TRUSTED_TREE_IDENTITY_INVALID');
  const hash = createHash('sha256');
  hash.update(`vibe-trusted-tree-v1\0${root}\0`);
  let count = 0;
  const visit = async (directory, relative) => {
    const entries = (await readdir(directory, { withFileTypes: true }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === '__pycache__') continue;
      count += 1;
      if (count > maxEntries) throw Error('VIBE_TRUSTED_TREE_TOO_LARGE');
      const full = path.join(directory, entry.name);
      const rel = relative === '' ? entry.name : `${relative}/${entry.name}`;
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        hash.update(`L\0${rel}\0${await readlink(full)}\0`);
        continue;
      }
      if ((info.mode & 0o022) !== 0) throw Error('VIBE_TRUSTED_TREE_WRITABLE');
      const mode = (info.mode & 0o7777).toString(8);
      if (info.isDirectory()) {
        hash.update(`D\0${rel}\0${mode}\0`);
        await visit(full, rel);
      } else if (info.isFile()) {
        hash.update(`F\0${rel}\0${mode}\0${await systemFileDigest(full)}\0`);
      } else {
        throw Error('VIBE_TRUSTED_TREE_UNSUPPORTED');
      }
    }
  };
  await visit(root, '');
  return hash.digest('hex');
}

// Confirms the installed CLI is the pinned release and produces the identity the
// descriptor binds: the entry script, the interpreter, both trees, and the
// version. The install is never executed to learn any of this.
export async function inspectVibeTrustedInstall({ home, env = {}, inspect = inspectSystemVibe } = {}) {
  if (!absolute(home)) return refusal('VIBE_TRUSTED_HOME_INVALID');
  let system;
  try {
    system = await inspect({ home, env });
  } catch (error) {
    return refusal(typeof error?.message === 'string' && /^VIBE_/u.test(error.message) ? error.message : 'VIBE_SYSTEM_UNAVAILABLE');
  }
  // The pinned release is advisory. The version the installed CLI reports is the
  // one observed, bound into the closure digest and reported; the identity and
  // capability checks below decide whether that install can run.
  const version = typeof system?.version === 'string' && VERSION_PATTERN.test(system.version)
    ? system.version : 'unknown';
  if (system.nativeArchitecture === null || system.nativeArchitecture === undefined) return refusal('VIBE_PLATFORM_UNSUPPORTED');
  let entrySha256, interpreterSha256, toolTree, pythonTree;
  try {
    [entrySha256, interpreterSha256, toolTree, pythonTree] = await Promise.all([
      systemFileDigest(system.entry), systemFileDigest(system.interpreter),
      vibeTrustedTreeDigest(system.root), vibeTrustedTreeDigest(system.pythonRoot)]);
  } catch (error) {
    return refusal(typeof error?.message === 'string' && /^VIBE_/u.test(error.message) ? error.message : 'VIBE_TRUSTED_IDENTITY_UNAVAILABLE');
  }
  const siteDirectories = Object.freeze([...system.siteDirectories]);
  return accepted(Object.freeze({ root: system.root, entry: system.entry, interpreter: system.interpreter,
    pythonRoot: system.pythonRoot, siteDirectories, version, expectedVersion: VIBE_ACP_CLI_VERSION,
    platform: system.nativeArchitecture, entrySha256, interpreterSha256,
    closureDigest: sha(['vibe-trusted-closure-v1', system.root, toolTree, system.pythonRoot, pythonTree,
      system.interpreter, interpreterSha256, system.entry, entrySha256, version, [...siteDirectories]]) }));
}

// Repository policy, from the installed CLI's own loaders (artifact: the project
// layer discovers a file only at `.vibe/config.toml`; a repository holding only
// `.agents/skills`, or only `.vibe/skills`, or only `.vibe/tools`, yields no
// project config). Under `.vibe/` only a `skills` directory is allowed. Skills are
// instructions: they carry no provider or endpoint field (source: SkillMetadata),
// and their `allowed_tools` is guidance while "runtime permissions and approvals
// remain authoritative" (source: _with_tool_guidance). Everything else under `.vibe/`
// is repository-controlled configuration or code: config.toml can redirect the
// owner's credential; tools, plugins, agents and hooks.toml run in-process; the
// skills manifest and any unknown entry are refused. `.agents/` is not refused:
// Vibe reads only `.agents/skills` from it. The owner's home is the one ancestor
// not inspected: it holds the owner's own Vibe configuration on purpose.
const VIBE_ALLOWED_ENTRIES = new Set(['skills']);

function vibeEntriesRefusal(names) {
  return names.every(name => VIBE_ALLOWED_ENTRIES.has(name)) ? null : 'VIBE_REPOSITORY_CONFIG_PRESENT';
}

// A symlink, a file, or any entry outside the allowance refuses; so does an
// entry that cannot be read. An absent `.vibe/` is not a refusal.
async function repositoryVibeRefusal(directory) {
  const vibe = path.join(directory, '.vibe');
  let info;
  try { info = await lstat(vibe); }
  catch (error) { return error?.code === 'ENOENT' ? null : 'VIBE_REPOSITORY_CONFIG_UNVERIFIED'; }
  if (!info.isDirectory()) return 'VIBE_REPOSITORY_CONFIG_PRESENT';
  try { return vibeEntriesRefusal(await readdir(vibe)); }
  catch { return 'VIBE_REPOSITORY_CONFIG_UNVERIFIED'; }
}

function repositoryVibeRefusalSync(directory) {
  const vibe = path.join(directory, '.vibe');
  let info;
  try { info = lstatSync(vibe); }
  catch (error) { return error?.code === 'ENOENT' ? null : 'VIBE_REPOSITORY_CONFIG_UNVERIFIED'; }
  if (!info.isDirectory()) return 'VIBE_REPOSITORY_CONFIG_PRESENT';
  try { return vibeEntriesRefusal(readdirSync(vibe)); }
  catch { return 'VIBE_REPOSITORY_CONFIG_UNVERIFIED'; }
}
export async function assertNoRepositoryVibeConfig({ target, home } = {}) {
  if (!absolute(target) || !absolute(home)) return refusal('VIBE_TRUSTED_TARGET_INVALID');
  let directory = target;
  for (;;) {
    if (directory === home) break;
    const reason = await repositoryVibeRefusal(directory);
    if (reason !== null) return refusal(reason);
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return accepted(null);
}

// Synchronous twin for the launch seam, which cannot await an assertion.
export function assertNoRepositoryVibeConfigSync({ target, home } = {}) {
  if (!absolute(target) || !absolute(home)) return refusal('VIBE_TRUSTED_TARGET_INVALID');
  let directory = target;
  for (;;) {
    if (directory === home) break;
    const reason = repositoryVibeRefusalSync(directory);
    if (reason !== null) return refusal(reason);
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return accepted(null);
}

export async function ensureVibeTrustedWorkspace(home) {
  if (!absolute(home)) throw Error('VIBE_TRUSTED_HOME_INVALID');
  const directory = path.join(home, VIBE_TRUSTED_WORKSPACE_RELATIVE);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 ||
      await realpath(directory) !== directory) throw Error('VIBE_TRUSTED_WORKSPACE_UNSAFE');
  return directory;
}

// Effort capabilities come from the installed package's own constants. The
// interpreter runs with `-I` and only the install's site directories, so nothing
// from the desktop environment or the working directory is imported.
export function probeVibeTrustedEffortCapabilities(identity, { cwd, execFileImpl = execFile } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(identity.interpreter, ['-I', '-c', EFFORT_PROBE, ...identity.siteDirectories],
      { cwd, env: { PATH: SHARED_PATH, LANG: 'C.UTF-8', NO_COLOR: '1' }, timeout: 15_000,
        maxBuffer: 16 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) return reject(Error('VIBE_EFFORT_CAPABILITIES_UNAVAILABLE'));
        try { resolve(normalizeVibeEffortCapabilities(JSON.parse(String(stdout)))); }
        catch { reject(Error('VIBE_EFFORT_CAPABILITIES_UNAVAILABLE')); }
      });
  });
}

// The stdio transport binds the executing binary: the descriptor's command is the
// pinned interpreter, and the installed entry script is its argument. The venv's
// site directories reach the interpreter through PYTHONPATH, since it is not started
// through the venv launcher. The closure digest still binds the entry script.
export function mintVibeTrustedDescriptor({ identity, home, env = {}, cwd } = {}) {
  const pinned = { ...vibeTrustedEnv({ home, env }) };
  if (identity.siteDirectories.length > 0) pinned.PYTHONPATH = identity.siteDirectories.join(path.delimiter);
  return mintTrustedHostRuntimeDescriptor({ agentKind: VIBE_ACP_KIND, command: identity.interpreter,
    args: [identity.entry], cwd, env: pinned, executableSha256: identity.interpreterSha256,
    dependencyClosureDigest: identity.closureDigest });
}

// The trusted runtime. `inspect`, `probeEffort`, `readCredential`, and
// `spawnDiscovery` are injection points for hermetic tests; production uses the
// installed CLI, the real credential observer, and the pinned stdio transport.
export function createVibeTrustedRuntime({ home, env = {}, coreDir, createTrustedHostTransport = null,
  inspect = inspectSystemVibe, probeEffort = probeVibeTrustedEffortCapabilities,
  readCredential = observeVibeTrustedCredential, now = () => Date.now(), ttlMs = 30_000 } = {}) {
  if (!absolute(home) || !absolute(coreDir)) throw TypeError('VIBE_TRUSTED_RUNTIME_PATHS_REQUIRED');
  if (createTrustedHostTransport !== null && typeof createTrustedHostTransport !== 'function') {
    throw TypeError('VIBE_TRUSTED_LAUNCH_INTERFACE_INVALID');
  }
  vibeTrustedEnv({ home, env });
  let state = null, stateAt = Number.NEGATIVE_INFINITY, closing = false;

  async function identifyNow() {
    const installed = await inspectVibeTrustedInstall({ home, env, inspect });
    if (!installed.ok) return refusal(installed.reason);
    let workspace;
    try { workspace = await ensureVibeTrustedWorkspace(home); }
    catch (error) { return refusal(error?.message ?? 'VIBE_TRUSTED_WORKSPACE_UNSAFE'); }
    const repository = await assertNoRepositoryVibeConfig({ target: workspace, home });
    if (!repository.ok) return refusal(repository.reason);
    let effortCapabilities;
    try { effortCapabilities = await probeEffort(installed.value, { cwd: workspace }); }
    catch (error) { return refusal(typeof error?.message === 'string' ? error.message : 'VIBE_EFFORT_CAPABILITIES_UNAVAILABLE'); }
    const minted = mintVibeTrustedDescriptor({ identity: installed.value, home, env, cwd: workspace });
    if (!minted.ok) return refusal(minted.reason ?? 'VIBE_TRUSTED_DESCRIPTOR_REFUSED');
    return accepted(Object.freeze({ identity: installed.value, workspace, effortCapabilities,
      descriptor: minted.descriptor, runtimeDigest: minted.descriptor.runtimeDigest,
      cliVersion: installed.value.version }));
  }

  async function identify({ fresh = false } = {}) {
    if (closing) return refusal('VIBE_TRUSTED_CLOSING');
    if (!fresh && state !== null && now() - stateAt < ttlMs) return state;
    state = await identifyNow();
    stateAt = now();
    return state;
  }

  async function trustedHostRuntimeDescriptor({ fresh = false } = {}) {
    const result = await identify({ fresh });
    if (!result.ok) return { ok: false, reason: result.reason, descriptor: null, runtimeRevision: null };
    return { ok: true, reason: null, descriptor: result.value.descriptor, runtimeRevision: result.value.runtimeDigest };
  }

  async function trustedProof({ fresh = false } = {}) {
    const result = await identify({ fresh });
    if (!result.ok) {
      return { eligible: false, reason: result.reason, trusted: true, confinementVerified: false,
        runtimeDigest: null, runtimeRevision: null, cliVersion: null, workspace: null, effortCapabilities: null };
    }
    return { eligible: true, reason: null, trusted: true, confinementVerified: false,
      runtimeDigest: result.value.runtimeDigest, runtimeRevision: result.value.runtimeDigest,
      cliVersion: result.value.cliVersion, workspace: result.value.workspace,
      effortCapabilities: result.value.effortCapabilities };
  }

  async function observeCredential() {
    const current = await identify({ fresh: false });
    if (!current.ok) throw Error(current.reason ?? 'VIBE_TRUSTED_UNAVAILABLE');
    return readCredential({ home, closureRoot: current.value.identity.root,
      busAddress: typeof env?.DBUS_SESSION_BUS_ADDRESS === 'string' ? env.DBUS_SESSION_BUS_ADDRESS : null,
      runtimeDir: typeof env?.XDG_RUNTIME_DIR === 'string' ? env.XDG_RUNTIME_DIR : null });
  }

  // The launch seam refuses a session before any process starts when the target
  // holds repository configuration, and re-checks the same condition before every
  // later use of the session.
  async function createTrustedTransport({ childId, projectRoot = null, worktree = null, targetMode, target,
    trustedHost, workspaceClaim, diagnostics = null } = {}) {
    if (closing) throw Error('VIBE_TRUSTED_CLOSING');
    if (typeof createTrustedHostTransport !== 'function') throw Error('VIBE_TRUSTED_LAUNCH_UNAVAILABLE');
    if (!VIBE_TRUSTED_TARGET_MODES.includes(targetMode)) throw Error('VIBE_TARGET_MODE_UNSUPPORTED');
    const current = await identify({ fresh: true });
    if (!current.ok) throw Error(current.reason ?? 'VIBE_TRUSTED_UNAVAILABLE');
    const root = workspaceClaim?.root;
    const before = assertNoRepositoryVibeConfigSync({ target: root, home });
    if (!before.ok) throw Error(before.reason);
    const assertTargetCurrent = () => {
      if (closing) throw Error('VIBE_TRUSTED_CLOSING');
      const check = assertNoRepositoryVibeConfigSync({ target: root, home });
      if (!check.ok) throw Error(check.reason);
    };
    const launched = await createTrustedHostTransport({ trustedHost, childId, projectRoot, worktree, workspaceClaim,
      assertTargetCurrent, diagnostics });
    return { ...launched, assertTargetCurrent };
  }

  async function shutdown() {
    closing = true;
    return { confirmedEmpty: true };
  }

  return Object.freeze({ available: createTrustedHostTransport !== null, trustedHostRuntimeDescriptor, trustedProof,
    observeCredential, createTrustedTransport, shutdown });
}
