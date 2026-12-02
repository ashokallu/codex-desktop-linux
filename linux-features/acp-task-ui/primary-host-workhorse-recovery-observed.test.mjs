// Provider-free producer tests using synthetic observations. These do not
// exercise the service's release-commit gate or a live provider transfer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { produceWriterRelease } from './host-writer-release-producer.mjs';

test('confined writer release accepts complete synthetic scope and job observations', async () => {
  const childId = 'ct_haiku', creatorChildId = 'ct_haiku';
  const targetId = 'checkout-11111111111111111111111111111111';
  const retainedStateDigest = 'a'.repeat(64), sourceHistoryHead = 'b'.repeat(64);
  const writerBinding = {
    schema: 1, childId, creatorChildId, targetId, ownerEpoch: 1,
    bootId: '11111111-1111-1111-1111-111111111111', controllerGeneration: 'gen1',
    provider: { sessionId: 'sess-haiku', jobId: 'job-haiku', connectionId: 'conn-haiku' },
    hostScope: { scopeId: 'scope-haiku', leaderPid: 100, leaderStartTicks: 10, sessionId: 10, processGroupId: 11, cgroupPath: '/sys/fs/cgroup/test', bootId: '11111111-1111-1111-1111-111111111111' },
    boundAt: new Date().toISOString(),
  };
  const sources = {
    provider: { observe: async () => ({ sessionId: 'sess-haiku', jobId: 'job-haiku', connectionId: 'conn-haiku', terminated: true, durablyUnableToDispatch: true, reconnectable: false, evidence: 'authenticated-host', observedBootId: '11111111-1111-1111-1111-111111111111', observedControllerGeneration: 'gen1' }) },
    scope: { observe: async () => ({ scopeId: 'scope-haiku', leaderPid: 100, leaderStartTicks: 10, sessionId: 10, processGroupId: 11, cgroupPath: '/sys/fs/cgroup/test', bootId: '11111111-1111-1111-1111-111111111111', closed: true, drained: true, leaderExited: true, restartObserved: false, continuityProven: true, jobs: [], members: [], escaped: [], unreadable: 0, leaderExit: { observed: true, pid: 100, startTicks: 10, bootId: '11111111-1111-1111-1111-111111111111' } }) },
    journal: { observe: async () => ({ pendingWrites: 0, acceptedThrough: 1, flushedThrough: 1, classified: true, partial: false, partialPreserved: false }) },
    effects: { observe: async () => ({ inventoryDigest: retainedStateDigest, inventoryStable: true, actions: [] }) },
    ownership: { observe: async () => ({ currentOwnerEpoch: 1, newerContact: false, continuation: false, transfer: false, contradictions: [] }) },
    checkout: { observe: async () => ({ targetId, retainedStateDigest, sourceHistoryHead }) },
  };
  const result = await produceWriterRelease({
    childId, creatorChildId, target: { targetId, ownerEpoch: 1 }, retainedStateDigest, sourceHistoryHead, writerBinding, sources,
    proc: { bootId: async () => '11111111-1111-1111-1111-111111111111', list: async () => [], cgroupProcs: async () => new Set() },
    now: () => new Date().toISOString(), producerId: 'test',
  });
  assert.equal(result.ok, true, JSON.stringify(result, null, 2));
  assert.equal(result.inspection?.verdict, 'released');
});

