"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { EventEmitter } = require("node:events");

const {
  buildReport,
  evaluateDevices,
  GIB,
  phaseHighWaterBytes,
  assertRunOwnedWritableRoles,
  PHASES,
} = require("../../.codex/skills/codex-desktop-custom-build/scripts/check-build-space.js");
const {
  COMMAND_IDENTITY_DOMAIN,
  COMMAND_IDENTITY_MAX_ELEMENTS,
  COMMAND_IDENTITY_MAX_ELEMENT_BYTES,
  COMMAND_IDENTITY_PHASE,
  commandIdentityReport,
  createStoragePostcheck,
  validateStorageProjection,
  validateStoragePostcheck,
  assertPrebuiltPackageCommand,
  RESIDUAL_EVIDENCE_LIMIT,
  residualEvidence,
  readBootId,
  launcherBindingReport,
  parseProcGroupStat,
  runGuardedCommand,
} = require("../../.codex/skills/codex-desktop-custom-build/scripts/run-guarded-command.js");

function guardFixture(prefix) {
  const cache = path.join(os.homedir(), '.cache/codex-desktop-dev');
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  return fs.mkdtempSync(path.join(cache, prefix));
}

test('Rust validation allows the observed combined workspace high-water mark', () => {
  const nested = [{ name: 'nested_target' }, { name: 'nested_target' }, { name: 'nested_target' }];
  assert.equal(phaseHighWaterBytes('rust-validation', nested), 34 * GIB);
  assert.equal(phaseHighWaterBytes('native-release-helpers', nested), 34 * GIB);
});

test('warm Cargo targets retain growth headroom without reducing byte or inode reserves', () => {
  const base = { device: 'fixture', availableBytes: 14 * GIB, totalBytes: 100 * GIB,
    availableInodes: 200000, totalInodes: 1000000, mountPath: '/', existingPath: '/owned' };
  const records = [
    { ...base, name: 'tmpdir', path: '/owned/tmp', allocatedBytes: 0 },
    { ...base, name: 'top_target', path: '/owned/target', allocatedBytes: 40 * GIB },
    { ...base, name: 'nested_target', path: '/owned/nested', allocatedBytes: GIB },
  ];
  for (const phase of ['rust-validation', 'native-release-helpers']) {
    const peak = phaseHighWaterBytes(phase, records);
    assert.equal(peak, 43 * GIB);
    const admitted = evaluateDevices(phase, records, peak)[0];
    assert.equal(admitted.additionalPeakBytes, 2 * GIB);
    assert.equal(admitted.reserveBytes, 12 * GIB);
    assert.equal(admitted.ok, true);
    assert.equal(evaluateDevices(phase, records.map(row => ({ ...row, availableBytes: 14 * GIB - 1 })), peak)[0].ok, false);
    assert.equal(evaluateDevices(phase, records.map(row => ({ ...row, availableInodes: 100000 })), peak)[0].ok, false);
  }
});

