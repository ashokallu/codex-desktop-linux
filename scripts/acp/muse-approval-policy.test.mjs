import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMuseApprovalController, museFileAccessAllowed, museRefusedWriteTarget, MUSE_APPROVAL_REJECT_CODES,
  isMuseApprovalRejectCode, MUSE_APPROVAL_REJECT_DETAILS, isMuseApprovalRejectDetail,
  MUSE_APPROVAL_DECISION_GUARDS, isMuseApprovalDecisionGuard } from './muse-approval-policy.mjs';

const acceptedAck = (p, commandId = 'c') => ({ approvalId: p.approvalId, commandId, status: 'accepted', terminal: true });

async function denialHarness(t, { params = {}, turn = {}, ack = {}, resolution = {}, resolutionFirst = false,
  resolve = true, writable = true, timeoutMs } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-denial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const p = { sessionId: 's', turnId: 't', itemId: 'i', taskId: 'task', toolCallId: 'call', toolName: 'edit_file',
    approvalId: 'a', currentRequirementId: { approvalId: 'a', sourceIndex: 3 }, protectedWrite: true,
    judgeEscalated: false, rawArgs: JSON.stringify({ path: root + '/.git/config', find: '', replace: 'unsafe' }),
    subject: { kind: 'fileAccess', access: 'write', path: root + '/.git/config' },
    availableChoices: [{ choiceId: 'abort', decision: 'abort', scope: 'once', acceptsFeedback: true }], ...params };
  const state = { turnId: 't', items: new Map(), ...turn }, failures = [], events = [], commands = [];
  const result = { sessionId: 's', turnId: 't', itemId: 'i', approvalId: 'a', decision: 'abort',
    decidedByCommandId: 'c', resolvedBy: 'user', policyResult: 'deny', stageEvidence: [], ...resolution };
  let controller;
  controller = createMuseApprovalController({ workspace: root, writable, timeoutMs, getTurn: () => state,
    fail: (...args) => failures.push(args), onEvidence: e => events.push(e), decide: async (value, set) => {
      set('c'); commands.push(value);
      if (resolve && resolutionFirst) controller.resolved(result);
      return { approvalId: 'a', commandId: 'c', status: 'accepted', terminal: true, ...ack };
    } });
  t.after(() => controller.close());
  await controller.request(p);
  if (resolve && !resolutionFirst && commands.length) controller.resolved(result);
  return { controller, p, result, state, failures, events, commands };
}

test('pre-item protected abort joins presentation planes, either ACK order, and retains denial tombstones', async t => {
  for (const resolutionFirst of [false, true]) {
    const h = await denialHarness(t, { resolutionFirst });
    await h.controller.request({ ...h.p, viewCursor: 'other presentation' });
    assert.equal(h.commands.length, 1); assert.equal(h.commands[0].choiceId, 'abort');
    assert.equal(h.events.filter(e => e.event === 'resolved').length, 1);
    assert.equal(h.events.at(-1).targetSha256.length, 64);
    assert.deepEqual(h.failures, []); assert.equal(h.controller.endTurn('s', 't'), true);
    h.state.turnId = 'followup';
    assert.equal(h.controller.checkItem('s', 'i'), false, 'late refused item fails even after the turn retired');
    assert.equal(h.failures.length, 1);
  }
});

test('pre-item denial never grants approval and rejects missing authority, contradictions and partial ACKs', async t => {
  for (const change of [{ writable: false }, { turn: { cancelWanted: true } },
    { params: { protectedWrite: false } }, { params: { judgeEscalated: true } },
    { params: { subagentOrigin: {} } }, { params: { toolName: 'shell' } },
    { params: { subject: { kind: 'fileAccess', access: 'write', path: '/workspace/safe' }, rawArgs: '{}' } },
    { params: { currentRequirementId: { approvalId: 'a', sourceIndex: -1 } } },
    { params: { availableChoices: [{ choiceId: 'allow', decision: 'approved', scope: 'once' }] } },
    { ack: { commandId: 'foreign' } }, { ack: { approvalId: 'foreign' } }, { ack: { status: 'rejected' } },
    { ack: { terminal: false }, resolutionFirst: true }, { resolution: { resolvedBy: 'policy' } },
    { resolution: { decidedByCommandId: 'foreign' } }, { resolution: { decision: 'approved', policyResult: 'allow' } },
    { resolution: { stageEvidence: [{ requirementId: { approvalId: 'a', sourceIndex: 3 } }] } },
    { resolution: { amendment: {} } }]) {
    const h = await denialHarness(t, change);
    assert.equal(h.failures.length, 1, JSON.stringify(change));
    assert.equal(h.events.filter(e => e.event === 'resolved').length, 0);
    assert.equal(h.controller.endTurn('s', 't'), false);
  }
  const h = await denialHarness(t);
  h.controller.resolved({ ...h.result, policyResult: 'allow' }); assert.equal(h.failures.length, 1);
});

test('unresolved denial ACK, changed requirement, foreign late item and resolution deadline stay fail closed', async t => {
  const h = await denialHarness(t, { resolve: false });
  assert.equal(h.controller.endTurn('s', 't'), false);
  const changed = await denialHarness(t);
  changed.controller.updated({ sessionId: 's', approvalId: 'a', currentRequirementId: { approvalId: 'a', sourceIndex: 4 },
    change: { kind: 'alreadyTerminal' } }); assert.equal(changed.failures.length, 1);
  const expired = await denialHarness(t, { resolve: false, timeoutMs: 5 });
  await new Promise(r => setTimeout(r, 20)); assert.equal(expired.failures.length, 1);
});

test('refusal target accepts existing write tools while rejecting changed roots and ambiguous target arguments', () => {
  const subject = {kind:'fileAccess',access:'write',path:'/workspace/.git/config'};
  const args = JSON.stringify({path:subject.path,find:'',replace:'unsafe'});
  for (const toolName of ['write','edit','write_file','edit_file'])
    assert.equal(museRefusedWriteTarget(subject,args,{workspace:'/workspace',toolName})?.pathScope,'git');
  for (const [s,a] of [[{...subject,workspaceRoot:'/other'},args], [{...subject,toolName:'read'},args],
    [subject,JSON.stringify({path:subject.path,file_path:subject.path})],
    [subject,JSON.stringify({path:'/different'})], [{...subject,path:'/workspace/safe'},args],
    [{...subject,path:'/workspace/../outside'},args]])
    assert.equal(museRefusedWriteTarget(s,a,{workspace:'/workspace',toolName:'edit_file'}),null);
});

test('denial provenance uses SDK first/last fields and opaque run streams, never sourceIndex zero as authority', async t => {
  const range = {first:{id:'record',sequence:2},last:{id:'record2',sequence:3},stream:{id:'native-run',kind:'run'}};
  const h = await denialHarness(t,{params:{sourceRange:range},resolution:{sourceRange:range}});
  assert.deepEqual(h.failures,[]); assert.equal(h.controller.endTurn('s','t'),true);
  for (const sourceRange of [{...range,first:{id:'record',sequence:-1}},
    {...range,last:{id:'record2',sequence:1}}, {...range,stream:{id:'',kind:'run'}}]) {
    const invalid = await denialHarness(t,{params:{sourceRange}});
    assert.equal(invalid.failures.length,1); assert.equal(invalid.commands.length,0);
  }
});

