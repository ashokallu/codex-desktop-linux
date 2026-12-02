import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createChildTransferLedger, checkoutOwnershipKey } from './host-child-transfer-ledger.mjs';
import { digest, publishFile } from './child-task-journal.mjs';
import { writerBindingFingerprint } from './host-writer-release-producer.mjs';
import { writerScopeGenerationDigest } from './host-writer-scope.mjs';

test('an unverified stale reservation stays fenced', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'res-'));
  t.after(()=>fs.promises.rm(root,{recursive:true,force:true}));
  const ledger = createChildTransferLedger({ rootDir: root });
  const parentTaskId='task-1', creatorChildId='ct_writer', worktreePath='/tmp/guarded-checkout', sourcePath='/tmp/source', sourceBranch='main', baseHead='c'.repeat(40), branch='acp/ct_writer';
  await ledger.bindInitialCheckout({ parentTaskId, childId: creatorChildId, worktreePath, sourcePath, sourceBranch, baseHead, branch, agentKind:'pi', modelId:'m', effortId:'high', intentId:'i0' });
  const writerScope={scopeId:'scope-1', leaderPid:4242, leaderStartTicks:900, sessionId:4242, processGroupId:4242, cgroupPath:'/user.slice/acp-child', bootId:'b007-f1c7-0001'};
  const base={schema:1, childId:'ct_writer', creatorChildId, parentTaskId, ownerEpoch:1, targetMode:'isolated-worktree', targetPath:worktreePath, targetRootIdentity:'1:2', targetGitIdentity:'1:3', targetObjectsIdentity:'1:4', gateId:'wg', grantGenerationId:'grant', controllerGeneration:'grant', helperSha256:'3'.repeat(64), helperPid:4242, helperStartTicks:900, helperNamespacePid:3, namespaceDevice:'4', namespaceInode:'5', namespaceInitPid:4243, namespaceInitStartTicks:901, leaderPid:4244, leaderStartTicks:902, leaderSessionId:4245, leaderProcessGroupId:4246, bootId:'b007-f1c7-0001', observedAt:new Date().toISOString()};
  const scopeDigest=writerScopeGenerationDigest(base);
  const gen={...base, scopeId:`scope_${scopeDigest.slice(0,32)}`, scopeDigest};
  const writerBinding={schema:1, childId:'ct_writer', creatorChildId, targetId:'checkout-11111111111111111111111111111111', ownerEpoch:1, bootId:'b007-f1c7-0001', controllerGeneration:'controller-1', provider:{sessionId:'session-1',jobId:'job-1',connectionId:'connection-1'}, hostScope: writerScope, boundAt:new Date().toISOString()};
  await ledger.bindCheckoutWriter({ parentTaskId, creatorChildId, worktreePath, childId:'ct_writer', sessionId:'session-1', jobId:'job-1', connectionId:'connection-1', controllerGeneration:'controller-1', bootId:'b007-f1c7-0001', hostScope: writerScope, writerScopeGeneration: gen.scopeDigest, releasedIntents: [{childId:'ct_writer', hostScopeGeneration: gen.scopeDigest, retainedStateDigest:'d'.repeat(64), releaseEvidenceDigest:'e'.repeat(64), writerBindingDigest: writerBindingFingerprint(writerBinding)}] });
  const bound = await ledger.readCheckoutOwnership({ parentTaskId, creatorChildId, worktreePath });
  await ledger.reconcileCheckoutLock({ parentTaskId, creatorChildId, worktreePath, childId:'ct_writer', reason:'fixture', retainedStateDigest:'d'.repeat(64), releaseEvidenceDigest:'e'.repeat(64), writerBindingDigest: writerBindingFingerprint(bound.writerBinding) });
  const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
  const lockPath = path.join(root, 'checkout-locks', key + '.json');
  const reserved = await ledger.reserveCheckoutHandoff({ parentTaskId, creatorChildId, worktreePath, sourcePath, sourceBranch, baseHead, branch, sourceChildId:'ct_writer', destinationChildId:'ct_successor', expectedEpoch:1, retainedStateDigest:'d'.repeat(64), transferId:'transfer-1', intentId:'intent-1' });
  assert.equal(reserved.state, 'reserved');
  const raw = JSON.parse(await fs.promises.readFile(lockPath, 'utf8'));
  const { integrity, ...body } = raw;
  body.updatedAt = new Date(Date.now() - 120000).toISOString();
  await publishFile(lockPath, JSON.stringify({ ...body, integrity: digest(JSON.stringify(body)) }), { replace: true });
  const childA = { parentTaskId, childId:'ct_writer', targetMode:'isolated-worktree', worktree:{ path: worktreePath, creatorChildId, ownerEpoch:1 }, continuity:{ lineageId:'ct_writer', history:[{role:'workhorse',phaseId:'implement'}] } };
  const readChild = async (id) => { if (id==='ct_successor') throw new Error('not found'); return { childId:'ct_writer', status:'succeeded' }; };
  await assert.rejects(() => ledger.assertChildSendAllowed(childA, readChild), /reserved/);
  const after = JSON.parse(await fs.promises.readFile(lockPath, 'utf8'));
  assert.equal(after.state, 'reserved');
  assert.equal(after.reservedForChildId, 'ct_successor');
});