test('trusted-full-host Qwen is held when its recorded process scope cannot be read', async () => {
  const childId = 'ct_qwen', creatorChildId = 'ct_qwen';
  const targetId = 'checkout-22222222222222222222222222222222';
  const retainedStateDigest = 'a'.repeat(64), sourceHistoryHead = 'b'.repeat(64);
  const writerBinding = {
    schema: 1, childId, creatorChildId, targetId, ownerEpoch: 1,
    bootId: '11111111-1111-1111-1111-111111111111', controllerGeneration: 'gen-qwen',
    provider: { sessionId: 'sess-qwen', jobId: 'job-qwen', connectionId: 'conn-qwen' },
    hostScope: { scopeId: 'scope-qwen', leaderPid: 200, leaderStartTicks: 500, sessionId: 60, processGroupId: 61, cgroupPath: '/sys/fs/cgroup/trusted', bootId: '11111111-1111-1111-1111-111111111111' },
    boundAt: new Date().toISOString(),
  };
  const sources = {
    provider: { observe: async () => ({ sessionId: 'sess-qwen', jobId: 'job-qwen', connectionId: 'conn-qwen', terminated: true, durablyUnableToDispatch: true, reconnectable: false, evidence: 'authenticated-host', observedBootId: '11111111-1111-1111-1111-111111111111', observedControllerGeneration: 'gen-qwen' }) },
    scope: { observe: async () => ({ scopeId: 'scope-qwen', leaderPid: 200, leaderStartTicks: 500, sessionId: 60, processGroupId: 61, cgroupPath: '/sys/fs/cgroup/trusted', bootId: '11111111-1111-1111-1111-111111111111', closed: true, drained: true, leaderExited: true, restartObserved: false, continuityProven: true, members: [], escaped: [], unreadable: 0, jobs: [], leaderExit: { observed: true, pid: 200, startTicks: 500, bootId: '11111111-1111-1111-1111-111111111111' } }) },
    journal: { observe: async () => ({ pendingWrites: 0, acceptedThrough: 1, flushedThrough: 1, classified: true, partial: false, partialPreserved: false }) },
    effects: { observe: async () => ({ inventoryDigest: retainedStateDigest, inventoryStable: true, actions: [] }) },
    ownership: { observe: async () => ({ currentOwnerEpoch: 1, newerContact: false, continuation: false, transfer: false, contradictions: [] }) },
    checkout: { observe: async () => ({ targetId, retainedStateDigest, sourceHistoryHead }) },
  };
  const result = await produceWriterRelease({
    childId, creatorChildId, target: { targetId, ownerEpoch: 1 }, retainedStateDigest, sourceHistoryHead, writerBinding, sources,
    proc: { bootId: async () => '11111111-1111-1111-1111-111111111111', list: async () => [], cgroupProcs: async () => null },
    now: () => new Date().toISOString(), childAccessMode: 'trusted-full-host', producerId: 'test-qwen',
  });
  assert.equal(result.ok, false);
});