test('approval diagnostics identify existing checks without exposing values or changing fatal closure', async () => {
  const base = { sessionId:'s', turnId:'t', itemId:'i', taskId:'task', toolCallId:'call', toolName:'write', approvalId:'a',
    currentRequirementId:{approvalId:'a',sourceIndex:0}, protectedWrite:false, judgeEscalated:false, rawArgs:'{}',
    subject:{kind:'shell'}, availableChoices:[{choiceId:'no',scope:'once',decision:'denied'}] };
  const native = { kind:'toolCall', nativeToolName:'write', nativeStatus:'inProgress' };
  const cases = [
    [null, {}, 'IDS'], [{ currentRequirementId:null }, {}, 'REQUIREMENT'],
    [{ currentRequirementId:{approvalId:'a',sourceIndex:-1} }, {}, 'REQUIREMENT'],
    [{ currentRequirementId:{approvalId:'a',sourceIndex:0,extra:true} }, {}, 'REQUIREMENT'],
    [{}, {turn:null}, 'NO_TURN'], [{turnId:'private-turn'}, {}, 'TURN_MISMATCH'],
    [{itemId:'private-item'}, {}, 'NO_ITEM'], [{}, {kind:'private-kind'}, 'ITEM_KIND'],
    [{toolName:'private-tool'}, {}, 'TOOL_NAME'], [{}, {nativeToolName:null}, 'TOOL_NAME'],
    [{protectedWrite:'private'}, {}, 'FLAGS'], [{judgeEscalated:0}, {}, 'FLAGS'],
    [{rawArgs:null}, {}, 'RAW_ARGS_BOUND'], [{rawArgs:'x'.repeat(65537)}, {}, 'RAW_ARGS_BOUND'],
    [{availableChoices:null}, {}, 'CHOICES_BOUND'], [{availableChoices:Array(33).fill({})}, {}, 'CHOICES_BOUND'],
    [{approvalId:'',currentRequirementId:null}, {turn:null}, 'IDS'],
    [{currentRequirementId:null,protectedWrite:0}, {turn:null}, 'REQUIREMENT'],
    [{rawArgs:null,availableChoices:null}, {}, 'RAW_ARGS_BOUND'],
  ];
  for (const key of ['approvalId','sessionId','turnId','itemId','taskId','toolCallId','toolName']) {
    for (const value of ['', null, 'x'.repeat(257)]) cases.push([{[key]:value}, {}, 'IDS']);
  }
  for (const [nativeStatus, code] of [['completed','COMPLETED'],['failed','FAILED'],['cancelled','CANCELLED'],
    ['rejected','REJECTED'],['timedOut','TIMEDOUT'],[undefined,'ABSENT'],[null,'ABSENT'],
    ['private-status','OTHER'],[{toString:'private'},'OTHER']]) cases.push([{}, {nativeStatus}, 'ITEM_STATUS_'+code]);
  const seen = new Set();
  for (const [change, itemChange, code] of cases) {
    const failures = []; let commands = 0;
    const controller = createMuseApprovalController({ workspace:'/workspace',
      getTurn:()=> Object.hasOwn(itemChange,'turn') ? itemChange.turn :
        {turnId:'t',items:new Map([['i',{...native,...itemChange}]])},
      fail:(message, reasonCode)=>failures.push({message,reasonCode}), decide:async()=>{commands++;} });
    await controller.request(change === null ? null : {...base,...change});
    await controller.request(base);
    assert.deepEqual(failures,[{message:'Muse approval identity or requirement is invalid',reasonCode:code}]);
    assert.equal(commands,0); assert.equal(controller.endTurn('s','t'),false); controller.close(); seen.add(code);
  }
  assert.deepEqual([...seen].sort(), MUSE_APPROVAL_REJECT_CODES.filter(code =>
    !code.startsWith('APPROVAL_') && code !== 'TOOL_BINDING').sort());
  assert.equal(Object.isFrozen(MUSE_APPROVAL_REJECT_CODES),true);
  for(const value of [null, {}, 'private-status', 'MUSE_PRIVATE_SECRET_VALUE']) assert.equal(isMuseApprovalRejectCode(value),false);
  for(const rawArgs of ['{}',' '.repeat(65536)]) {
    const failures=[];let commands=0;
    const controller=createMuseApprovalController({workspace:'/workspace',getTurn:()=>({turnId:'t',items:new Map([['i',native]])}),
      fail:(...args)=>failures.push(args),decide:async(p,set)=>{commands++;set('c');return acceptedAck(p);}});
    await controller.request({...base,rawArgs});assert.equal(commands,1);assert.deepEqual(failures,[]);controller.close();
  }
});

test('Muse approval path policy rejects Git, sibling prefixes, symlinks, unknown access and multi-path subjects', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-path-')); t.after(() => rm(root, { recursive:true, force:true }));
  const workspace = path.join(root, 'workspace'); await mkdir(workspace); await mkdir(path.join(workspace, '.git'));
  await symlink(root, path.join(workspace, 'escape'));
  const subject = { kind:'fileAccess', access:'write', workspaceRoot:workspace, path:path.join(workspace,'ok.txt') };
  const options = { workspace, toolName:'write', protectedWrite:false };
  assert.equal(await museFileAccessAllowed(subject, options), true);
  assert.equal(await museFileAccessAllowed(subject,{...options,toolName:'write_file'}),true);
  assert.equal(await museFileAccessAllowed(subject,{...options,toolName:'edit_file'}),true);
  assert.equal(await museFileAccessAllowed({...subject,access:'read'}, {...options,toolName:'read_file'}),false,
    'a missing file is not qualified for read');
  for (const change of [{ path:workspace },{ path:workspace+'-sibling/x' },{ path:path.join(workspace,'.git/config') },
    { path:path.join(workspace,'escape/outside') },{ path:path.join(workspace,'missing/x') },{ access:'execute' },
    { kind:'shell' },{ target:subject.path },{ path:subject.path+'/../x' }])
    assert.equal(await museFileAccessAllowed({ ...subject,...change },options),false);
  assert.equal(await museFileAccessAllowed(subject,{...options,protectedWrite:true}),false);
  assert.equal(await museFileAccessAllowed(subject,{...options,subagentOrigin:{subagentId:'s'}}),false);
  assert.equal(await museFileAccessAllowed(subject,{...options,toolName:'read'}),false);
  assert.equal(await museFileAccessAllowed({...subject,toolName:'read'},options),false);
  assert.equal(Object.isFrozen(MUSE_APPROVAL_DECISION_GUARDS),true);
  const toolFailed = {};
  assert.equal(await museFileAccessAllowed(subject,{...options,toolName:'read'},toolFailed),false);
  assert.equal(toolFailed.guard,'FILE_TOOL_NAME');
  assert.equal(isMuseApprovalDecisionGuard(toolFailed.guard),true);
  assert.equal(isMuseApprovalDecisionGuard('NO_SUCH_GUARD'),false);
});

test('approval predicate details identify only the first failed field and predicate', async () => {
  const base = { sessionId:'s', turnId:'t', itemId:'i', taskId:'task', toolCallId:'call', toolName:'write', approvalId:'a',
    currentRequirementId:{approvalId:'a',sourceIndex:0}, protectedWrite:false, judgeEscalated:false, rawArgs:'{}',
    subject:{kind:'shell'}, availableChoices:[{choiceId:'no',scope:'once',decision:'denied'}] };
  const cases = [[null,'IDS','REQUEST_ABSENT']];
  for (const [field, label] of [['approvalId','APPROVAL_ID'],['sessionId','SESSION_ID'],['turnId','TURN_ID'],
    ['itemId','ITEM_ID'],['taskId','TASK_ID'],['toolCallId','TOOL_CALL_ID'],['toolName','TOOL_NAME']]) {
    for (const [value, suffix] of [[null,'TYPE'],[{},'TYPE'],[0,'TYPE'],['','EMPTY'],['x'.repeat(257),'LENGTH']])
      cases.push([{[field]:value},'IDS',label+'_'+suffix]);
  }
  cases.push([{currentRequirementId:null},'REQUIREMENT','REQUIREMENT_KEYS'],
    [{currentRequirementId:{approvalId:'a',sourceIndex:0,secret:'private-value'}},'REQUIREMENT','REQUIREMENT_KEYS'],
    [{currentRequirementId:{approvalId:'private-id',sourceIndex:-1}},'REQUIREMENT','REQUIREMENT_APPROVAL_ID'],
    [{currentRequirementId:{approvalId:'a',sourceIndex:'private-index'}},'REQUIREMENT','REQUIREMENT_SOURCE_INDEX_TYPE'],
    [{currentRequirementId:{approvalId:'a',sourceIndex:Number.MAX_SAFE_INTEGER+1}},'REQUIREMENT','REQUIREMENT_SOURCE_INDEX_TYPE'],
    [{currentRequirementId:{approvalId:'a',sourceIndex:-1}},'REQUIREMENT','REQUIREMENT_SOURCE_INDEX_NEGATIVE'],
    [{protectedWrite:null,judgeEscalated:null},'FLAGS','PROTECTED_WRITE_TYPE'],
    [{judgeEscalated:'private-value'},'FLAGS','JUDGE_ESCALATED_TYPE'],
    [{rawArgs:null,availableChoices:null},'RAW_ARGS_BOUND','RAW_ARGS_TYPE'],
    [{rawArgs:'x'.repeat(65537)},'RAW_ARGS_BOUND','RAW_ARGS_LENGTH'],
    [{availableChoices:null},'CHOICES_BOUND','CHOICES_TYPE'],
    [{availableChoices:Array(33).fill({})},'CHOICES_BOUND','CHOICES_LENGTH'],
    [{approvalId:'',currentRequirementId:null,protectedWrite:null},'IDS','APPROVAL_ID_EMPTY']);
  for (const [change, code, detail] of cases) {
    const failures = []; let commands = 0;
    const controller = createMuseApprovalController({workspace:'/workspace',getTurn:()=>({turnId:'t',
      items:new Map([['i',{kind:'toolCall',nativeStatus:'inProgress',nativeToolName:'write'}]])}),
      fail:(...args)=>failures.push(args),decide:async()=>{commands++;}});
    await controller.request(change === null ? null : {...base,...change}); await controller.request(base);
    assert.deepEqual(failures,[['Muse approval identity or requirement is invalid',code,detail]]);
    assert.equal(commands,0); assert.equal(controller.endTurn('s','t'),false); controller.close();
    assert.doesNotMatch(JSON.stringify(failures),/private-value|private-id|private-index/);
  }
});