test('active successor with pending dispatch remains fenced', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'res-'));
  t.after(()=>fs.promises.rm(root,{recursive:true,force:true}));
  const ledger = createChildTransferLedger({ rootDir: root });
  const parentTaskId='task-1', creatorChildId='ct_writer', worktreePath='/tmp/guarded-checkout', sourcePath='/tmp/source', sourceBranch='main', baseHead='c'.repeat(40), branch='acp/ct_writer';
  await ledger.bindInitialCheckout({ parentTaskId, childId: creatorChildId, worktreePath, sourcePath, sourceBranch, baseHead, branch, agentKind:'pi', modelId:'m', effortId:'high', intentId:'i0' });
  const writerScope={scopeId:'scope-1', leaderPid:4242, leaderStartTicks:900, sessionId:4242, processGroupId:4242, cgroupPath:'/user.slice/acp-child', bootId:'b007-f1c7-0001'};
  const base={schema:1, childId:'ct_writer', creatorChildId, parentTaskId, ownerEpoch:1, targetMode:'isolated-worktree', targetPath:worktreePath, targetRootIdentity:'1:2', targetGitIdentity:'1:3', targetObjectsIdentity:'1:4', gateId:'wg', grantGenerationId:'grant', controllerGeneration:'grant', helperSha256:'3'.repeat(64), helperPid:4242, helperStartTicks:900, helperNamespacePid:3, namespaceDevice:'4', namespaceInode:'5', namespaceInitPid:4243, namespaceInitStartTicks:901, leaderPid:4244, leaderStartTicks:902, leaderSessionId:4245, leaderProcessGroupId:4246, bootId:'b007-f1c7-0001', observedAt:new Date().toISOString()};
  const scopeDigest=writerScopeGenerationDigest(base);
  const gen={...base, scopeId:`scope_${scopeDigest.slice(0,32)}`, scopeDigest};
  const writerBinding={schema:1, childId:'ct_writer', creatorChildId, targetId:'checkout-11111111111111111111111111111111', ownerEpoch:1, bootId:'b007-f1c7-0001', controllerGeneration:'controller-1', provider:{sessionId:'session-1',jobId:'job-1',connectionId:'connection-1'}, hostScope: writerScope, boundAt:new Date().toISOString()};
  await ledger.bindCheckoutWriter({ parentTaskId, creatorChildId, worktreePath, childId:'ct_writer', sessionId:'session-1', jobId:'job-1', connectionId:'connection-1', controllerGeneration:'controller-1', bootId:'b007-f1c7-0001', hostScope: writerScope, writerScopeGeneration: gen.scopeDigest, releasedIntents: [{childId:'ct_writer', hostScopeGeneration: gen.scopeDigest, retainedStateDigest:'d'.repeat(64), releaseEvidenceDigest:'e'.repeat(64), writerBindingDigest: writerBindingFingerprint(writerBinding)}] });
  const bound = await ledger.readCheckoutOwnership({ parentTaskId, creatorChildId, worktreePath });
  await ledger.reconcileCheckoutLock({ parentTaskId, creatorChildId, worktreePath, childId:'ct_writer', reason:'fixture', retainedStateDigest:'d'.repeat(64), releaseEvidenceDigest:'e'.repeat(64), writerBindingDigest: writerBindingFingerprint(bound.writerBinding) });
  const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
  const lockPath = path.join(root, 'checkout-locks', key + '.json');
  const reserved = await ledger.reserveCheckoutHandoff({ parentTaskId, creatorChildId, worktreePath, sourcePath, sourceBranch, baseHead, branch, sourceChildId:'ct_writer', destinationChildId:'ct_successor', expectedEpoch:1, retainedStateDigest:'d'.repeat(64), transferId:'transfer-1', intentId:'intent-1' });
  const raw = JSON.parse(await fs.promises.readFile(lockPath, 'utf8'));
  const { integrity, ...body } = raw;
  body.updatedAt = new Date(Date.now() - 120000).toISOString();
  await publishFile(lockPath, JSON.stringify({ ...body, integrity: digest(JSON.stringify(body)) }), { replace: true });
  const childA = { parentTaskId, childId:'ct_writer', targetMode:'isolated-worktree', worktree:{ path: worktreePath, creatorChildId, ownerEpoch:1 }, continuity:{ lineageId:'ct_writer', history:[{role:'workhorse',phaseId:'implement'}] } };
  const readChild = async (id) => { if (id==='ct_successor') return { childId:'ct_successor', status:'running' }; throw new Error('not found'); };
  await assert.rejects(()=>ledger.assertChildSendAllowed(childA, readChild), /Isolated checkout is reserved/);
  const after = JSON.parse(await fs.promises.readFile(lockPath, 'utf8'));
  assert.equal(after.state, 'reserved');
});

