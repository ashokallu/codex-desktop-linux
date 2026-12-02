import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { access, chmod, copyFile, mkdir, mkdtemp, open, readFile, readlink, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { codexSandboxArgs as productionCodexSandboxArgs } from '../host-codex-runtime.mjs';
import { createScopeGateActor } from '../host-scope-gate-actor.mjs';
import { createChildTaskStore } from '../child-task-store-v2.mjs';
import { StdioJsonRpcTransport } from '../../../scripts/acp/stdio-transport.mjs';
import { createProjectToolsTransport } from '../../../scripts/acp/project-tools-transport.mjs';

// Match the production writer-gate mount while supplying a synthetic CLI.
function codexSandboxArgs(files, ...rest) {
  const args = productionCodexSandboxArgs({ codex: process.execPath, socat: '/usr/bin/socat', ...files }, ...rest);
  const mounts = ['--ro-bind', path.join(files.root, 'scope-gate'), '/opt/acp-writer-scope-gate'];
  if (existsSync(path.join(files.root, 'fixtures'))) {
    mounts.push('--ro-bind', path.join(files.root, 'fixtures'), '/opt/codex-acp/fixtures');
  }
  args.splice(args.indexOf('--'), 0, ...mounts);
  return args;
}

const READY = 'ACP-SCOPE-GATE/1 READY\n';
const SOURCE = fileURLToPath(new URL('./gate.c', import.meta.url));
let root;
let gate;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'scope-gate-'));
  gate = path.join(root, 'scope-gate');
  const result = spawnSync('cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror',
    '-static', SOURCE, '-o', gate], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

function direct(args, input, options = {}) {
  return spawnSync(gate, args, { input, encoding: 'utf8', timeout: 5000, ...options });
}

async function absent(file) {
  await assert.rejects(access(file), { code: 'ENOENT' });
}

async function scopedDescendants(rootPid) {
  const queue = [rootPid], seen = new Set();
  while (queue.length) {
    const pid = queue.shift();
    if (seen.has(pid) || seen.size >= 32) throw Error('fixture process lineage is ambiguous');
    seen.add(pid);
    const children = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8');
    for (const item of children.trim().split(/\s+/u).filter(Boolean)) {
      assert.match(item, /^[0-9]+$/u);
      queue.push(Number(item));
    }
  }
  return [...seen];
}

async function processStamp(pid) {
  try {
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = raw.slice(raw.lastIndexOf(') ') + 2).trim().split(/\s+/u);
    return { pid, state: fields[0], startTicks: fields[19] };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
}

test('the feasibility helper is a static executable for this supported architecture', async () => {
  const elf = await readFile(gate);
  assert.equal(elf.subarray(0, 4).toString('hex'), '7f454c46');
  assert.equal(elf[4], 2, 'expected a 64-bit ELF');
  assert.equal(elf[5], 1, 'expected little-endian ELF');
  const machines = { x64: 62, arm64: 183 };
  assert.ok(Object.hasOwn(machines, process.arch), `unsupported test architecture: ${process.arch}`);
  assert.equal(elf.readUInt16LE(18), machines[process.arch]);
  const headers = spawnSync('readelf', ['-l', gate], { encoding: 'utf8' });
  assert.equal(headers.status, 0, headers.stderr || headers.error?.message);
  assert.doesNotMatch(headers.stdout, /\bINTERP\b/u, 'the gate must not invoke a dynamic loader');
});

test('EOF and an incorrect release byte never execute the selected target', async () => {
  const marker = path.join(root, 'should-not-run');
  const script = "require('node:fs').writeFileSync(process.argv[1], 'executed')";
  for (const input of [Buffer.alloc(0), Buffer.from([0x02])]) {
    const result = direct([process.execPath, '-e', script, marker], input);
    assert.equal(result.status, 65, result.stderr);
    assert.equal(result.stdout, READY);
    await absent(marker);
  }
});

test('one release byte preserves target argv and all subsequent stdin', () => {
  const target = "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>s+=c);" +
    "process.stdin.on('end',()=>console.log(JSON.stringify({input:s,args:process.argv.slice(1)})));";
  const literal = 'spaces and $(not-a-shell-command)';
  const result = direct([process.execPath, '-e', target, literal],
    Buffer.concat([Buffer.from([0x01]), Buffer.from('frame-after-gate\n')]));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.startsWith(READY));
  assert.deepEqual(JSON.parse(result.stdout.slice(READY.length)),
    { input: 'frame-after-gate\n', args: [literal] });
});

test('missing, relative and unexecutable targets fail without a false success', () => {
  for (const args of [[], ['relative-command']]) {
    const result = direct(args, Buffer.from([0x01]));
    assert.equal(result.status, 64);
    assert.equal(result.stdout, '');
  }
  const result = direct(['/nonexistent/acp-gate-target'], Buffer.from([0x01]));
  assert.equal(result.status, 72);
  assert.equal(result.stdout, READY);
});