test('warm Cargo terminal checks admit budgeted growth and reject overruns', () => {
  const phase = 'native-release-helpers', repo = '/owned/repo';
  const base = { device: 'fixture', availableBytes: 14 * GIB, totalBytes: 100 * GIB,
    availableInodes: 200000, totalInodes: 1000000, mountPath: '/', existingPath: '/owned' };
  const rows = [
    { ...base, name: 'tmpdir', path: '/owned/tmp', allocatedBytes: 0 },
    { ...base, name: 'top_target', path: '/owned/target', allocatedBytes: 40 * GIB },
    { ...base, name: 'nested_target', path: '/owned/nested', allocatedBytes: GIB },
  ];
  const options = { phase, repo, roles: rows.map(({ name, path }) => ({ name, path })) };
  function report(records) {
    const high = phaseHighWaterBytes(phase, records);
    const devices = evaluateDevices(phase, records, high);
    const ok = devices.every(device => device.ok);
    return { schema_version: 1, phase, repository: repo, high_water_bytes: high, reserve_bytes: 12 * GIB,
      roles: records.map(row => ({ name: row.name, path: row.path, device: row.device,
        existing_path: row.existingPath, allocated_bytes: row.allocatedBytes })),
      filesystems: devices.map(device => ({ device: device.device, mount_path: device.mountPath,
        anchor_path: device.anchorPath, paths: device.paths, available_bytes: device.availableBytes,
        total_bytes: device.totalBytes, available_inodes: device.availableInodes, total_inodes: device.totalInodes,
        reserve_inodes: device.reserveInodes, existing_output_bytes: device.existingOutputBytes,
        high_water_bytes: device.highWaterBytes, additional_peak_bytes: device.additionalPeakBytes,
        reserve_bytes: device.reserveBytes, required_bytes: device.requiredBytes,
        estimated_post_phase_bytes: device.estimatedPostPhaseBytes, bytes_ok: device.bytesOk,
        inodes_ok: device.inodesOk, ok: device.ok })),
      ok, attention_required: !ok, message: ok ? 'passed' : 'blocked' };
  }
  const before = report(rows);
  function completion(growth, availableBytes, availableInodes = 200000) {
    const after = report(rows.map(row => ({ ...row, availableBytes, availableInodes,
      allocatedBytes: row.allocatedBytes + (row.name === 'top_target' ? growth : 0) })));
    const result = createStoragePostcheck(after, before, options);
    assert.equal(validateStoragePostcheck(result, before, options), null);
    return result;
  }
  const within = completion(GIB, 13 * GIB);
  assert.equal(within.ok, true, 'terminal completion does not require another build allowance');
  const excess = completion(3 * GIB, 13 * GIB);
  assert.equal(excess.filesystems[0].reserve_bytes_ok, true);
  assert.equal(excess.filesystems[0].envelope_bytes_ok, false);
  assert.equal(excess.ok, false);
  const lowDisk = completion(GIB, 12 * GIB - 1);
  assert.equal(lowDisk.filesystems[0].reserve_bytes_ok, false);
  assert.equal(lowDisk.ok, false);
  const lowInodes = completion(GIB, 13 * GIB, 100000);
  assert.equal(lowInodes.filesystems[0].inodes_ok, false);
  assert.equal(lowInodes.ok, false);
});

test('writable roles reject shared temporary descendants before creation', () => {
  for (const root of ['/tmp', '/var/tmp', '/dev/shm']) {
    for (const target of [root, path.join(root, 'not-created', 'output')]) {
      assert.throws(() => assertRunOwnedWritableRoles('js-skill-validation', [{ name: 'tmpdir', path: target }]),
        /outside shared temporary trees/);
    }
  }
  assert.doesNotThrow(() => assertRunOwnedWritableRoles('package-verification',
    [{ name: 'final_deb', path: '/tmp/read-only-input.deb' }]));
});

test('writable roles reject RAM-backed filesystems outside named temporary trees', t => {
  t.mock.method(fs, 'statfsSync', () => ({ type: 0x01021994 }));
  assert.throws(() => assertRunOwnedWritableRoles('js-skill-validation',
    [{ name: 'tmpdir', path: '/codex-guard-virtual-only/output' }]), /tmpfs or ramfs/);
});

test('streamed package recovery keeps the reserve and refuses other commands', () => {
  const peak=phaseHighWaterBytes('package-recovery-verification',[]);
  assert.equal(peak,GIB/2);
  const record={name:'eval_workspace',path:'/owned/evidence',device:'fixture',availableBytes:12.5*GIB,
    totalBytes:100*GIB,availableInodes:200000,totalInodes:1000000,mountPath:'/',existingPath:'/owned',allocatedBytes:0};
  assert.equal(evaluateDevices('package-recovery-verification',[record],peak)[0].ok,true);
  assert.equal(evaluateDevices('package-recovery-verification',[{...record,availableBytes:12.5*GIB-1}],peak)[0].ok,false);
  const options={phase:'package-recovery-verification',repo:'/owned/repo',command:process.execPath,
    commandArguments:['/owned/repo/scripts/build-package-recovery.mjs','/owned/config.json']};
  assertPrebuiltPackageCommand(options);
  for(const change of [{command:'npm'},{commandArguments:['-e','anything']},{commandArguments:[options.commandArguments[0],'relative.json']}])
    assert.throws(()=>assertPrebuiltPackageCommand({...options,...change}),/Package recovery phase/);
});

