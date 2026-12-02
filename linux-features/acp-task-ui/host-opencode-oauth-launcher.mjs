// Additive OpenCode OAuth candidate launcher. It reuses the established
// bubblewrap/stdio/process-attestation primitives without changing the three
// source-hashed admitted routes. A candidate is not a live admission.

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildOpenCodeConfig, withOpenCodeProjectReads, buildOpenCodeSandboxArgs,
  projectOpenCodeModelCatalog, attestOpenCodePayloadExecutable, withOpenCodeSessionDirectory,
  withOpenCodeSessionDirectoryAsync, removeOpenCodeSessionCredential } from "./acp/opencode-adapter.mjs";
import { OPENCODE_PROXY_PLACEHOLDER, startOpenCodeCredentialProxy } from "./acp/opencode-credential-proxy.mjs";
import { resolveProjectBubblewrap, resolveProjectSocat } from "./acp/opencode-shell-broker.mjs";
import { StdioJsonRpcTransport } from "./acp/stdio-transport.mjs";
import { bwrapGrammarOrNull } from "./acp/bubblewrap-argv.mjs";
import { createProjectToolsTransport } from "./acp/project-tools-transport.mjs";
import { AcpControlCore } from "./acp/core.mjs";
import { resolveTrustedOpenCodeSqlite } from "./host-opencode-oauth-credential-store.mjs";
import { systemFileDigest } from "./host-system-runtime.mjs";

const PROXY_AUTHORITIES = Object.freeze({
  opencode: "opencode.ai:443",
  xai: "api.x.ai:443",
  openai: "chatgpt.com:443",
});
const MAX_ACCESS_BYTES = 65_536;
const retainedStarts = new Set();

const sha256 = systemFileDigest;

function privateFile(file, contents) {
  writeFileSync(file, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
}

function exactRoot(rootIdentity) {
  const current = lstatSync(rootIdentity.path);
  return current.isDirectory() && !current.isSymbolicLink() &&
    current.dev === rootIdentity.dev && current.ino === rootIdentity.ino &&
    current.uid === process.getuid() && (current.mode & 0o077) === 0;
}

function processGroupMembers(processGroupId) {
  const members = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = raw.lastIndexOf(") ");
      if (close < 0) continue;
      const fields = raw.slice(close + 2).trim().split(/\s+/);
      if (Number(fields[2]) !== processGroupId) continue;
      members.push({ pid, processGroupId, startTicks: fields[19],
        executable: readlinkSync(`/proc/${pid}/exe`),
        networkNamespace: readlinkSync(`/proc/${pid}/ns/net`) });
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ESRCH") throw error;
    }
  }
  return members;
}