test('nonstandard inherited descriptors are closed before the target executes', async () => {
  const file = path.join(root, 'inherited-descriptor');
  await writeFile(file, 'fixture');
  const handle = await open(file, 'r');
  try {
    const target = "try{console.log(require('node:fs').readlinkSync('/proc/self/fd/3'))}" +
      "catch(e){console.log(e.code)}";
    const options = { stdio: ['pipe', 'pipe', 'pipe', handle.fd], encoding: 'utf8' };
    const control = spawnSync(process.execPath, ['-e', target], options);
    assert.equal(control.status, 0, control.stderr);
    assert.equal(control.stdout.trim(), file, 'positive control did not inherit the fixture descriptor');
    const result = direct([process.execPath, '-e', target], Buffer.from([0x01]), options);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.startsWith(READY));
    assert.notEqual(result.stdout.slice(READY.length).trim(), file,
      'the target retained the host fixture descriptor');
  } finally { await handle.close(); }
});

test('the installed Codex sandbox refuses EOF and an incorrect release byte', async () => {
  const closure = path.join(root, 'closure-denied');
  await mkdir(path.join(closure, 'node_modules'), { recursive: true });
  await copyFile(gate, path.join(closure, 'scope-gate'));
  await chmod(path.join(closure, 'scope-gate'), 0o755);
  const auth = path.join(root, 'synthetic-denied-auth');
  await writeFile(auth, '{}');
  const args = codexSandboxArgs({ root: closure, node: process.execPath, auth },
    ['/opt/acp-writer-scope-gate', '/opt/codex-adapter-node', '-e', "console.log('TARGET-RAN')"]);
  for (const input of [Buffer.alloc(0), Buffer.from([0x02])]) {
    const result = spawnSync('/usr/bin/bwrap', args, {
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, input, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 65, result.stderr || result.error?.message);
    assert.equal(result.stdout, READY);
  }
});

test('the actual stdio transport holds the helper before the synthetic target can execute', async () => {
  const closure = path.join(root, 'transport-held-closure');
  const project = path.join(root, 'transport-held-project');
  await mkdir(path.join(closure, 'node_modules'), { recursive: true });
  await mkdir(path.join(project, '.git'), { recursive: true });
  await copyFile(gate, path.join(closure, 'scope-gate'));
  await chmod(path.join(closure, 'scope-gate'), 0o755);
  const auth = path.join(root, 'transport-held-auth');
  await writeFile(auth, '{}');
  const target = "require('node:fs').writeFileSync('/workspace/target-ran','executed');process.stdin.resume()";
  const args = codexSandboxArgs({ root: closure, node: process.execPath, auth },
    ['/opt/acp-writer-scope-gate', '/opt/codex-adapter-node', '-e', target], null,
    { targetMode: 'isolated-worktree', target: project,
      worktree: { path: project, lifecycleState: 'active' } });
  // The exact workspace is writable when the helper is absent. Without this
  // control a broken mount or target could make the held marker vacuously pass.
  const controlArgs = codexSandboxArgs({ root: closure, node: process.execPath, auth },
    ['/opt/codex-adapter-node', '-e', "require('node:fs').writeFileSync('/workspace/control-ran','executed')"], null,
    { targetMode: 'isolated-worktree', target: project,
      worktree: { path: project, lifecycleState: 'active' } });
  const control = spawnSync('/usr/bin/bwrap', controlArgs,
    { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, encoding: 'utf8', timeout: 5000 });
  assert.equal(control.status, 0, control.stderr || control.error?.message);
  assert.equal(await readFile(path.join(project, 'control-ran'), 'utf8'), 'executed');
  const transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap', args,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, captureBubblewrapInfo: true, observeScopeGate: true });
  try {
    await transport.ready();
    assert.equal(typeof transport.readScopeGateReady, 'function');
    const [observed, info] = await Promise.all([transport.readScopeGateReady({ timeoutMs: 3000 }),
      transport.readBubblewrapInfo({ timeoutMs: 3000 })]);
    assert.deepEqual(observed, { readyFrameObserved: true });
    assert.ok(Number.isSafeInteger(info.childPid));
    const helperPath = path.join(closure, 'scope-gate');
    const helperSha256 = createHash('sha256').update(await readFile(helperPath)).digest('hex');
    const observation = transport.observeHeldScopeGate({ helperPath, helperSha256 });
    assert.equal(transport.pendingScopeGateObservations, 1);
    await assert.rejects(transport.observeHeldScopeGate({ helperPath, helperSha256 }), /ACP_SCOPE_GATE_OBSERVATION_BUSY/u);
    const identity = await observation;
    assert.equal(transport.pendingScopeGateObservations, 0);
    assert.equal(identity.authoritative, false);
    assert.equal(identity.completeScope, false);
    assert.equal(identity.namespaceInit.pid, info.childPid);
    assert.equal(identity.namespaceInit.namespacePid, 1);
    assert.ok(identity.helper.namespacePid > 1);
    assert.equal(identity.helper.sha256, helperSha256);
    assert.ok(identity.helper.startTicks > 0);
    await assert.rejects(transport.observeHeldScopeGate({ helperPath, helperSha256: '0'.repeat(64) }),
      /ACP_SCOPE_GATE_HELPER_CHANGED/u);
    await assert.rejects(transport.observeHeldScopeGate({ helperPath: '/bin/true', helperSha256 }),
      /ACP_SCOPE_GATE_HELPER/u);
    const dynamicGate = path.join(root, 'gate-with-dynamic-dependencies');
    const compiled = spawnSync('cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror',
      '-shared', '-fPIC', '-Wl,-e,main', SOURCE, '-o', dynamicGate], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, compiled.stderr || compiled.error?.message);
    const headers = spawnSync('readelf', ['-l', '-d', dynamicGate], { encoding: 'utf8' });
    assert.equal(headers.status, 0, headers.stderr || headers.error?.message);
    assert.doesNotMatch(headers.stdout, /\bINTERP\b/u);
    assert.match(headers.stdout, /\(NEEDED\)/u);
    const dynamicSha256 = createHash('sha256').update(await readFile(dynamicGate)).digest('hex');
    await assert.rejects(transport.observeHeldScopeGate({ helperPath: dynamicGate, helperSha256: dynamicSha256 }),
      /ACP_SCOPE_GATE_HELPER_INVALID/u);
    await assert.rejects(transport.observeHeldScopeGate({ helperPath, helperSha256, timeoutMs: 0 }), /timeout/u);
    const fifo = path.join(closure, 'not-a-helper');
    const madeFifo = spawnSync('/usr/bin/mkfifo', [fifo]);
    assert.equal(madeFifo.status, 0);
    await assert.rejects(transport.observeHeldScopeGate({ helperPath: fifo, helperSha256, timeoutMs: 500 }),
      /ACP_SCOPE_GATE_HELPER_INVALID/u);
    const original = helperPath + '.old';
    await rename(helperPath, original);
    try {
      await copyFile(original, helperPath); await chmod(helperPath, 0o755);
      await assert.rejects(transport.observeHeldScopeGate({ helperPath, helperSha256 }),
        /ACP_SCOPE_GATE_IDENTITY_INVALID/u, 'same bytes at a new inode must not identify the executing helper');
    } finally { await unlink(helperPath); await rename(original, helperPath); }
    assert.throws(() => transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' }), /ACP_SCOPE_GATE_HELD/u);
    await absent(path.join(project, 'target-ran'));
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
    await absent(path.join(project, 'target-ran'));
  }
});

test('the actor releases the actual held stdio pipe after durable intent without leaking the ready frame', { timeout: 30000 }, async () => {
  const closure = path.join(root, 'actor-transport-closure');
  const project = path.join(root, 'actor-transport-project');
  const stateRoot = path.join(root, 'actor-transport-state');
  await mkdir(path.join(closure, 'node_modules'), { recursive: true });
  await mkdir(path.join(project, '.git'), { recursive: true });
  await copyFile(gate, path.join(closure, 'scope-gate'));
  await chmod(path.join(closure, 'scope-gate'), 0o755);
  const auth = path.join(root, 'actor-transport-auth'); await writeFile(auth, '{}');
  const store = createChildTaskStore({ rootDir: stateRoot });
  const { childId } = await store.create({ parentTaskId: 'parent', agentKind: 'codex-acp',
    targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'Inspect' });
  const target = "const fs=require('node:fs');fs.writeFileSync('/workspace/target-ran','executed');" +
    "console.log(JSON.stringify({jsonrpc:'2.0',method:'fixture/ready'}));" +
    "process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',c=>{b+=c;" +
    "while(b.includes('\\n')){const i=b.indexOf('\\n'),line=b.slice(0,i);b=b.slice(i+1);" +
    "const x=JSON.parse(line);console.log(JSON.stringify({jsonrpc:'2.0',id:x.id,result:{ok:true}}));}});" +
    "process.stdin.on('end',()=>process.exit(0));";
  const args = codexSandboxArgs({ root: closure, node: process.execPath, auth },
    ['/opt/acp-writer-scope-gate', '/opt/codex-adapter-node', '-e', target], null,
    { targetMode: 'isolated-worktree', target: project,
      worktree: { path: project, lifecycleState: 'active' } });
  const transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap', args,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, captureBubblewrapInfo: true, observeScopeGate: true });
  let ready, replied;
  const started = new Promise(resolve => { ready = resolve; });
  const response = new Promise(resolve => { replied = resolve; });
  const frames = [];
  transport.onMessage(frame => { frames.push(frame); if (frame.method === 'fixture/ready') ready();
    if (frame.id === 42) replied(frame); });
  const bounded = async promise => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('synthetic ACP response timed out')), 5000);
    })]); } finally { clearTimeout(timer); }
  };
  try {
    await transport.ready(); await transport.readScopeGateReady({ timeoutMs: 3000 });
    assert.equal(typeof transport.attachScopeGateActor, 'function');
    transport.attachScopeGateActor(controls => createScopeGateActor({ rootDir: stateRoot, childId,
      gateId: 'gate-1', grantGenerationId: 'grant-1', scopeDigest: 'a'.repeat(64),
      isCurrent: () => true, ...controls }));
    await transport.prepareScopeGate();
    await absent(path.join(project, 'target-ran'));
    assert.throws(() => transport.send({ jsonrpc: '2.0', id: 42, method: 'fixture/ping' }), /ACP_SCOPE_GATE_HELD/u);
    const released = await transport.releaseScopeGate();
    assert.equal(released.writeCompleted, true);
    assert.equal(released.noExecutionProven, false);
    await bounded(started);
    assert.equal(await readFile(path.join(project, 'target-ran'), 'utf8'), 'executed');
    assert.equal((await store.readScopeGate({ childId, gateId: 'gate-1' })).intentRecorded, true);
    transport.send({ jsonrpc: '2.0', id: 42, method: 'fixture/ping' });
    assert.deepEqual((await bounded(response)).result, { ok: true });
    assert.equal(frames.length, 2, 'the helper ready frame must never reach the ACP parser');
  } finally {
    transport.close();
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
  }
});

