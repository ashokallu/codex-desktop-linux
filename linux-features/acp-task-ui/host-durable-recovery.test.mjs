import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
const modelOptions=[{id:'test-model',label:'Test',effortOptions:[{id:'high',label:'High'}]}];
const agentConfig={kind:'test-agent',modelId:'test-model',effortId:'high',catalogRevision:createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex'),runtimeRevision:'c'.repeat(64)};
async function fixture(t,{fail=false,text='answer',onEvidence=null,onProgress=null,onStatus=null,onOutputHold=null,afterOutput=null,omitOutputJob=false,sessionClosed=false,serializeOutput=false,agentProgress=null,turnComplete=true,usageCaptured=null,reportLocalWrite=false}={}) {
  const rootDir=await fs.mkdtemp(path.join(os.tmpdir(),'acp-durable-host-'));
  const storeFactory=options=>{
    const store=createChildTaskStore(options);
    return {...store,
      ...(onEvidence ? {appendEvidence:event=>onEvidence(event,()=>store.appendEvidence(event))} : {}),
      ...(onProgress ? {setProgress:args=>onProgress(args,()=>store.setProgress(args))} : {}),
      ...(onStatus ? {setStatus:args=>onStatus(args,()=>store.setStatus(args))} : {}),
      ...(onOutputHold ? {holdUnexpectedOutput:args=>onOutputHold(args,()=>store.holdUnexpectedOutput(args))} : {})};
  };
  const host=createAcpChildTaskHost({rootDir,storeFactory});
  t.after(async()=>{await host.shutdown();await fs.rm(rootDir,{recursive:true,force:true})});
  const streams=new Map(), unexpected=new Map(), progressCallbacks=new Map();let turn=0;const prompts=[];
  host.registerAgentAdapter({kind:'test-agent',label:'Test',
    admission:{admittedBy:'fixture',roleId:'test-readonly',evidence:'fixture only'},
    readOnlyRole:{admittedBy:'fixture',roleId:'test-readonly',evidence:'fixture only'},
    readinessCheck:async()=>({eligible:true,status:'ready',expectedVersion:'1',installedVersion:'1',expectedCliVersion:'1',installedCliVersion:'1',
      runtimeIdentityVerified:true,confinementVerified:true,runtimeRevision:agentConfig.runtimeRevision,modelOptions,
      modelDiscovery:{source:'acp-session-config',observedAt:new Date().toISOString()}}),
    discoverModelOptions:async()=>({refreshed:false}),resolveTarget:async()=>({target:'/workspace'}),
    createSession:async({childId,onOutputChunk,onUnexpectedOutput,onProgress:progress})=>{streams.set(childId,onOutputChunk);unexpected.set(childId,onUnexpectedOutput);progressCallbacks.set(childId,progress);return{sessionId:`session-${childId}`,connectionId:`conn-${childId}`,jobId:`core_${childId}:job-1`,provider:'test-agent',model:'test-model'}},
    sendMessage:async(request)=>{
      prompts.push(request.text);const promises=[];
      if(agentProgress)progressCallbacks.get(request.childId)(agentProgress);
      if(reportLocalWrite){await new Promise(resolve=>setTimeout(resolve,20));
        await request.onLocalWrite({method:'session/prompt',requestId:1,completed:true,observedAt:new Date().toISOString()});}
      for(let i=0;i<text.length;i+=10000){const output=omitOutputJob
        ? streams.get(request.childId)(text.slice(i,i+10000))
        : streams.get(request.childId)(text.slice(i,i+10000),request.jobId);
        if(serializeOutput)await output;else promises.push(output);}
      if(!serializeOutput)await Promise.all(promises);if(afterOutput)await afterOutput(request);if(fail)throw new Error('TRANSPORT_LOST');
      return{messages:[{messageId:`reply-${++turn}`,actor:'agent',text}],turnComplete,sessionClosed,
        ...(turnComplete ? {} : {terminalSummary:{outcome:'FAILED',completeness:'COMPLETE',reason:'REMOTE_ERROR'}}),
        ...(usageCaptured ? {usageCaptured} : {}),cleanupComplete:sessionClosed,nextJobId:`core_${request.childId}:job-${turn + 1}`};
    },cancel:async(request)=>({cancelled:true,reconciled:true,jobId:request.jobId,descendants:[]}),shutdown:async()=>({confirmedEmpty:true,cleanedChildIds:[...streams.keys()]})});
  const base={conversationId:'parent',agentKind:'test-agent',targetMode:'read-only',agentConfig,acknowledgedDirectBranch:false};
  async function send(params={}){const request={...base,message:'Investigate',...params};const grant=await host.commitOwnerDirectSend(request);assert.equal(grant.ok,true,grant.error);return host.send({...request,ownerDirectToken:grant.json.ownerDirectToken})}
  async function sendCodex() {
    const selection={conversationId:'parent',agentKinds:['test-agent'],agentConfigs:[agentConfig]};
    const prepared=await host.prepareGrant(selection);assert.equal(prepared.ok,true,prepared.error);
    const committed=await host.grantCommit({...selection,threadId:'parent',turnId:'turn',intentId:prepared.json.intentId});
    assert.equal(committed.ok,true,committed.error);
    return host.codexSend({conversationId:'parent',sourceThreadId:'parent',sourceTurnId:'turn',sourceHostId:'local',
      sourceCallId:'progress-test',agentKind:'test-agent',modelId:'test-model',effortId:'high',targetMode:'read-only',
      message:'Investigate',completion:'settled',intentId:'progress-intent'});
  }
  return{host,rootDir,base,send,sendCodex,prompts,streams,unexpected};
}

test('a long native tool title does not discard an answered turn', async t => {
  let saved;
  const f = await fixture(t, { agentProgress: { kind:'tool-call', title:'Search ' + 'x'.repeat(300),
    status:'in_progress', observedAt:'invalid' }, onProgress: async (args, persist) => {
      if(args.progress?.kind==='tool-call')saved=args.progress;
      return persist();
    } });
  const result = await f.send();
  assert.equal(result.ok, true, result.error);
  assert.equal(saved.title.length, 120);
  assert.equal(saved.status, 'in_progress');
  assert.ok(Number.isFinite(Date.parse(saved.observedAt)));
  const child = (await f.host.read({conversationId:'parent',childId:result.json.childId})).json.child;
  assert.equal(child.messages.at(-1).text, 'answer');
});

test('failed progress persistence does not discard a failed turn or its usage', async t => {
  const text = 'x'.repeat(2175);
  const f = await fixture(t, { text, turnComplete:false, sessionClosed:true,
    agentProgress:{kind:'tool-call',title:'Search',status:'completed',observedAt:new Date().toISOString()},
    usageCaptured:{tokens:{inputTokens:58354,outputTokens:1425,reasoningTokens:6870,cacheReadTokens:107264,
      source:'agent-artifact'},cost:{amount:0.0329867904,source:'estimated',observedAt:new Date().toISOString()}},
    onProgress:async(args,persist)=>{if(args.progress?.kind==='tool-call')throw Error('progress unavailable');return persist();} });
  const result=await f.send();
  assert.equal(result.ok,false);
  const childId=(await f.host.list({conversationId:'parent'})).json.children[0].childId;
  const child=(await f.host.read({conversationId:'parent',childId,complete:true})).json.child;
  assert.equal(child.status,'failed');
  assert.equal(child.messages.at(-1).text,text);
  assert.equal(child.usageTokens.inputTokens,58354);
  assert.equal(child.usageUsd,0.0329867904);
  assert.equal(child.usageSource,'estimated');
  assert.equal(child.lastFailure.diagnostic.reason,'REMOTE_ERROR');
});

test('failed progress persistence does not discard a completed reply', async t => {
  const f = await fixture(t, { agentProgress:{kind:'tool-call',title:'Search',status:'completed',observedAt:new Date().toISOString()},
    onProgress:async(args,persist)=>{if(args.progress?.kind==='tool-call')throw Error('progress unavailable');return persist();} });
  const result=await f.send();
  assert.equal(result.ok,true,result.error);
  const child=(await f.host.read({conversationId:'parent',childId:result.json.childId})).json.child;
  assert.equal(child.messages.at(-1).text,'answer');
  assert.equal(child.lastActivity.stage,'complete');
});

test('Codex dispatch retains a completed reply when progress persistence fails', async t => {
  const f = await fixture(t, { reportLocalWrite:true,
    agentProgress:{kind:'tool-call',title:'Search',status:'completed',observedAt:new Date().toISOString()},
    onProgress:async(args,persist)=>{if(args.progress?.kind==='tool-call')throw Error('progress unavailable');return persist();} });
  const result=await f.sendCodex();
  assert.equal(result.ok,true,result.error);
  const child=(await f.host.read({conversationId:'parent',childId:result.json.childId})).json.child;
  assert.equal(child.messages.at(-1).text,'answer');
  assert.equal(child.lastActivity.stage,'complete');
});

test('an output fragment without a job identity cannot complete a host turn', async t => {
  const f = await fixture(t, { omitOutputJob: true });
  const result = await f.send();
  assert.equal(result.ok, false, 'unbound output must not become a successful response');
  const children = (await f.host.list({ conversationId: 'parent' })).json.children;
  assert.equal(children[0].status, 'reconciliation-required');
  const history = (await createChildTaskStore({ rootDir: f.rootDir })
    .readHistory({ childId: children[0].childId })).entries.map(frame => frame.body);
  assert.equal(history.some(frame => frame.kind === 'chunk'), false);
});

test('late output during final persistence leaves a durable reconciliation hold', async t => {
  let releaseFinal, enteredFinal;
  const blocked = new Promise(resolve => { releaseFinal = resolve; });
  const entered = new Promise(resolve => { enteredFinal = resolve; });
  t.after(() => releaseFinal());
  const f = await fixture(t, { text: 'before', onEvidence: async (event, persist) => {
    if (event.kind === 'turn-final') { enteredFinal(event); await blocked; }
    return persist();
  } });
  const sending = f.send();
  const final = await entered;
  let lateCode = null;
  try { await f.streams.get(final.childId)('late', final.jobId); }
  catch (error) { lateCode = error.code; }
  releaseFinal();
  const result = await sending;
  assert.equal(lateCode, 'OUTPUT_CLOSED');
  assert.equal(result.ok, false);
  const reopened = createChildTaskStore({ rootDir: f.rootDir });
  const child = (await reopened.read({ childId: final.childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
  const frames = (await reopened.readHistory({ childId: final.childId })).entries.map(frame => frame.body);
  assert.ok(frames.some(frame => frame.kind === 'turn-failure' && frame.diagnostic.reason === 'OUTPUT_LATE'));
});

test('a core late-output signal during final persistence invalidates the in-flight sink', async t => {
  let releaseFinal, enteredFinal;
  const blocked = new Promise(resolve => { releaseFinal = resolve; });
  const entered = new Promise(resolve => { enteredFinal = resolve; });
  t.after(() => releaseFinal());
  const f = await fixture(t, { text: 'before', onEvidence: async (event, persist) => {
    if (event.kind === 'turn-final') { enteredFinal(event); await blocked; }
    return persist();
  } });
  const sending = f.send();
  const final = await entered;
  await f.unexpected.get(final.childId)({ reason: 'BETWEEN_TURNS_OUTPUT', jobId: final.jobId });
  releaseFinal();
  assert.equal((await sending).ok, false);
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId: final.childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
});

test('late output during lease-end persistence cannot leave the final complete', async t => {
  let releaseLease, enteredLease;
  const blocked = new Promise(resolve => { releaseLease = resolve; });
  const entered = new Promise(resolve => { enteredLease = resolve; });
  t.after(() => releaseLease());
  const f = await fixture(t, { text: 'before', onEvidence: async (event, persist) => {
    if (event.kind === 'lease-end') { enteredLease(event); await blocked; }
    return persist();
  } });
  const sending = f.send();
  const lease = await entered;
  let lateCode = null;
  try { await f.streams.get(lease.childId)('late', lease.jobId); }
  catch (error) { lateCode = error.code; }
  releaseLease();
  const result = await sending;
  assert.equal(lateCode, 'OUTPUT_CLOSED');
  assert.equal(result.ok, false, 'a late callback must not leave the turn successful');
  const reopened = createChildTaskStore({ rootDir: f.rootDir });
  const child = (await reopened.read({ childId: lease.childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
  const frames = (await reopened.readHistory({ childId: lease.childId })).entries.map(frame => frame.body);
  assert.ok(frames.some(frame => frame.kind === 'turn-failure' && frame.diagnostic.reason === 'OUTPUT_LATE'));
});

test('late output after the completed sink is discarded leaves a durable reconciliation hold', async t => {
  const f = await fixture(t, { text: 'before' });
  const result = await f.send();
  assert.equal(result.ok, true, 'the initial completed turn is the positive control');
  const children = (await f.host.list({ conversationId: 'parent' })).json.children;
  assert.equal(children.length, 1);
  const childId = children[0].childId;
  const jobId = `core_${childId}:job-1`;
  const reopened = createChildTaskStore({ rootDir: f.rootDir });
  assert.equal((await reopened.read({ childId })).child.durableOutput.partial, false);
  let lateCode = null;
  try { await f.streams.get(childId)('late', jobId); }
  catch (error) { lateCode = error.code; }
  const child = (await reopened.read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
  const frames = (await reopened.readHistory({ childId })).entries.map(frame => frame.body);
  assert.ok(frames.some(frame => frame.kind === 'turn-failure' && frame.jobId === jobId &&
    frame.outputInvalidated === true && frame.diagnostic.reason === 'OUTPUT_LATE'));
  assert.equal(lateCode, 'OUTPUT_LATE');
});

test('repeated late output for the same job persists one hold', async t => {
  let holds = 0;
  const f = await fixture(t, { onOutputHold: async (args, persist) => { holds++; return persist(); } });
  const result = await f.send();
  assert.equal(result.ok, true, result.error);
  const childId = result.json.childId;
  const jobId = `core_${childId}:job-1`;
  const late = () => Promise.resolve().then(() => f.streams.get(childId)('late', jobId));
  const settled = await Promise.allSettled([late(), late(), late()]);
  assert.ok(settled.every(row => row.status === 'rejected' && row.reason.code === 'OUTPUT_LATE'));
  await assert.rejects(late(), { code: 'OUTPUT_LATE' });
  assert.equal(holds, 1);
});

test('an unconfirmed late-output hold can be retried without clearing its fence', async t => {
  let holds = 0;
  const f = await fixture(t, { onOutputHold: async (args, persist) => {
    if (++holds <= 2) throw new Error('temporary hold failure');
    return persist();
  } });
  const result = await f.send();
  assert.equal(result.ok, true, result.error);
  const childId = result.json.childId;
  const jobId = `core_${childId}:job-1`;
  const late = () => Promise.resolve().then(() => f.streams.get(childId)('late', jobId));
  await assert.rejects(late(), { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  await assert.rejects(late(), { code: 'OUTPUT_LATE' });
  assert.equal(holds, 3);
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.invalidated, true);
});

test('an unknown post-disposal job holds the child without invalidating another turn', async t => {
  for (const observed of ['unknown-job', { cyclic: null }]) await t.test(typeof observed, async t => {
    if (typeof observed === 'object') observed.cyclic = observed;
    const f = await fixture(t);
    assert.equal((await f.send()).ok, true);
    const childId = (await f.host.list({ conversationId: 'parent' })).json.children[0].childId;
    await assert.rejects(Promise.resolve().then(() => f.streams.get(childId)('late', observed)),
      { code: 'OUTPUT_IDENTITY_MISMATCH' });
    const reopened = createChildTaskStore({ rootDir: f.rootDir });
    const child = (await reopened.read({ childId })).child;
    assert.equal(child.status, 'reconciliation-required');
    assert.equal(child.durableOutput.partial, false, 'an unknown job must not invalidate a guessed turn');
    const frames = (await reopened.readHistory({ childId })).entries.map(frame => frame.body);
    assert.equal(frames.some(frame => frame.kind === 'turn-failure' && frame.outputInvalidated), false);
  });
});

test('a late prior job during a follow-up holds the child and invalidates the prior output', async t => {
  let calls = 0, releaseFollowUp, enterFollowUp;
  const held = new Promise(resolve => { releaseFollowUp = resolve; });
  const entered = new Promise(resolve => { enterFollowUp = resolve; });
  t.after(() => releaseFollowUp());
  const f = await fixture(t, { afterOutput: async () => {
    if (++calls === 2) { enterFollowUp(); await held; }
  } });
  assert.equal((await f.send()).ok, true);
  const childId = (await f.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const sending = f.send({ childId, message: 'Continue' });
  await Promise.race([entered, sending.then(result => { throw Error(`follow-up did not start: ${result.error ?? result.ok}`); })]);
  const priorJob = `core_${childId}:job-1`;
  await assert.rejects(Promise.resolve().then(() => f.streams.get(childId)('late', priorJob)), { code: 'OUTPUT_LATE' });
  releaseFollowUp();
  assert.equal((await sending).ok, false);
  const reopened = createChildTaskStore({ rootDir: f.rootDir });
  assert.equal((await reopened.read({ childId })).child.status, 'reconciliation-required');
  const frames = (await reopened.readHistory({ childId })).entries.map(frame => frame.body);
  assert.ok(frames.some(frame => frame.kind === 'turn-failure' && frame.jobId === priorJob &&
    frame.outputInvalidated === true && frame.diagnostic.reason === 'OUTPUT_LATE'));
});

test('failed late-output invalidation remains a reconciliation hold', async t => {
  const f = await fixture(t, { onEvidence: async (event, persist) => {
    if (event.kind === 'turn-failure' && event.outputInvalidated === true) throw Error('fixture journal failure');
    return persist();
  } });
  assert.equal((await f.send()).ok, true);
  const childId = (await f.host.list({ conversationId: 'parent' })).json.children[0].childId;
  await assert.rejects(Promise.resolve().then(() => f.streams.get(childId)('late', `core_${childId}:job-1`)),
    { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true, 'the atomic hold already recorded the invalidation');
});

test('late output cannot be overwritten by a pending successful status write', async t => {
  let enterProgress, releaseProgress;
  const entered = new Promise(resolve => { enterProgress = resolve; });
  const blocked = new Promise(resolve => { releaseProgress = resolve; });
  t.after(() => releaseProgress());
  const f = await fixture(t, { onProgress: async (args, persist) => {
    if (args.progress?.title === 'Session open; waiting for follow-up') {
      const result = await persist();
      enterProgress(args); await blocked;
      return result;
    }
    return persist();
  } });
  const sending = f.send();
  const progress = await Promise.race([entered, sending.then(result => {
    throw Error(`success progress was not reached: ${result.error ?? result.ok}`);
  })]);
  const childId = progress.childId;
  await assert.rejects(Promise.resolve().then(() => f.streams.get(childId)('late', `core_${childId}:job-1`)),
    { code: 'OUTPUT_LATE' });
  releaseProgress();
  assert.equal((await sending).ok, false);
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
});

test('an unknown job during an active prompt immediately holds the child', async t => {
  let enterOutput, releaseOutput;
  const entered = new Promise(resolve => { enterOutput = resolve; });
  const blocked = new Promise(resolve => { releaseOutput = resolve; });
  t.after(() => releaseOutput());
  const f = await fixture(t, { afterOutput: async request => { enterOutput(request); await blocked; } });
  const sending = f.send();
  const active = await Promise.race([entered, sending.then(result => {
    throw Error(`active prompt was not reached: ${result.error ?? result.ok}`);
  })]);
  await assert.rejects(Promise.resolve().then(() => f.streams.get(active.childId)('wrong', 'unknown-job')),
    { code: 'OUTPUT_IDENTITY_MISMATCH' });
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId: active.childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  releaseOutput();
  assert.equal((await sending).ok, false);
});

test('late output during checkpoint persistence cannot report a successful turn', async t => {
  let enterCheckpoint, releaseCheckpoint;
  const entered = new Promise(resolve => { enterCheckpoint = resolve; });
  const blocked = new Promise(resolve => { releaseCheckpoint = resolve; });
  t.after(() => releaseCheckpoint());
  const f = await fixture(t, { onEvidence: async (event, persist) => {
    if (event.kind === 'checkpoint') { enterCheckpoint(event); await blocked; }
    return persist();
  } });
  const sending = f.send();
  const checkpoint = await Promise.race([entered, sending.then(result => {
    throw Error(`checkpoint was not reached: ${result.error ?? result.ok}`);
  })]);
  await assert.rejects(Promise.resolve().then(() => f.streams.get(checkpoint.childId)(
    'late', `core_${checkpoint.childId}:job-1`)), { code: 'OUTPUT_LATE' });
  releaseCheckpoint();
  assert.equal((await sending).ok, false);
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId: checkpoint.childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
});

test('the atomic hold survives a failed ordinary reconciliation status write', async t => {
  const f = await fixture(t, { onStatus: async (args, persist) => {
    if (args.status === 'reconciliation-required') throw Error('fixture status failure');
    return persist();
  } });
  assert.equal((await f.send()).ok, true);
  const childId = (await f.host.list({ conversationId: 'parent' })).json.children[0].childId;
  await assert.rejects(Promise.resolve().then(() => f.streams.get(childId)('late', `core_${childId}:job-1`)),
    { code: 'OUTPUT_LATE' });
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
});

test('a failed atomic output hold reports durability unconfirmed', async t => {
  const f = await fixture(t, { onOutputHold: async () => { throw Error('fixture hold failure'); } });
  assert.equal((await f.send()).ok, true);
  const childId = (await f.host.list({ conversationId: 'parent' })).json.children[0].childId;
  await assert.rejects(Promise.resolve().then(() => f.streams.get(childId)('late', `core_${childId}:job-1`)),
    { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required', 'the separate status attempt is retained');
  assert.equal(child.durableOutput.partial, false, 'the failed atomic hold must not invent an invalidation');
});

test('an unverified retired job falls back to a generic durable hold', async t => {
  const f = await fixture(t, { sessionClosed: true, onOutputHold: async (args, persist) => {
    if (args.jobId) throw Object.assign(Error('fixture binding unavailable'), { code: 'OUTPUT_BINDING_UNVERIFIED' });
    return persist();
  } });
  assert.equal((await f.send()).ok, true);
  const childId = (await f.host.list({ conversationId: 'parent' })).json.children[0].childId;
  await assert.rejects(Promise.resolve().then(() => f.streams.get(childId)('late', `core_${childId}:job-1`)),
    { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, false, 'the generic hold must not guess an output identity');
});

test('late output after a terminal status durably holds and invalidates the child', async t => {
  const f = await fixture(t, { sessionClosed: true });
  assert.equal((await f.send()).ok, true);
  const childId = (await f.host.list({ conversationId: 'parent' })).json.children[0].childId;
  await assert.rejects(Promise.resolve().then(() => f.streams.get(childId)('late', `core_${childId}:job-1`)),
    { code: 'OUTPUT_LATE' });
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
  assert.equal((await createChildTaskStore({ rootDir: f.rootDir }).list({ parentTaskId: 'parent' }))
    .children[0].status, 'reconciliation-required');
  const freshHost = createAcpChildTaskHost({ rootDir: f.rootDir, storeFactory: createChildTaskStore });
  t.after(() => freshHost.shutdown());
  const listed = await freshHost.list({ conversationId: 'parent' });
  assert.equal(listed.ok, true);
  assert.equal(listed.json.children[0].status, 'reconciliation-required');
  const read = await freshHost.read({ conversationId: 'parent', childId });
  assert.equal(read.ok, true);
  assert.equal(read.json.child.status, 'reconciliation-required');
  assert.equal(read.json.child.durableOutput.partial, true);
});

test('an unknown job after a terminal status durably holds without guessing output identity', async t => {
  const f = await fixture(t, { sessionClosed: true });
  assert.equal((await f.send()).ok, true);
  const childId = (await f.host.list({ conversationId: 'parent' })).json.children[0].childId;
  await assert.rejects(Promise.resolve().then(() => f.streams.get(childId)('late', 'unknown-job')),
    { code: 'OUTPUT_IDENTITY_MISMATCH' });
  const child = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, false, 'unknown output must not invalidate a guessed turn');
});

test('an unacknowledged final leaves a durable reconciliation hold after reopen', async t => {
  let childId;
  const f = await fixture(t, { onEvidence: async (event, persist) => {
    const ack = await persist();
    if (event.kind === 'turn-final') { childId = event.childId; return undefined; }
    return ack;
  } });
  const result = await f.send();
  assert.equal(result.ok, false);
  assert.ok(childId);
  const reopened = createChildTaskStore({ rootDir: f.rootDir });
  const child = (await reopened.read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
  const frames = (await reopened.readHistory({ childId })).entries.map(frame => frame.body);
  assert.ok(frames.some(frame => frame.kind === 'turn-failure' &&
    frame.diagnostic.reason === 'OUTPUT_DURABILITY_UNCONFIRMED'));
});

test('a bare chunk or final durability claim leaves the host in reconciliation', async t => {
  for (const kind of ['chunk', 'turn-final']) await t.test(kind, async subtest => {
    const f = await fixture(subtest, { onEvidence: async (event, persist) => {
      const ack = await persist();
      return event.kind === kind ? { durable: true } : ack;
    } });
    const result = await f.send();
    assert.equal(result.ok, false);
    const children = (await f.host.list({ conversationId: 'parent' })).json.children;
    assert.equal(children[0].status, 'reconciliation-required');
  });
});

test('shutdown cannot claim durable output after an unacknowledged chunk', async t => {
  const f = await fixture(t, { onEvidence: async (event, persist) => {
    const ack = await persist();
    return event.kind === 'chunk' ? undefined : ack;
  } });
  const result = await f.send();
  assert.equal(result.ok, false);
  const shutdown = await f.host.shutdown({ deadlineMs: 1000 });
  assert.equal(shutdown.outputDurable, false);
  assert.equal(shutdown.confirmedEmpty, false);
});

test('shutdown cannot claim durable output while the final record is pending', async t => {
  let begin, release;
  const entered = new Promise(resolve => { begin = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { onEvidence: async (event, persist) => {
    if (event.kind === 'turn-final') { begin(); await held; }
    return persist();
  } });
  const sending = f.send();
  try {
    await entered;
    const shutdown = await f.host.shutdown({ deadlineMs: 1000 });
    assert.equal(shutdown.outputDurable, false);
    assert.equal(shutdown.confirmedEmpty, false);
  } finally { release(); await sending; }
});

test('detach cannot acknowledge a checkpoint while the final record is pending', async t => {
  let begin, release;
  const entered = new Promise(resolve => { begin = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { onEvidence: async (event, persist) => {
    if (event.kind === 'turn-final') { begin(); await held; }
    return persist();
  } });
  const sending = f.send();
  try {
    await entered;
    const detach = await f.host.prepareDetach();
    assert.equal(detach.durable, false);
  } finally { release(); await sending; }
});

test('detach cannot acknowledge a checkpoint while later accepted output is undurable', async t => {
  let enterFirst, releaseFirst, releaseSecond, releaseAdapter;
  const entered = new Promise(resolve => { enterFirst = resolve; });
  const firstHeld = new Promise(resolve => { releaseFirst = resolve; });
  const secondHeld = new Promise(resolve => { releaseSecond = resolve; });
  const adapterHeld = new Promise(resolve => { releaseAdapter = resolve; });
  let chunks = 0;
  t.after(() => { releaseFirst(); releaseSecond(); releaseAdapter(); });
  const f = await fixture(t, { text: 'before', afterOutput: () => adapterHeld,
    onEvidence: async (event, persist) => {
      if (event.kind === 'chunk') {
        if (++chunks === 1) { enterFirst(event); await firstHeld; }
        else await secondHeld;
      }
      return persist();
    } });
  const sending = f.send();
  const first = await entered;
  const detaching = f.host.prepareDetach();
  const later = f.streams.get(first.childId)('later', first.jobId);
  later.catch(() => {});
  releaseFirst();
  const result = await detaching;
  releaseSecond();
  await later;
  releaseAdapter();
  await sending;
  assert.equal(result.durable, false);
});

test('detach holds if output changes after the flush while checkpoint persistence waits', async t => {
  let enterOutput, enterCheckpoint, releaseCheckpoint, releaseAdapter;
  const outputReady = new Promise(resolve => { enterOutput = resolve; });
  const checkpointReady = new Promise(resolve => { enterCheckpoint = resolve; });
  const checkpointHeld = new Promise(resolve => { releaseCheckpoint = resolve; });
  const adapterHeld = new Promise(resolve => { releaseAdapter = resolve; });
  t.after(() => { releaseCheckpoint(); releaseAdapter(); });
  const f = await fixture(t, { text: 'before',
    afterOutput: request => { enterOutput(request); return adapterHeld; },
    onEvidence: async (event, persist) => {
      if (event.kind === 'checkpoint') { enterCheckpoint(); await checkpointHeld; }
      return persist();
    } });
  const sending = f.send();
  const request = await outputReady;
  const detaching = f.host.prepareDetach();
  await checkpointReady;
  await f.streams.get(request.childId)('later', request.jobId);
  releaseCheckpoint();
  const result = await detaching;
  releaseAdapter();
  await sending;
  assert.equal(result.durable, false);
  assert.match(result.error, /output or child ownership changed/);
});

test('an unacknowledged prompt lease prevents dispatch', async t => {
  const f = await fixture(t, { onEvidence: async (event, persist) => {
    const ack = await persist();
    return event.kind === 'lease' ? { ...ack, durable: false } : ack;
  } });
  const result = await f.send();
  assert.equal(result.ok, false);
  assert.equal(f.prompts.length, 0, 'the adapter must not receive a prompt without its durable lease');
});

test('an unacknowledged lease end cannot report a successful turn', async t => {
  const f = await fixture(t, { onEvidence: async (event, persist) => {
    const ack = await persist();
    return event.kind === 'lease-end' ? { ...ack, durable: false } : ack;
  } });
  const result = await f.send();
  assert.equal(result.ok, false);
  const children = (await f.host.list({ conversationId: 'parent' })).json.children;
  assert.equal(children[0].status, 'reconciliation-required');
});

test('detach refuses an unacknowledged checkpoint record', async t => {
  const f = await fixture(t, { onEvidence: async (event, persist) => {
    const ack = await persist();
    return event.kind === 'checkpoint' ? { ...ack, durable: false } : ack;
  } });
  assert.equal((await f.send()).ok, true);
  assert.equal((await f.host.prepareDetach()).durable, false);
});

test('durable evidence receipts require a journal sequence and hash', async t => {
  for (const kind of ['lease', 'lease-end', 'checkpoint']) {
    await t.test(kind, async subtest => {
      const f = await fixture(subtest, { onEvidence: async (event, persist) => {
        const ack = await persist();
        return event.kind === kind ? { durable: true } : ack;
      } });
      const result = await f.send();
      if (kind === 'checkpoint') {
        assert.equal(result.ok, true);
        assert.equal((await f.host.prepareDetach()).durable, false);
      } else {
        assert.equal(result.ok, false);
        if (kind === 'lease') assert.equal(f.prompts.length, 0);
      }
    });
  }
});

test('large streamed results get verified artifacts and paged history with stable checkpoints',async(t)=>{
  const text='result-data-'.repeat(10000);const f=await fixture(t,{text});
  const result=await f.send();assert.equal(result.ok,true,result.error);const childId=result.json.childId;
  const read=await f.host.read({conversationId:'parent',childId,includeHistory:true});assert.equal(read.ok,true,read.error);
  assert.equal(read.json.child.durableOutput.partial,false);assert.equal(read.json.child.durableOutput.bytes,Buffer.byteLength(text));
  const reply=read.json.child.messages.findLast(message=>message.actor==='agent').text;
  const sha=createHash('sha256').update(text).digest('hex');assert.match(reply,/Preview only/);assert.ok(reply.includes(sha));
  let artifactOffset=0,joined='';
  do {const page=await f.host.read({conversationId:'parent',childId,artifactSha256:sha,artifactBytes:Buffer.byteLength(text),artifactOffset});assert.equal(page.ok,true,page.error);joined+=page.json.artifact.text;artifactOffset=page.json.artifact.nextOffset;}while(artifactOffset!==null);
  assert.equal(joined,text);assert.equal(read.json.child.recovery.automaticReplay,false);
  const other=await f.host.read({conversationId:'wrong',childId,includeHistory:true});assert.equal(other.ok,false);
  await fs.writeFile(path.join(f.rootDir,'artifacts',childId,sha),'tampered');
  assert.equal((await f.host.read({conversationId:'parent',childId,artifactSha256:sha,artifactBytes:Buffer.byteLength(text)})).ok,false);
});
test('transport failure keeps durable partial output across host restart without replay',async(t)=>{
  const f=await fixture(t,{fail:true,text:'partial evidence before EOF'});const result=await f.send();assert.equal(result.ok,false);
  const children=(await f.host.list({conversationId:'parent'})).json.children;assert.equal(children.length,1);const childId=children[0].childId;
  const sameHost=await f.host.read({conversationId:'parent',childId,includeHistory:true});assert.equal(sameHost.ok,true,sameHost.error);assert.equal(sameHost.json.child.durableOutput.partial,true);
  const restarted=createAcpChildTaskHost({rootDir:f.rootDir,storeFactory:createChildTaskStore});t.after(()=>restarted.shutdown());
  const read=await restarted.read({conversationId:'parent',childId,includeHistory:true});assert.equal(read.ok,true,read.error);
  assert.equal(read.json.child.durableOutput.partial,true);assert.equal(read.json.child.durableOutput.preview,'partial evidence before EOF');
  assert.equal(read.json.child.messages.some(message=>message.actor==='agent'),false);assert.equal(f.prompts.length,1);
});
test('closed-session replacement receives verified checkpoint context, not replay',async(t)=>{
  const f=await fixture(t);const initial=await f.send();assert.equal(initial.ok,true,initial.error);
  const stopped=await f.host.cancel({conversationId:'parent',childId:initial.json.childId});assert.equal(stopped.ok,true,stopped.error);
  const replacement=await f.send({reopenChildId:initial.json.childId,label:'Continue verified work',message:'Use the findings to plan the next step'});
  assert.equal(replacement.ok,true,replacement.error);assert.notEqual(replacement.json.childId,initial.json.childId);
  assert.match(f.prompts[1],/Preserved ACP context/);assert.match(f.prompts[1],/not protocol resume/);assert.match(f.prompts[1],/Use the findings/);
});

test('confirmed Desktop shutdown preserves a reopenable read-only checkpoint',async(t)=>{
  const f=await fixture(t);const result=await f.send();assert.equal(result.ok,true,result.error);
  const drain=await f.host.shutdown();assert.equal(drain.confirmedEmpty,true);
  const restarted=createAcpChildTaskHost({rootDir:f.rootDir,storeFactory:createChildTaskStore});
  t.after(()=>restarted.shutdown());
  const read=await restarted.read({conversationId:'parent',childId:result.json.childId,includeHistory:true});
  assert.equal(read.ok,true,read.error);assert.equal(read.json.child.status,'failed');
  assert.match(read.json.child.progress.title,/last completed turn/);
  assert.equal(read.json.child.recoveryCheckpoint.automaticReplay,false);
  assert.ok(read.json.history.entries.some(frame=>frame.body.kind==='cleanup-proof'));
});

test('a completed read-only turn can recover from a checkpoint write failure after confirmed cleanup', async t => {
  let failCheckpoint = true;
  const f = await fixture(t, { onEvidence: async (event, persist) => {
    if (event.kind === 'checkpoint' && failCheckpoint) {
      failCheckpoint = false;
      throw new Error('checkpoint unavailable');
    }
    return persist();
  } });
  const result = await f.send();
  assert.equal(result.ok, false);
  const childId = (await f.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const before = (await createChildTaskStore({ rootDir: f.rootDir }).read({ childId })).child;
  assert.equal(before.status, 'reconciliation-required');
  assert.equal(before.recoveryFence, undefined);
  const drain = await f.host.shutdown();
  assert.equal(drain.confirmedEmpty, true);
  const restarted = createAcpChildTaskHost({ rootDir: f.rootDir, storeFactory: createChildTaskStore });
  t.after(() => restarted.shutdown());
  const read = await restarted.read({ conversationId: 'parent', childId, includeHistory: true });
  assert.equal(read.ok, true, read.error);
  assert.equal(read.json.child.status, 'failed');
  assert.ok(read.json.history.entries.some(frame => frame.body.kind === 'cleanup-proof'));
});

test('detach checkpoints the exact live children before acknowledging durability',async(t)=>{
  const f=await fixture(t);const initial=await f.send();assert.equal(initial.ok,true,initial.error);
  const detach=await f.host.prepareDetach();assert.equal(detach.durable,true);assert.equal(detach.observations.length,1);
  assert.equal(detach.observations[0].childId,initial.json.childId);
  const child=(await f.host.read({conversationId:'parent',childId:initial.json.childId})).json.child;
  assert.ok(child.historyHead.seq>=detach.observations[0].seq);
});

test('artifact pages preserve Unicode boundaries and refuse non-UTF8 text',async(t)=>{
  const text='a'.repeat(15999)+'😀'+'b'.repeat(65000);const f=await fixture(t,{text});const made=await f.send();assert.equal(made.ok,true,made.error);const childId=made.json.childId;
  const sha=createHash('sha256').update(text).digest('hex');const base={conversationId:'parent',childId,artifactSha256:sha,artifactBytes:Buffer.byteLength(text)};
  // Artifact pages are bounded by the serialized envelope budget, not the old
  // fixed 16,000 UTF-16-unit page, so the exact boundary offset is an
  // implementation detail. Assert the durable contract: UTF-16 offsets, pages
  // never split a surrogate pair, and paging reconstructs the stored text.
  let offset=0,joined='';
  do {const page=await f.host.read({...base,artifactOffset:offset});assert.equal(page.ok,true,page.error);
    assert.equal(page.json.artifact.offsetUnit,'utf16-code-units');
    assert.doesNotMatch(page.json.artifact.text,/[\uD800-\uDBFF]$/u,'a page boundary must not split a surrogate pair');
    joined+=page.json.artifact.text;offset=page.json.artifact.nextOffset;}while(offset!==null);
  assert.equal(joined,text);
  const second=await f.host.read({...base,artifactOffset:15999});assert.equal(second.json.artifact.text.startsWith('😀'),true);
  assert.equal((await f.host.read({...base,artifactOffset:16000})).ok,false);
  const store=createChildTaskStore({rootDir:f.rootDir});const binary=await store.putArtifact({childId,content:Buffer.from([255,254])});
  assert.equal((await f.host.read({...base,artifactSha256:binary.sha256,artifactBytes:binary.bytes})).ok,false);
});

test('a host turn completes when an astral character crosses awaited output callbacks', async t => {
  const text = 'x'.repeat(9999) + '😀';
  const f = await fixture(t, { text, serializeOutput: true });
  const result = await f.send();
  assert.equal(result.ok, true, result.error);
  const reopened = createChildTaskStore({ rootDir: f.rootDir });
  const child = (await reopened.read({ childId: result.json.childId })).child;
  assert.equal(child.durableOutput.partial, false);
  assert.equal(child.durableOutput.bytes, Buffer.byteLength(text));
  const frames = (await reopened.readHistory({ childId: result.json.childId })).entries.map(frame => frame.body);
  assert.equal(frames.filter(frame => frame.kind === 'chunk').flatMap(frame => frame.fragments)
    .map(fragment => fragment.text).join(''), text);
  assert.equal(frames.filter(frame => frame.kind === 'output-pending').length, 1);
});

test('same-session follow-up persists distinct core-shaped job IDs', async (t) => {
  const f = await fixture(t);
  const first = await f.send();
  assert.equal(first.ok, true, first.error);
  const childId = first.json.childId;
  const before = await f.host.read({ conversationId: 'parent', childId });
  const second = await f.send({ childId, message: 'Follow up without replacing the session' });
  assert.equal(second.ok, true, second.error);
  const after = await f.host.read({ conversationId: 'parent', childId });
  assert.equal(after.json.child.binding.sessionId, before.json.child.binding.sessionId);
  assert.notEqual(after.json.child.durableOutput.jobId, before.json.child.durableOutput.jobId);
  assert.equal(after.json.child.messages.filter(m => m.actor === 'agent').length, 2);
});

test('same-child follow-up enforces serialized prompt limits before adapter invocation', async (t) => {
  const f = await fixture(t);
  const first = await f.send();
  assert.equal(first.ok, true, first.error);
  const childId = first.json.childId;
  const initialPromptCount = f.prompts.length;

  const before = await f.host.read({ conversationId: 'parent', childId });
  assert.equal(before.ok, true, before.error);
  assert.equal(before.json.child.status, 'running');

  // Raw character overflow (> 32,768 characters)
  const rawOversized = 'a'.repeat(32_769);
  const rawResult = await f.send({ childId, message: rawOversized });
  assert.equal(rawResult.ok, false);
  assert.equal(rawResult.code, 'native-char-limit');
  assert.equal(rawResult.delivery, 'not-dispatched');
  assert.equal(f.prompts.length, initialPromptCount);

  // JSON-escaping overflow (20,000 NUL characters fits raw bounds but serialized exceeds 64 KiB)
  const nulOversized = '\0'.repeat(20_000);
  const nulResult = await f.send({ childId, message: nulOversized });
  assert.equal(nulResult.ok, false);
  assert.equal(nulResult.code, 'serialized-byte-limit');
  assert.equal(nulResult.delivery, 'not-dispatched');
  assert.equal(f.prompts.length, initialPromptCount);

  // Intent-based continuation with JSON-escaping overflow also rejects before contact
  const intentResult = await f.send({ childId, intentId: 'intent-overflow-1', message: nulOversized });
  assert.equal(intentResult.ok, false);
  assert.equal(intentResult.code, 'serialized-byte-limit');
  assert.equal(intentResult.delivery, 'not-dispatched');
  assert.equal(f.prompts.length, initialPromptCount);

  // Verify child status and binding are retained running and healthy (not marked failed)
  const afterOversized = await f.host.read({ conversationId: 'parent', childId });
  assert.equal(afterOversized.ok, true, afterOversized.error);
  assert.equal(afterOversized.json.child.status, 'running');
  assert.equal(afterOversized.json.child.binding.sessionId, before.json.child.binding.sessionId);

  // Subsequent valid continuation on the retained child succeeds without replacing session
  const validContinuation = await f.send({ childId, message: 'Valid subsequent prompt' });
  assert.equal(validContinuation.ok, true, validContinuation.error);
  assert.equal(f.prompts.length, initialPromptCount + 1);

  const finalRead = await f.host.read({ conversationId: 'parent', childId });
  assert.equal(finalRead.ok, true, finalRead.error);
  assert.equal(finalRead.json.child.status, 'running');
  assert.equal(finalRead.json.child.binding.sessionId, before.json.child.binding.sessionId);
});