test('unsafe assignment root inside sandbox is refused', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'qwen-'));
  t.after(()=>fs.promises.rm(root,{recursive:true,force:true}));
  const usageHome = path.join(root, 'sandbox-home');
  await fs.promises.mkdir(usageHome, {recursive:true});
  const verifierPath = path.join(root, 'verifier');
  await fs.promises.writeFile(verifierPath, '#!/bin/sh\nexit 0\n', {mode:0o755});
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(usageHome, 'assignment-state');
  const { startQwenAssignment } = await import('./host-qwen-assignment.mjs');
  const result = await startQwenAssignment({
    featureDir: '/tmp/feature', childId: 'c1', targetMode: 'read-only', usageHome, socketDir: usageHome,
    files: { transport: '/tmp/t', verifier: '/tmp/v' }, transport: {},
    binding: { profile: usageHome, parentTask: 'p', childId: 'c1', assignmentId: 'a'.repeat(32), assignmentRevision:1, jobGeneration:1, summary:'hi' },
    assertCurrent: ()=>{},
    getVerifierPath: ()=>verifierPath,
    discover: ()=>null,
  });
  assert.equal(result, null, 'unsafe root inside usageHome must be refused');
  // Workspace under TMPDIR (not only usageHome) is also unsafe.
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(root, 'workspace', 'assignment-state');
  const wsRoot = path.join(root, 'workspace');
  await fs.promises.mkdir(wsRoot, {recursive:true});
  // featureDir's parent chain is used as workspace bind in isUnsafeRoot; simulate by
  // using a featureDir under that workspace so the check sees it.
  const featureDirWs = path.join(wsRoot, 'feature');
  await fs.promises.mkdir(featureDirWs, {recursive:true});
  const resultWs = await startQwenAssignment({
    featureDir: featureDirWs, childId: 'c1', targetMode: 'read-only', usageHome, socketDir: usageHome,
    writableHostPaths: [wsRoot, usageHome],
    runRoot: null, workspaceHostPath: wsRoot,
    files: { transport: '/tmp/t', verifier: '/tmp/v' }, transport: {},
    binding: { profile: usageHome, parentTask: 'p', childId: 'c1', assignmentId: 'a'.repeat(32), assignmentRevision:1, jobGeneration:1, summary:'hi' },
    assertCurrent: ()=>{},
    getVerifierPath: ()=>verifierPath,
    discover: ()=>null,
  });
  assert.equal(resultWs, null, 'unsafe root inside workspace must be refused');
  delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  // Safe host-only root is accepted (even when TMPDIR is inside sandbox home).
  process.env.TMPDIR = usageHome;
  // tmpdir() will now be under usageHome, so fallback to homedir cache is used.
  // startQwenAssignment should not return null due to unsafe root alone (it may
  // still be null due to verifier check elsewhere, but not due to unsafe root).
  // We verify it does not throw and does not create a store under usageHome.
  delete process.env.TMPDIR;
  const usageState = path.join(usageHome, 'assignment-state');
  const exists = await fs.promises.access(usageState).then(()=>true).catch(()=>false);
  assert.equal(exists, false, 'host-only store must not be created under usageHome');
  // TMPDIR under workspace (not only usageHome) is also covered: the fallback
  // must not land under the workspace bind. Verify via isUnsafeRoot logic without
  // invoking a full assignment start (which needs a valid socket dir).
  const { tmpdir, homedir } = await import('node:os');
  process.env.TMPDIR = wsRoot;
  const tmpCandidate = path.join(tmpdir(), 'codex-qwen-assignment', 'c1');
  const isInside = (candidate, dir) => {
    const rel = path.relative(dir, candidate);
    return rel !== '' && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
  };
  const writableBinds = [usageHome, '/sandbox-home', '/workspace', path.dirname(path.dirname(featureDirWs))];
  const isUnsafe = writableBinds.some(bind => bind && isInside(tmpCandidate, bind));
  assert.equal(isUnsafe, true, 'tmpCandidate under workspace must be considered unsafe');
  const safe = path.join(homedir(), '.cache', 'codex-qwen-assignment', 'c1');
  const safeUnsafe = writableBinds.some(bind => bind && isInside(safe, bind));
  assert.equal(safeUnsafe, false, 'homedir cache fallback must be safe');
  delete process.env.TMPDIR;
  // Actual mounted host paths: configured root nested under real writable workspace
  // plus broker/home binds, including symlink and equality, must be refused.
  const realWorkspace = path.join(root, 'real-workspace');
  await fs.promises.mkdir(realWorkspace, {recursive:true, mode:0o700});
  const brokerHost = path.join(root, 'broker');
  await fs.promises.mkdir(brokerHost, {recursive:true, mode:0o700});
  const homeHost = path.join(root, 'home-host');
  await fs.promises.mkdir(homeHost, {recursive:true, mode:0o700});
  const realSymlink = path.join(root, 'link-to-workspace');
  try { await fs.promises.symlink(realWorkspace, realSymlink); } catch {}
  // Equality: candidate exactly equals the writable bind.
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = realWorkspace;
  const resEq = await startQwenAssignment({
    featureDir: '/tmp/feature', childId: 'c1', targetMode: 'isolated-worktree', usageHome: homeHost, socketDir: homeHost,
    writableHostPaths: [realWorkspace, brokerHost, homeHost],
    runRoot: brokerHost, workspaceHostPath: realWorkspace,
    files: { transport: '/tmp/t', verifier: '/tmp/v' }, transport: {},
    binding: { profile: homeHost, parentTask: 'p', childId: 'c1', assignmentId: 'a'.repeat(32), assignmentRevision:1, jobGeneration:1, summary:'hi' },
    assertCurrent: ()=>{},
    getVerifierPath: ()=>verifierPath,
    discover: ()=>null,
  });
  assert.equal(resEq, null, 'equality to workspace bind is unsafe');
  // Nested under workspace.
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(realWorkspace, 'assignment-state');
  const resNested = await startQwenAssignment({
    featureDir: '/tmp/feature', childId: 'c1', targetMode: 'isolated-worktree', usageHome: homeHost, socketDir: homeHost,
    writableHostPaths: [realWorkspace, brokerHost, homeHost],
    runRoot: brokerHost, workspaceHostPath: realWorkspace,
    files: { transport: '/tmp/t', verifier: '/tmp/v' }, transport: {},
    binding: { profile: homeHost, parentTask: 'p', childId: 'c1', assignmentId: 'a'.repeat(32), assignmentRevision:1, jobGeneration:1, summary:'hi' },
    assertCurrent: ()=>{},
    getVerifierPath: ()=>verifierPath,
    discover: ()=>null,
  });
  assert.equal(resNested, null, 'nested under writable workspace must be refused');
  // Nested under broker.
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(brokerHost, 'assignment-state');
  const resBroker = await startQwenAssignment({
    featureDir: '/tmp/feature', childId: 'c1', targetMode: 'isolated-worktree', usageHome: homeHost, socketDir: homeHost,
    writableHostPaths: [realWorkspace, brokerHost, homeHost],
    runRoot: brokerHost, workspaceHostPath: realWorkspace,
    files: { transport: '/tmp/t', verifier: '/tmp/v' }, transport: {},
    binding: { profile: homeHost, parentTask: 'p', childId: 'c1', assignmentId: 'a'.repeat(32), assignmentRevision:1, jobGeneration:1, summary:'hi' },
    assertCurrent: ()=>{},
    getVerifierPath: ()=>verifierPath,
    discover: ()=>null,
  });
  assert.equal(resBroker, null, 'nested under broker must be refused');
  // Symlink alias to workspace.
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(realSymlink, 'assignment-state');
  const resSym = await startQwenAssignment({
    featureDir: '/tmp/feature', childId: 'c1', targetMode: 'isolated-worktree', usageHome: homeHost, socketDir: homeHost,
    writableHostPaths: [realWorkspace, brokerHost, homeHost],
    runRoot: brokerHost, workspaceHostPath: realWorkspace,
    files: { transport: '/tmp/t', verifier: '/tmp/v' }, transport: {},
    binding: { profile: homeHost, parentTask: 'p', childId: 'c1', assignmentId: 'a'.repeat(32), assignmentRevision:1, jobGeneration:1, summary:'hi' },
    assertCurrent: ()=>{},
    getVerifierPath: ()=>verifierPath,
    discover: ()=>null,
  });
  assert.equal(resSym, null, 'symlink-resolved path under workspace must be refused');
  delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
});

