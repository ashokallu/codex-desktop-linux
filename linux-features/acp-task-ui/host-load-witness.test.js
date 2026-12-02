// Exercise the actual serialized bootstrap in a fresh Node process. These are
// source tests; Electron-main registerHooks capability remains separate proof.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const { execFileSync } = require('node:child_process');
const { hostLoaderSource } = require('./host-main-bridge.js');

async function fixture(t, before = '') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-load-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'a.mjs'), 'export default "esm"');
  await fs.writeFile(path.join(root, 'b.cjs'), 'module.exports="cjs"');
  await fs.writeFile(path.join(root, 'c.json'), '{"value":"json"}');
  await fs.mkdir(path.join(root, 'node_modules/electron'), { recursive: true });
  await fs.writeFile(path.join(root, 'node_modules/electron/index.js'), 'exports.app={on(){},quit(){}}');
  await fs.writeFile(path.join(root, 'host-runtime.mjs'), `export function createAcpChildTaskRouter({loadWitness}) {
    return {route:async()=>loadWitness}; }`);
  const prelude = `const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),
    moduleApi=require('node:module'),{pathToFileURL}=require('node:url'),{createHash}=require('node:crypto');
    const root=${JSON.stringify(root)},sha=v=>createHash('sha256').update(v).digest('hex');
    process.env.CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR=root;`;
  return { root, run(body) {
    const file = path.join(root, 'entry.cjs');
    require('node:fs').writeFileSync(file, prelude + before + hostLoaderSource() +
      '\n(async()=>{await globalThis.__codexLinuxAcpHostRouteV1("setAcpStartupEnabled",{enabled:true});const w=await globalThis.__codexLinuxAcpHostRouteV1("w",{});' + body +
      '})().catch(e=>{console.error(e);process.exitCode=1});');
    return execFileSync(process.execPath, [file], { encoding: 'utf8', timeout: 20000 });
  } };
}

test('serialized bootstrap witnesses mixed ESM, CJS and JSON and preserves unrelated hook semantics', async t => {
  const f = await fixture(t);
  f.run(`const seen=[];const handle=moduleApi.registerHooks({load(u,c,next){seen.push(u);return next(u,c)}});
    for(const name of ['a.mjs','b.cjs','c.json']) {
      const url=pathToFileURL(path.join(root,name)).href;
      await import(url,name.endsWith('.json')?{with:{type:'json'}}:undefined);
      assert.equal(w.of(path.join(root,name)).sha256,sha(fs.readFileSync(path.join(root,name))));
    }
    assert.equal((await w.probe()).verified,true);const epoch=w.snapshot().epoch;
    handle.deregister();assert.ok(w.snapshot().epoch>epoch);assert.equal((await w.probe()).verified,true);
    const foreign=path.join(path.dirname(root),'unrelated-'+path.basename(root)+'.mjs');
    fs.writeFileSync(foreign,'export default 7');try{assert.equal((await import(pathToFileURL(foreign).href)).default,7);assert.equal(w.of(foreign),null);}finally{fs.unlinkSync(foreign)}
    assert.ok(seen.some(u=>u.endsWith('/a.mjs')));
    moduleApi.registerHooks=()=>{};assert.throws(()=>w.check(),/coordinator_replaced/);`);
});
test('cached-before-bootstrap modules and later transformed bytes cannot masquerade as fresh disk identity', async t => {
  const f = await fixture(t, 'require(path.join(root,"b.cjs"));');
  f.run(`await import(pathToFileURL(path.join(root,'b.cjs')).href);assert.equal(w.of(path.join(root,'b.cjs')),null);
    await import(pathToFileURL(path.join(root,'a.mjs')).href);const old=w.of(path.join(root,'a.mjs')).sha256;
    fs.writeFileSync(path.join(root,'a.mjs'),'export default "changed"');assert.notEqual(old,sha(fs.readFileSync(path.join(root,'a.mjs'))));
    const h=moduleApi.registerHooks({load(u,c,next){const result=next(u,c);return u.endsWith('/c.json')?{...result,source:'{"value":"transformed"}'}:result}});
    assert.equal((await import(pathToFileURL(path.join(root,'c.json')).href,{with:{type:'json'}})).default.value,'transformed');
    assert.notEqual(w.of(path.join(root,'c.json')).sha256,sha(fs.readFileSync(path.join(root,'c.json'))));h.deregister();
    assert.throws(()=>w.check(),/cached_before_bootstrap/);`);
});
test('failed evaluation never passes the import barrier and absent hook capability leaves ordinary routes usable', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, 'a.mjs'), 'throw Error("evaluation failed")');
  f.run(`await assert.rejects(import(pathToFileURL(path.join(root,'a.mjs')).href),/evaluation failed/);assert.ok(w.of(path.join(root,'a.mjs')));`);
  const g = await fixture(t, 'moduleApi.registerHooks=undefined;');
  g.run(`await import(pathToFileURL(path.join(root,'a.mjs')).href);assert.throws(()=>w.check(),/register_hooks_absent/);`);
});