async function heldActorTransport(name, target, { wrapped = false } = {}) {
  const closure = path.join(root, `${name}-closure`), project = path.join(root, `${name}-project`);
  const stateRoot = path.join(root, `${name}-state`), auth = path.join(root, `${name}-auth`);
  await mkdir(path.join(closure, 'node_modules'), { recursive: true }); await mkdir(path.join(project, '.git'), { recursive: true });
  await copyFile(gate, path.join(closure, 'scope-gate')); await chmod(path.join(closure, 'scope-gate'), 0o755);
  await writeFile(auth, '{}');
  const store = createChildTaskStore({ rootDir: stateRoot });
  const { childId } = await store.create({ parentTaskId: 'parent', agentKind: 'codex-acp',
    targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'Inspect' });
  const args = codexSandboxArgs({ root: closure, node: process.execPath, auth },
    ['/opt/acp-writer-scope-gate', '/opt/codex-adapter-node', '-e', target], null,
    { targetMode: 'isolated-worktree', target: project,
      worktree: { path: project, lifecycleState: 'active' } });
  const options = { command: '/usr/bin/bwrap', args,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, captureBubblewrapInfo: true, observeScopeGate: true };
  const transport = wrapped ? await createProjectToolsTransport(StdioJsonRpcTransport, options,
    { node: process.execPath }) : new StdioJsonRpcTransport(options);
  return { transport, store, stateRoot, childId, project,
    actor: (controls, options = {}) => createScopeGateActor({ rootDir: stateRoot, childId,
      gateId: 'gate-1', grantGenerationId: 'grant-1', scopeDigest: 'a'.repeat(64),
      isCurrent: () => true, ...controls, ...options }) };
}

