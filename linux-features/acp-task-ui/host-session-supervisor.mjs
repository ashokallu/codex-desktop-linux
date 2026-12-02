// Experimental Linux supervisor. Opt-in only; no automatic provider replay.
// The authenticated Desktop client is trusted. Confined agents must not mount
// this private directory. Production detach qualification remains per route.
import net from 'node:net';
import { promises as fs, createReadStream } from 'node:fs';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { safeDirectory, readFileBounded, publishFile, withJournalLock } from './child-task-journal.mjs';
const MAX_FRAME = 2 * 1024 * 1024;
const READ_ACTIONS = new Set(['read','list','codexRead','codexList','eligibleAgents','codexGrant']);
const proof = (key, nonce, clientNonce, buildId) => createHmac('sha256', key).update(JSON.stringify([nonce,clientNonce,buildId])).digest('hex');
function send(socket, value) {
  try {
    const frame = JSON.stringify(value) + '\n';
    if (socket.destroyed || Buffer.byteLength(frame) > MAX_FRAME || socket.writableLength > 4 * MAX_FRAME) throw new Error('Supervisor frame/backpressure limit');
    socket.write(frame); return true;
  } catch { socket.destroy(); return false; }
}

function receive(socket, onFrame) {
  let buffer = Buffer.alloc(0);
  socket.on('data', (data) => {
    buffer = Buffer.concat([buffer, data]);
    if (buffer.length > MAX_FRAME) { socket.destroy(new Error('Supervisor input exceeds frame bound')); return; }
    for (;;) {
      const end = buffer.indexOf(10); if (end < 0) break;
      const frame = buffer.subarray(0,end); buffer = buffer.subarray(end+1);
      try { onFrame(JSON.parse(frame)); } catch { socket.destroy(new Error('Invalid supervisor frame')); return; }
    }
  });
}
async function privateDirectory(dir) {
  await safeDirectory(dir); const stat = await fs.lstat(dir);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Supervisor directory must be private and owner-controlled');
}
export async function supervisorBuildId(featureDir) {
  const hash = createHash('sha256');
  const visit = async (dir) => {
    for (const entry of (await fs.readdir(dir, {withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))) {
      const file = path.join(dir,entry.name);
      if (entry.isSymbolicLink()) throw new Error('Supervisor feature closure contains a symlink');
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile() && !entry.name.includes('.test.')) {
        hash.update(path.relative(featureDir,file) + '\0' + (await fs.stat(file)).size + '\0');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
      }
    }
  };
  await visit(featureDir); return hash.digest('hex');
}
export async function startSessionSupervisor({ directory, buildId, router, allowBackground = false,
  retentionMs = null, initialConnectMs = 120_000 } = {}) {
  await privateDirectory(directory);
  if (!/^[a-f0-9]{64}$/.test(buildId ?? '') || typeof router?.route !== 'function' || typeof router?.shutdown !== 'function' ||
      (retentionMs !== null && (!Number.isInteger(retentionMs) || retentionMs < 1 || retentionMs > 2_147_483_647)) ||
      !Number.isInteger(initialConnectMs) || initialConnectMs < 1 || initialConnectMs > 120_000) throw new TypeError('Invalid supervisor configuration');
  const generations = new Set((await fs.readdir(directory)).map(name => /^([a-f0-9-]{36})\.(key|terminal\.json)$/.exec(name)?.[1]).filter(Boolean));
  if (generations.size >= 128) throw new Error('Supervisor generation evidence limit reached; archive records before starting another generation');
  const id = randomUUID(); const socketPath = path.join(directory, `${id}.sock`);
  if (Buffer.byteLength(socketPath) > 100) throw new Error('Supervisor socket path is too long; use a short private runtime directory');
  const key = randomBytes(32); const keyPath = path.join(directory,`${id}.key`);
  await publishFile(keyPath,key);
  const sockets = new Set(); let stopped = false, stopping = null, authenticatedCount = 0, authClients = 0;
  let idleTimer;
  const server = net.createServer((socket) => {
    socket.on('error',()=>{}); sockets.add(socket);
    const nonce = randomBytes(32).toString('hex'); let authenticated = false, compatible = false, active = 0;
    const timer = setTimeout(()=>socket.destroy(),5000);
    send(socket,{type:'challenge',nonce,buildId});
    receive(socket,(message)=> {
      if (!authenticated) {
        const expected = proof(key,nonce,message.clientNonce,message.buildId);
        if (message.type !== 'authenticate' || !/^[a-f0-9]{64}$/.test(message.clientNonce ?? '') ||
            !/^[a-f0-9]{64}$/.test(message.proof ?? '') || !timingSafeEqual(Buffer.from(expected),Buffer.from(message.proof))) { socket.destroy(); return; }
        authenticated = true; authenticatedCount++; compatible = message.buildId === buildId; clearTimeout(timer); clearTimeout(idleTimer);
        if (compatible && ++authClients === 1) router.setAuthMaintenanceActive?.(true);
        send(socket,{type:'ready',compatible,background:allowBackground,available:router.available !== false}); return;
      }
      if (!Number.isSafeInteger(message.id) || message.id < 1 || typeof message.action !== 'string' || active >= 64 || stopped) { socket.destroy(); return; }
      if (message.action === '$detach') {
        Promise.resolve().then(()=>router.prepareDetach?.()).then((checkpoint)=> {
          send(socket,{id:message.id,result:{ok:checkpoint?.durable === true,
            detached:allowBackground && checkpoint?.durable === true, durable:checkpoint?.durable === true,
            generationId:id, ...(checkpoint?.durable ? {} : {error:'Durable detach checkpoint was not confirmed'})}});
          if (checkpoint?.durable === true) socket.end();
        }).catch(()=>send(socket,{id:message.id,result:{ok:false,detached:false,error:'Durable detach failed'}})); return;
      }
      if (message.action === '$drain') { Promise.resolve().then(()=>router.shutdown()).then(result=>send(socket,{id:message.id,result}),()=>socket.destroy()); return; }
      if (message.action === '$stop') { send(socket,{id:message.id,result:{ok:true,stopping:true}}); void stop().catch(()=>{}); return; }
      if (!compatible && !READ_ACTIONS.has(message.action)) { send(socket,{id:message.id,result:{ok:false,error:'Supervisor bytes differ; drain this generation before sending new work'}}); return; }
      // Experimental supervision cannot become a new repository write route.
      if ((['send','commitOwnerDirectSend'].includes(message.action) && message.params?.targetMode !== 'read-only') ||
          (message.params?.targetMode && message.params.targetMode !== 'read-only')) {
        send(socket,{id:message.id,result:{ok:false,error:'Supervised sessions currently support read-only work only'}}); return;
      }
      active++;
      Promise.resolve().then(()=>router.route(message.action,message.params ?? {})).then((result)=> {
        if (!socket.destroyed) send(socket,{id:message.id,result});
      },(error)=> { if (!socket.destroyed) send(socket,{id:message.id,result:{ok:false,error:String(error?.message ?? error)}}); })
        .catch(()=>socket.destroy()).finally(()=>active--);
    });
    socket.once('close',()=> {
      clearTimeout(timer); sockets.delete(socket);
      if (authenticated) authenticatedCount--;
      if (authenticated && compatible && --authClients === 0) router.setAuthMaintenanceActive?.(false);
      if (authenticated && authenticatedCount === 0 && !stopped) {
        clearTimeout(idleTimer);
        if (!allowBackground) void stop().catch(()=>{});
        else if (retentionMs !== null) idleTimer = setTimeout(()=>void stop().catch(()=>{}),retentionMs);
      }
    });
  });
  server.on('error',()=>{});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,resolve)});
  await fs.chmod(socketPath,0o600);
  idleTimer = setTimeout(()=>void stop().catch(()=>{}),initialConnectMs);
  async function stop() {
    if (stopping) return stopping;
    stopped = true; clearTimeout(idleTimer);
    stopping = (async()=> {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve)=>server.close(resolve));
      let cleanup;
      try { cleanup = await router.shutdown(); } catch (error) { cleanup = {confirmedEmpty:false,error:String(error?.message ?? error)}; }
      // Keep failed cleanup visible; never label an uncertain process reaped.
      await publishFile(path.join(directory,`${id}.terminal.json`),JSON.stringify({id,buildId,cleanup}),{replace:true});
      await fs.unlink(socketPath).catch((error)=>{if(error.code!=='ENOENT')throw error});
      await fs.unlink(keyPath).catch((error)=>{if(error.code!=='ENOENT')throw error});
      return cleanup;
    })();
    return stopping;
  }
  return { descriptor:{schema:1,id,socketPath,keyPath,buildId,pid:process.pid},stop };
}
export async function connectSessionSupervisor(descriptor,{buildId=descriptor.buildId,timeoutMs=120_000,clock={}}={}) {
  await privateDirectory(path.dirname(descriptor.socketPath));
  if (path.dirname(descriptor.keyPath) !== path.dirname(descriptor.socketPath) ||
      path.basename(descriptor.keyPath) !== `${descriptor.id}.key` || path.basename(descriptor.socketPath) !== `${descriptor.id}.sock`) throw new Error('Supervisor descriptor path mismatch');
  const stat = await fs.lstat(descriptor.keyPath);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Supervisor key permissions are unsafe');
  const key = await readFileBounded(descriptor.keyPath,32);
  if (key.length !== 32) throw new Error('Invalid supervisor key');
  const socket = net.createConnection(descriptor.socketPath); const pending = new Map(); let nextId = 0, readyState;
  const scheduleCall = clock.schedule ?? setTimeout, cancelCall = clock.cancel ?? clearTimeout;
  const ready = new Promise((resolve,reject)=> {
    const timer=setTimeout(()=>{socket.destroy();reject(new Error('Supervisor authentication timed out'))},5000);
    socket.once('error',(error)=>{clearTimeout(timer);reject(error)});
    socket.once('close',()=>{clearTimeout(timer);reject(new Error('Supervisor disconnected during authentication'))});
    receive(socket,(message)=> {
      if (message.type==='challenge') {
        const clientNonce=randomBytes(32).toString('hex');
        send(socket,{type:'authenticate',buildId,clientNonce,proof:proof(key,message.nonce,clientNonce,buildId)});
      } else if(message.type==='ready') {clearTimeout(timer);readyState=message;resolve();}
      else {
        const call=pending.get(message.id);if(!call)return;
        pending.delete(message.id);if(call.timer!==null)cancelCall(call.timer);call.resolve(message.result);
      }
    });
  });
  socket.on('error',()=>{});
  socket.on('close',()=>{for(const call of pending.values()){if(call.timer!==null)cancelCall(call.timer);call.reject(new Error('Supervisor disconnected; delivery is uncertain. Read durable child state before any new request.'));}pending.clear();});
  await ready;
  function route(action,params={}) {
    if(socket.destroyed || pending.size>=64) return Promise.reject(new Error('Supervisor unavailable or request bound exceeded'));
    return new Promise((resolve,reject)=> {
      const id=++nextId;
      // A send can legitimately take hours. Only the socket closing, explicit
      // cancellation or the actual result ends that wait.
      const timer=['send','codexSend'].includes(action) ? null :
        scheduleCall(()=>{pending.delete(id);reject(new Error('Supervisor request timed out; do not replay an uncertain operation'));},timeoutMs);
      pending.set(id,{resolve,reject,timer});
      try {if(!send(socket,{id,action,params}))throw new Error('Supervisor delivery failed; outcome uncertain');} catch(error){if(timer!==null)cancelCall(timer);pending.delete(id);reject(error);}
    });
  }
  return Object.freeze({available:readyState.available,host:null,supervised:true,compatible:readyState.compatible,
    route,async shutdown(){const result=await route(readyState.background ? '$detach' : '$drain');if(result?.detached === true || result?.confirmedEmpty === true || result?.confirmedDrainedWithHostHolds === true)socket.end();return result;},
    async stop(){try{return await route('$stop')}finally{socket.end()}},disconnect(){socket.destroy()}});
}