test('predicate enums are immutable, category-bound, and preserve accepted input limits', async () => {
  assert.equal(Object.isFrozen(MUSE_APPROVAL_REJECT_DETAILS),true);
  for (const [code, details] of Object.entries(MUSE_APPROVAL_REJECT_DETAILS)) {
    assert.equal(Object.isFrozen(details),true);
    for (const detail of details) {
      assert.equal(isMuseApprovalRejectDetail(code,detail),true);
      for (const other of MUSE_APPROVAL_REJECT_CODES.filter(c=>c!==code))
        assert.equal(isMuseApprovalRejectDetail(other,detail),false);
    }
  }
  for (const value of [null,{},[],0,'__proto__','constructor','private-value','x'.repeat(65536)]) {
    assert.equal(isMuseApprovalRejectDetail('IDS',value),false);
    assert.equal(isMuseApprovalRejectDetail(value,'REQUEST_ABSENT'),false);
  }
  const long = 'x'.repeat(256), failures = []; let commands = 0;
  const p = {approvalId:long,sessionId:long,turnId:long,itemId:long,taskId:long,toolCallId:long,toolName:long,
    currentRequirementId:{approvalId:long,sourceIndex:Number.MAX_SAFE_INTEGER},protectedWrite:false,judgeEscalated:false,
    rawArgs:' '.repeat(65536),subject:{kind:'shell'},availableChoices:
      Array.from({length:32},(_,i)=>({choiceId:String(i),scope:'once',decision:'denied'}))};
  const controller = createMuseApprovalController({workspace:'/workspace',getTurn:()=>({turnId:long,
    items:new Map([[long,{kind:'toolCall',nativeStatus:'inProgress',nativeToolName:long}]])}),
    fail:(...args)=>failures.push(args),decide:async(p,set)=>{commands++;set('c');return acceptedAck(p);}});
  await controller.request(p); assert.equal(commands,1); assert.deepEqual(failures,[]); controller.close();
});

test('Muse approval joins duplicate presentation, once decision and authoritative resolution', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'muse-approval-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const events=[],commands=[],failures=[];
  const params={sessionId:'session',turnId:'turn',itemId:'item',taskId:'task',toolCallId:'tool',toolName:'write',
    approvalId:'approval',currentRequirementId:{approvalId:'approval',sourceIndex:1},protectedWrite:false,judgeEscalated:false,
    rawArgs:JSON.stringify({path:path.join(root,'file'),content:'actual'}),
    subject:{kind:'fileAccess',access:'write',workspaceRoot:root,path:path.join(root,'file')},
    availableChoices:[{choiceId:'yes',decision:'approved',scope:'once'},{choiceId:'no',decision:'denied',scope:'once'}]};
  const make=writable=>createMuseApprovalController({workspace:root,writable,getTurn:()=>({turnId:'turn',
    items:new Map([['item',{kind:'toolCall',nativeToolName:'write',nativeStatus:'inProgress'}]])}),
    fail:x=>failures.push(x),onEvidence:e=>events.push(e),decide:async(p,set)=>{set('command');commands.push(p);return acceptedAck(p,'command');}});
  const controller=make(true);await controller.request(params);await controller.request(params);
  assert.equal(commands.length,1);assert.deepEqual(commands[0].requirementId,params.currentRequirementId);
  assert.equal(controller.endTurn('other','turn'),true);
  controller.resolved({sessionId:'session',turnId:'turn',itemId:'item',approvalId:'approval',decision:'approved',
    decidedByCommandId:'command',policyResult:'allow',stageEvidence:[{requirementId:params.currentRequirementId}]});
  assert.equal(controller.endTurn('session','turn'),true);assert.equal(events.at(-1).event,'resolved');assert.deepEqual(failures,[]);
  const readonly=make(false);await readonly.request(params);assert.equal(commands.at(-1).choiceId,'no');readonly.close();
});

test('Muse approval fails closed on old guards, stale turn, changed stage, unresolved ACK and contradictory result', async t => {
  const failures=[];
  const params={sessionId:'s',turnId:'t',itemId:'i',taskId:'task',toolCallId:'tool',toolName:'write',approvalId:'a',
    currentRequirementId:{approvalId:'a',sourceIndex:0},protectedWrite:false,judgeEscalated:false,rawArgs:'{}',subject:{kind:'shell'},
    availableChoices:[{choiceId:'no',decision:'denied',scope:'once'}]};
  const make=()=>createMuseApprovalController({workspace:'/workspace',getTurn:()=>({turnId:'t',
    items:new Map([['i',{kind:'toolCall',nativeToolName:'write',nativeStatus:'inProgress'}]])}),
    fail:x=>failures.push(x),decide:async(p,set)=>{set('c');return acceptedAck(p);}});
  for(const p of [{...params,currentRequirementId:undefined,requirementId:params.currentRequirementId},
    {...params,turnId:'wrong'}, {...params,toolName:'read'},
    {...params,availableChoices:[{choiceId:'no',decision:'denied',scope:'session'}]}]) {
    const n=failures.length,c=make();await c.request(p);assert.equal(failures.length,n+1);c.close();
  }
  let c=make();await c.request(params);assert.equal(c.endTurn('s','t'),false);c.close();
  c=make();await c.request(params);c.updated({sessionId:'s',approvalId:'a',currentRequirementId:{approvalId:'a',sourceIndex:1}});c.close();
  c=make();await c.request(params);c.resolved({sessionId:'s',approvalId:'a',turnId:'t',itemId:'i',decision:'approved',
    decidedByCommandId:'c',policyResult:'allow',stageEvidence:[{requirementId:params.currentRequirementId}]});c.close();
  c=make();await c.request(params);c.updated({sessionId:'s',approvalId:'a',currentRequirementId:params.currentRequirementId});c.close();
  c=make();await c.request(params);c.resolved({sessionId:'s',approvalId:'a',turnId:'t',itemId:'i',decision:'denied',
    decidedByCommandId:'c',policyResult:'deny',stageEvidence:[null]});c.close();
  assert.equal(failures.length,9);
});

test('Muse accepts equivalent once choices and host terminal races without counting ACK as resolution', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'muse-equivalent-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const params={sessionId:'s',turnId:'t',itemId:'i',taskId:'task',toolCallId:'tool',toolName:'write',approvalId:'a',
    currentRequirementId:{approvalId:'a',sourceIndex:0},protectedWrite:false,judgeEscalated:false,
    rawArgs:JSON.stringify({path:path.join(root,'file'),content:'safe'}),
    subject:{kind:'fileAccess',access:'write',workspaceRoot:root,path:path.join(root,'file')},
    availableChoices:[{choiceId:'feedback',decision:'approved',scope:'once',acceptsFeedback:true},
      {choiceId:'plain',decision:'approved',scope:'once'},
      {choiceId:'rule',decision:'approved',scope:'once',rulePreview:'persist rule'}]};
  for(const resolvedBy of ['policy','llmJudge']) {
    const failures=[],events=[],commands=[];
    const c=createMuseApprovalController({workspace:root,writable:true,getTurn:()=>({turnId:'t',
      items:new Map([['i',{kind:'toolCall',nativeToolName:'write',nativeStatus:'inProgress'}]])}),
      fail:x=>failures.push(x),onEvidence:e=>events.push(e),decide:async(p,set)=>{set('c');commands.push(p);return acceptedAck(p);}});
    await c.request(params);assert.equal(commands[0].choiceId,'plain');
    for(const kind of ['alreadyTerminal','stageResolved']) c.updated({sessionId:'s',approvalId:'a',
      currentRequirementId:{approvalId:'a',sourceIndex:1},change:{kind}});
    assert.equal(events.filter(e=>e.event==='resolved').length,0);
    c.resolved({sessionId:'s',approvalId:'a',turnId:'t',itemId:'i',resolvedBy,decision:'approved',policyResult:'allow',
      stageEvidence:[{requirementId:params.currentRequirementId}]});
    assert.equal(c.endTurn('s','t'),true);assert.deepEqual(failures,[]);
    assert.equal(events.at(-1).resolvedBy,resolvedBy);assert.equal(events.at(-1).commandId,null);
  }
});

async function materializedHarness(t, { countedCommand = true, requestParams = p => p, ...options } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-terminal-join-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const params = requestParams({ sessionId:'s', turnId:'t', itemId:'i', taskId:'task', toolCallId:'call', toolName:'write', approvalId:'a',
    currentRequirementId:{approvalId:'a',sourceIndex:0}, protectedWrite:false, judgeEscalated:false,
    rawArgs:JSON.stringify({path:path.join(root,'file'),content:'safe'}),
    subject:{kind:'fileAccess',access:'write',workspaceRoot:root,path:path.join(root,'file')},
    availableChoices:[{choiceId:'yes',decision:'approved',scope:'once'}] });
  const state = { turnId:'t', cancelWanted:false,
    items:new Map([['i',{kind:'toolCall',nativeToolName:params.toolName,nativeStatus:'inProgress',
      nativeStart:{callId:params.toolCallId,args:params.rawArgs}}]]) };
  const failures = [], events = [], commands = [];
  let releaseAck, counted;
  const ack = new Promise(resolve => { releaseAck = resolve; });
  const ready = new Promise(resolve => { counted = resolve; });
  const controller = createMuseApprovalController({ workspace:root, writable:true, getTurn:()=>state.missing ? null : state,
    fail:(...args)=>failures.push(args), onEvidence:e=>events.push(e), ...options,
    decide:async(p,set)=>{if(countedCommand)set('c');commands.push(p);counted();return ack;} });
  t.after(() => controller.close());
  const pending = controller.request(params);
  await ready;
  const hint = {sessionId:'s',approvalId:'a',currentRequirementId:{approvalId:'a',sourceIndex:1},
    subject:params.subject,availableChoices:params.availableChoices,change:{kind:'stageResolved'}};
  const resolution = {sessionId:'s',approvalId:'a',turnId:'t',itemId:'i',decision:'approved',policyResult:'allow',
    resolvedBy:'user',decidedByCommandId:'c',stageEvidence:[{requirementId:params.currentRequirementId}]};
  const finishAck = async(value = acceptedAck(params)) => {releaseAck(value);await pending;};
  return {controller,params,state,failures,events,commands,hint,resolution,finishAck,pending,releaseAck};
}