test('installed admission acceptance keeps reserves and admits only the saved controller', () => {
  const peak = phaseHighWaterBytes('installed-admission-acceptance', []);
  assert.equal(peak, 3*GIB/2);
  assert(peak > 1085444096, 'Cover the observed installed audit while retaining the reserve');
  const record = {name:'eval_workspace', path:'/owned/evidence', device:'fixture', availableBytes:12*GIB+peak,
    totalBytes:100*GIB, availableInodes:200000, totalInodes:1000000, mountPath:'/', existingPath:'/owned', allocatedBytes:0};
  const assess = change => evaluateDevices('installed-admission-acceptance', [{...record,...change}], peak)[0];
  assert.equal(assess({}).ok, true);
  assert.equal(assess({}).reserveBytes, 12*GIB);
  assert.equal(assess({availableBytes:12*GIB+peak-1}).ok, false);
  assert.equal(assess({availableInodes:100000}).ok, false);
  const options = {phase:'installed-admission-acceptance', repo:'/owned/repo', command:process.execPath,
    commandArguments:['/owned/repo/scripts/build-admissions.mjs', '--spec', '/owned/spec.json', '--owner-approved']};
  assertPrebuiltPackageCommand(options);
  const publication = [...options.commandArguments, '--check-staged-reads', '/owned/proposal.json'];
  assertPrebuiltPackageCommand({...options, commandArguments:publication});
  for (const change of [{command:'npm'}, {commandArguments:['-e','anything']},
    {commandArguments:[...options.commandArguments,'--extra']},
    {commandArguments:[...publication.slice(0,-1),'relative.json']},
    {commandArguments:[options.commandArguments[0],'--spec','relative.json','--owner-approved']},
    {commandArguments:[...options.commandArguments.slice(0,-1),'--not-approved']}]) {
    assert.throws(() => assertPrebuiltPackageCommand({...options,...change}), /Installed admission phase/);
  }
});

test('prebuilt packaging guard rejects compilation commands or an unbound updater environment', () => {
  const options = { phase: 'final-package-prebuilt', repo: '/owned/repo', command: 'bash',
    commandArguments: ['scripts/build-deb.sh'], roles: [{ name: 'prebuilt_updater', path: '/owned/updater' }] };
  const environment = { PACKAGE_PREBUILT_ONLY: '1', UPDATER_BINARY_SOURCE: '/owned/updater' };
  assertPrebuiltPackageCommand(options, environment);
  for (const change of [{ command: 'cargo' }, { commandArguments: ['-c', 'cargo build'] },
    { commandArguments: ['other.sh'] }, { roles: [] }]) {
    assert.throws(() => assertPrebuiltPackageCommand({ ...options, ...change }, environment), /Prebuilt package phase/);
  }
  for (const change of [{ PACKAGE_PREBUILT_ONLY: '0' }, { UPDATER_BINARY_SOURCE: '/other' }]) {
    assert.throws(() => assertPrebuiltPackageCommand(options, { ...environment, ...change }), /Prebuilt package phase/);
  }
});

test("JavaScript closure allowance keeps the reserve at its exact capacity boundary", () => {
  const peak = phaseHighWaterBytes("js-skill-validation", []);
  assert.equal(peak, 2 * GIB);
  const record = { name: "eval_workspace", path: "/owned/eval", device: "fixture",
    availableBytes: 14 * GIB, totalBytes: 100 * GIB,
    availableInodes: 200_000, totalInodes: 1_000_000,
    mountPath: "/", existingPath: "/owned", allocatedBytes: 0 };
  const assess = changes => evaluateDevices("js-skill-validation", [{ ...record, ...changes }], peak)[0];
  assert.equal(assess({}).ok, true);
  assert.equal(assess({}).reserveBytes, 12 * GIB);
  assert.equal(assess({ availableBytes: 14 * GIB - 1 }).ok, false);
  assert.equal(assess({ availableInodes: 100_000 }).ok, false);
});