// Bootstrap uses a private, short XDG runtime path. Kernel lock prevents two
// Desktop clients from starting competing supervisors for the same state root.
export async function getSessionSupervisor({featureDir,rootDir,nodePath='/usr/bin/node',allowBackground=false,enableAuthRefresh=false,paceDesktopStartup=false,
  projectRoot=null,startupPriorityKinds=[],env=process.env}={}) {
  if (!path.isAbsolute(nodePath)) throw new Error('Supervisor requires an absolute Node executable');
  const key=createHash('sha256').update(rootDir).digest('hex').slice(0,16);
  const runtime=env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`;
  const directory=path.join(runtime,`acp-${key}`); await privateDirectory(directory);
  const buildId=await supervisorBuildId(featureDir);
  return withJournalLock(directory,async()=> {
    const registry=path.join(directory,'current.json');
    try {
      const descriptor=JSON.parse(await readFileBounded(registry,4096));
      return await connectSessionSupervisor(descriptor,{buildId});
    } catch(error) {
      if (!['ENOENT','ECONNREFUSED'].includes(error.code)) throw error;
      // Never remove a possibly-live socket or re-send a previous request.
      // A new daemon gets new socket/key paths; old terminal records survive.
    }
    const child=spawn(nodePath,[fileURLToPath(import.meta.url),'--serve',JSON.stringify({directory,buildId,featureDir,rootDir,allowBackground,enableAuthRefresh,paceDesktopStartup,projectRoot,startupPriorityKinds})],
      {detached:true,stdio:['ignore','pipe','ignore'],env:{...env,ELECTRON_RUN_AS_NODE:'1'}});
    const exited = new Promise(resolve => child.once('close',resolve));
    try {
      const descriptor=await new Promise((resolve,reject)=> {
        let buffer='';const timer=setTimeout(()=>reject(new Error('Supervisor startup timed out')),120_000);
        child.once('error',(error)=>{clearTimeout(timer);reject(error)});
        child.once('exit',()=>{clearTimeout(timer);reject(new Error('Supervisor exited before readiness'))});
        child.stdout.on('data',(data)=>{buffer+=data;if(buffer.length>4096){clearTimeout(timer);reject(new Error('Invalid supervisor readiness'));return;}if(buffer.includes('\n')){clearTimeout(timer);try{resolve(JSON.parse(buffer.trim()))}catch(error){reject(error)}}});
      });
      await publishFile(registry,JSON.stringify(descriptor),{replace:true});
      const client = await connectSessionSupervisor(descriptor,{buildId});
      child.stdout.destroy();child.unref();return client;
    } catch (error) {
      // This fresh daemon has received no work. Reap our exact startup child
      // before returning failure; never start an in-process fallback writer.
      child.kill('SIGTERM');
      let timer;
      await Promise.race([exited,new Promise(resolve=>{timer=setTimeout(resolve,2500)})]);clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;child.stdout.destroy();throw error;
    }
  });
}
if (process.argv[2]==='--serve' && path.resolve(process.argv[1] ?? '')===fileURLToPath(import.meta.url)) {
  const options=JSON.parse(process.argv[3]);
  const {createAcpChildTaskRouter}=await import(pathToFileURL(path.join(options.featureDir,'host-runtime.mjs')).href);
  const router=await createAcpChildTaskRouter({featureDir:options.featureDir,rootDir:options.rootDir,supervisorInternal:true,
    projectRoot:options.projectRoot ?? null,startupPriorityKinds:options.startupPriorityKinds,enableAuthRefresh:options.enableAuthRefresh===true,
    paceDesktopStartup:options.paceDesktopStartup===true});
  const server=await startSessionSupervisor({...options,router});
  process.stdout.write(JSON.stringify(server.descriptor)+'\n');
  const stop=()=>void server.stop().then(()=>{process.exitCode=0},()=>{process.exitCode=1});
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
}