async function attestNetwork(transport, binary, binarySha256) {
  const parentNamespace = readlinkSync(`/proc/${process.pid}/ns/net`);
  const deadline = performance.now() + 2_000;
  while (performance.now() < deadline) {
    if (transport.closed) throw new Error("OpenCode OAuth transport closed before containment attestation");
    const members = processGroupMembers(transport.identity.processGroupId);
    const payload = members.find((member) => member.networkNamespace !== parentNamespace &&
      [binary, "/opt/opencode"].includes(member.executable));
    if (payload) {
      await attestOpenCodePayloadExecutable(payload, binarySha256);
      return { isolated: true, payloadPid: payload.pid };
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("OpenCode OAuth payload did not enter an isolated network namespace");
}

function config(providerId, modelId, modelIds = [modelId]) {
  if (!Array.isArray(modelIds) || modelIds.length === 0 || modelIds.length > 256 ||
      !modelIds.includes(modelId) || modelIds.some((id) => typeof id !== "string" || id.length > 256 ||
        !id.startsWith(`${providerId}/`) || !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(id))) {
    throw new Error("OpenCode OAuth model probe requires bounded exact provider models");
  }
  const base = buildOpenCodeConfig(modelId);
  const provider = base.providers[providerId];
  const models = Object.fromEntries(modelIds.map((id) => {
    const name = id.slice(providerId.length + 1);
    return [name, { modelID: name, name }];
  }));
  return { ...base, providers: { [providerId]: {
    ...(providerId === "xai" ? { settings: provider.settings } : {}),
    models,
  } } };
}

function requireCandidate({ binary, binarySha256, cliVersion, providerId,
  modelId, credential }) {
  if (!Object.hasOwn(PROXY_AUTHORITIES, providerId) ||
      typeof binary !== "string" || !path.isAbsolute(binary) ||
      typeof binarySha256 !== "string" || !/^[0-9a-f]{64}$/.test(binarySha256) ||
      typeof cliVersion !== "string" || cliVersion.length < 1 || cliVersion.length > 128 ||
      typeof modelId !== "string" || modelId.length > 256 ||
      !modelId.startsWith(`${providerId}/`) ||
      !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(modelId) ||
      credential?.type !== "oauth-access" ||
      typeof credential.access !== "string" || credential.access.length === 0 ||
      credential.access.includes("\0") ||
      Buffer.byteLength(credential.access) > MAX_ACCESS_BYTES ||
      !Number.isSafeInteger(credential.expires) ||
      credential.expires <= Date.now() + 5 * 60_000 ||
      Object.hasOwn(credential, "refresh") ||
      (providerId === "openai" && (typeof credential.accountId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(credential.accountId))) ||
      (providerId === 'opencode' && (credential.methodID !== 'device' ||
        !['https://opencode.ai', 'https://opencode.ai/console'].includes(credential.metadata?.server) ||
        !['accountID', 'orgID'].every(key => /^[A-Za-z0-9_.:-]{1,256}$/.test(credential.metadata?.[key] ?? ''))))) {
    throw new Error("OpenCode OAuth launcher requires one fresh, selected, bounded provider/model/access route");
  }
}

async function runIsolatedSqlite(dirFd, sql, expectedLine = null) {
  const sqlite = await resolveTrustedOpenCodeSqlite();
  const child = spawn(sqlite, ["-batch", "/proc/self/fd/3/opencode.db"], {
    env: { LANG: "C.UTF-8", PATH: "/usr/bin:/bin" },
    stdio: ["pipe", "pipe", "pipe", dirFd],
  });
  let stdout = "";
  child.stdout.on("data", chunk => {
    stdout += chunk.toString("utf8");
    if (Buffer.byteLength(stdout) > 8 * 1024) child.kill("SIGKILL");
  });
  let stderrBytes = 0;
  child.stderr.on("data", (chunk) => {
    stderrBytes += chunk.length;
    if (stderrBytes > 8 * 1024) child.kill("SIGKILL");
  });
  child.stdin.on("error", () => {});
  child.stdin.end(sql);
  return await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(false); }, 5_000);
    child.once("error", () => { clearTimeout(timer); resolve(false); });
    child.once("close", (code) => { clearTimeout(timer); resolve(code === 0 && stderrBytes <= 8 * 1024 &&
      Buffer.byteLength(stdout) <= 8 * 1024 && (expectedLine === null || stdout.split(/\r?\n/).includes(expectedLine))); });
  });
}

export async function writeIsolatedOpenAiCredential(dirFd, credential, id) {
  if (!/^[0-9a-f-]{36}$/i.test(id ?? '')) throw Error('OpenCode isolated OAuth credential identity is invalid');
  const payload = { type: "oauth", methodID: "chatgpt-browser",
    access: OPENCODE_PROXY_PLACEHOLDER, refresh: "", expires: credential.expires,
    metadata: { accountID: credential.accountId } };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("hex").toUpperCase();
  const now = Date.now();
  const sql = `insert into credential(id,integration_id,label,value,connector_id,method_id,active,time_created,time_updated) values('${id}','openai','isolated OAuth access',cast(X'${encoded}' as text),null,'chatgpt-browser',1,${now},${now});\n`;
  const result = await runIsolatedSqlite(dirFd, sql);
  if (!result) throw new Error("OpenCode isolated OpenAI OAuth credential seed failed");
}

export async function writeIsolatedOpenCodeCredential(dirFd, credential, id) {
  if (!/^[0-9a-f-]{36}$/i.test(id ?? '') || credential?.methodID !== 'device' ||
      !['https://opencode.ai', 'https://opencode.ai/console'].includes(credential.metadata?.server) ||
      !['accountID', 'orgID'].every(key => /^[A-Za-z0-9_.:-]{1,256}$/.test(credential.metadata?.[key] ?? '')))
    throw Error('OpenCode isolated Console credential identity is invalid');
  const payload = { type: 'oauth', methodID: 'device', access: OPENCODE_PROXY_PLACEHOLDER,
    refresh: '', expires: credential.expires, metadata: { server: credential.metadata.server,
      accountID: credential.metadata.accountID, orgID: credential.metadata.orgID } };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('hex').toUpperCase();
  const now = Date.now();
  const sql = `insert into credential(id,integration_id,label,value,connector_id,method_id,active,time_created,time_updated) values('${id}','opencode','isolated OAuth access',cast(X'${encoded}' as text),null,'device',1,${now},${now});\n`;
  if (!await runIsolatedSqlite(dirFd, sql)) throw Error('OpenCode isolated Console OAuth credential seed failed');
}