test("prebuilt packaging excludes Cargo growth while preserving byte and inode reserves", t => {
  const root = guardFixture('prebuilt-package-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const updater = path.join(root, 'updater'); fs.writeFileSync(updater, 'binary', { mode: 0o755 });
  const app = path.join(root, 'app'); fs.mkdirSync(app);
  const upstream = path.join(root, 'upstream.deb'); fs.writeFileSync(upstream, 'signed input');
  const roles = [
    ['tmpdir', path.join(root, 'tmp')], ['package_root', path.join(root, 'pkg')],
    ['output_dir', path.join(root, 'dist')], ['upstream_package', upstream],
    ['clean_app', app], ['prebuilt_updater', updater],
  ].map(([name, path]) => ({ name, path }));
  const report = buildReport({ phase: 'final-package-prebuilt', repo: root, roles });
  assert.equal(report.high_water_bytes, 5 * GIB);
  assert.equal(report.reserve_bytes, 12 * GIB);
  const normal = phaseHighWaterBytes('final-package', [...roles.filter(r => r.name !== 'prebuilt_updater'),
    { name: 'top_target', path: path.join(root, 'target') },
    { name: 'nested_target', path: path.join(root, 'nested-target') }]);
  assert(normal >= 13 * GIB);
  const record = { name: 'package_root', path: path.join(root, 'pkg'), device: 'fixture',
    availableBytes: 17 * GIB, totalBytes: 100 * GIB, availableInodes: 200_000,
    totalInodes: 1_000_000, mountPath: '/', existingPath: root, allocatedBytes: 0 };
  const assess = change => evaluateDevices('final-package-prebuilt', [{ ...record, ...change }], report.high_water_bytes)[0];
  assert(assess({}).ok);
  assert.equal(assess({ availableBytes: 17 * GIB - 1 }).ok, false);
  assert.equal(assess({ availableInodes: 100_000 }).ok, false);
  fs.chmodSync(updater, 0o644);
  assert.throws(() => buildReport({ phase: 'final-package-prebuilt', repo: root, roles }), /executable updater/);
  fs.unlinkSync(updater);
  assert.throws(() => buildReport({ phase: 'final-package-prebuilt', repo: root, roles }), /executable updater/);
});

test("postcheck admits a recomputed envelope after declared output materializes", (t) => {
  const workspace = guardFixture("custom-build-guard-");
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const repository = path.join(workspace, "repository");
  const tmpdir = path.join(workspace, "tmp");
  const packageRoot = path.join(repository, "package-root");
  const outputDir = path.join(repository, "dist");
  const cleanApp = path.join(workspace, "clean-app");
  const topTarget = path.join(repository, "target");
  const nestedTarget = path.join(repository, "nested-target");
  const updaterSource = path.join(workspace, "updater-source");
  for (const directory of [
    repository,
    tmpdir,
    packageRoot,
    outputDir,
    cleanApp,
    topTarget,
    nestedTarget,
    updaterSource,
  ]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  const upstreamPackage = path.join(workspace, "upstream.deb");
  fs.writeFileSync(upstreamPackage, "upstream");
  const roles = [
    { name: "tmpdir", path: tmpdir },
    { name: "package_root", path: packageRoot },
    { name: "output_dir", path: outputDir },
    { name: "upstream_package", path: upstreamPackage },
    { name: "clean_app", path: cleanApp },
    { name: "top_target", path: topTarget },
    { name: "nested_target", path: nestedTarget },
    { name: "updater_source", path: updaterSource },
  ];
  const before = buildReport({ phase: "package-preparation", repo: repository, roles });
  fs.writeFileSync(path.join(topTarget, "materialized-output"), Buffer.alloc(4096));
  const projection = buildReport({ phase: "package-preparation", repo: repository, roles });
  const options = {
    phase: "package-preparation",
    repo: repository,
    roles,
  };
  const after = createStoragePostcheck(projection, before, options);

  assert.notEqual(projection.high_water_bytes, before.high_water_bytes);
  assert.equal(
    validateStorageProjection(projection, before, options),
    null,
  );
  assert.equal(
    validateStoragePostcheck(after, before, options),
    null,
  );
  const reserveDrift = structuredClone(projection);
  reserveDrift.reserve_bytes += 1;
  assert.equal(
    validateStorageProjection(reserveDrift, before, options),
    "invalid-postcheck-storage-reserve_bytes",
  );
});

test("a writable role that names a shared temporary directory is refused before sizing", (t) => {
  const shared = "/tmp";
  const workspace = guardFixture("custom-build-guard-");
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const repository = path.join(workspace, "repository");
  const reportDir = path.join(workspace, "reports");
  const cleanApp = path.join(workspace, "clean-app");
  for (const directory of [repository, reportDir, cleanApp]) fs.mkdirSync(directory, { recursive: true });
  const finalDeb = path.join(workspace, "final.deb");
  fs.writeFileSync(finalDeb, "deb");
  const roles = (verificationWorkspace) => [
    { name: "tmpdir", path: path.join(workspace, "tmp") },
    { name: "verification_workspace", path: verificationWorkspace },
    { name: "final_deb", path: finalDeb },
    { name: "clean_app", path: cleanApp },
    { name: "report_dir", path: reportDir },
  ];
  // Shared roots and their descendants are refused before any sizing.
  assert.throws(
    () => buildReport({ phase: "package-verification", repo: repository, roles: roles(shared) }),
    /Role verification_workspace must be a run-owned disk-backed directory outside shared temporary trees/,
  );
  assert.throws(
    () => buildReport({ phase: "package-verification", repo: repository, roles: [
      ...roles(path.join(workspace, "verify")).filter(({ name }) => name !== "tmpdir"),
      { name: "tmpdir", path: shared },
    ] }),
    /Role tmpdir must be a run-owned disk-backed directory outside shared temporary trees/,
  );
  // A run-owned disk-backed directory, existing or not yet created, is fine.
  const owned = buildReport({ phase: "package-verification", repo: repository,
    roles: roles(path.join(workspace, "verify")) });
  assert.equal(owned.phase, "package-verification");
  // An input role may live anywhere readable; only writable roles are held to this.
  const sharedInput = buildReport({ phase: "package-verification", repo: repository,
    roles: roles(path.join(workspace, "verify")).map((role) =>
      role.name === "final_deb" ? { ...role, path: finalDeb } : role) });
  assert.equal(sharedInput.phase, "package-verification");
});

test('a residual group retains what its members were, not only how many', () => {
  // A count alone left the historical 120 residuals unattributable; the rows
  // record the state that separates an unreaped zombie from a live descendant.
  const members = [
    { pid: 11, state: 'Z', parentPid: 10, processGroupId: 10, sessionId: 10, startTicks: 100 },
    { pid: 12, state: 'S', parentPid: 10, processGroupId: 10, sessionId: 10, startTicks: 101 },
  ];
  assert.deepEqual(residualEvidence(members), [
    { pid: 11, state: 'Z', parentPid: 10, processGroupId: 10, sessionId: 10, startTicks: 100, zombie: true },
    { pid: 12, state: 'S', parentPid: 10, processGroupId: 10, sessionId: 10, startTicks: 101, zombie: false },
  ]);
  assert.deepEqual(residualEvidence([]), []);
});

test('a retained residual row names the group and session it was seen in', () => {
  // Without the group and session a row cannot say which owned group it
  // belonged to, and a later scan cannot be bound to it.
  const members = [
    { pid: 11, state: 'Z', parentPid: 10, processGroupId: 4242, sessionId: 4242, startTicks: 100 },
  ];
  assert.deepEqual(residualEvidence(members), [
    { pid: 11, state: 'Z', parentPid: 10, processGroupId: 4242, sessionId: 4242, startTicks: 100, zombie: true },
  ]);
});

test('the guard retains the guarded launcher binding it observed itself', () => {
  const binding = { pid: 4242, startTicks: 100, processGroupId: 4242, sessionId: 4242 };
  assert.deepEqual(launcherBindingReport(binding, { bootId: 'boot-1', source: 'handshake' }), {
    pid: 4242,
    process_group_id: 4242,
    session_id: 4242,
    start_ticks: 100,
    boot_id: 'boot-1',
    source: 'handshake',
  });
  // A run whose launcher was never observed has no binding to report.
  assert.equal(launcherBindingReport(null, { bootId: 'boot-1' }), null);
  assert.equal(launcherBindingReport(binding, { bootId: 'boot-1' }), null);
});

test('a rejected launcher handshake is not reported as an observed launcher binding', async t => {
  const root = guardFixture('guard-unverified-launcher-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fakeLauncher = new EventEmitter();
  // These PIDs exceed Linux's PID limit; the fixture has no process to signal.
  fakeLauncher.pid = 2147483647;
  const preflight = () => ({ ok: true, storage: { ok: true, filesystems: [] }, runtime: null });
  const sampler = { ready: Promise.resolve({ ok: true }), fault: new Promise(() => {}),
    stop: async () => ({ ok: true }), snapshot: () => ({ failure: null }) };
  const result = await runGuardedCommand({ phase: 'js-skill-validation', repo: process.cwd(),
    roles: [], logFile: path.join(root, 'guard.log'), appRoot: null, requireRunning: false,
    command: process.execPath, commandArguments: ['-e', ''] }, {
    preflight, startSampler: () => sampler, spawnLauncher: () => {
      setImmediate(() => {
        fakeLauncher.emit('message', { type: 'ready', binding: { pid: 2147483646,
          processGroupId: 2147483646, sessionId: 2147483646, startTicks: 1 } });
        setImmediate(() => fakeLauncher.emit('exit', 1, null));
      });
      return fakeLauncher;
    },
  });
  assert.equal(result.report.ok, false);
  assert.ok(result.report.launcher_binding === null, 'rejected handshake must not be recorded as a binding');
});

test('the boot identity is read from the kernel and is never invented', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-boot-id-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'sys', 'kernel', 'random');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'boot_id'), '1e3f0000-0000-4000-8000-00000000abcd\n');
  assert.equal(readBootId(root), '1e3f0000-0000-4000-8000-00000000abcd');
  // An unreadable boot identity stays unknown instead of becoming a default.
  assert.equal(readBootId(path.join(root, 'missing')), null);
});