test('the project-tools wrapper preserves the held gate and injects its managed server after release', { timeout: 30000 }, async () => {
  const target = "require('node:fs').writeFileSync('/workspace/target-ran','executed');" +
    "process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',c=>{b+=c;" +
    "while(b.includes('\\n')){const i=b.indexOf('\\n'),line=b.slice(0,i);b=b.slice(i+1);" +
    "const x=JSON.parse(line);console.log(JSON.stringify({jsonrpc:'2.0',id:x.id,result:{" +
    "managed:x.method==='session/new'?x.params.mcpServers.some(s=>s.name==='codex-project-tools'):" +
    "x.method==='session/prompt'&&x.params.sessionId==='fixture-session'}}));}});" +
    "process.stdin.on('end',()=>process.exit(0));";
  const f = await heldActorTransport('actor-project-tools', target, { wrapped: true });
  let announce, announcePrompt;
  const reply = new Promise(resolve => { announce = resolve; });
  const promptReply = new Promise(resolve => { announcePrompt = resolve; });
  f.transport.onMessage(frame => { if (frame.id === 42) announce(frame); if (frame.id === 43) announcePrompt(frame); });
  const request = { jsonrpc: '2.0', id: 42, method: 'session/new', params: { cwd: '/workspace', mcpServers: [] } };
  const prompt = { jsonrpc: '2.0', id: 43, method: 'session/prompt', params: { sessionId: 'fixture-session' } };
  try {
    assert.equal(f.transport.projectToolsEnabled, true);
    await f.transport.ready(); await f.transport.readScopeGateReady({ timeoutMs: 3000 });
    f.transport.attachScopeGateActor(controls => f.actor(controls));
    await f.transport.prepareScopeGate();
    assert.throws(() => f.transport.send(request), /ACP_SCOPE_GATE_HELD/u);
    assert.throws(() => f.transport.send(prompt), /ACP_SCOPE_GATE_HELD/u);
    await absent(path.join(f.project, 'target-ran'));
    assert.equal((await f.transport.releaseScopeGate()).writeCompleted, true);
    f.transport.send(request);
    let timer;
    const result = await Promise.race([reply, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('wrapped ACP response timed out')), 5000);
    })]).finally(() => clearTimeout(timer));
    assert.equal(result.result.managed, true);
    assert.equal(request.params.mcpServers.length, 0, 'the wrapper must not mutate the caller frame');
    f.transport.send(prompt);
    let promptTimer;
    const promptResult = await Promise.race([promptReply, new Promise((_, reject) => {
      promptTimer = setTimeout(() => reject(Error('wrapped ACP prompt timed out')), 5000);
    })]).finally(() => clearTimeout(promptTimer));
    assert.equal(promptResult.result.managed, true);
    assert.equal(await readFile(path.join(f.project, 'target-ran'), 'utf8'), 'executed');
  } finally {
    f.transport.close();
    assert.equal((await f.transport.reap()).status, 'CONFIRMED_EMPTY');
  }
});

