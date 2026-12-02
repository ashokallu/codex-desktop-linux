import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { startSessionSupervisor, connectSessionSupervisor, supervisorBuildId, getSessionSupervisor } from './host-session-supervisor.mjs';
const buildId='a'.repeat(64);
const running=new Map();
async function fixture(t) {
  const directory=await fs.mkdtemp('/tmp/acps-');
  t.after(async()=>{await running.get(directory)?.stop();await fs.rm(directory,{recursive:true,force:true})});return directory;
}
test('authenticated reconnect retains exact state without replay; stale builds cannot dispatch',async(t)=>{
  const directory=await fixture(t);let calls=0,shutdowns=0;
  const server=await startSessionSupervisor({directory,buildId,allowBackground:true,router:{prepareDetach:async()=>({durable:true}),available:true,
    route:async(action)=>{if(action==='codexSend')calls++;return{ok:true,calls}},shutdown:async()=>{shutdowns++;return{confirmedEmpty:true}}}});
  running.set(directory,server);
  const first=await connectSessionSupervisor(server.descriptor);
  assert.equal((await first.route('codexSend')).calls,1);await first.shutdown();
  const next=await connectSessionSupervisor(server.descriptor);
  assert.equal((await next.route('read')).calls,1);assert.equal(shutdowns,0);
  const stale=await connectSessionSupervisor(server.descriptor,{buildId:'b'.repeat(64)});
  assert.equal(stale.compatible,false);assert.equal((await stale.route('codexSend')).ok,false);
  assert.equal((await stale.route('read')).calls,1);
  assert.equal((await next.route('send',{targetMode:'isolated-worktree'})).ok,false);
  assert.equal((await next.route('send',{request:{targetMode:'isolated-worktree'}})).ok,false);
  await stale.shutdown();await next.shutdown();
});
test('bad HMAC cannot invoke router and private permissions are mandatory',async(t)=>{
  const directory=await fixture(t);let called=false;
  const server=await startSessionSupervisor({directory,buildId,allowBackground:true,router:{prepareDetach:async()=>({durable:true}),
    route:async()=>{called=true},shutdown:async()=>({confirmedEmpty:true})}});running.set(directory,server);
  const socket=net.createConnection(server.descriptor.socketPath);
  await new Promise((resolve,reject)=>{socket.on('error',reject);socket.once('data',()=>{
    socket.write(JSON.stringify({type:'authenticate',clientNonce:'0'.repeat(64),buildId,proof:'0'.repeat(64)})+'\n');});socket.once('close',resolve)});
  assert.equal(called,false);
  await fs.chmod(server.descriptor.keyPath,0o644);
  await assert.rejects(connectSessionSupervisor(server.descriptor),/permissions/);
});

test('only compatible Desktop clients maintain auth; the last disconnect pauses renewal', async t => {
  const directory = await fixture(t), events = [];
  let paused;
  const didPause = new Promise(resolve => { paused = resolve; });
  const server = await startSessionSupervisor({ directory, buildId, allowBackground: true,
    router: { available: true, prepareDetach: async () => ({ durable: true }),
      setAuthMaintenanceActive(active) { events.push(active); if (!active) paused(); },
      route: async () => ({ ok: true }), shutdown: async () => ({ confirmedEmpty: true }) } });
  running.set(directory, server);
  const first = await connectSessionSupervisor(server.descriptor);
  const second = await connectSessionSupervisor(server.descriptor);
  const stale = await connectSessionSupervisor(server.descriptor, { buildId: 'b'.repeat(64) });
  assert.deepEqual(events, [true]);
  await stale.shutdown(); await first.shutdown();
  assert.deepEqual(events, [true]);
  await second.shutdown(); await didPause;
  assert.deepEqual(events, [true, false]);
  const next = await connectSessionSupervisor(server.descriptor);
  assert.deepEqual(events, [true, false, true]); await next.shutdown();
});
test('bounded retention triggers confirmed router cleanup',async(t)=>{
  const directory=await fixture(t);let resolveCleanup;const cleaned=new Promise(resolve=>{resolveCleanup=resolve});
  const server=await startSessionSupervisor({directory,buildId,allowBackground:true,retentionMs:30,
    router:{prepareDetach:async()=>({durable:true}),route:async()=>({ok:true}),shutdown:async()=>{resolveCleanup();return{confirmedEmpty:true}}}});running.set(directory,server);
  const client=await connectSessionSupervisor(server.descriptor);await client.shutdown();await cleaned;
  assert.deepEqual(await server.stop(),{confirmedEmpty:true});
});