test('retained residual identity is bounded while the count stays exact', () => {
  const members = Array.from({ length: RESIDUAL_EVIDENCE_LIMIT + 37 }, (_, index) => ({
    pid: index + 1, state: 'Z', parentPid: 0, processGroupId: 1, sessionId: 1, startTicks: index + 1,
  }));
  const rows = residualEvidence(members);
  assert.equal(rows.length, RESIDUAL_EVIDENCE_LIMIT);
  assert.equal(rows[0].pid, 1);
  assert.equal(rows.at(-1).pid, RESIDUAL_EVIDENCE_LIMIT);
  assert.ok(rows.every((row) => row.zombie === true));
});

const IDENTITY_SPEC_TOKEN = "SYNTHETIC-SPEC-TOKEN-7f3a9c";
const IDENTITY_ARG_TOKEN = "SYNTHETIC-ARG-TOKEN-51be04";
const IDENTITY_BASE_ARGS = [
  "/repo/scripts/build-admissions.mjs",
  "--spec",
  "/run/spec.json",
  "--owner-approved",
];

const commandDigest = (command, commandArguments) => commandIdentityReport({
  phase: COMMAND_IDENTITY_PHASE,
  command,
  commandArguments,
}).digest;

function admissionOptions(repo, logFile) {
  return {
    phase: COMMAND_IDENTITY_PHASE,
    repo,
    roles: [],
    logFile,
    appRoot: null,
    requireRunning: false,
    command: process.execPath,
    commandArguments: [
      path.join(repo, "scripts/build-admissions.mjs"),
      "--spec",
      path.join(repo, `${IDENTITY_SPEC_TOKEN}.json`),
      "--owner-approved",
    ],
  };
}