test('revocation during intent persistence prevents the real gate write', { timeout: 30000 }, async () => {
  const target = "require('node:fs').writeFileSync('/workspace/target-ran','executed');process.stdin.resume()";
  const f = await heldActorTransport('actor-revoke', target);
  let arm = false, announce, resume, releasing, retiring;
  const entered = new Promise(resolve => { announce = resolve; });
  const blocked = new Promise(resolve => { resume = resolve; });
  try {
    await f.transport.ready(); await f.transport.readScopeGateReady({ timeoutMs: 3000 });
    f.transport.attachScopeGateActor(controls => f.actor(controls, { fault: async point => {
      if (arm && point === 'published') { arm = false; announce(); await blocked; }
    } }));
    await f.transport.prepareScopeGate(); arm = true;
    releasing = f.transport.releaseScopeGate();
    await entered;
    retiring = f.transport.retireScopeGate();
    assert.throws(() => f.transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' }), /ACP_SCOPE_GATE_HELD/u);
    resume();
    const [release, retirement] = await Promise.all([releasing, retiring]);
    assert.equal(release.writeAttempted, false);
    assert.equal(release.intentRecorded, true);
    assert.equal(retirement.retired, true);
    assert.equal(retirement.closeCompleted, false);
    assert.equal(retirement.noExecutionProven, false);
    await absent(path.join(f.project, 'target-ran'));
  } finally {
    resume();
    await Promise.allSettled([releasing, retiring].filter(Boolean));
    f.transport.close();
    assert.equal((await f.transport.reap()).status, 'CONFIRMED_EMPTY');
    await absent(path.join(f.project, 'target-ran'));
  }
});

test('raw control outside release and success without a pipe write cannot open the gate', { timeout: 30000 }, async () => {
  const target = "require('node:fs').writeFileSync('/workspace/target-ran','executed');process.stdin.resume()";
  const f = await heldActorTransport('actor-fabricated', target);
  let controls;
  try {
    await f.transport.ready(); await f.transport.readScopeGateReady({ timeoutMs: 3000 });
    f.transport.attachScopeGateActor(value => {
      controls = value;
      return { prepare: async () => ({}), retire: async () => ({}),
        release: async () => ({ ok: true, writeCompleted: true, intentRecorded: true,
          noExecutionProven: false, authoritative: false }) };
    });
    assert.throws(() => controls.writeRelease(), /ACP_SCOPE_GATE_WRITE_UNAVAILABLE/u);
    const result = await f.transport.releaseScopeGate();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'transport-write-unconfirmed');
    assert.equal(result.noExecutionProven, false);
    await absent(path.join(f.project, 'target-ran'));
  } finally {
    f.transport.close();
    assert.equal((await f.transport.reap()).status, 'CONFIRMED_EMPTY');
    await absent(path.join(f.project, 'target-ran'));
  }
});

test('a duplicate helper ready frame after release closes the real transport', { timeout: 30000 }, async () => {
  const target = `process.stdout.write(${JSON.stringify(READY)});process.stdin.resume()`;
  const f = await heldActorTransport('actor-duplicate', target);
  let announce;
  const closed = new Promise(resolve => { announce = resolve; });
  const frames = [];
  f.transport.onClose(announce); f.transport.onMessage(frame => frames.push(frame));
  try {
    await f.transport.ready(); await f.transport.readScopeGateReady({ timeoutMs: 3000 });
    f.transport.attachScopeGateActor(controls => f.actor(controls));
    await f.transport.prepareScopeGate();
    await f.transport.releaseScopeGate();
    let timer;
    const result = await Promise.race([closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('duplicate frame was not rejected')), 5000);
    })]).finally(() => clearTimeout(timer));
    assert.equal(result.reason, 'unexpected-scope-gate-frame');
    assert.deepEqual(frames, []);
  } finally {
    f.transport.close();
    assert.equal((await f.transport.reap()).status, 'CONFIRMED_EMPTY');
  }
});

async function duplicateWriterFixture(t, name) {
  const closure = path.join(root, `closure-${name}`);
  const project = path.join(root, `project-${name}`);
  await mkdir(path.join(closure, 'node_modules'), { recursive: true });
  await mkdir(path.join(project, '.git'), { recursive: true });
  await copyFile(gate, path.join(closure, 'scope-gate'));
  await chmod(path.join(closure, 'scope-gate'), 0o755);
  const auth = path.join(root, `${name}-auth`);
  await writeFile(auth, '{}');
  const target = "require('node:fs').writeFileSync('/workspace/target-ran','executed')";
  const args = codexSandboxArgs({ root: closure, node: process.execPath, auth },
    ['/opt/acp-writer-scope-gate', '/opt/codex-adapter-node', '-e', target], null,
    { targetMode: 'isolated-worktree', target: project,
      worktree: { path: project, lifecycleState: 'active' } });
  const child = spawn('/usr/bin/bwrap', args,
    { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const childClosed = once(child, 'close');
  let output = '', stderr = '', holder = null, holderClosed = null;
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length >= READY.length) {
        if (output.startsWith(READY)) resolve();
        else reject(Error('invalid gate ready frame'));
      }
    });
    child.once('error', reject);
    child.once('exit', () => { if (output.length < READY.length) reject(Error('gate exited before ready')); });
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString().slice(0, 1024); });
  const timer = setTimeout(() => { child.kill('SIGKILL'); holder?.kill('SIGKILL'); }, 10_000);
  t.after(async () => {
    clearTimeout(timer);
    for (const process_ of [holder, child]) {
      if (process_ && process_.exitCode === null && process_.signalCode === null) process_.kill('SIGKILL');
    }
    await Promise.allSettled([childClosed, ...(holderClosed ? [holderClosed] : [])]);
  });
  await ready;
  // This internal descriptor is used only to characterize the currently
  // selected Node implementation; it is not a production ownership API.
  const descriptor = child.stdin?._handle?.fd;
  assert.ok(Number.isInteger(descriptor) && descriptor >= 0, 'Node did not expose the fixture writer descriptor');
  const holderProgram = "const fs=require('node:fs');process.stdout.write('holder-ready\\n');" +
    "process.stdin.once('data',()=>{try{fs.writeSync(3,Buffer.from([1]));fs.closeSync(3)}" +
    "catch(e){process.stderr.write(String(e.code));process.exitCode=2}});";
  holder = spawn(process.execPath, ['-e', holderProgram], {
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe', descriptor],
  });
  holderClosed = once(holder, 'close');
  const [announcement] = await Promise.race([once(holder.stdout, 'data'), holderClosed.then(() => {
    throw Error('duplicate writer exited before readiness');
  })]);
  assert.equal(announcement.toString(), 'holder-ready\n');
  return { child, childClosed, holder, holderClosed, project, stderr: () => stderr };
}