test('a long send has no supervisor request deadline and still returns its actual result', async t => {
  const directory = await fixture(t);
  let finishSend;
  const gate = new Promise(resolve => { finishSend = resolve; });
  const server = await startSessionSupervisor({ directory, buildId, allowBackground: true,
    router: { route: async action => action === 'codexSend' ? (await gate, { ok: true, completed: true }) : { ok: true },
      prepareDetach: async () => ({ durable: true }), shutdown: async () => ({ confirmedEmpty: true }) } });
  running.set(directory, server);
  const deadlines = [];
  const client = await connectSessionSupervisor(server.descriptor, { timeoutMs: 25,
    clock: { schedule: (fn, ms) => { deadlines.push({ fn, ms }); return deadlines.length; }, cancel: () => {} } });
  const pending = client.route('codexSend', { targetMode: 'read-only' });
  assert.deepEqual(deadlines, [], 'a model send has no absolute IPC deadline');
  const read = client.route('read');
  assert.equal(deadlines.at(-1).ms, 25, 'ordinary control requests keep their timeout');
  assert.equal((await read).ok, true);
  finishSend();
  assert.deepEqual(await pending, { ok: true, completed: true });
  await client.shutdown();
});

test('background retention can stay open until explicit shutdown', async t => {
  const directory = await fixture(t);
  let shutdowns = 0;
  const server = await startSessionSupervisor({ directory, buildId, allowBackground: true, retentionMs: null,
    router: { route: async () => ({ ok: true }), prepareDetach: async () => ({ durable: true }),
      shutdown: async () => { shutdowns++; return { confirmedEmpty: true }; } } });
  running.set(directory, server);
  const client = await connectSessionSupervisor(server.descriptor);
  await client.shutdown();
  await new Promise(resolve => setTimeout(resolve, 75));
  const reconnected = await connectSessionSupervisor(server.descriptor);
  assert.equal((await reconnected.route('read')).ok, true);
  assert.equal(shutdowns, 0);
  await reconnected.shutdown();
});

test('an explicit background retention can exceed eight hours', async t => {
  const directory = await fixture(t);
  const server = await startSessionSupervisor({ directory, buildId, allowBackground: true, retentionMs: 12 * 60 * 60_000,
    router: { route: async () => ({ ok: true }), prepareDetach: async () => ({ durable: true }),
      shutdown: async () => ({ confirmedEmpty: true }) } });
  running.set(directory, server);
  const client = await connectSessionSupervisor(server.descriptor);
  assert.equal((await client.shutdown()).detached, true);
  assert.deepEqual(await server.stop(), { confirmedEmpty: true });
});
test('supervisor process survives a client disconnect and stops explicitly',async(t)=>{
  const directory=await fixture(t);
  const moduleURL=new URL('./host-session-supervisor.mjs',import.meta.url).href;
  const code=`import {startSessionSupervisor} from ${JSON.stringify(moduleURL)};
    let count=0;const server=await startSessionSupervisor({directory:process.argv[1],buildId:${JSON.stringify(buildId)},allowBackground:true,
      router:{prepareDetach:async()=>({durable:true}),route:async(action)=>({ok:true,count:action==='codexSend'?++count:count}),shutdown:async()=>({confirmedEmpty:true})}});
    console.log(JSON.stringify(server.descriptor));process.once('SIGTERM',()=>void server.stop());`;
  const proc=spawn(process.execPath,['--input-type=module','-e',code,directory],{stdio:['ignore','pipe','pipe']});
  const exited=new Promise(resolve=>proc.once('exit',resolve));t.after(async()=>{proc.kill('SIGTERM');await exited});
  const descriptor=await new Promise((resolve,reject)=>{proc.once('error',reject);let text='';proc.stdout.on('data',chunk=>{text+=chunk;if(text.includes('\n'))resolve(JSON.parse(text.trim()))})});
  const client=await connectSessionSupervisor(descriptor);await client.route('codexSend');client.disconnect();
  const reopened=await connectSessionSupervisor(descriptor);assert.equal((await reopened.route('read')).count,1);
  await reopened.stop();await exited;
});
test('default foreground shutdown returns actual cleanup instead of a detach claim',async(t)=>{
  const directory=await fixture(t);const server=await startSessionSupervisor({directory,buildId,
    router:{prepareDetach:async()=>({durable:true}),route:async()=>({ok:true}),shutdown:async()=>({confirmedEmpty:true})}});running.set(directory,server);
  const client=await connectSessionSupervisor(server.descriptor);
  assert.deepEqual(await client.shutdown(),{confirmedEmpty:true});
});