test('null host scope without trusted-full-host assertion is held (no fabricated proof)', async () => {
  const { produceWriterRelease } = await import('./host-writer-release-producer.mjs');
  const childId='ct_null', creatorChildId='ct_null', targetId='checkout-44444444444444444444444444444444', retained='a'.repeat(64), head='b'.repeat(64);
  const binding={schema:1, childId, creatorChildId, targetId, ownerEpoch:1, bootId:'11111111-1111-1111-1111-111111111111', controllerGeneration:'g', provider:{sessionId:'s',jobId:'j',connectionId:'c'}, hostScope:null, boundAt:new Date().toISOString()};
  const sources={provider:{observe:async()=>({sessionId:'s',jobId:'j',connectionId:'c',terminated:true,durablyUnableToDispatch:true,reconnectable:false,evidence:'authenticated-host',observedBootId:'11111111-1111-1111-1111-111111111111',observedControllerGeneration:'g'})}, scope:{observe:async()=>null}, journal:{observe:async()=>({pendingWrites:0,acceptedThrough:1,flushedThrough:1,classified:true,partial:false,partialPreserved:false})}, effects:{observe:async()=>({inventoryDigest:retained,inventoryStable:true,actions:[]})}, ownership:{observe:async()=>({currentOwnerEpoch:1,newerContact:false,continuation:false,transfer:false,contradictions:[]})}, checkout:{observe:async()=>({targetId,retainedStateDigest:retained,sourceHistoryHead:head})}};
  const result = await produceWriterRelease({ childId, creatorChildId, target:{targetId,ownerEpoch:1}, retainedStateDigest:retained, sourceHistoryHead:head, writerBinding:binding, sources, proc:{bootId:async()=>'11111111-1111-1111-1111-111111111111', list:async()=>[]}, now:()=>new Date().toISOString(), producerId:'t' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing-writer-scope');
});

test('DeepSeek isolated-worktree workhorse validates as a writer', async () => {
  const { validateActiveRoleSelection } = await import('./host-council-defaults.mjs');
  const roles = Object.fromEntries(['investigator','planner','architect','workhorse','critic','code-reviewer'].map(r=>[r,{quorum:1,width:1,seats: r==='workhorse'?[{agent:'deepseek',model:'deepseek-v4', 'reasoning-effort':'high'}]:[]}]));
  const prefs = { parallelAgents: { investigator:0,planner:0,architect:0,workhorse:1,critic:0,'code-reviewer':0 },
    selectedMembers: { investigator:[],planner:[],architect:[],workhorse:[{kind:'deepseek',modelId:'deepseek-v4',effortId:'high'}],critic:[],'code-reviewer':[] } };
  const writable = { kind:'deepseek', modelId:'deepseek-v4', effortId:'high', targetMode:'isolated-worktree' };
  assert.equal(validateActiveRoleSelection(prefs, roles, [writable]).ok, true);
  // read-only DeepSeek workhorse is rejected (as with Haiku)
  assert.equal(validateActiveRoleSelection(prefs, roles, [{kind:'deepseek',modelId:'deepseek-v4',effortId:'high'}]).ok, false);
});

test('active writer conflict and ambiguous delivery still hold', async () => {
  const { produceWriterRelease } = await import('./host-writer-release-producer.mjs');
  const childId='ct_conflict', creatorChildId='ct_conflict', targetId='checkout-33333333333333333333333333333333', retained='a'.repeat(64), head='b'.repeat(64);
  const base = {
    schema:1, childId, creatorChildId, targetId, ownerEpoch:1, bootId:'11111111-1111-1111-1111-111111111111', controllerGeneration:'g1',
    provider:{sessionId:'s',jobId:'j',connectionId:'c'}, hostScope:{scopeId:'sc',leaderPid:100,leaderStartTicks:10,sessionId:10,processGroupId:11,cgroupPath:'/a',bootId:'11111111-1111-1111-1111-111111111111'}, boundAt:new Date().toISOString()
  };
  // Active writer: proc list contains the leader still running
  const active = await produceWriterRelease({ childId, creatorChildId, target:{targetId,ownerEpoch:1}, retainedStateDigest:retained, sourceHistoryHead:head, writerBinding:base,
    sources:{
      provider:{observe:async()=>({sessionId:'s',jobId:'j',connectionId:'c',terminated:false,durablyUnableToDispatch:false,reconnectable:true,evidence:'authenticated-host',observedBootId:'11111111-1111-1111-1111-111111111111',observedControllerGeneration:'g1'})},
      scope:{observe:async()=>({scopeId:'sc',leaderPid:100,leaderStartTicks:10,sessionId:10,processGroupId:11,cgroupPath:'/a',bootId:'11111111-1111-1111-1111-111111111111',closed:true,drained:true,leaderExited:true,restartObserved:false,continuityProven:true,members:[{pid:101,pgid:11,sid:10,startTicks:11,bootId:'11111111-1111-1111-1111-111111111111',confined:true,identityMatches:true}],jobs:[],escaped:[],unreadable:0,leaderExit:{observed:true,pid:100,startTicks:10,bootId:'11111111-1111-1111-1111-111111111111'}})},
      journal:{observe:async()=>({pendingWrites:0,acceptedThrough:1,flushedThrough:1,classified:true,partial:false,partialPreserved:false})},
      effects:{observe:async()=>({inventoryDigest:retained,inventoryStable:true,actions:[]})},
      ownership:{observe:async()=>({currentOwnerEpoch:1,newerContact:false,continuation:false,transfer:false,contradictions:[]})},
      checkout:{observe:async()=>({targetId,retainedStateDigest:retained,sourceHistoryHead:head})}
    },
    proc:{bootId:async()=>'11111111-1111-1111-1111-111111111111', list:async()=>[{pid:100,ppid:1,pgrp:11,session:10,startTicks:10,state:'R'}], cgroupProcs:async()=>new Set([101])},
    now:()=>new Date().toISOString(), producerId:'t'
  });
  assert.equal(active.ok, false);
  // Ambiguous delivery: pendingWrites >0
  const amb = await produceWriterRelease({ childId, creatorChildId, target:{targetId,ownerEpoch:1}, retainedStateDigest:retained, sourceHistoryHead:head, writerBinding:base,
    sources:{
      provider:{observe:async()=>({sessionId:'s',jobId:'j',connectionId:'c',terminated:true,durablyUnableToDispatch:true,reconnectable:false,evidence:'authenticated-host',observedBootId:'11111111-1111-1111-1111-111111111111',observedControllerGeneration:'g1'})},
      scope:{observe:async()=>({scopeId:'sc',leaderPid:100,leaderStartTicks:10,sessionId:10,processGroupId:11,cgroupPath:'/a',bootId:'11111111-1111-1111-1111-111111111111',closed:true,drained:true,leaderExited:true,restartObserved:false,continuityProven:true,members:[],jobs:[],escaped:[],unreadable:0,leaderExit:{observed:true,pid:100,startTicks:10,bootId:'11111111-1111-1111-1111-111111111111'}})},
      journal:{observe:async()=>({pendingWrites:1,acceptedThrough:2,flushedThrough:1,classified:true,partial:false,partialPreserved:false})},
      effects:{observe:async()=>({inventoryDigest:retained,inventoryStable:true,actions:[]})},
      ownership:{observe:async()=>({currentOwnerEpoch:1,newerContact:false,continuation:false,transfer:false,contradictions:[]})},
      checkout:{observe:async()=>({targetId,retainedStateDigest:retained,sourceHistoryHead:head})}
    },
    proc:{bootId:async()=>'11111111-1111-1111-1111-111111111111', list:async()=>[], cgroupProcs:async()=>new Set()},
    now:()=>new Date().toISOString(), producerId:'t'
  });
  assert.equal(amb.ok, false);
});