test('a duplicate gate writer can release the helper after the original stream is destroyed', async t => {
  const fx = await duplicateWriterFixture(t, 'duplicate-writer');
  fx.child.stdin.destroy();
  await delay(100);
  assert.equal(fx.child.exitCode, null, 'the duplicate writer must keep the helper waiting');
  await absent(path.join(fx.project, 'target-ran'));
  fx.holder.stdin.end('release');
  assert.equal((await fx.holderClosed)[0], 0, 'the duplicate writer could not send the release byte');
  const [code, signal] = await fx.childClosed;
  assert.equal(code, 0, `${fx.stderr()}; signal=${signal}`);
  assert.equal(await readFile(path.join(fx.project, 'target-ran'), 'utf8'), 'executed');
});

test('ending the original stream reaches helper EOF even with a duplicate writer still open', async t => {
  const fx = await duplicateWriterFixture(t, 'duplicate-after-end');
  fx.child.stdin.end();
  const [code, signal] = await fx.childClosed;
  assert.equal(code, 65, `${fx.stderr()}; signal=${signal}`);
  await absent(path.join(fx.project, 'target-ran'));
  fx.holder.stdin.end('release');
  assert.equal((await fx.holderClosed)[0], 2, 'the duplicate must fail after the helper observed EOF');
  await absent(path.join(fx.project, 'target-ran'));
});

test('a release queued before stream end can still execute the target', async t => {
  const fx = await duplicateWriterFixture(t, 'queued-before-end');
  fx.child.stdin.write(Buffer.from([0x01]));
  fx.child.stdin.end();
  const [code, signal] = await fx.childClosed;
  assert.equal(code, 0, `${fx.stderr()}; signal=${signal}`);
  assert.equal(await readFile(path.join(fx.project, 'target-ran'), 'utf8'), 'executed');
});

test('controller death before release never starts the synthetic target', async () => {
  const closure = path.join(root, 'closure-controller-death');
  const project = path.join(root, 'project-controller-death');
  await mkdir(path.join(closure, 'node_modules'), { recursive: true });
  await mkdir(path.join(project, '.git'), { recursive: true });
  await copyFile(gate, path.join(closure, 'scope-gate'));
  await chmod(path.join(closure, 'scope-gate'), 0o755);
  const auth = path.join(root, 'synthetic-controller-auth');
  await writeFile(auth, '{}');
  const target = "require('node:fs').writeFileSync('/workspace/target-ran','executed')";
  const args = codexSandboxArgs({ root: closure, node: process.execPath, auth },
    ['/opt/acp-writer-scope-gate', '/opt/codex-adapter-node', '-e', target], null,
    { targetMode: 'isolated-worktree', target: project,
      worktree: { path: project, lifecycleState: 'active' } });
  // The test-owned controller is the only holder of the gate's stdin writer.
  // It stays in the guard's process group so any unconfirmed orphan remains
  // visible to the guard rather than being silently detached.
  const controllerSource = `const {spawn}=require('node:child_process');
    const child=spawn('/usr/bin/bwrap',JSON.parse(process.argv[1]),{
      env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'},stdio:['pipe','pipe','pipe']});
    let output='';
    child.stdout.on('data',chunk=>{output+=chunk;if(output.includes('\\n')){
      process.stdout.write(JSON.stringify({pid:child.pid,ready:output})+'\\n');}});
    child.on('error',()=>process.exit(2));
    child.on('exit',()=>process.exit(3));`;
  const controller = spawn(process.execPath, ['-e', controllerSource, JSON.stringify(args)],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  let output = '', ready = false;
  const announced = new Promise((resolve, reject) => {
    controller.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('\n')) {
        try { ready = true; resolve(JSON.parse(output)); } catch (error) { reject(error); }
      }
    });
    controller.once('error', reject);
    controller.once('exit', () => { if (!ready) reject(Error('controller exited before gate readiness')); });
  });
  const exited = once(controller, 'exit');
  const timer = setTimeout(() => controller.kill('SIGKILL'), 8000);
  try {
    const announcement = await announced;
    assert.equal(announcement.ready, READY);
    const gateFile = await stat(path.join(closure, 'scope-gate'));
    const observed = [];
    for (const pid of await scopedDescendants(announcement.pid)) {
      const stamp = await processStamp(pid);
      assert.ok(stamp, 'fixture process disappeared before the crash');
      observed.push(stamp);
    }
    const helper = [];
    for (const item of observed) {
      const executable = await stat(`/proc/${item.pid}/exe`);
      if (executable.dev === gateFile.dev && executable.ino === gateFile.ino) helper.push(item);
    }
    assert.equal(helper.length, 1, 'the blocked helper was not uniquely observed');
    controller.kill('SIGKILL');
    await exited;
    const deadline = Date.now() + 3000;
    let live = observed;
    while (live.length && Date.now() < deadline) {
      const current = await Promise.all(live.map(async prior => ({ prior, now: await processStamp(prior.pid) })));
      live = current.filter(({ prior, now }) => now && now.startTicks === prior.startTicks &&
        !['Z', 'X'].includes(now.state)).map(({ prior }) => prior);
      if (live.length) await delay(20);
    }
    assert.deepEqual(live, [], 'fixture process cleanup was not confirmed');
    await absent(path.join(project, 'target-ran'));
  } finally {
    clearTimeout(timer);
    if (controller.exitCode === null && controller.signalCode === null) {
      controller.kill('SIGKILL');
      await exited.catch(() => {});
    }
  }
});