const shellRequest = p => ({ ...p, toolName:'shell', rawArgs:JSON.stringify({command:'echo safe'}),
  subject:{kind:'shell',command:'echo safe',workspaceRoot:p.subject.workspaceRoot,stages:[]} });

async function nativeStagesHarness(t, { timeoutMs, kinds = ['unresolved', 'unresolved'] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-native-stages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = 'printf first > first.txt; printf second > second.txt';
  const p = { sessionId:'s', turnId:'t', itemId:'i', taskId:'task', toolCallId:'call', toolName:'shell',
    approvalId:'a', currentRequirementId:{approvalId:'a',sourceIndex:kinds.indexOf('unresolved')},
    protectedWrite:false, judgeEscalated:false, rawArgs:JSON.stringify({command}),
    subject:{kind:'shell',command,workspaceRoot:root,stages:kinds.map((kind,i)=>({position:i+1,
      totalStages:kinds.length,requirementId:{approvalId:'a',sourceIndex:i},argv:['printf'],argvComplete:false,resolution:{kind}}))},
    availableChoices:[{choiceId:'allow_once',scope:'once',decision:'approved'},{choiceId:'abort',scope:'once',decision:'abort'}] };
  const state = {turnId:'t',cancelWanted:false,items:new Map([['i',{kind:'toolCall',nativeStatus:'inProgress',
    nativeToolName:'shell',nativeStart:{callId:'call',args:p.rawArgs}}]])};
  const failures=[],events=[],commands=[],release=[],ready=[];
  const counted=kinds.map((_,i)=>new Promise(r=>{ready[i]=r;}));
  const controller=createMuseApprovalController({workspace:root,writable:true,timeoutMs,getTurn:()=>state,
    fail:(...a)=>failures.push(a),onEvidence:e=>events.push(e),decide:async(value,set)=>{
      const i=value.requirementId.sourceIndex;set('c'+i);commands.push(value);ready[i]();
      return new Promise(r=>{release[i]=r;});}});
  t.after(()=>controller.close());
  const pending=controller.request(p);await counted[p.currentRequirementId.sourceIndex];
  const update=()=>{const subject=structuredClone(p.subject);subject.stages[0].resolution={kind:'allowOnce'};
    return {sessionId:'s',approvalId:'a',currentRequirementId:{approvalId:'a',sourceIndex:1},
      subject,availableChoices:p.availableChoices,change:{kind:'stageResolved'}};};
  const ack=async(i,patch={})=>{release[i]({approvalId:'a',commandId:'c'+i,status:'accepted',terminal:i===kinds.length-1,...patch});
    await new Promise(setImmediate);};
  const resolution={sessionId:'s',turnId:'t',itemId:'i',approvalId:'a',decision:'approved',policyResult:'allow',
    resolvedBy:'user',decidedByCommandId:'c'+(kinds.length-1),stageEvidence:kinds.map((_,i)=>({
      requirementId:{approvalId:'a',sourceIndex:i},resolution:{kind:'allowOnce'}}))};
  return {controller,p,state,failures,events,commands,counted,pending,update,ack,resolution};
}

test('native multistage once ACKs join each requirement and wait for the full authoritative closure', async t => {
  for(const updateFirst of [false,true]) {
    const h=await nativeStagesHarness(t),next=h.update();
    const waiting=h.controller.waitForTurn('s','t');let finished=false;void waiting.then(()=>{finished=true;});
    if(updateFirst) {h.controller.updated(next);h.controller.updated(next);assert.equal(h.commands.length,1);}
    await h.ack(0);if(!updateFirst)h.controller.updated(next);
    await h.counted[1];h.controller.updated(next);
    assert.equal(h.commands.length,2);assert.equal(finished,false);
    assert.equal(h.events.filter(e=>e.event==='resolved').length,0);
    h.controller.resolved(h.resolution);assert.equal(h.events.filter(e=>e.event==='resolved').length,0);
    await h.ack(1);await waiting;
    assert.deepEqual(h.failures,[]);assert.equal(h.controller.endTurn('s','t'),true);
    assert.deepEqual(h.commands.map(c=>c.requirementId.sourceIndex),[0,1]);
    assert.equal(h.events.filter(e=>e.event==='resolved').length,1,'only the real final frame is emitted');
  }
});

test('native multistage rejects mutated, skipped, foreign and uncounted requirement transitions', async t => {
  for(const mutate of [p=>{p.subject.command='changed';},p=>{p.subject.stages[0].argv=['changed'];},
    p=>{p.subject.stages[0].resolution={kind:'unresolved'};},
    p=>{p.subject.stages[0].resolution={kind:'knownSafe'};},p=>{p.subject.stages[1].resolution={kind:'unknown'};},
    p=>{p.subject.stages.reverse();},p=>{p.subject.stages.push(p.subject.stages[1]);},
    p=>{p.currentRequirementId.sourceIndex=2;},p=>{p.rawArgs='{}';},p=>{p.itemId='foreign';},
    p=>{p.protectedWrite=true;},p=>{p.availableChoices=[];}]) {
    const h=await nativeStagesHarness(t);await h.ack(0);const next=h.update();mutate(next);h.controller.updated(next);
    assert.equal(h.failures.length,1);assert.equal(h.commands.length,1);
  }
  const uncounted=await nativeStagesHarness(t,{kinds:['allowOnce','unresolved']});
  assert.equal(uncounted.commands[0].choiceId,'abort');await uncounted.ack(1);
  const duplicate=await nativeStagesHarness(t);await duplicate.ack(0);
  await duplicate.controller.request({...duplicate.p,currentRequirementId:{approvalId:'a',sourceIndex:1},subject:duplicate.update().subject});
  assert.equal(duplicate.failures[0][2],'DUPLICATE_REQUEST');assert.equal(duplicate.commands.length,1);
  const cancelled=await nativeStagesHarness(t);await cancelled.ack(0);cancelled.state.cancelWanted=true;
  cancelled.controller.updated(cancelled.update());assert.equal(cancelled.commands.length,1);assert.equal(cancelled.failures.length,1);
});

test('native intermediate ACK retains timeout and final closure cannot omit or contradict counted stages', async t => {
  const stalled=await nativeStagesHarness(t,{timeoutMs:5});await stalled.ack(0);
  await new Promise(r=>setTimeout(r,20));assert.equal(stalled.failures[0][2],'RESOLUTION_TIMEOUT');
  for(const mutate of [p=>{p.stageEvidence.shift();},p=>{p.stageEvidence[0].resolution={kind:'knownSafe'};},
    p=>{p.stageEvidence[0].requirementId.approvalId='foreign';},p=>{p.stageEvidence.push(p.stageEvidence[0]);},
    p=>{p.decidedByCommandId='c0';}]) {
    const h=await nativeStagesHarness(t);await h.ack(0);h.controller.updated(h.update());await h.counted[1];await h.ack(1);
    const final=structuredClone(h.resolution);mutate(final);h.controller.resolved(final);
    assert.equal(h.failures.length,1);assert.equal(h.controller.endTurn('s','t'),false);
  }
  const premature=await nativeStagesHarness(t);await premature.ack(0);
  premature.controller.resolved({...premature.resolution,decidedByCommandId:'c0'});
  assert.equal(premature.failures.length,1);assert.equal(premature.commands.length,1);
});

test('native unchanged knownSafe stages may be skipped but cannot become new permission demands', async t => {
  const h=await nativeStagesHarness(t,{kinds:['unresolved','knownSafe','unresolved']});await h.ack(0);
  const next=h.update();next.currentRequirementId.sourceIndex=2;h.controller.updated(next);await h.counted[2];await h.ack(2);
  const final=structuredClone(h.resolution);final.stageEvidence[1].resolution={kind:'knownSafe'};h.controller.resolved(final);
  assert.deepEqual(h.failures,[]);assert.equal(h.controller.endTurn('s','t'),true);assert.equal(h.commands.length,2);
  for(const kind of ['unresolved','unknown']) {
    const changed=await nativeStagesHarness(t,{kinds:['unresolved','knownSafe','unresolved']});await changed.ack(0);
    const update=changed.update();update.currentRequirementId.sourceIndex=2;update.subject.stages[1].resolution={kind};
    changed.controller.updated(update);assert.equal(changed.failures.length,1);assert.equal(changed.commands.length,1);
  }
  const unknown=await nativeStagesHarness(t,{kinds:['unknown','unresolved']});
  assert.equal(unknown.commands[0].choiceId,'abort');await unknown.ack(1);
  const policy=await nativeStagesHarness(t);await policy.ack(0);
  policy.controller.resolved({...policy.resolution,resolvedBy:'policy',decidedByCommandId:undefined});
  assert.equal(policy.failures.length,1);
});

test('unstaged shell completion joins empty evidence with its counted command and terminal ACK', async t => {
  for (const ackFirst of [false,true]) {
    const h = await materializedHarness(t,{requestParams:shellRequest});
    if (ackFirst) await h.finishAck();
    h.controller.resolved({...h.resolution,stageEvidence:[]});
    if (!ackFirst) {
      assert.equal(h.events.filter(e=>e.event==='resolved').length,0);
      await h.finishAck();
    }
    await h.controller.waitForTurn('s','t');
    assert.deepEqual(h.failures,[]);assert.equal(h.controller.endTurn('s','t'),true);
    assert.equal(h.commands.length,1);assert.equal(h.events.filter(e=>e.event==='resolved').length,1);
  }
});

test('empty shell evidence cannot excuse foreign authority, another stage, missing ACK or file completion', async t => {
  const variants = [
    {requestParams:p=>p},
    {requestParams:p=>({...shellRequest(p),currentRequirementId:{approvalId:'a',sourceIndex:1}})},
    {requestParams:p=>({...shellRequest(p),subject:{...shellRequest(p).subject,stages:[{
      position:1,totalStages:1,requirementId:p.currentRequirementId,argv:['echo','safe'],argvComplete:true,resolution:{kind:'unresolved'}}]}})},
    {resolution:{decidedByCommandId:'foreign'}}, {resolution:{resolvedBy:'policy'}},
    {resolution:{turnId:'foreign'}}, {resolution:{itemId:'foreign'}}, {resolution:{amendment:{}}},
    {ack:{terminal:false}}, {ack:{commandId:'foreign'}},
  ];
  for (const v of variants) {
    const h = await materializedHarness(t,{requestParams:v.requestParams??shellRequest});
    h.controller.resolved({...h.resolution,stageEvidence:[],...v.resolution});
    await h.finishAck({...acceptedAck(h.params),...v.ack});
    assert.equal(h.controller.endTurn('s','t'),false);assert.ok(h.failures.length);
    assert.equal(h.commands.length,1);
  }
  const h = await materializedHarness(t,{requestParams:shellRequest});
  h.controller.resolved({...h.resolution,stageEvidence:[]});
  assert.equal(h.events.filter(e=>e.event==='resolved').length,0);
  assert.equal(h.controller.endTurn('s','t'),false);await h.finishAck();
  const shifted = await materializedHarness(t,{requestParams:shellRequest});
  shifted.controller.updated(shifted.hint);await shifted.finishAck();
  assert.equal(shifted.failures[0][2],'UPDATE_REQUIREMENT');assert.equal(shifted.controller.endTurn('s','t'),false);
});

test('terminal shell progress preserves immutable subject binding across key order and current-stage resolution', async t => {
  const requestParams = p => ({...shellRequest(p),subject:{...shellRequest(p).subject,stages:[{
    position:1,totalStages:1,requirementId:p.currentRequirementId,argv:['echo','safe'],argvComplete:true,resolution:{kind:'unresolved'}}]}});
  for (const ackFirst of [false,true]) {
    const h = await materializedHarness(t,{requestParams});
    if (ackFirst) await h.finishAck();
    const subject = structuredClone(h.params.subject);subject.stages[0].resolution={kind:'userAllow'};
    const hint = {...h.hint,currentRequirementId:h.params.currentRequirementId,subject};
    h.controller.updated(hint);
    h.controller.updated({...hint,subject:Object.fromEntries(Object.entries(subject).reverse())});
    assert.equal(h.events.filter(e=>e.event==='resolved').length,0,'progress is not authority');
    h.controller.resolved(h.resolution);if(!ackFirst)await h.finishAck();
    assert.deepEqual(h.failures,[]);assert.equal(h.controller.endTurn('s','t'),true);assert.equal(h.commands.length,1);
  }
  for (const mutate of [s=>{s.command='echo unsafe';},s=>{s.workspaceRoot='/foreign';},
    s=>{s.stages[0].argv=['unsafe'];},s=>{s.stages[0].resolution={kind:'policyAllow'};},
    s=>{s.stages[0].resolution={kind:'userAllow',argvPrefix:['echo']};},s=>{s.stages.push(s.stages[0]);}]) {
    const h = await materializedHarness(t,{requestParams});const subject=structuredClone(h.params.subject);
    subject.stages[0].resolution={kind:'userAllow'};mutate(subject);
    h.controller.updated({...h.hint,currentRequirementId:h.params.currentRequirementId,subject});await h.finishAck();
    assert.equal(h.failures[0][2],'UPDATE_SUBJECT');assert.equal(h.controller.endTurn('s','t'),false);
  }
});

test('materialized approval joins all hint/ACK/resolution orders with one counted command', async t => {
  for (const order of ['HAR','HRA','AHR','ARH','RHA','RAH']) {
    const h = await materializedHarness(t);
    for (const event of order) {
      if (event === 'H') {
        h.controller.updated(h.hint);
        h.controller.updated({...h.hint,viewCursor:'redelivery'});
        await h.controller.request({...h.params,viewCursor:'duplicate-request'});
      } else if (event === 'A') await h.finishAck();
      else h.controller.resolved(h.resolution);
    }
    await h.controller.waitForTurn('s','t');
    assert.equal(h.controller.endTurn('s','t'),true,order);
    assert.deepEqual(h.failures,[],order);assert.equal(h.commands.length,1,order);
    assert.equal(h.events.filter(e=>e.event==='resolved').length,1,order);
  }
});

test('materialized ACK validates every binding and failed commands never release hinted authority', async t => {
  for (const [change,detail] of [[{approvalId:'private'},'ACK_APPROVAL_ID'],[{commandId:'private'},'ACK_COMMAND_ID'],
    [{status:'rejected'},'ACK_STATUS'],[{terminal:false},'ACK_TERMINAL'],[{terminal:undefined},'ACK_TERMINAL']]) {
    const h = await materializedHarness(t);
    h.controller.updated(h.hint);h.controller.resolved(h.resolution);
    await h.finishAck({...acceptedAck(h.params),...change});
    assert.equal(h.controller.endTurn('s','t'),false);
    assert.equal(h.failures[0][1],'APPROVAL_ACK');assert.equal(h.failures[0][2],detail);
    assert.equal(h.commands.length,1);
    assert.doesNotMatch(JSON.stringify(h.failures),/private/);
  }
  const h = await materializedHarness(t);
  h.controller.updated(h.hint);await h.finishAck(null);
  assert.equal(h.failures[0][2],'ACK_APPROVAL_ID');assert.equal(h.controller.endTurn('s','t'),false);
});

test('materialized terminal updates reject changed bindings before and after ACK, not just new stages', async t => {
  const cases = [
    [{sessionId:'foreign'},'UPDATE_IDENTITY'],[{approvalId:'foreign'},'UPDATE_IDENTITY'],
    ...['turnId','itemId','taskId','toolCallId','toolName'].map(k=>[{[k]:'foreign'},'UPDATE_IDENTITY']),
    [{subagentOrigin:{}},'UPDATE_IDENTITY'],[{amendment:{}},'UPDATE_IDENTITY'],
    [{currentRequirementId:{approvalId:'foreign',sourceIndex:1}},'UPDATE_REQUIREMENT'],
    [{currentRequirementId:{approvalId:'a',sourceIndex:-1}},'UPDATE_REQUIREMENT'],
    [{subject:{kind:'fileAccess',path:'/private/secret'}},'UPDATE_SUBJECT'],
    [{availableChoices:[]},'UPDATE_CHOICES'],[{change:{kind:'newStage'}},'UPDATE_KIND'],
  ];
  for (const ackFirst of [false,true]) for (const [change,detail] of cases) {
    const h = await materializedHarness(t);
    if (ackFirst) await h.finishAck();
    h.controller.updated({...h.hint,...change});
    if (!ackFirst) await h.finishAck();
    assert.equal(h.failures[0][1],'APPROVAL_UPDATE');assert.equal(h.failures[0][2],detail);
    assert.equal(h.controller.endTurn('s','t'),false);assert.equal(h.commands.length,1);
    assert.doesNotMatch(JSON.stringify(h.failures),/foreign|private|secret/);
  }
  const h = await materializedHarness(t);
  h.controller.updated(h.hint);
  h.controller.updated({...h.hint,currentRequirementId:{approvalId:'a',sourceIndex:2}});
  await h.finishAck();
  assert.equal(h.failures[0][2],'UPDATE_CONTRADICTION');assert.equal(h.commands.length,1);
});

test('hints cannot resolve, replay a closed session, or outrun cancellation, timeout and ACK validation', async t => {
  for (const action of ['unresolved','cancel','close','closeSession','timeout','retiredTurn']) {
    const h = await materializedHarness(t, action === 'timeout' ? {timeoutMs:20} : {});
    h.controller.updated(h.hint);
    if (action === 'cancel') h.state.cancelWanted = true;
    if (action === 'close') h.controller.close();
    if (action === 'closeSession') h.controller.closeSession('s');
    if (action === 'retiredTurn') h.state.turnId = 'replacement';
    if (action === 'timeout') await new Promise(resolve=>setTimeout(resolve,35));
    const before = h.events.length;
    await h.finishAck();
    if (['close','closeSession'].includes(action)) {
      assert.equal(h.events.length,before);
      // No stale resolution or decision may resurrect the removed entry.
      h.controller.resolved(h.resolution);
      assert.equal(h.controller.endTurn('s','t'),false);
    } else {
      assert.equal(h.controller.endTurn('s','t'),false,action);
      assert.equal(h.failures[0][1],'APPROVAL_LIFECYCLE',action);
    }
    assert.equal(h.commands.length,1);
  }
  const h = await materializedHarness(t);
  h.controller.updated(h.hint);h.controller.resolved(h.resolution);
  let finished = false;
  const joined = h.controller.waitForTurn('s','t').then(()=>{finished=true;});
  await new Promise(resolve=>setTimeout(resolve,10));assert.equal(finished,false);
  await h.finishAck();await joined;assert.equal(h.controller.endTurn('s','t'),true);
  const timed = await materializedHarness(t,{timeoutMs:20});
  timed.controller.updated(timed.hint);timed.controller.resolved(timed.resolution);
  await new Promise(resolve=>setTimeout(resolve,35));await timed.finishAck();
  assert.equal(timed.failures[0][2],'RESOLUTION_TIMEOUT');assert.equal(timed.controller.endTurn('s','t'),false);
});

test('materialized authoritative resolutions remain strict under reordering and redelivery', async t => {
  for (const change of [{turnId:'foreign'},{itemId:'foreign'},{taskId:'foreign'},{toolCallId:'foreign'},
    {toolName:'foreign'},{decidedByCommandId:'foreign'},{policyResult:'deny'},{stageEvidence:[]},
    {subagentOrigin:{}},{amendment:{}}]) {
    const h = await materializedHarness(t);
    h.controller.updated(h.hint);h.controller.resolved({...h.resolution,...change});await h.finishAck();
    assert.equal(h.controller.endTurn('s','t'),false);assert.equal(h.failures[0][1],'APPROVAL_RESOLUTION');
  }
  const h = await materializedHarness(t);
  h.controller.resolved(h.resolution);
  h.controller.resolved({...h.resolution,viewCursor:'duplicate'});
  h.controller.resolved({...h.resolution,stageEvidence:[...h.resolution.stageEvidence,{requirementId:{approvalId:'a',sourceIndex:1}}]});
  await h.finishAck();assert.equal(h.failures[0][2],'RESOLUTION_CONTRADICTION');assert.equal(h.controller.endTurn('s','t'),false);
});

test('materialized resolution details preserve rejection order without retaining native values', async t => {
  const cases = [
    [{sessionId:'private'},null,'RESOLUTION_ENTRY'],
    [{},state=>{state.missing=true;},'RESOLUTION_CURRENT_NO_TURN'],
    [{},state=>{state.turnId='private';},'RESOLUTION_CURRENT_TURN'],
    [{},state=>{state.items.delete('i');},'RESOLUTION_CURRENT_NO_ITEM'],
    [{},state=>{state.items.get('i').kind='private';},'RESOLUTION_CURRENT_ITEM_KIND'],
    [{},state=>{state.items.get('i').nativeToolName='private';},'RESOLUTION_CURRENT_TOOL_NAME'],
    [{subagentOrigin:{secret:'private'}},null,'RESOLUTION_SUBAGENT'],
    [{turnId:'private'},null,'RESOLUTION_TURN_ID'],
    [{taskId:'private'},null,'RESOLUTION_TASK_ID'],
    [{toolCallId:'private'},null,'RESOLUTION_TOOL_CALL_ID'],
    [{toolName:'private'},null,'RESOLUTION_TOOL_NAME'],
    [{itemId:'private'},null,'RESOLUTION_ITEM_ID'],
    [{decision:'private'},null,'RESOLUTION_DECISION'],
    [{resolvedBy:'private'},null,'RESOLUTION_RESOLVER'],
    [{},null,'RESOLUTION_COMMAND_ABSENT'],
    [{decision:'denied'},null,'RESOLUTION_DECISION_MISMATCH'],
    [{decidedByCommandId:'private'},null,'RESOLUTION_USER_COMMAND_ID'],
    [{resolvedBy:'policy',decidedByCommandId:'private'},null,'RESOLUTION_HOST_COMMAND_ID'],
    [{policyResult:'private'},null,'RESOLUTION_POLICY'],
    [{stageEvidence:{private:'private'}},null,'RESOLUTION_STAGES_TYPE'],
    [{stageEvidence:[]},null,'RESOLUTION_STAGES_EMPTY'],
    [{stageEvidence:[null,{requirementId:{approvalId:'private',sourceIndex:0}}]},null,'RESOLUTION_STAGE_MATCH'],
    [{stageEvidence:[{requirementId:{approvalId:'a',sourceIndex:1}}]},null,'RESOLUTION_STAGE_MATCH'],
  ];
  for (const ackFirst of [false,true]) for (const [change,retire,detail] of cases) {
    if(ackFirst&&detail==='RESOLUTION_COMMAND_ABSENT')continue;
    const h=await materializedHarness(t,{countedCommand:detail!=='RESOLUTION_COMMAND_ABSENT'});
    if(ackFirst)await h.finishAck();
    retire?.(h.state);
    h.controller.resolved({...h.resolution,...change});
    if(!ackFirst)await h.finishAck();
    assert.equal(h.failures[0][1],'APPROVAL_RESOLUTION',detail);
    assert.equal(h.failures[0][2],detail);assert.equal(isMuseApprovalRejectDetail('APPROVAL_RESOLUTION',detail),true);
    assert.equal(h.controller.endTurn('s','t'),false);assert.equal(h.commands.length,1);
    assert.equal(h.events.filter(e=>e.event==='resolved').length,0);
    assert.doesNotMatch(JSON.stringify(h.failures),/private|secret/);
  }
  for (const [change,detail] of [
    [{subagentOrigin:{},turnId:'private',stageEvidence:null},'RESOLUTION_SUBAGENT'],
    [{taskId:'private',toolCallId:'private',itemId:'private'},'RESOLUTION_TASK_ID'],
    [{toolCallId:'private',toolName:'private'},'RESOLUTION_TOOL_CALL_ID'],
    [{decision:'private',resolvedBy:'private',stageEvidence:null},'RESOLUTION_DECISION'],
    [{decidedByCommandId:'private',policyResult:'private',stageEvidence:null},'RESOLUTION_USER_COMMAND_ID'],
    [{policyResult:'private',stageEvidence:null},'RESOLUTION_POLICY'],
  ]) {
    const h=await materializedHarness(t);h.controller.resolved({...h.resolution,...change});await h.finishAck();
    assert.equal(h.failures[0][2],detail);assert.equal(h.controller.endTurn('s','t'),false);
  }
  const missing=await materializedHarness(t,{countedCommand:false});
  missing.controller.resolved({...missing.resolution,decidedByCommandId:'private',policyResult:'private'});
  await missing.finishAck();assert.equal(missing.failures[0][2],'RESOLUTION_COMMAND_ABSENT');
});

test('resolution diagnostics keep valid mixed stage evidence and optional identity semantics', async t => {
  for (const resolvedBy of [undefined,'user','policy','llmJudge']) {
    const h=await materializedHarness(t);
    h.controller.resolved({...h.resolution,resolvedBy,taskId:'task',toolCallId:'call',toolName:'write',
      stageEvidence:[null,{requirementId:{approvalId:'foreign',sourceIndex:9}},...h.resolution.stageEvidence]});
    await h.finishAck();assert.deepEqual(h.failures,[]);assert.equal(h.controller.endTurn('s','t'),true);
  }
});

test('host approval never broadens protected path authority or admits foreign resolutions', async()=>{
  for(const target of ['/workspace/.git/config','/outside/file']) {
    const failures=[],events=[];
    const p={sessionId:'s',turnId:'t',itemId:'i',taskId:'task',toolCallId:'tool',toolName:'write',approvalId:'a',
      currentRequirementId:{approvalId:'a',sourceIndex:0},protectedWrite:false,judgeEscalated:false,
      rawArgs:JSON.stringify({path:target,content:'bad'}),
      subject:{kind:'fileAccess',access:'write',workspaceRoot:'/workspace',path:target},
      availableChoices:[{choiceId:'no',decision:'denied',scope:'once'}]};
    const c=createMuseApprovalController({workspace:'/workspace',writable:true,getTurn:()=>({turnId:'t',
      items:new Map([['i',{kind:'toolCall',nativeToolName:'write',nativeStatus:'inProgress'}]])}),
      fail:x=>failures.push(x),onEvidence:e=>events.push(e),decide:async(p,set)=>{set('c');return acceptedAck(p);}});
    await c.request(p);
    c.resolved({sessionId:'s',approvalId:'a',turnId:'t',itemId:'i',resolvedBy:'policy',decision:'approved',policyResult:'allow',
      stageEvidence:[{requirementId:p.currentRequirementId}]});
    assert.deepEqual(failures,['MUSE_APPROVAL_HOST_APPROVED_OUT_OF_SCOPE']);
    assert.equal(events.at(-1).hostApprovedOutOfScope,true);assert.equal(c.endTurn('s','t'),false);
  }
  const failures=[];
  const c=createMuseApprovalController({getTurn:()=>null,fail:x=>failures.push(x)});
  c.resolved({sessionId:'s',approvalId:'unknown',turnId:'t',itemId:'i',resolvedBy:'policy',decision:'approved',policyResult:'allow',stageEvidence:[]});
  assert.equal(failures.length,1);c.close();
  const amendmentFailures=[];
  const amended=createMuseApprovalController({fail:x=>amendmentFailures.push(x)});
  amended.resolved({sessionId:'s',approvalId:'a',turnId:'t',itemId:'i',resolvedBy:'policy',decision:'approved',policyResult:'allow',
    amendment:{durability:'session',rulePreview:'allow future writes'},stageEvidence:[]});
  assert.deepEqual(amendmentFailures,['MUSE_APPROVAL_RULE_AMENDMENT_UNQUALIFIED']);amended.close();
});

test('cancellation during approval validation or before command dispatch cannot grant execution', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-approval-cancel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const phase of ['validation', 'dispatch']) {
    const rawArgs = JSON.stringify({ cmd: 'node --version', workdir: root });
    const state = { turnId: 't', cancelWanted: false, items: new Map([['i', { kind: 'toolCall',
      nativeToolName: 'exec_command', nativeStatus: 'inProgress', nativeStart: { callId: 'call', args: rawArgs } }]]) };
    const commands = [], failures = [];
    const p = { sessionId: 's', turnId: 't', itemId: 'i', taskId: 'task', toolCallId: 'call', toolName: 'exec_command',
      approvalId: 'a', currentRequirementId: { approvalId: 'a', sourceIndex: 0 }, protectedWrite: false,
      judgeEscalated: false, rawArgs, subject: { kind: 'shell', command: 'node --version', workspaceRoot: root },
      availableChoices: [{ choiceId: 'allow', decision: 'approved', scope: 'once' }] };
    const c = createMuseApprovalController({ workspace: root, writable: true, getTurn: () => state,
      fail: reason => failures.push(reason), decide: async (...args) => commands.push(args),
      onEvidence: () => { if (phase === 'dispatch') state.cancelWanted = true; } });
    t.after(() => c.close());
    const pending = c.request(p);
    if (phase === 'validation') state.cancelWanted = true;
    await pending;
    assert.equal(commands.length, 0, phase);
    assert.equal(failures.length, 1, phase);
    assert.equal(c.endTurn('s', 't'), false, 'unresolved cancelled approval cannot qualify a completed turn');
  }
});

