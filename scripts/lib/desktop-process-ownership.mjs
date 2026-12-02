import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';

const health=createRequire(import.meta.url)('../../.codex/skills/codex-desktop-custom-build/scripts/check-runtime-health.js');
const identityKey=row=>JSON.stringify([row.pid,row.parentPid,row.startTicks,row.uid,row.executable,row.device,row.inode]);

// Builds write separate output trees and monitor any bundled code tools that
// are running, regardless of their parent process. Closed-runtime/install
// checks keep their caller-bound ownership requirement.
export function selectBuildRuntime(runningApp,{procRoot='/proc',roots=['/opt/rosterloom','/opt/codex-desktop','/opt/chatgpt','/usr/lib/chatgpt']}={}) {
  const guards=[];
  for(const root of roots) {
    if(!fs.existsSync(root))continue;
    const snapshot=health.inspectRuntime(root,procRoot);
    if(!snapshot.processes.length)continue;
    const codeTools=new Set(['node','node_repl'].map(name=>path.join(fs.realpathSync(root),'resources/cua_node/bin',name)));
    const cliOnly=snapshot.processes.every(row=>row.kind==='owned-helper'&&codeTools.has(row.executable));
    if(cliOnly) {
      guards.push({appRoot:root,requireRunning:false,mode:'code-tool-helpers'});
    } else {
      if(runningApp!==root)throw Error('BUILD_RUNNING_APP_GUARD_REQUIRED');
      // Monitor the app when present, but do not make the build depend on
      // whether its owner leaves the application running.
      guards.push({appRoot:root,requireRunning:false,mode:'desktop'});
    }
  }
  if(guards.length>1)throw Error('BUILD_MULTIPLE_RUNTIME_ROOTS');
  return guards[0]??(runningApp?{appRoot:runningApp,requireRunning:false,mode:'desktop'}:null);
}

export function assertDesktopClosed(appRoot,{procRoot='/proc',callerPid=process.pid}={}) {
  const root=fs.realpathSync(appRoot),snapshot=health.inspectRuntime(root,procRoot);
  if(!snapshot.processes.length)return {desktopClosed:true,cliOwnedHelpers:0};
  const codeTools=new Set(['node','node_repl'].map(name=>path.join(root,'resources/cua_node/bin',name)));
  if(snapshot.processes.some(row=>row.kind!=='owned-helper'||!codeTools.has(row.executable)))
    throw Error('BUILD_OWNER_MUST_CLOSE_APP_FIRST');
  const identities=new Map();
  function readIdentity(pid) {
    if(!Number.isSafeInteger(pid)||pid<1)throw Error('BUILD_CLOSED_RUNTIME_UNVERIFIED');
    try {
      const dir=path.join(procRoot,String(pid)),owner=fs.lstatSync(dir);
      if(!owner.isDirectory()||owner.isSymbolicLink())throw Error('unsafe process directory');
      const stat=health.parseProcStat(fs.readFileSync(path.join(dir,'stat'),'utf8'));
      const executable=fs.realpathSync(path.join(dir,'exe')),image=fs.statSync(path.join(dir,'exe'));
      return {pid,parentPid:stat.parentPid,startTicks:stat.startTicks,uid:owner.uid,
        executable,device:image.dev,inode:image.ino};
    } catch { throw Error('BUILD_CLOSED_RUNTIME_UNVERIFIED'); }
  }
  const load=pid=>{if(!identities.has(pid))identities.set(pid,readIdentity(pid));return identities.get(pid);};
  function nativeCli(row,uid) {
    if(path.basename(row.executable)!=='codex'||row.executable.startsWith(root+path.sep))return false;
    const fd=fs.openSync(row.executable,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try {
      const st=fs.fstatSync(fd),magic=Buffer.alloc(4);
      return st.isFile()&&[0,uid].includes(st.uid)&&!(st.mode&0o022)&&Boolean(st.mode&0o111)&&
        st.dev===row.device&&st.ino===row.inode&&fs.readSync(fd,magic,0,4,0)===4&&magic.equals(Buffer.from([0x7f,0x45,0x4c,0x46]));
    } finally { fs.closeSync(fd); }
  }
  const caller=load(callerPid),seen=new Set();let cursor=caller,cli=null;
  for(let depth=0;depth<64;depth++) {
    if(seen.has(cursor.pid)||cursor.uid!==caller.uid)break;
    seen.add(cursor.pid);
    if(cursor.executable.startsWith(root+path.sep)&&!codeTools.has(cursor.executable))break;
    if(nativeCli(cursor,caller.uid)){cli=cursor;break;}
    if(cursor.parentPid<1||cursor.parentPid===cursor.pid)break;
    cursor=load(cursor.parentPid);
  }
  if(!cli)throw Error('BUILD_EXTERNAL_CLI_OWNER_UNVERIFIED');
  for(const row of snapshot.processes) {
    const current=load(row.pid);
    if(current.startTicks!==row.startTicks||current.parentPid!==row.parentPid||current.executable!==row.executable)
      throw Error('BUILD_CLOSED_RUNTIME_CHANGED');
    const chain=new Set();cursor=current;
    while(cursor.pid!==cli.pid) {
      if(chain.has(cursor.pid)||chain.size>=64||cursor.uid!==caller.uid||!codeTools.has(cursor.executable))
        throw Error('BUILD_EXTERNAL_CLI_OWNER_UNVERIFIED');
      chain.add(cursor.pid);cursor=load(cursor.parentPid);
    }
    if(identityKey(cursor)!==identityKey(cli))throw Error('BUILD_CLOSED_RUNTIME_CHANGED');
  }
  // A shared executable path does not prove ownership: bind both process chains.
  for(const[pid,before]of identities)if(identityKey(readIdentity(pid))!==identityKey(before))
    throw Error('BUILD_CLOSED_RUNTIME_CHANGED');
  return {desktopClosed:true,cliOwnedHelpers:snapshot.processes.length,externalCliPid:cli.pid};
}