export async function removeOpenCodeOauthCredential(sessionHome, id, identity) {
  if (!/^[0-9a-f-]{36}$/i.test(id ?? '') || !identity) return false;
  try {
    return await withOpenCodeSessionDirectoryAsync(sessionHome, ['data', 'opencode'], async (directory, fd) => {
      const data = fstatSync(fd), db = lstatSync(`${directory}/opencode.db`);
      if (!data.isDirectory() || data.uid !== process.getuid() || (data.mode & 0o077) !== 0 ||
          !db.isFile() || db.isSymbolicLink() || db.uid !== process.getuid() || db.nlink !== 1 ||
          (db.mode & 0o077) !== 0 || db.dev !== identity.dev || db.ino !== identity.ino) return false;
      const removed = await runIsolatedSqlite(fd, `PRAGMA secure_delete=ON; BEGIN IMMEDIATE; DELETE FROM credential WHERE id='${id}'; SELECT CASE WHEN EXISTS(SELECT 1 FROM credential WHERE id='${id}') THEN 'credential-present' ELSE 'credential-absent' END; COMMIT; PRAGMA wal_checkpoint(TRUNCATE);\n`, 'credential-absent');
      if (!removed) return false;
      const after = lstatSync(`${directory}/opencode.db`);
      if (!after.isFile() || after.isSymbolicLink() || after.uid !== process.getuid() || after.nlink !== 1 ||
          (after.mode & 0o077) !== 0 || after.dev !== identity.dev || after.ino !== identity.ino) return false;
      try {
        const wal = lstatSync(`${directory}/opencode.db-wal`);
        if (!wal.isFile() || wal.isSymbolicLink() || wal.uid !== process.getuid() || wal.nlink !== 1 || wal.size !== 0) return false;
      } catch (error) { if (error?.code !== 'ENOENT') return false; }
      return true;
    });
  } catch { return false; }
}