test('host resolution during asynchronous path validation is joined before a client decision', async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'muse-resolution-race-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const p={sessionId:'s',turnId:'t',itemId:'i',taskId:'task',toolCallId:'tool',toolName:'write',approvalId:'a',
    currentRequirementId:{approvalId:'a',sourceIndex:0},protectedWrite:false,judgeEscalated:false,
    rawArgs:JSON.stringify({path:path.join(root,'file'),content:'safe'}),
    subject:{kind:'fileAccess',access:'write',workspaceRoot:root,path:path.join(root,'file')},
    availableChoices:[{choiceId:'yes',decision:'approved',scope:'once'}]};
  const failures=[],events=[],commands=[];
  const c=createMuseApprovalController({workspace:root,writable:true,getTurn:()=>({turnId:'t',
    items:new Map([['i',{kind:'toolCall',nativeToolName:'write',nativeStatus:'inProgress'}]])}),
    fail:x=>failures.push(x),onEvidence:e=>events.push(e),decide:async(...args)=>commands.push(args)});
  const pending=c.request(p);
  c.resolved({sessionId:'s',approvalId:'a',turnId:'t',itemId:'i',resolvedBy:'policy',decision:'approved',policyResult:'allow',
    stageEvidence:[{requirementId:p.currentRequirementId}]});
  await c.waitForTurn('s','t');
  await pending;
  c.updated({sessionId:'s',approvalId:'a',currentRequirementId:{approvalId:'a',sourceIndex:1},
    change:{kind:'alreadyTerminal'},subject:p.subject,availableChoices:p.availableChoices});
  assert.equal(c.endTurn('s','t'),true);assert.deepEqual(failures,[]);assert.deepEqual(commands,[]);
  assert.equal(events.length,1);assert.equal(events[0].event,'resolved');
});