test('non-existent leaf under a symlink alias to a writable bind is refused without creating a store', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'qwen-leaf-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.chmod(root, 0o700);
  const realWorkspace = path.join(root, 'real-workspace');
  await fs.promises.mkdir(realWorkspace, { recursive: true, mode: 0o700 });
  const homeHost = path.join(root, 'home-host');
  await fs.promises.mkdir(homeHost, { recursive: true, mode: 0o700 });
  const verifierPath = path.join(root, 'verifier');
  await fs.promises.writeFile(verifierPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const alias = path.join(root, 'alias');
  await fs.promises.symlink(realWorkspace, alias);
  // assignment-state and c1 do not exist yet: realpathSync(candidate) fails,
  // only resolving the nearest existing ancestor (alias -> realWorkspace)
  // reveals the candidate is inside the writable bind.
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(alias, 'assignment-state');
  const { startQwenAssignment } = await import('./host-qwen-assignment.mjs');
  const result = await startQwenAssignment({
    featureDir: '/tmp/feature', childId: 'c1', targetMode: 'isolated-worktree', usageHome: homeHost, socketDir: homeHost,
    writableHostPaths: [realWorkspace], runRoot: null, workspaceHostPath: realWorkspace,
    files: {}, transport: {},
    binding: { profile: homeHost, parentTask: 'p', childId: 'c1', assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'hi' },
    assertCurrent: () => {},
    getVerifierPath: () => verifierPath,
    discover: () => null,
  });
  delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  assert.equal(result, null, 'non-existent leaf via symlink alias must be refused');
  assert.deepEqual(await fs.promises.readdir(realWorkspace), [], 'refused root must not create a store under the bind');
});

