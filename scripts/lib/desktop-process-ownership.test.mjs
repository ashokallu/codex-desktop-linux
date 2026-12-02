import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {assertDesktopClosed,selectBuildRuntime} from './desktop-process-ownership.mjs';

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'desktop-ownership-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const app=path.join(dir,'app'),proc=path.join(dir,'proc');
  const files={main:path.join(app,'ChatGPT'),codex:path.join(app,'resources/codex'),
    node:path.join(app,'resources/cua_node/bin/node'),repl:path.join(app,'resources/cua_node/bin/node_repl'),
    cli:path.join(dir,'native/bin/codex'),caller:path.join(dir,'tools/node'),unknown:path.join(app,'unknown-helper'),init:path.join(dir,'init')};
  for(const file of Object.values(files)){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,Buffer.from([0x7f,0x45,0x4c,0x46]),{mode:0o755});}
  fs.mkdirSync(proc);fs.writeFileSync(path.join(proc,'meminfo'),'MemAvailable: 10000000 kB\n');
  function add(pid,parent,exe,args=[]){
    const folder=path.join(proc,String(pid));fs.mkdirSync(folder);
    const fields=Array(52).fill('0');fields[0]='S';fields[1]=String(parent);fields[19]=String(pid+100);
    fs.writeFileSync(path.join(folder,'stat'),`${pid} (fixture) ${fields.join(' ')}\n`);
    fs.writeFileSync(path.join(folder,'status'),'VmRSS: 1 kB\n');
    fs.writeFileSync(path.join(folder,'cmdline'),[exe,...args,''].join('\0'));fs.symlinkSync(exe,path.join(folder,'exe'));
  }
  add(1,0,files.init);add(100,1,files.cli);add(300,100,files.caller);
  return {app,proc,files,add,run:()=>assertDesktopClosed(app,{procRoot:proc,callerPid:300})};
}
function helpers(f){f.add(200,100,f.files.node);f.add(201,200,f.files.repl);}

test('a detached build accounts for code helpers without requiring Desktop',t=>{
  const f=fixture(t);helpers(f);
  assert.deepEqual(selectBuildRuntime(null,{roots:[f.app],procRoot:f.proc}),
    {appRoot:f.app,requireRunning:false,mode:'code-tool-helpers'});
  const file=path.join(f.proc,'300/stat');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('(fixture) S 100 ','(fixture) S 1 '));
  assert.throws(f.run,/OWNER_UNVERIFIED/,'The closed-runtime caller check remains strict');
});
test('build monitoring does not require code helpers to share a trusted CLI owner',t=>{
  const f=fixture(t);helpers(f);fs.writeFileSync(f.files.cli,'#!/bin/sh\n');
  f.add(202,999,f.files.node);
  assert.deepEqual(selectBuildRuntime(null,{roots:[f.app],procRoot:f.proc}),
    {appRoot:f.app,requireRunning:false,mode:'code-tool-helpers'});
  assert.throws(f.run,/OWNER_UNVERIFIED/,'The installation check still requires verified ownership');
});
test('a build monitors Desktop when present without requiring it to stay open',t=>{
  const f=fixture(t);f.add(400,1,f.files.main);
  assert.throws(()=>selectBuildRuntime(null,{roots:[f.app],procRoot:f.proc}),/RUNNING_APP_GUARD_REQUIRED/);
  assert.deepEqual(selectBuildRuntime(f.app,{roots:[f.app],procRoot:f.proc}),
    {appRoot:f.app,requireRunning:false,mode:'desktop'});
  fs.rmSync(path.join(f.proc,'400'),{recursive:true});
  assert.deepEqual(selectBuildRuntime(f.app,{roots:[f.app],procRoot:f.proc}),
    {appRoot:f.app,requireRunning:false,mode:'desktop'});
});

test('no app processes requires no external CLI exception',t=>{const f=fixture(t);assert.deepEqual(f.run(),{desktopClosed:true,cliOwnedHelpers:0});});
test('code tools sharing the caller external native CLI are not Desktop processes',t=>{
  const f=fixture(t);helpers(f);assert.equal(f.run().cliOwnedHelpers,2);assert.equal(f.run().externalCliPid,100);
});
for(const[type,args]of Object.entries({main:[],renderer:['--type=renderer'],helper:['--type=utility']}))
  test('live '+type+' blocks even when CLI-owned code tools also exist',t=>{
    const f=fixture(t);helpers(f);f.add(400,1,f.files.main,args);assert.throws(f.run,/CLOSE_APP/);
  });
test('bundled Codex retains the shared-profile guard',t=>{const f=fixture(t);helpers(f);f.add(400,1,f.files.codex);assert.throws(f.run,/CLOSE_APP/);});
test('unknown packaged helpers remain blocking',t=>{const f=fixture(t);helpers(f);f.add(400,1,f.files.unknown);assert.throws(f.run,/CLOSE_APP/);});
test('a helper owned by another CLI is not the caller helper',t=>{
  const f=fixture(t);f.add(101,1,f.files.cli);f.add(200,101,f.files.node);assert.throws(f.run,/OWNER_UNVERIFIED/);
});
test('a terminal caller cannot silently adopt unrelated CLI helpers',t=>{
  const f=fixture(t);helpers(f);const file=path.join(f.proc,'300/stat');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('(fixture) S 100 ','(fixture) S 1 '));assert.throws(f.run,/OWNER_UNVERIFIED/);
});
test('a same-name script cannot impersonate the native CLI',t=>{
  const f=fixture(t);helpers(f);fs.writeFileSync(f.files.cli,'#!/bin/sh\n');assert.throws(f.run,/OWNER_UNVERIFIED/);
});
test('a group/world-writable CLI image cannot establish ownership',t=>{
  const f=fixture(t);helpers(f);fs.chmodSync(f.files.cli,0o777);assert.throws(f.run,/OWNER_UNVERIFIED/);
});
test('unknown helper ancestry remains blocking',t=>{
  const f=fixture(t);f.add(250,100,f.files.caller);f.add(200,250,f.files.node);assert.throws(f.run,/OWNER_UNVERIFIED/);
});
test('caller ancestry cycles remain blocking',t=>{
  const f=fixture(t);helpers(f);const file=path.join(f.proc,'300/stat');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('(fixture) S 100 ','(fixture) S 300 '));assert.throws(f.run,/OWNER_UNVERIFIED/);
});
test('PID reuse between inventory and ownership read is refused',t=>{
  const f=fixture(t);helpers(f);const read=fs.readFileSync,file=path.join(f.proc,'200/stat');let count=0;
  t.mock.method(fs,'readFileSync',(name,...args)=>{const bytes=read(name,...args);if(name===file&&++count>=2)return String(bytes).replace(' 300 ',' 999 ');return bytes;});
  assert.throws(f.run,/RUNTIME_CHANGED/);
});
test('helper reparenting during the ownership check is refused',t=>{
  const f=fixture(t);helpers(f);const read=fs.readFileSync,file=path.join(f.proc,'200/stat');let count=0;
  t.mock.method(fs,'readFileSync',(name,...args)=>{const bytes=read(name,...args);if(name===file&&++count>=3)return String(bytes).replace('(fixture) S 100 ','(fixture) S 999 ');return bytes;});
  assert.throws(f.run,/RUNTIME_CHANGED/);
});