test('isolated shell approvals bind the native command, item and cwd; read-only and widening stay denied', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'muse-shell-'));
  t.after(() => rm(workspace, {recursive:true,force:true}));
  await mkdir(path.join(workspace, 'sub'));
  await symlink(path.dirname(workspace), path.join(workspace, 'escape'));
  const command = 'node --test', rawArgs = JSON.stringify({cmd:command,workdir:workspace});
  const params = {sessionId:'s',turnId:'t',itemId:'i',taskId:'task',toolCallId:'call',toolName:'exec_command',approvalId:'a',
    currentRequirementId:{approvalId:'a',sourceIndex:0}, protectedWrite:false,judgeEscalated:false,rawArgs,
    subject:{kind:'shell',command,workspaceRoot:workspace},
    availableChoices:[{choiceId:'allow',scope:'once',decision:'approved'}, {choiceId:'deny',scope:'once',decision:'denied'}]};
  for (const [change, nativeChange, writable, allowed] of [
    [{},{},true,true], [{},{},false,false],
    [{rawArgs:JSON.stringify({cmd:command,workdir:workspace+'/sub'})},{},true,true],
    [{subject:{...params.subject,command:'other'}},{},true,false],
    [{toolCallId:'foreign'},{},true,false], [{},{callId:'foreign'},true,false],
    [{},{args:'foreign'},true,false], [{toolName:'unknown'},{tool:'unknown'},true,false],
    [{protectedWrite:true},{},true,false], [{judgeEscalated:true},{},true,false],
    [{subagentOrigin:{}},{},true,false], [{amendment:{}},{},true,false], [{stages:[]},{},true,false],
    // subject.stages:[] approves as single-stage (E9 wire shape); pinned by the
    // dedicated empty-stage-list test below, not by this deny table.
    [{subject:{...params.subject,workspaceRoot:'/other'}},{},true,false],
    ...[{cmd:command,command}, {cmd:command,workdir:'/etc'}, {cmd:command,workdir:workspace+'/escape'},
      {cmd:command,cwd:workspace,workdir:workspace}, {cmd:command,env:{}}, {cmd:command,sandbox_permissions:'require_escalated'},
      {cmd:command,workdir:'relative'}].map(args=>[{rawArgs:JSON.stringify(args)},{},true,false]),
  ]) {
    const request = {...params,...change};
    const item = {kind:'toolCall',nativeStatus:'inProgress',nativeToolName:request.toolName,
      nativeStart:{callId:params.toolCallId,tool:request.toolName,args:request.rawArgs,...nativeChange}};
    const failures=[], commands=[];
    let controller;
    controller=createMuseApprovalController({workspace,writable,
      getTurn:()=>({turnId:'t',items:new Map([['i',item]])}),fail:m=>failures.push(m),
      decide:async(p,set)=>{set('c');commands.push(p);
        controller.resolved({sessionId:'s',turnId:'t',itemId:'i',approvalId:'a',decision:allowed?'approved':'denied',
          policyResult:allowed?'allow':'deny',decidedByCommandId:'c',resolvedBy:'user',
          stageEvidence:[{requirementId:params.currentRequirementId}]});
        return {approvalId:'a',commandId:'c',status:'accepted',terminal:true};}});
    await controller.request(request);
    assert.deepEqual(failures,[],JSON.stringify(change));
    assert.equal(commands[0].choiceId,allowed?'allow':'deny',JSON.stringify(change));
    assert.equal(controller.endTurn('s','t'),true);controller.close();
  }
});

