import assert from 'node:assert/strict';
import test from 'node:test';
import { agentFailureShape, agentProviderTurnSignals, sanitizeAgentSignals, validAgentSignals } from './agent-failure-signals.mjs';

test('per-turn provider evidence reports broker refusals and upstream failures without retaining text or prior attempts', () => {
  const before = {requests:3,rejectedAuthorities:1,upstreamFailures:1,evidence:[{sequence:3,status:200}]};
  const after = {requests:5,rejectedAuthorities:2,upstreamFailures:2,evidence:[{sequence:3,status:200},
    {sequence:4,status:429,terminal:null,completed:false,parseComplete:true,error:{code:'rate_limit',message:'PRIVATE_VALUE'}}]};
  const clean = sanitizeAgentSignals({provider:agentProviderTurnSignals(before,after)});
  assert.equal(validAgentSignals(clean),true);
  assert.deepEqual([clean.provider.requests,clean.provider.brokerRefusals,clean.provider.upstreamFailures],[2,1,1]);
  assert.equal(clean.provider.responses.length,1);
  assert.equal(clean.provider.responses[0].status,429);
  assert.equal(clean.provider.responses[0].error.classification,'rate-limit');
  assert.doesNotMatch(JSON.stringify(clean),/PRIVATE_VALUE|message|rate_limit/);
  const hostile = sanitizeAgentSignals({provider:{requests:-1,brokerRefusals:Infinity,upstreamFailures:'secret',
    responses:Array.from({length:100},()=>({status:10000,terminal:'PRIVATE_VALUE',error:{kind:'secret',sha256:'secret'}}))},
    rpc:{code:-32000,kind:'secret',completion:'PRIVATE_VALUE',sessionRetained:'secret',shape:{}}});
  assert.equal(validAgentSignals(hostile),true);
  assert.equal(hostile.provider.responses.length,8);
  assert.equal(hostile.rpc.completion,null);
  assert.doesNotMatch(JSON.stringify(hostile),/PRIVATE_VALUE|secret/);
});

test('legacy failure evidence remains readable but cannot invent native completion acknowledgement', () => {
  const legacy = {calls:[],stderr:null,rpc:{code:-32000,kind:'unknown',shape:agentFailureShape('error')}};
  assert.equal(validAgentSignals(legacy),true);
  const current = sanitizeAgentSignals(legacy);
  assert.equal(current.rpc.completion,null);
  assert.equal(current.rpc.sessionRetained,null);
  assert.equal(validAgentSignals({...current,extra:'secret'}),false);
  assert.equal(agentFailureShape('context_length_exceeded').classification,'context-limit');
  assert.equal(agentFailureShape('Muse turn already active').classification,'session-state');
  assert.equal(agentFailureShape({message:'Muse closed the session (PRIVATE_VALUE)'}).classification,'session-state');
  assert.equal(agentFailureShape({message:'Muse event handling failed: PRIVATE_VALUE'}).classification,'protocol');
  assert.equal(agentFailureShape({message:'Muse approval command failed'}).classification,'approval');
  assert.equal(agentFailureShape({message:'Muse turn output bound exceeded'}).classification,'resource-limit');
  const surface = sanitizeAgentSignals({rpc:{code:-32000,kind:'unknown',
    shape:agentFailureShape({message:'Muse unexpected execution surface in isolated writer'})}});
  assert.equal(surface.rpc.shape.classification,'unsupported-surface');
  assert.equal(validAgentSignals(surface),true);
});