const blockedPreflight = () => ({
  ok: false,
  storage: { ok: false, filesystems: [] },
  runtime: null,
});

test("command identity is stable, domain-separated, length-framed, and non-authenticating", () => {
  const vector = {
    phase: COMMAND_IDENTITY_PHASE,
    command: "/synthetic/launch/executable",
    commandArguments: [
      "/synthetic/repo/scripts/build-admissions.mjs",
      "--spec",
      `/run/${IDENTITY_SPEC_TOKEN}.json`,
      "--owner-approved",
      IDENTITY_ARG_TOKEN,
    ],
  };
  const first = commandIdentityReport(vector);
  const second = commandIdentityReport(vector);
  assert.deepEqual(first, second);
  assert.equal(first.available, true);
  assert.equal(first.algorithm, "sha256");
  assert.equal(first.domain, COMMAND_IDENTITY_DOMAIN);
  assert.equal(first.authenticating, false);
  assert.equal(first.scope, "exact-argv-observation-only");
  assert.match(first.digest, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(first.argv_elements, 6);
  assert.equal(first.argv_bytes, Buffer.byteLength(vector.command) +
    vector.commandArguments.reduce((total, argument) => total + Buffer.byteLength(argument), 0));
  // Length framing keeps element boundaries unambiguous.
  assert.notEqual(commandDigest("/bin/node", ["ab", "c"]), commandDigest("/bin/node", ["a", "bc"]));
  assert.notEqual(commandDigest("/bin/node", ["ab", "c"]), commandDigest("/bin/node", ["abc"]));
  const serialized = JSON.stringify(first);
  for (const raw of [vector.command, ...vector.commandArguments]) {
    assert.equal(serialized.includes(raw), false, raw);
  }
  assert.equal(serialized.includes(IDENTITY_SPEC_TOKEN), false);
  assert.equal(serialized.includes(IDENTITY_ARG_TOKEN), false);
});

test("command identity changes with executable, ordering, flags, and one argv element", () => {
  const base = commandDigest("/bin/node", IDENTITY_BASE_ARGS);
  assert.equal(base, commandDigest("/bin/node", [...IDENTITY_BASE_ARGS]));
  assert.notEqual(base, commandDigest("/bin/other", IDENTITY_BASE_ARGS));
  assert.notEqual(base, commandDigest("/bin/node", [...IDENTITY_BASE_ARGS].reverse()));
  assert.notEqual(base, commandDigest("/bin/node", IDENTITY_BASE_ARGS.slice(0, -1)));
  assert.notEqual(base, commandDigest("/bin/node", [...IDENTITY_BASE_ARGS, "--extra-flag"]));
  const changedElement = IDENTITY_BASE_ARGS.map((argument, index) =>
    index === 2 ? "/run/changed-spec.json" : argument);
  assert.notEqual(base, commandDigest("/bin/node", changedElement));
});

test("command identity is omitted outside installed-admission-acceptance and fails closed for invalid vectors", () => {
  assert.ok(PHASES.has(COMMAND_IDENTITY_PHASE));
  for (const phase of PHASES.keys()) {
    if (phase === COMMAND_IDENTITY_PHASE) continue;
    assert.equal(commandIdentityReport({
      phase,
      command: "/bin/node",
      commandArguments: IDENTITY_BASE_ARGS,
    }), null, `phase ${phase} must not expose a command identity`);
  }
  const sparseArguments = ["/a"];
  sparseArguments[2] = "/b";
  const invalidVectors = [
    { phase: COMMAND_IDENTITY_PHASE, command: "", commandArguments: [] },
    { phase: COMMAND_IDENTITY_PHASE, command: null, commandArguments: [] },
    { phase: COMMAND_IDENTITY_PHASE, command: "/bin/node", commandArguments: null },
    { phase: COMMAND_IDENTITY_PHASE, command: "/bin/node", commandArguments: "not-an-array" },
    { phase: COMMAND_IDENTITY_PHASE, command: "/bin/node", commandArguments: ["/a", 42] },
    { phase: COMMAND_IDENTITY_PHASE, command: "/bin/node", commandArguments: sparseArguments },
    { phase: COMMAND_IDENTITY_PHASE },
  ];
  for (const vector of invalidVectors) {
    const identity = commandIdentityReport(vector);
    assert.notEqual(identity, null);
    assert.equal(identity.available, false, JSON.stringify(vector));
    assert.equal(identity.authenticating, false);
    assert.equal("digest" in identity, false, JSON.stringify(vector));
  }
  const tooMany = commandIdentityReport({
    phase: COMMAND_IDENTITY_PHASE,
    command: "/bin/node",
    commandArguments: Array.from({ length: COMMAND_IDENTITY_MAX_ELEMENTS }, () => "x"),
  });
  assert.equal(tooMany.available, false);
  assert.equal(tooMany.reason, "invalid-command-vector");
  const tooLarge = commandIdentityReport({
    phase: COMMAND_IDENTITY_PHASE,
    command: "/bin/node",
    commandArguments: [`/${"a".repeat(COMMAND_IDENTITY_MAX_ELEMENT_BYTES)}`],
  });
  assert.equal(tooLarge.available, false);
  assert.equal(tooLarge.reason, "command-vector-too-large");
});

test("command identity appears in admission reports without raw argv", async (t) => {
  const root = guardFixture("guard-command-identity-report-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true, mode: 0o700 });
  const options = admissionOptions(repo, path.join(root, "guard.log"));
  const result = await runGuardedCommand(options, { preflight: blockedPreflight });
  assert.equal(result.report.state, "preflight-blocked");
  assert.deepEqual(result.report.command_identity, commandIdentityReport({
    phase: COMMAND_IDENTITY_PHASE,
    command: options.command,
    commandArguments: options.commandArguments,
  }));
  assert.equal(result.report.command_identity.authenticating, false);
  const serialized = JSON.stringify(result.report);
  for (const raw of [options.command, ...options.commandArguments]) {
    assert.equal(serialized.includes(raw), false, raw);
  }
  assert.equal(serialized.includes(IDENTITY_SPEC_TOKEN), false);

  const otherRoot = guardFixture("guard-command-identity-other-");
  t.after(() => fs.rmSync(otherRoot, { recursive: true, force: true }));
  const otherRepo = path.join(otherRoot, "repo");
  fs.mkdirSync(otherRepo, { recursive: true, mode: 0o700 });
  const otherResult = await runGuardedCommand({
    ...admissionOptions(otherRepo, path.join(otherRoot, "guard.log")),
    phase: "js-skill-validation",
  }, { preflight: blockedPreflight });
  assert.equal(otherResult.report.state, "preflight-blocked");
  assert.equal(Object.hasOwn(otherResult.report, "command_identity"), false);
});

test("command identity records frozen argv sent to the launcher and distinguishes another vector", async (t) => {
  const root = guardFixture("guard-command-identity-launch-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true, mode: 0o700 });
  const options = admissionOptions(repo, path.join(root, "guard.log"));
  const originalArguments = [...options.commandArguments];
  const child = childProcess.spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore" },
  );
  t.after(async () => {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    if (child.exitCode == null && child.signalCode == null) {
      await new Promise((resolve) => child.once("exit", resolve));
    }
  });
  let capturedStart = null;
  let releaseSamplerReady;
  const samplerReady = new Promise((resolve) => { releaseSamplerReady = resolve; });
  const fakeLauncher = new EventEmitter();
  fakeLauncher.pid = child.pid;
  fakeLauncher.send = (message) => {
    if (message?.type !== "start") return;
    capturedStart = message;
    setImmediate(() => fakeLauncher.emit("message", { type: "command_exit", code: 0, signal: null }));
    setImmediate(() => fakeLauncher.emit("exit", 0, null));
  };
  const sampler = {
    ready: samplerReady,
    fault: new Promise(() => {}),
    request: () => ({
      promise: Promise.resolve({
        ok: true,
        kind: "healthy",
        request_id: 1,
        report: { schema_version: 1, filesystems: [], runtime: null, ok: true, attention_required: false },
      }),
      cancel() {},
    }),
    async stop() {
      return { ok: true, reaped: true, timed_out: false, worker_exit_code: 0, worker_signal: null, error: null };
    },
    snapshot() { return { failure: null }; },
  };
  const pending = runGuardedCommand(options, {
    preflight: () => ({ ok: true, storage: { ok: true, filesystems: [] }, runtime: null }),
    startSampler: () => sampler,
    spawnLauncher: () => {
      setImmediate(() => {
        const identity = parseProcGroupStat(
          fs.readFileSync(path.join("/proc", String(child.pid), "stat"), "utf8"),
        );
        fakeLauncher.emit("message", {
          type: "ready",
          binding: {
            pid: child.pid,
            startTicks: identity.startTicks,
            processGroupId: child.pid,
            sessionId: child.pid,
          },
        });
      });
      return fakeLauncher;
    },
    sampleIntervalMs: 50,
  });
  // The caller's array changes after the guard has frozen its launch vector.
  options.commandArguments[2] = "/mutated/spec.json";
  releaseSamplerReady({ ok: true });
  const result = await pending;
  assert.ok(capturedStart, "launcher must have received the start message");
  assert.equal(capturedStart.command, options.command);
  assert.deepEqual([...capturedStart.arguments], originalArguments);
  assert.equal(Object.isFrozen(capturedStart.arguments), true);
  const observedLauncherIdentity = commandIdentityReport({
    phase: COMMAND_IDENTITY_PHASE,
    command: capturedStart.command,
    commandArguments: [...capturedStart.arguments],
  });
  assert.deepEqual(result.report.command_identity, observedLauncherIdentity);
  const changedLauncherIdentity = commandIdentityReport({
    phase: COMMAND_IDENTITY_PHASE,
    command: capturedStart.command,
    commandArguments: [
      ...capturedStart.arguments.slice(0, 2),
      "/mutated/spec.json",
      ...capturedStart.arguments.slice(3),
    ],
  });
  assert.notEqual(result.report.command_identity.digest, changedLauncherIdentity.digest);
  const serialized = JSON.stringify(result.report);
  for (const raw of [options.command, ...originalArguments]) {
    assert.equal(serialized.includes(raw), false, raw);
  }
  assert.equal(serialized.includes(IDENTITY_SPEC_TOKEN), false);
});

test("command identity refuses an oversized installed-admission vector before preflight", async (t) => {
  const root = guardFixture("guard-command-identity-invalid-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true, mode: 0o700 });
  const options = admissionOptions(repo, path.join(root, "guard.log"));
  options.commandArguments[2] = `/${"a".repeat(COMMAND_IDENTITY_MAX_ELEMENT_BYTES)}`;
  let preflightCalled = false;
  await assert.rejects(runGuardedCommand(options, {
    preflight: () => {
      preflightCalled = true;
      return blockedPreflight();
    },
  }), /Installed admission command identity is unavailable/u);
  assert.equal(preflightCalled, false);
});