test('the installed sandbox refuses a nested user namespace after gate release', async () => {
  const closure = path.join(root, 'closure-nested-userns');
  await mkdir(path.join(closure, 'node_modules'), { recursive: true });
  await copyFile(gate, path.join(closure, 'scope-gate'));
  await chmod(path.join(closure, 'scope-gate'), 0o755);
  const auth = path.join(root, 'synthetic-userns-auth');
  await writeFile(auth, '{}');
  const target = "const r=require('node:child_process').spawnSync('/usr/bin/unshare'," +
    "['--user','--map-root-user','/bin/true'],{encoding:'utf8'});" +
    "console.log(JSON.stringify({status:r.status,error:r.error?.code??null}));";
  const args = codexSandboxArgs({ root: closure, node: process.execPath, auth },
    ['/opt/acp-writer-scope-gate', '/opt/codex-adapter-node', '-e', target]);
  const result = spawnSync('/usr/bin/bwrap', args, {
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    input: Buffer.from([0x01]), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.ok(result.stdout.startsWith(READY));
  const inner = JSON.parse(result.stdout.slice(READY.length));
  assert.equal(inner.error, null, 'nested unshare must actually have been attempted');
  assert.ok(Number.isInteger(inner.status) && inner.status !== 0,
    'nested unshare unexpectedly succeeded');
});

test('a setsid descendant leaves the process group but stays in the PID namespace', async () => {
  const closure = path.join(root, 'closure-setsid');
  await mkdir(path.join(closure, 'node_modules'), { recursive: true });
  await copyFile(gate, path.join(closure, 'scope-gate'));
  await chmod(path.join(closure, 'scope-gate'), 0o755);
  const auth = path.join(root, 'synthetic-setsid-auth');
  await writeFile(auth, '{}');
  const child = "const fs=require('node:fs');const s=fs.readFileSync('/proc/self/stat','utf8');" +
    "const f=s.slice(s.lastIndexOf(') ')+2).trim().split(/\\s+/);" +
    "console.log(JSON.stringify({ns:fs.readlinkSync('/proc/self/ns/pid'),pgrp:Number(f[2])}));" +
    "setTimeout(()=>process.exit(0),3000);";
  const target = `const fs=require('node:fs'),{spawn}=require('node:child_process');
    const proc=spawn('/usr/bin/setsid',['/opt/codex-adapter-node','-e',${JSON.stringify(child)}],
      {stdio:['ignore','pipe','pipe']});
    const timer=setTimeout(()=>{proc.kill('SIGKILL');process.exit(4)},4000);
    proc.stdout.once('data',data=>{
      const inner=JSON.parse(data.toString());
      const s=fs.readFileSync('/proc/self/stat','utf8');
      const f=s.slice(s.lastIndexOf(') ')+2).trim().split(/\\s+/);
      const own={ns:fs.readlinkSync('/proc/self/ns/pid'),pgrp:Number(f[2])};
      proc.once('exit',()=>{clearTimeout(timer);console.log(JSON.stringify({own,inner}));});
      proc.kill('SIGTERM');
    });
    proc.once('error',()=>{clearTimeout(timer);process.exit(5)});`;
  const args = codexSandboxArgs({ root: closure, node: process.execPath, auth },
    ['/opt/acp-writer-scope-gate', '/opt/codex-adapter-node', '-e', target]);
  const result = spawnSync('/usr/bin/bwrap', args, {
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    input: Buffer.from([0x01]), encoding: 'utf8', timeout: 7000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.ok(result.stdout.startsWith(READY));
  const observed = JSON.parse(result.stdout.slice(READY.length));
  assert.equal(observed.inner.ns, observed.own.ns);
  assert.notEqual(observed.inner.pgrp, observed.own.pgrp);
});

test('the installed Codex sandbox reaches the gate before its synthetic target', async t => {
  const closure = path.join(root, 'closure');
  await mkdir(path.join(closure, 'node_modules'), { recursive: true });
  await copyFile(gate, path.join(closure, 'scope-gate'));
  await chmod(path.join(closure, 'scope-gate'), 0o755);
  const auth = path.join(root, 'synthetic-auth');
  await writeFile(auth, '{}');
  const target = "console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:'immediate'}))";
  const args = codexSandboxArgs({ root: closure, node: process.execPath, auth },
    ['/opt/acp-writer-scope-gate', '/opt/codex-adapter-node', '-e', target]);
  args.splice(args.indexOf('--'), 0, '--info-fd', '3');
  const child = spawn('/usr/bin/bwrap', args, {
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '', info = '';
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length >= READY.length) {
        if (!stdout.startsWith(READY)) reject(Error('invalid gate ready frame'));
        else resolve();
      }
    });
    child.once('error', reject);
    child.once('exit', () => { if (stdout.length < READY.length) reject(Error('gate exited before ready')); });
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const infoReady = new Promise((resolve, reject) => {
    child.stdio[3].on('data', chunk => {
      info += chunk;
      try { resolve(JSON.parse(info)); } catch { /* wait for the complete frame */ }
    });
    child.stdio[3].once('end', () => {
      try { resolve(JSON.parse(info)); } catch { reject(Error('invalid bubblewrap info frame')); }
    });
    child.stdio[3].once('error', reject);
  });
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    const [, details] = await Promise.all([ready, infoReady]);
    // The target has not received a release byte and cannot yet emit its frame.
    assert.equal(stdout, READY);
    const reportedPid = details['child-pid'];
    assert.ok(Number.isSafeInteger(reportedPid) && reportedPid > 1, 'bubblewrap did not report a host child PID');
    const status = await readFile(`/proc/${reportedPid}/status`, 'utf8');
    const namespacePids = status.match(/^NSpid:\s*([0-9\s]+)$/mu)?.[1].trim().split(/\s+/u).map(Number);
    assert.ok(namespacePids?.length >= 2, 'reported child lacks a nested PID-namespace identity');
    const namespace = await readlink(`/proc/${reportedPid}/ns/pid`);
    assert.notEqual(namespace, await readlink('/proc/self/ns/pid'));
    const procStat = await readFile(`/proc/${reportedPid}/stat`, 'utf8');
    const startTicks = procStat.slice(procStat.lastIndexOf(') ') + 2).trim().split(/\s+/u)[19];
    assert.match(startTicks, /^[0-9]+$/u);
    const reportedExe = await readlink(`/proc/${reportedPid}/exe`);
    const expectedGate = await stat(path.join(closure, 'scope-gate'));
    const reportedExecutable = await stat(`/proc/${reportedPid}/exe`);
    const reportedIsGate = expectedGate.dev === reportedExecutable.dev && expectedGate.ino === reportedExecutable.ino;
    const helpers = [];
    for (const pid of await scopedDescendants(reportedPid)) {
      const executable = await stat(`/proc/${pid}/exe`);
      if (executable.dev === expectedGate.dev && executable.ino === expectedGate.ino) helpers.push(pid);
    }
    assert.equal(helpers.length, 1, 'the observed namespace must contain exactly one gate helper');
    const helperPid = helpers[0];
    assert.equal(await readlink(`/proc/${helperPid}/ns/pid`), namespace);
    const helperStatus = await readFile(`/proc/${helperPid}/status`, 'utf8');
    const helperNamespacePids = helperStatus.match(/^NSpid:\s*([0-9\s]+)$/mu)?.[1].trim().split(/\s+/u).map(Number);
    assert.ok(helperNamespacePids?.length >= 2);
    const helperStat = await readFile(`/proc/${helperPid}/stat`, 'utf8');
    const helperFields = helperStat.slice(helperStat.lastIndexOf(') ') + 2).trim().split(/\s+/u);
    const helperStart = helperFields[19];
    assert.match(helperStart, /^[0-9]+$/u);
    const outerStat = await readFile(`/proc/${child.pid}/stat`, 'utf8');
    const outerFields = outerStat.slice(outerStat.lastIndexOf(') ') + 2).trim().split(/\s+/u);
    assert.equal(Number(outerFields[2]), child.pid, 'outer Bubblewrap must own its detached process group');
    assert.equal(Number(helperFields[2]), child.pid, 'gate helper left the transport process group');
    t.diagnostic(`reported namespace ${namespace}; namespace PID ${namespacePids.at(-1)}; ` +
      `start ticks ${startTicks}; reported executable ${reportedExe}; reported process is gate: ${reportedIsGate}`);
    t.diagnostic(`gate namespace PID ${helperNamespacePids.at(-1)}; gate start ticks ${helperStart}`);
    child.stdin.end(Buffer.from([0x01]));
    const [code, signal] = await closed;
    assert.equal(code, 0, `${stderr}; signal=${signal}`);
    assert.deepEqual(JSON.parse(stdout.slice(READY.length)),
      { jsonrpc: '2.0', id: 1, result: 'immediate' });
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await closed.catch(() => {});
    }
  }
});