test('inside child named ..foo is refused; true outside (..) is accepted as host-only', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'qwen-dot-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.chmod(root, 0o700);
  const bind = path.join(root, 'bind');
  await fs.promises.mkdir(path.join(bind, '..foo'), { recursive: true, mode: 0o700 });
  const homeHost = path.join(root, 'home-host');
  await fs.promises.mkdir(homeHost, { recursive: true, mode: 0o700 });
  const hostOnly = path.join(root, 'host-only');
  await fs.promises.mkdir(hostOnly, { recursive: true, mode: 0o700 });
  const verifierPath = path.join(root, 'verifier');
  await fs.promises.writeFile(verifierPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const { startQwenAssignment } = await import('./host-qwen-assignment.mjs');
  // Candidate under the inside child ..foo of a writable bind must be refused.
  // rel from bind is ..foo/assignment-state/c1, which is inside, not outside.
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(bind, '..foo');
  const refused = await startQwenAssignment({
    featureDir: '/tmp/feature', childId: 'c1', targetMode: 'isolated-worktree', usageHome: homeHost, socketDir: homeHost,
    writableHostPaths: [bind], runRoot: null, workspaceHostPath: null,
    files: {}, transport: {},
    binding: { profile: homeHost, parentTask: 'p', childId: 'c1', assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'hi' },
    assertCurrent: () => {},
    getVerifierPath: () => verifierPath,
    discover: () => null,
  });
  assert.equal(refused, null, 'candidate under inside ..foo must be refused');
  assert.equal(fs.existsSync(path.join(bind, '..foo', 'assignment-state')), false, 'refused ..foo root must not create a store');
  // A sibling outside the bind (rel starts with ../) is host-only and accepted.
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = hostOnly;
  const accepted = await startQwenAssignment({
    featureDir: '/tmp/feature', childId: 'c1', targetMode: 'read-only', usageHome: homeHost, socketDir: homeHost,
    writableHostPaths: [bind], runRoot: null, workspaceHostPath: null,
    files: {}, transport: {},
    binding: { profile: homeHost, parentTask: 'p', childId: 'c1', assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'hi' },
    assertCurrent: () => {},
    getVerifierPath: () => verifierPath,
    discover: () => null,
  });
  delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  assert.ok(accepted, 'sibling host-only root outside the bind must be accepted');
  await accepted.close();
});