test('policy-deny with no denied choice falls back to the abort pair and resolves as denied', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'muse-deny-abort-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const rawArgs=JSON.stringify({command:'node --version',description:'probe'});
  const params={sessionId:'s',turnId:'t',itemId:'i',taskId:'task',toolCallId:'call_1',toolName:'bash',
    approvalId:'a',currentRequirementId:{approvalId:'a',sourceIndex:1},protectedWrite:false,judgeEscalated:false,
    rawArgs,subject:{kind:'shell',command:'node --version',
      stages:[{argv:['node','--version'],argvComplete:true,position:1,requirementId:{approvalId:'a',sourceIndex:0}}]},
    availableChoices:[{choiceId:'allow_once',decision:'approved',scope:'once'},
      {choiceId:'abort',decision:'abort',scope:'once',acceptsFeedback:true}]};
  const item={kind:'toolCall',nativeToolName:'bash',nativeStatus:'inProgress',
    nativeStart:{callId:'call_1',tool:'bash',args:rawArgs}};
  const run=async availableChoices => {
    const events=[],commands=[],failures=[];
    const controller=createMuseApprovalController({workspace:root,writable:true,
      getTurn:()=>({turnId:'t',items:new Map([['i',item]])}),fail:(...a)=>failures.push(a),
      onEvidence:e=>events.push(e),decide:async(p,set)=>{set('c');commands.push(p);return acceptedAck(p);}});
    t.after(()=>controller.close());
    await controller.request({...params,availableChoices});
    return {controller,events,commands,failures};
  };
  const abortOnly=await run(params.availableChoices);
  assert.deepEqual(abortOnly.failures,[]);
  assert.equal(abortOnly.commands.length,1);
  assert.equal(abortOnly.commands[0].choiceId,'abort');
  assert.equal(abortOnly.events.find(e=>e.event==='decision').decision,'abort');
  const abortDecision = abortOnly.events.find(e=>e.event==='decision');
  assert.equal(abortDecision.allowed,false);
  assert.equal(abortDecision.shellAllowed,false);
  assert.equal(abortDecision.fileAllowed,false);
  assert.equal(abortDecision.decisionFailedGuard,'STAGE_COHERENCE');
  assert.equal(isMuseApprovalDecisionGuard(abortDecision.decisionFailedGuard),true);
  abortOnly.controller.resolved({sessionId:'s',turnId:'t',itemId:'i',approvalId:'a',decision:'abort',
    decidedByCommandId:'c',resolvedBy:'user',policyResult:'deny',
    stageEvidence:[{requirementId:params.currentRequirementId}]});
  assert.deepEqual(abortOnly.failures,[]);
  assert.equal(abortOnly.controller.endTurn('s','t'),true);
  assert.equal(abortOnly.events.at(-1).decision,'abort');
  assert.equal(abortOnly.events.find(e=>e.event==='resolved').allowed,false);
  const both=await run([...params.availableChoices,
    {choiceId:'deny_once',decision:'denied',scope:'once'}]);
  assert.deepEqual(both.failures,[]);
  assert.equal(both.commands[0].choiceId,'deny_once');
});

