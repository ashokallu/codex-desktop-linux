import assert from 'node:assert/strict';
import test from 'node:test';

import { AcpControlCore } from './core.mjs';
import { createInMemoryTransportPair } from './in-memory-transport.mjs';

function fixture({ enabled = ['_identity/read'], respond } = {}) {
  const pair = createInMemoryTransportPair(), requests = [];
  pair.agent.onMessage(frame => {
    requests.push(frame);
    const reply = result => pair.agent.send({ jsonrpc: '2.0', id: frame.id, result });
    if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
    else if (frame.method === 'session/new') reply({ sessionId: 'synthetic-session' });
    else if (frame.method === 'session/close') reply({});
    else if (frame.method === '_identity/read') respond(frame, pair.agent);
  });
  const core = new AcpControlCore({ transport: pair.client, connectionId: 'synthetic-extension',
    coreInstanceId: 'synthetic-extension', sessionReadExtensions: enabled,
    clock: { schedule: setTimeout, cancel: clearTimeout } });
  return { ...pair, core, requests };
}

test('a host-enabled extension reads only its bound session and does not enter job evidence', async () => {
  const f = fixture({ respond: (frame, agent) => agent.send({ jsonrpc: '2.0', id: frame.id,
    result: { id: 'synthetic-private-identity' } }) });
  await f.core.initialize();
  const job = await f.core.createSession({ cwd: '/workspace' });
  assert.equal(AcpControlCore.ownsTransport(f.core, f.client), true);
  assert.equal(AcpControlCore.ownsTransport(f.core, f.agent), false);
  assert.deepEqual(await f.core.readSessionExtension(job.jobId, '_identity/read'), { id: 'synthetic-private-identity' });
  assert.deepEqual(f.requests.find(frame => frame.method === '_identity/read').params, { sessionId: 'synthetic-session' });
  assert.equal(JSON.stringify(f.core.observe(job.jobId)).includes('synthetic-private-identity'), false);
  await assert.rejects(f.core.readSessionExtension(job.jobId, '_account/read'), { code: 'CAPABILITY_DENIED' });
  await f.core.release(job.jobId);
  f.core.shutdown();
});

test('an extension serializes with prompts and preserves bound-session updates', async () => {
  let request;
  const f = fixture({ respond: frame => { request = frame; } });
  await f.core.initialize();
  const job = await f.core.createSession({ cwd: '/workspace' });
  const pending = f.core.readSessionExtension(job.jobId, '_identity/read');
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.core.prompt(job.jobId, 'synthetic prompt'), { code: 'INVALID_TRANSITION' });
  f.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'synthetic-session',
    update: { sessionUpdate: 'current_mode_update', currentModeId: 'ask' } } });
  f.agent.send({ jsonrpc: '2.0', id: request.id, result: { id: 'synthetic' } });
  await pending;
  assert.equal(f.core.observe(job.jobId).updateCount, 1);
  await f.core.release(job.jobId);
  f.core.shutdown();
});

test('a remote extension refusal does not expose the remote message', async () => {
  const f = fixture({ respond: (frame, agent) => agent.send({ jsonrpc: '2.0', id: frame.id,
    error: { code: -32000, message: 'synthetic-private-message' } }) });
  await f.core.initialize();
  const job = await f.core.createSession({ cwd: '/workspace' });
  await assert.rejects(f.core.readSessionExtension(job.jobId, '_identity/read'), error =>
    error.code === 'REMOTE_ERROR' && !error.message.includes('synthetic-private-message'));
  await f.core.release(job.jobId);
  f.core.shutdown();
});