test('ACP starts off without loading the host and preserves an existing turn when switched off', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-optin-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'node_modules/electron'), { recursive: true });
  await fs.writeFile(path.join(root, 'node_modules/electron/index.js'), 'exports.app={on(){},quit(){}}');
  await fs.writeFile(path.join(root, 'host-runtime.mjs'), `
    globalThis.fixtureLoads=(globalThis.fixtureLoads||0)+1;
    export function createAcpChildTaskRouter(options){globalThis.fixturePriority=options.startupPriorityKinds;globalThis.fixtureStart=options.startupStartedAt;globalThis.fixtureAcpControl=options.readAcpControlState;return {setAuthMaintenanceActive(active){globalThis.fixtureAuthActive=active;},disableAutopilotForAcpOff(generation){globalThis.fixtureDisabledGeneration=generation;},route:async(action,params)=>{
      if(action==='grantCommit'){
        if(params.defer)await new Promise(resolve=>{globalThis.releaseFixtureCommit=resolve});
        return {ok:true,json:{committed:true}};
      }
      if(action==='codexGrant')return {ok:true,json:{councilWorkflow:{selection:'selected'}}};
      return {ok:true,json:{action}};
    }}}`);
  const entry = path.join(root, 'entry.cjs');
  await fs.writeFile(entry, `const assert=require('node:assert/strict');
    process.env.CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR=${JSON.stringify(root)};
    process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT=${JSON.stringify(path.join(root, 'child-state'))};` + hostLoaderSource() + `
    (async()=>{
      const route=globalThis.__codexLinuxAcpHostRouteV1;
      assert.deepEqual((await route('acpStartupStatus',{})).json,{enabled:false,defaultEnabled:false,revision:0,chats:{}});
      const source={conversationId:'task',sourceThreadId:'task',sourceTurnId:'first',sourceHostId:'local'};
      process.env.CODEX_LINUX_ACP_SUPERVISOR='1';process.env.CODEX_LINUX_ACP_BACKGROUND_SESSIONS='1';
      assert.equal((await route('codexGrant',source)).code,'acp_background_state_unknown');
      assert.equal(globalThis.fixtureLoads,undefined);
      delete process.env.CODEX_LINUX_ACP_SUPERVISOR;delete process.env.CODEX_LINUX_ACP_BACKGROUND_SESSIONS;
      const off=await route('codexGrant',source);
      assert.equal(off.json.acpEnabled,false);assert.equal(off.json.councilWorkflow.executionMode,'main-executor');
      const changesOff=await route('codexGrantChanges',source);
      assert.equal(changesOff.json.acpEnabled,false);assert.equal(changesOff.json.changes.baseline,'unavailable');
      assert.equal(changesOff.json.grantsDispatchAuthority,false);
      assert.equal((await route('eligibleAgents',{})).ok,false);assert.equal(globalThis.fixtureLoads,undefined);
      assert.equal((await route('codexGrant',{...source,sourceThreadId:'other'})).ok,false);
      assert.equal((await route('codexGrantChanges',{...source,sourceThreadId:'other'})).ok,false);
      assert.equal((await route('codexGrant',{...source,sourceHostId:'remote'})).ok,false);
      assert.equal((await route('setAcpStartupEnabled',{enabled:true,priorityKinds:['pi','pi']})).ok,false);
      assert.deepEqual((await route('setAcpStartupEnabled',{enabled:true,priorityKinds:['pi','claude-code']})).json,{enabled:true,defaultEnabled:true,revision:1,chats:{}});
      assert.equal((await route('eligibleAgents',{})).ok,true);assert.equal(globalThis.fixtureLoads,1);
      assert.deepEqual(globalThis.fixturePriority,['pi','claude-code']);
      assert.ok(Number.isSafeInteger(globalThis.fixtureStart)&&globalThis.fixtureStart<=Date.now());
      assert.equal((await route('grantCommit',{threadId:'task',turnId:'first',agentConfigs:[{}]})).ok,true);
      assert.deepEqual((await route('setAcpStartupEnabled',{enabled:false})).json,{enabled:false,defaultEnabled:false,revision:2,chats:{}});
      assert.equal(globalThis.fixtureAuthActive,false);
      assert.deepEqual(globalThis.fixtureAcpControl(),{enabled:false,generation:1});
      assert.equal(globalThis.fixtureDisabledGeneration,1);
      assert.equal((await route('setAutopilotMode',{enabled:true})).ok,false);
      await assert.rejects(globalThis.__codexLinuxAcpCoreDispatchV1({tool:'acp_autopilot'},{}),/Autopilot/);
      assert.equal((await route('codexGrant',source)).json.councilWorkflow.selection,'selected');
      assert.equal((await route('codexGrant',source)).json.acpEnabled,false);
      assert.equal((await route('codexGrantChanges',source)).json.acpEnabled,false);
      assert.equal((await route('codexGrant',{...source,sourceTurnId:'second'})).json.acpEnabled,false);
      assert.equal((await route('codexSend',{})).ok,false);
      assert.equal((await route('codexRead',{})).ok,true);
      await route('setAcpStartupEnabled',{enabled:true});
      assert.deepEqual(globalThis.fixtureAcpControl(),{enabled:true,generation:1});
      const committing=route('grantCommit',{threadId:'task',turnId:'third',agentConfigs:[{}],defer:true});
      while(!globalThis.releaseFixtureCommit)await new Promise(resolve=>setImmediate(resolve));
      await route('setAcpStartupEnabled',{enabled:false});
      assert.equal((await route('codexGrant',{...source,sourceTurnId:'third'})).json.councilWorkflow.selection,'selected');
      globalThis.releaseFixtureCommit();await committing;
      assert.equal((await route('codexGrant',{...source,sourceTurnId:'third'})).json.councilWorkflow.selection,'selected');
      assert.equal(globalThis.fixtureLoads,1);
    })().catch(error=>{console.error(error);process.exitCode=1});`);
  execFileSync(process.execPath, [entry], { encoding: 'utf8', timeout: 20000 });
});