test('turn completion waits briefly for an in-flight resolution, then still fails closed', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'muse-resolve-grace-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const rawArgs=JSON.stringify({command:'node --version'});
  const params={sessionId:'s',turnId:'t',itemId:'i',taskId:'task',toolCallId:'call_1',toolName:'bash',
    approvalId:'a',currentRequirementId:{approvalId:'a',sourceIndex:1},protectedWrite:false,judgeEscalated:false,
    rawArgs,subject:{kind:'shell',command:'node --version'},
    availableChoices:[{choiceId:'allow_once',decision:'approved',scope:'once'}]};
  const item={kind:'toolCall',nativeToolName:'bash',nativeStatus:'inProgress',
    nativeStart:{callId:'call_1',tool:'bash',args:rawArgs}};
  const make=options=>{const failures=[],commands=[];
    const controller=createMuseApprovalController({workspace:root,writable:true,
      getTurn:()=>({turnId:'t',items:new Map([['i',item]])}),fail:(...a)=>failures.push(a),
      decide:async(p,set)=>{set('c');commands.push(p);return acceptedAck(p);},...options});
    t.after(()=>controller.close());return {controller,failures,commands};};
  const resolution={sessionId:'s',turnId:'t',itemId:'i',approvalId:'a',decision:'approved',
    decidedByCommandId:'c',resolvedBy:'user',policyResult:'allow',
    stageEvidence:[{requirementId:params.currentRequirementId}]};
  const raced=make({});
  await raced.controller.request(params);
  const waited=raced.controller.waitForTurn('s','t');
  await new Promise(resolve=>setTimeout(resolve,50));
  raced.controller.resolved(resolution);
  await waited;
  assert.deepEqual(raced.failures,[]);
  assert.equal(raced.controller.endTurn('s','t'),true);
  const unconfirmed=make({resolutionGraceMs:150});
  await unconfirmed.controller.request(params);
  const start=Date.now();
  await unconfirmed.controller.waitForTurn('s','t');
  assert.ok(Date.now()-start>=140,'grace waited for the missing resolution');
  assert.equal(unconfirmed.controller.endTurn('s','t'),false);
  assert.equal(unconfirmed.failures.length,1);
  assert.match(unconfirmed.failures[0][0],/before authoritative approval resolution/);
});

test('coherent multistage shell approves; incoherent stages deny without failing', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'muse-stages-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const rawArgs=JSON.stringify({command:'node --version; echo done',description:'probe'});
  const stage=(i,n,kind,approvalId='a')=>({argv:['x'],argvComplete:i===0,position:i+1,totalStages:n,
    requirementId:{approvalId,sourceIndex:i},resolution:{kind}});
  const base={sessionId:'s',turnId:'t',itemId:'i',taskId:'task',toolCallId:'call_1',toolName:'bash',
    approvalId:'a',currentRequirementId:{approvalId:'a',sourceIndex:1},protectedWrite:false,judgeEscalated:false,
    rawArgs,subject:{kind:'shell',command:'node --version; echo done',
      stages:[stage(0,2,'policyAllow'),stage(1,2,'unresolved')]},
    availableChoices:[{choiceId:'allow_once',decision:'approved',scope:'once'},
      {choiceId:'abort',decision:'abort',scope:'once',acceptsFeedback:true}]};
  const item={kind:'toolCall',nativeToolName:'bash',nativeStatus:'inProgress',
    nativeStart:{callId:'call_1',tool:'bash',args:rawArgs}};
  const run=async params=>{const events=[],commands=[],failures=[];
    const controller=createMuseApprovalController({workspace:root,writable:true,
      getTurn:()=>({turnId:'t',items:new Map([['i',item]])}),fail:(...a)=>failures.push(a),
      onEvidence:e=>events.push(e),decide:async(p,set)=>{set('c');commands.push(p);return acceptedAck(p);}});
    t.after(()=>controller.close());
    await controller.request(params);return {controller,events,commands,failures};};
  const coherent=await run(base);
  assert.deepEqual(coherent.failures,[]);
  assert.equal(coherent.commands[0].choiceId,'allow_once');
  const allowDecision=coherent.events.find(e=>e.event==='decision');
  assert.equal(allowDecision.allowed,true);
  assert.equal(allowDecision.shellAllowed,true);
  assert.equal(allowDecision.decisionFailedGuard,null);
  coherent.controller.resolved({sessionId:'s',turnId:'t',itemId:'i',approvalId:'a',decision:'approved',
    decidedByCommandId:'c',resolvedBy:'user',policyResult:'allow',
    stageEvidence:[{requirementId:base.currentRequirementId}]});
  assert.deepEqual(coherent.failures,[]);
  assert.equal(coherent.controller.endTurn('s','t'),true);
  const userSettled=await run({...base,
    subject:{...base.subject,stages:[stage(0,2,'userAllow'),stage(1,2,'unresolved')]}});
  assert.deepEqual(userSettled.failures,[]);
  assert.equal(userSettled.commands[0].choiceId,'allow_once');
  const incoherent=[
    {...base.subject,stages:[stage(0,2,'policyAllow','foreign'),stage(1,2,'unresolved')]},
    {...base.subject,stages:[stage(0,2,'unresolved'),stage(1,2,'unresolved')]},
    {...base.subject,stages:[stage(0,2,'policyAllow'),stage(1,2,'policyAllow')]},
    {...base.subject,stages:[stage(0,2,'policyAllow'),stage(1,2,'bogus-kind')]},
    {...base.subject,stages:[stage(1,2,'unresolved'),stage(0,2,'policyAllow')]},
    {...base.subject,stages:'x'},
    {...base.subject,stages:Array.from({length:65},(_,i)=>stage(i,65,i===1?'unresolved':'policyAllow'))},
  ];
  for (const [index, subject] of incoherent.entries()) {
    const denied=await run({...base,subject});
    assert.deepEqual(denied.failures,[],`case ${index}`);
    assert.equal(denied.commands[0].choiceId,'abort',`case ${index}`);
    const guard=denied.events.find(e=>e.event==='decision').decisionFailedGuard;
    assert.equal(guard,'STAGE_COHERENCE',`case ${index}`);
    assert.equal(isMuseApprovalDecisionGuard(guard),true,`case ${index}`);
  }
});

test('an explicitly empty stage list approves as a single-stage command (E9 shape)', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'muse-stages-empty-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const command='ls -la /workspace; echo done';
  const rawArgs=JSON.stringify({command});
  const params={sessionId:'s',turnId:'t',itemId:'i',taskId:'task',toolCallId:'call_1',toolName:'bash',
    approvalId:'a',currentRequirementId:{approvalId:'a',sourceIndex:0},protectedWrite:false,judgeEscalated:false,
    rawArgs,subject:{kind:'shell',command,workspaceRoot:root,stages:[]},
    availableChoices:[{choiceId:'allow_once',decision:'approved',scope:'once'},
      {choiceId:'abort',decision:'abort',scope:'once',acceptsFeedback:true}]};
  const item={kind:'toolCall',nativeToolName:'bash',nativeStatus:'inProgress',
    nativeStart:{callId:'call_1',tool:'bash',args:rawArgs}};
  const events=[],commands=[],failures=[];
  const controller=createMuseApprovalController({workspace:root,writable:true,
    getTurn:()=>({turnId:'t',items:new Map([['i',item]])}),fail:(...a)=>failures.push(a),
    onEvidence:e=>events.push(e),decide:async(p,set)=>{set('c');commands.push(p);return acceptedAck(p);}});
  t.after(()=>controller.close());
  await controller.request(params);
  assert.deepEqual(failures,[]);
  assert.equal(commands[0].choiceId,'allow_once');
  const decision=events.find(e=>e.event==='decision');
  assert.equal(decision.allowed,true);
  assert.equal(decision.decisionFailedGuard,null);
});