test('foreground durable host hold disconnects after draining', async t => {
  const directory = await fixture(t);
  let paused;
  const didPause = new Promise(resolve => { paused = resolve; });
  const server = await startSessionSupervisor({ directory, buildId,
    router: { setAuthMaintenanceActive(active) { if (!active) paused(); }, route: async () => ({ ok: true }),
      shutdown: async () => ({ confirmedEmpty: false, confirmedDrainedWithHostHolds: true }) } });
  running.set(directory, server);
  const client = await connectSessionSupervisor(server.descriptor);
  const result = await client.shutdown();
  assert.equal(result.confirmedEmpty, false);
  assert.equal(result.confirmedDrainedWithHostHolds, true);
  await didPause;
});


test('unauthenticated sockets cannot extend the disconnected retention lease',async(t)=>{
  const directory=await fixture(t);let resolveCleanup;const cleaned=new Promise(resolve=>{resolveCleanup=resolve});
  const server=await startSessionSupervisor({directory,buildId,allowBackground:true,retentionMs:50,
    router:{prepareDetach:async()=>({durable:true}),route:async()=>({ok:true}),shutdown:async()=>{resolveCleanup();return{confirmedEmpty:true}}}});running.set(directory,server);
  const client=await connectSessionSupervisor(server.descriptor);await client.shutdown();
  const stranger=net.createConnection(server.descriptor.socketPath);stranger.on('error',()=>{});
  t.after(()=>stranger.destroy());
  await Promise.race([cleaned,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('Unauthenticated socket extended retention')),1000);cleaned.then(()=>clearTimeout(timer));})]);
  assert.deepEqual(await server.stop(),{confirmedEmpty:true});
});


test('detach refuses a failed checkpoint and shutdown exceptions produce honest terminal evidence',async(t)=>{
  const directory=await fixture(t);const server=await startSessionSupervisor({directory,buildId,allowBackground:true,
    router:{route:async()=>({ok:true}),prepareDetach:async()=>({durable:false}),shutdown:async()=>{throw new Error('cleanup unconfirmed')}}});running.set(directory,server);
  const client=await connectSessionSupervisor(server.descriptor);const result=await client.shutdown();
  assert.equal(result.detached,false);assert.equal(result.durable,false);assert.equal((await client.route('read')).ok,true);
  client.disconnect();const cleanup=await server.stop();assert.equal(cleanup.confirmedEmpty,false);
  const terminal=JSON.parse(await fs.readFile(directory+'/'+server.descriptor.id+'.terminal.json','utf8'));
  assert.equal(terminal.cleanup.confirmedEmpty,false);assert.match(terminal.cleanup.error,/cleanup unconfirmed/);
});
test('oversized router response disconnects one client without crashing the supervisor',async(t)=>{
  const directory=await fixture(t);const server=await startSessionSupervisor({directory,buildId,allowBackground:true,
    router:{route:async(action)=>action==='large'?{text:'x'.repeat(3*1024*1024)}:{ok:true},prepareDetach:async()=>({durable:true}),shutdown:async()=>({confirmedEmpty:true})}});running.set(directory,server);
  const client=await connectSessionSupervisor(server.descriptor);await assert.rejects(client.route('large'),/disconnected/);
  const next=await connectSessionSupervisor(server.descriptor);assert.equal((await next.route('read')).ok,true);await next.shutdown();
});


test('build identity includes nested shell and binary resources',async(t)=>{
  const directory=await fixture(t);await fs.mkdir(directory+'/nested');await fs.writeFile(directory+'/nested/helper.bin',Buffer.from([0,1,2]));
  const original=await supervisorBuildId(directory);await fs.writeFile(directory+'/nested/helper.bin',Buffer.from([0,1,3]));
  assert.notEqual(await supervisorBuildId(directory),original);
});
test('malformed startup readiness reaps the exact owned daemon even when TERM is ignored',async(t)=>{
  const directory=await fixture(t);const fake=directory+'/fake-node';const pidFile=directory+'/pid';const featureDir=directory+'/feature';await fs.mkdir(featureDir);
  await fs.writeFile(fake,'#!/usr/bin/node\nconst fs=require("node:fs");fs.writeFileSync('+JSON.stringify(pidFile)+',String(process.pid));process.on("SIGTERM",()=>{});console.log("invalid-json");setInterval(()=>{},1000);\n',{mode:0o700});
  await assert.rejects(getSessionSupervisor({featureDir,rootDir:directory+'/state',nodePath:fake,env:{...process.env,XDG_RUNTIME_DIR:directory}}));
  const pid=Number(await fs.readFile(pidFile,'utf8'));assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});