export async function startOpenCodeOauthIsolatedCandidate(options = {}) {
  requireCandidate(options);
  const sessionHome = typeof options.sessionHome === "string" && path.isAbsolute(options.sessionHome)
    ? options.sessionHome : null;
  const metadataOnly = options.metadataOnly ?? false;
  if (typeof metadataOnly !== 'boolean' || metadataOnly && options.projectRoot)
    throw Error('OPENCODE_METADATA_TARGET_INVALID');
  const { binarySha256, cliVersion, providerId, modelId, credential } = options;
  const binary = realpathSync(options.binary);
  if (!lstatSync(binary).isFile() || await sha256(binary) !== binarySha256) {
    throw new Error("OpenCode OAuth executable identity changed before sandbox start");
  }
  const [bwrap, socat] = await Promise.all([
    resolveProjectBubblewrap(options.bwrap ?? null), resolveProjectSocat(options.socat ?? null),
  ]);
  if ((options.bwrapSha256 && await sha256(bwrap) !== options.bwrapSha256) ||
      (options.socatSha256 && await sha256(socat) !== options.socatSha256))
    throw Error('OpenCode OAuth system helper changed before sandbox start');
  const root = mkdtempSync(path.join(os.tmpdir(), "codex-desktop-acp-opencode-oauth-"));
  const status = lstatSync(root);
  const rootIdentity = { path: root, dev: status.dev, ino: status.ino };
  let transport = null;
  let proxy = null;
  let cleaned = false;
  let cleanupResult = null;
  let cleanupPromise = null;
  let oauthCredentialId = null;
  let oauthDatabaseIdentity = null;
  let obligation = null;
  let spawnPossible = false;

  async function cleanup({ allowEscalated = false } = {}) {
    if (cleaned) return cleanupResult;
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      try { transport?.close(); } catch {}
      const processCleanup = transport ? await transport.reap() : spawnPossible
        ? { status: "UNCONFIRMED", remainingMembers: null }
        : { status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: false };
      const proxyCleanup = proxy ? await proxy.close() :
        { closed: true, socketRemoved: true, remainingPeers: 0, acceptedConnections: 0, accepted: 0 };
      // Do not open a guest-writable SQLite database while its process may
      // still be running. The retained cleanup can retry after a clean reap.
      const processEmpty = processCleanup.status === "CONFIRMED_EMPTY" && processCleanup.remainingMembers === 0 &&
        (allowEscalated || !processCleanup.escalated);
      const resourcesClean = processEmpty && proxyCleanup.closed === true && proxyCleanup.socketRemoved === true &&
        proxyCleanup.remainingPeers === 0;
      let obligationConfirmed = obligation === null;
      if (resourcesClean && obligation !== null) {
        try { await obligation.advance('confirmed-empty'); obligationConfirmed = true; } catch {}
      }
      const keyRemoved = sessionHome === null || obligation === null ||
        (resourcesClean && obligationConfirmed && removeOpenCodeSessionCredential(sessionHome));
      const dbCredentialRemoved = sessionHome === null || oauthCredentialId === null || obligation === null ||
        (resourcesClean && obligationConfirmed && await removeOpenCodeOauthCredential(sessionHome, oauthCredentialId, oauthDatabaseIdentity));
      let rootRemoved = false;
      try { lstatSync(root); } catch (error) { if (error?.code === 'ENOENT') rootRemoved = true; else throw error; }
      if (processCleanup.status !== "CONFIRMED_EMPTY" || processCleanup.remainingMembers !== 0 ||
          (processCleanup.escalated && !allowEscalated) || proxyCleanup.closed !== true ||
          proxyCleanup.socketRemoved !== true || proxyCleanup.remainingPeers !== 0 ||
          (!rootRemoved && !exactRoot(rootIdentity)) || !obligationConfirmed || !keyRemoved || !dbCredentialRemoved) {
        return { ...processCleanup, providerEgress: proxyCleanup,
          credentialRemoved: keyRemoved && dbCredentialRemoved, runRootRemoved: false };
      }
      if (!rootRemoved) rmSync(root, { recursive: true });
      if (obligation !== null) {
        try { await obligation.settle(); obligation = null; }
        catch { return { ...processCleanup, providerEgress: proxyCleanup, credentialRemoved: false, runRootRemoved: true }; }
      }
      cleaned = true;
      retainedStarts.delete(cleanup);
      const retainedSessionHome = sessionHome !== null && existsSync(sessionHome);
      cleanupResult = { ...processCleanup, providerEgress: proxyCleanup,
        credentialRemoved: keyRemoved && dbCredentialRemoved,
        runRootRemoved: !existsSync(root), sessionHomeRetained: retainedSessionHome,
        ...(sessionHome ? { sessionHome } : {}) };
      return cleanupResult;
    })();
    const outcome = await cleanupPromise;
    if (!cleaned) cleanupPromise = null;
    return outcome;
  }

  retainedStarts.add(cleanup);
  try {
    if (sessionHome !== null) {
      withOpenCodeSessionDirectory(sessionHome, ['data', 'opencode'], () => {}, { create: true });
      withOpenCodeSessionDirectory(sessionHome, ['state'], () => {}, { create: true });
      if (typeof options.credentialCleanup?.begin !== 'function') throw Error('OPENCODE_CREDENTIAL_CLEANUP_UNAVAILABLE');
      obligation = await options.credentialCleanup.begin(sessionHome, root);
    }
    for (const directory of ["workspace", "config/opencode", "data/opencode",
      "cache", "state", "bridge"]) {
      mkdirSync(path.join(root, directory), { recursive: true, mode: 0o700 });
    }
    projectOpenCodeModelCatalog(options.catalogFile, root);
    privateFile(path.join(root, "config/opencode/opencode.json"),
      `${JSON.stringify(withOpenCodeProjectReads(config(providerId, modelId, options.modelIds), options.projectRoot,
        { allowAmbient: typeof options.projectMountProvider === "function" }))}\n`);
    if (providerId === "xai") {
      withOpenCodeSessionDirectory(sessionHome ?? root, ['data', 'opencode'], directory => {
        rmSync(`${directory}/provider-api-key`, { force: true });
        privateFile(`${directory}/provider-api-key`, `${OPENCODE_PROXY_PLACEHOLDER}\n`);
      });
    }
    if (!metadataOnly) {
      proxy = await startOpenCodeCredentialProxy({ socketPath: path.join(root, "bridge/meta.sock"),
        connectAuthority: PROXY_AUTHORITIES[providerId], credential: credential.access });
      privateFile(path.join(root, "config/opencode/provider-proxy-ca.pem"), proxy.certificate);
    }
    privateFile(path.join(root, "bridge/runtime-identity-published"), "");
    const sandboxArgs = buildOpenCodeSandboxArgs({ binary, runRoot: root, projectRoot: options.projectRoot, sessionHome, socat,
      projectMountArgs: options.projectMountProvider == null ? null : options.projectMountProvider(),
      providerProxyCertificate: !metadataOnly,
      ...(options.projectRoot ? { configContent: readFileSync(path.join(root, 'config/opencode/opencode.json'), 'utf8') } : {}) });
    if (metadataOnly) {
      const command = bwrapGrammarOrNull(sandboxArgs)?.separator ?? -1;
      if (command < 0 || sandboxArgs.slice(command + 1, command + 3).join('\0') !== '/bin/sh\0-c')
        throw Error('OPENCODE_METADATA_COMMAND_CHANGED');
      // No host socket is created and no in-namespace relay is launched.
      sandboxArgs.splice(command + 1, sandboxArgs.length - command - 1, '/opt/opencode', 'acp');
      sandboxArgs.unshift('--clearenv');
    }
    const offlineEgress = Object.freeze({ connectAuthority: PROXY_AUTHORITIES[providerId], networkDisabled: true,
      acceptedConnections: 0, accepted: 0, rejectedAuthorities: 0, remainingPeers: 0 });
    const startTransport = async (projectTools = false) => {
      await resolveProjectBubblewrap(bwrap);
      await resolveProjectSocat(socat);
      const transportOptions = {
      command: bwrap,
      args: sandboxArgs, cwd: root,
      env: { LANG: "C.UTF-8", PATH: "/usr/bin:/bin" },
      expectedExecutables: [bwrap, realpathSync("/bin/sh"),
        "/opt/opencode", binary],
      };
      return projectTools && options.projectRoot
        ? createProjectToolsTransport(StdioJsonRpcTransport, transportOptions,
          { enabled: true, diagnostics: options.diagnostics ?? null, ownerMcp: options.ownerMcp ?? null,
            toolNetworkDisabled: options.toolNetworkDisabled === true && options.projectRoot != null })
        : new StdioJsonRpcTransport(transportOptions);
    };
    if (obligation !== null) await obligation.advance('spawn-possible');
    spawnPossible = true;
    const needsIsolatedOauthStore = providerId === 'openai' || providerId === 'opencode';
    transport = await startTransport(!needsIsolatedOauthStore && !metadataOnly);
    await transport.ready();
    if (needsIsolatedOauthStore) {
      // OpenCode 2.x imports active OAuth from SQLite, not legacy auth.json.
      // Bootstrap its schema without credentials or a provider prompt, stop
      // that exact process group, then seed only fresh access/account metadata.
      const bootstrap = new AcpControlCore({ transport,
        clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout },
        connectionId: "opencode-oauth-store-bootstrap",
        coreInstanceId: "opencode-oauth-store-bootstrap",
        hostCapabilities: ["session.new", "session.prompt", "session.cancel",
          "session.update", "session.close"], promptRequestTimeoutMs: 30_000 });
      let bootstrapJob;
      try {
        await bootstrap.initialize();
        bootstrapJob = await bootstrap.createSession({ cwd: "/workspace" });
        await bootstrap.release(bootstrapJob.jobId);
        bootstrapJob = null;
      } finally {
        if (bootstrapJob) try { await bootstrap.release(bootstrapJob.jobId); } catch {}
        try { bootstrap.shutdown(); } catch {}
      }
      transport.close();
      const bootstrapCleanup = await transport.reap();
      if (bootstrapCleanup.status !== "CONFIRMED_EMPTY" ||
          bootstrapCleanup.remainingMembers !== 0 || bootstrapCleanup.escalated) {
        throw new Error("OpenCode OAuth schema bootstrap process did not exit cleanly");
      }
      transport = null;
      spawnPossible = false;
      await withOpenCodeSessionDirectoryAsync(sessionHome ?? root, ['data', 'opencode'], async (directory, fd) => {
        const dbStatus = lstatSync(`${directory}/opencode.db`), dataStatus = fstatSync(fd);
        if (!dbStatus.isFile() || dbStatus.isSymbolicLink() ||
            dbStatus.uid !== process.getuid() || dbStatus.nlink !== 1 ||
            (dbStatus.mode & 0o077) !== 0 || !dataStatus.isDirectory() ||
            dataStatus.uid !== process.getuid() || (dataStatus.mode & 0o077) !== 0 ||
            (sessionHome === null && !exactRoot(rootIdentity))) {
          throw new Error("OpenCode OAuth isolated SQLite store identity is unproven");
        }
        oauthCredentialId = randomUUID();
        oauthDatabaseIdentity = { dev: dbStatus.dev, ino: dbStatus.ino };
        if (obligation !== null) await obligation.recordDatabase(oauthCredentialId, oauthDatabaseIdentity);
        if (providerId === 'openai') await writeIsolatedOpenAiCredential(fd, credential, oauthCredentialId);
        else await writeIsolatedOpenCodeCredential(fd, credential, oauthCredentialId);
      });
      spawnPossible = true;
      transport = await startTransport(!metadataOnly);
      await transport.ready();
    }
    return Object.freeze({ binary, binarySha256, version: cliVersion,
      providerId, modelId,
      get transport() { return transport; },
      ...(sessionHome ? { sessionHome } : {}),
      // The child's own isolated home on the host. For ephemeral launches the
      // run root holds the data directory and is removed at cleanup; for
      // durable launches the retained session home holds the artifact.
      get usageHome() { return sessionHome ?? root; },
      get isolatedStoreStatus() {
        return Object.freeze({ databaseCreated: existsSync(path.join(sessionHome ?? root,
          "data/opencode/opencode.db")),
          legacyAuthFileCreated: existsSync(path.join(sessionHome ?? root,
            "data/opencode/auth.json")) });
      },
      get providerEgress() { return proxy ? proxy.snapshot() : offlineEgress; },
      async attestContainment() {
        if (cleaned || readdirSync(path.join(root, "workspace")).length !== 0) {
          throw new Error("OpenCode OAuth empty workspace or runtime ownership changed");
        }
        const network = await attestNetwork(transport, binary, binarySha256);
        if (metadataOnly && (proxy !== null || readdirSync(path.join(root, 'bridge')).some(name => name !== 'runtime-identity-published')))
          throw Error('OPENCODE_METADATA_RELAY_PRESENT');
        const snapshot = proxy ? proxy.snapshot() : offlineEgress;
        if (snapshot.connectAuthority !== PROXY_AUTHORITIES[providerId]) {
          throw new Error("OpenCode OAuth CONNECT authority changed");
        }
        return Object.freeze({ workspace: options.projectRoot ? "project-readonly" : "empty-readonly", repositoryMounted: options.projectRoot != null,
          directNetwork: "unavailable", tools: options.projectRoot ? "project-read" : "denied", permissions: options.projectRoot ? "project-read" : "denied",
          bootstrapNetwork: "disabled", networkNamespace: network,
          providerEgress: { ...snapshot, connectAuthority: PROXY_AUTHORITIES[providerId],
            acceptedConnections: snapshot.acceptedConnections },
        });
      }, cleanup });
  } catch (error) {
    const outcome = await cleanup({ allowEscalated: true });
    error.startupCleanup = outcome;
    if (!outcome.runRootRemoved) {
      const failure = new Error("OpenCode OAuth startup failed with retained cleanup obligation");
      failure.startupCleanup = outcome;
      throw failure;
    }
    throw error;
  }
}

export async function drainFailedOpenCodeOauthStartups() {
  const outcomes = await Promise.all([...retainedStarts].map((cleanup) =>
    cleanup({ allowEscalated: true })));
  return { confirmedEmpty: retainedStarts.size === 0 &&
    outcomes.every((outcome) => outcome.runRootRemoved === true),
    pendingStartups: retainedStarts.size,
    outcomes: outcomes.map((outcome) => ({ status: outcome.status,
      remainingMembers: outcome.remainingMembers,
      escalated: outcome.escalated,
      runRootRemoved: outcome.runRootRemoved,
      providerEgress: outcome.providerEgress })) };
}