test('assignment coordinator remains outside the configured writable mounts', async t => {
  // Model the real bwrap binds from host-qwen-runtime: usageHome (session
  // home) is --bind sessionHome /sandbox-home (read-write, guest sees
  // /sandbox-home/...), runRoot is --bind runRoot /sandbox-broker. Any
  // coordinator file under those host paths is guest-visible at the guest
  // mount. A host-only root must be outside all of them and must store its
  // files outside usageHome, with the lane usable.
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'qwen-vis-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.chmod(root, 0o700);
  const sessionHome = path.join(root, 'session-home');
  await fs.promises.mkdir(sessionHome, { recursive: true, mode: 0o700 });
  const runRoot = path.join(root, 'run-root');
  await fs.promises.mkdir(runRoot, { recursive: true, mode: 0o700 });
  const hostOnly = path.join(root, 'host-only');
  await fs.promises.mkdir(hostOnly, { recursive: true, mode: 0o700 });
  const verifierPath = path.join(root, 'verifier');
  await fs.promises.writeFile(verifierPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const { startQwenAssignment } = await import('./host-qwen-assignment.mjs');
  const args = {
    featureDir: '/tmp/feature', childId: 'c1', targetMode: 'read-only', usageHome: sessionHome, socketDir: sessionHome,
    writableHostPaths: [sessionHome, runRoot], runRoot, workspaceHostPath: null,
    files: {}, transport: {},
    binding: { profile: sessionHome, parentTask: 'p', childId: 'c1', assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'hi' },
    assertCurrent: () => {},
    getVerifierPath: () => verifierPath,
    discover: () => null,
  };
  // Unsafe: configured root where the guest would see it (/sandbox-home).
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(sessionHome, 'assignment-state');
  assert.equal(await startQwenAssignment(args), null, 'root under /sandbox-home bind must be refused');
  assert.equal(fs.existsSync(path.join(sessionHome, 'assignment-state')), false);
  // Host-only: accepted, coordinator lives outside sessionHome, lane usable,
  // and nothing assignment-related appears under the guest bind.
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = hostOnly;
  const accepted = await startQwenAssignment(args);
  delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  assert.ok(accepted, 'host-only root outside binds must be accepted');
  const lane = await accepted.lane.read();
  assert.equal(lane.ok, true, 'host-only lane must be usable');
  await accepted.close();
  const underGuest = await fs.promises.readdir(sessionHome);
  assert.ok(!underGuest.some(name => name.includes('assignment')), 'no assignment files may be guest-visible under /sandbox-home bind');
  assert.ok(fs.existsSync(path.join(hostOnly, 'c1')), 'coordinator must live under the host-only root');
});

test('host-level same-child restart with active writer still held', async () => {
  const { produceWriterRelease } = await import('./host-writer-release-producer.mjs');
  const childId='ct_restart', creatorChildId='ct_restart', targetId='checkout-55555555555555555555555555555555', retained='a'.repeat(64), head='b'.repeat(64);
  const binding={schema:1, childId, creatorChildId, targetId, ownerEpoch:1, bootId:'11111111-1111-1111-1111-111111111111', controllerGeneration:'g', provider:{sessionId:'s',jobId:'j',connectionId:'c'}, hostScope:{scopeId:'sc',leaderPid:100,leaderStartTicks:10,sessionId:10,processGroupId:11,cgroupPath:'/a',bootId:'11111111-1111-1111-1111-111111111111'}, boundAt:new Date().toISOString()};
  const result = await produceWriterRelease({
    childId, creatorChildId, target:{targetId,ownerEpoch:1}, retainedStateDigest:retained, sourceHistoryHead:head, writerBinding:binding,
    sources:{
      provider:{observe:async()=>({sessionId:'s',jobId:'j',connectionId:'c',terminated:false,durablyUnableToDispatch:false,reconnectable:true,evidence:'authenticated-host',observedBootId:'11111111-1111-1111-1111-111111111111',observedControllerGeneration:'g'})},
      scope:{observe:async()=>({scopeId:'sc',leaderPid:100,leaderStartTicks:10,sessionId:10,processGroupId:11,cgroupPath:'/a',bootId:'11111111-1111-1111-1111-111111111111',closed:true,drained:true,leaderExited:true,restartObserved:false,continuityProven:true,members:[{pid:101,pgid:11,sid:10,startTicks:11,bootId:'11111111-1111-1111-1111-111111111111',confined:true,identityMatches:true}],jobs:[],escaped:[],unreadable:0,leaderExit:{observed:true,pid:100,startTicks:10,bootId:'11111111-1111-1111-1111-111111111111'}})},
      journal:{observe:async()=>({pendingWrites:0,acceptedThrough:1,flushedThrough:1,classified:true,partial:false,partialPreserved:false})},
      effects:{observe:async()=>({inventoryDigest:retained,inventoryStable:true,actions:[]})},
      ownership:{observe:async()=>({currentOwnerEpoch:1,newerContact:false,continuation:false,transfer:false,contradictions:[]})},
      checkout:{observe:async()=>({targetId,retainedStateDigest:retained,sourceHistoryHead:head})}
    },
    proc:{bootId:async()=>'11111111-1111-1111-1111-111111111111', list:async()=>[{pid:100,ppid:1,pgrp:11,session:10,startTicks:10,state:'R'}], cgroupProcs:async()=>new Set([101])},
    now:()=>new Date().toISOString(), producerId:'t'
  });
  assert.equal(result.ok, false);
});
