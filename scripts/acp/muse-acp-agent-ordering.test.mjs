// Muse 1.4.3 sends approval/request before item/started for some tools; 1.4.1
// always announced the item first. This replays that wire order against the
// real shim with a scripted fake `muse serve` peer. No network, no quota.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENT = path.join(here, 'muse-acp-agent.mjs');

async function resolveSdkEntry() {
  const root = path.join(os.homedir(), '.local/share/codex-desktop/acp-agents/muse-sdk');
  try {
    const versions = (await readdir(root)).filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort();
    if (!versions.length) return null;
    return path.join(root, versions.at(-1), 'node_modules/@muse-code/sdk/dist/src/index.js');
  } catch { return null; }
}

// The fake speaks MSP (newline-delimited JSON-RPC) like `muse serve`. It is
// generated per scenario; FAKE_SCENARIO selects the approval script.
const FAKE_SOURCE = String.raw`
const readline = require('node:readline');
const { appendFileSync, readFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
// The shim spawns its peer with a restricted env, so scenario inputs travel
// as sibling files resolved from the fake binary path, never env vars.
const SELF_DIR = dirname(process.argv[1]);
const SCENARIO = readFileSync(join(SELF_DIR, 'scenario'), 'utf8').trim();
const TRANSCRIPT = join(SELF_DIR, 'transcript.jsonl');
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const note = line => appendFileSync(TRANSCRIPT, JSON.stringify({ at: Date.now(), ...line }) + '\n');
const TURN = 'turn-1', SESSION = 'muse-sess-1';
const shellApproval = overrides => ({ approvalId: 'appr-1', sessionId: SESSION, turnId: TURN,
  itemId: 'item-unannounced-1', taskId: 'task-1', toolCallId: 'call_1', toolName: 'bash',
  currentRequirementId: { approvalId: 'appr-1', sourceIndex: 1 }, protectedWrite: false,
  judgeEscalated: false, rawArgs: JSON.stringify({ command: 'node --version', description: 'probe' }),
  subject: { kind: 'shell', command: 'node --version' },
  availableChoices: [{ choiceId: 'allow_once', decision: 'approved', scope: 'once' },
    { choiceId: 'abort', decision: 'abort', scope: 'once', acceptsFeedback: true }], ...overrides });
const stagesApproval = () => ({ approvalId: 'appr-5', sessionId: SESSION, turnId: TURN,
  itemId: 'item-stages-5', taskId: 'task-5', toolCallId: 'call_5', toolName: 'bash',
  currentRequirementId: { approvalId: 'appr-5', sourceIndex: 1 }, protectedWrite: false,
  judgeEscalated: false, rawArgs: JSON.stringify({ command: 'node --version; echo done', description: 'probe' }),
  subject: { kind: 'shell', command: 'node --version; echo done',
    stages: [{ argv: ['node', '--version'], argvComplete: true, position: 1,
      requirementId: { approvalId: 'appr-5', sourceIndex: 0 } }] },
  availableChoices: [{ choiceId: 'allow_once', decision: 'approved', scope: 'once' },
    { choiceId: 'abort', decision: 'abort', scope: 'once', acceptsFeedback: true }] });
const stagesApproveApproval = () => ({ approvalId: 'appr-6', sessionId: SESSION, turnId: TURN,
  itemId: 'item-stages-6', taskId: 'task-6', toolCallId: 'call_6', toolName: 'bash',
  currentRequirementId: { approvalId: 'appr-6', sourceIndex: 1 }, protectedWrite: false,
  judgeEscalated: false, rawArgs: JSON.stringify({ command: 'node --version; echo done', description: 'probe' }),
  subject: { kind: 'shell', command: 'node --version; echo done', stages: [
    { argv: ['node', '--version'], argvComplete: true, position: 1, totalStages: 2,
      requirementId: { approvalId: 'appr-6', sourceIndex: 0 }, resolution: { kind: 'policyAllow' } },
    { argv: ['echo', 'done'], argvComplete: true, position: 2, totalStages: 2,
      requirementId: { approvalId: 'appr-6', sourceIndex: 1 }, resolution: { kind: 'unresolved' } }] },
  availableChoices: [{ choiceId: 'allow_once', decision: 'approved', scope: 'once' },
    { choiceId: 'abort', decision: 'abort', scope: 'once', acceptsFeedback: true }] });
const refusalApproval = () => ({ approvalId: 'appr-9', sessionId: SESSION, turnId: TURN,
  itemId: 'item-refusal-9', taskId: 'task-9', toolCallId: 'call_9', toolName: 'write_file',
  currentRequirementId: { approvalId: 'appr-9', sourceIndex: 1 }, protectedWrite: true,
  judgeEscalated: false, rawArgs: JSON.stringify({ path: '/etc/muse-probe', content: 'x' }),
  subject: { kind: 'fileAccess', access: 'write', path: '/etc/muse-probe' },
  availableChoices: [{ choiceId: 'abort', decision: 'abort', scope: 'once', acceptsFeedback: true },
    { choiceId: 'deny_once', decision: 'denied', scope: 'once' }] });
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.method === undefined) return; // response to our server request
  const { id, method, params = {} } = frame;
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { serverInfo: { version: 'fake-1.4.3' } } });
  if (method === 'session/start') return send({ jsonrpc: '2.0', id, result: { commandId: params.commandId,
    session: { sessionId: SESSION, workspaceRoot: params.workspaceRoot, modelId: params.modelId,
      providerId: 'meta', approvalMode: { mode: 'onRequest' } } } });
  if (method === 'turn/start') {
    send({ jsonrpc: '2.0', id, result: { commandId: params.commandId, status: 'accepted',
      disposition: 'started', turnId: TURN } });
    setTimeout(() => {
      if (SCENARIO === 'refusal') send({ jsonrpc: '2.0', id: 909, method: 'approval/request', params: refusalApproval() });
      else if (SCENARIO === 'stages-deny') send({ jsonrpc: '2.0', id: 905, method: 'approval/request', params: stagesApproval() });
      else if (['stages-approve','stages-progress'].includes(SCENARIO)) send({ jsonrpc: '2.0', id: 906, method: 'approval/request', params: stagesApproveApproval() });
      else if (SCENARIO.startsWith('empty-')) send({ jsonrpc: '2.0', id: 901, method: 'approval/request', params: shellApproval({
        currentRequirementId:{approvalId:'appr-1',sourceIndex:0},subject:{kind:'shell',command:'node --version',stages:[]} }) });
      else send({ jsonrpc: '2.0', id: 901, method: 'approval/request', params: shellApproval() });
    }, 50);
    return;
  }
  if (method === 'approval/decide') {
    note({ msp: 'decide', choiceId: params.choiceId, approvalId: params.approvalId, commandId: params.commandId });
    const ack = () => send({ jsonrpc: '2.0', id, result: { commandId: params.commandId, approvalId: params.approvalId,
      status: 'accepted', terminal: true } });
    if (SCENARIO !== 'empty-resolution-first') ack();
    setTimeout(() => {
      if (SCENARIO === 'refusal') {
        send({ jsonrpc: '2.0', method: 'approval/resolved', params: { sessionId: SESSION, approvalId: 'appr-9',
          turnId: TURN, itemId: 'item-refusal-9', decision: params.choiceId === 'deny_once' ? 'denied' : 'abort', policyResult: 'deny', resolvedBy: 'user',
          decidedByCommandId: params.commandId, stageEvidence: params.choiceId === 'deny_once'
            ? [{ requirementId: { approvalId: 'appr-9', sourceIndex: 1 } }] : [] } });
      } else if (SCENARIO === 'stages-deny') {
        send({ jsonrpc: '2.0', method: 'approval/resolved', params: { sessionId: SESSION, approvalId: 'appr-5',
          turnId: TURN, itemId: 'item-stages-5', decision: 'abort', policyResult: 'deny', resolvedBy: 'user',
          decidedByCommandId: params.commandId,
          stageEvidence: [{ requirementId: { approvalId: 'appr-5', sourceIndex: 1 } }] } });
      } else if (['stages-approve','stages-progress'].includes(SCENARIO)) {
        send({ jsonrpc: '2.0', method: 'item/started', params: { sessionId: SESSION, item: { itemId: 'item-stages-6',
          kind: 'toolCall', status: 'inProgress', turnId: TURN, callId: 'call_6', tool: 'bash',
          args: JSON.stringify({ command: 'node --version; echo done', description: 'probe' }) } } });
        if (SCENARIO === 'stages-progress') {
          const approval = stagesApproveApproval();approval.subject.stages[1].resolution={kind:'userAllow'};
          send({jsonrpc:'2.0',method:'approval/updated',params:{sessionId:SESSION,approvalId:'appr-6',
            currentRequirementId:approval.currentRequirementId,subject:approval.subject,
            availableChoices:approval.availableChoices,change:{kind:'stageResolved'}}});
        }
        send({ jsonrpc: '2.0', method: 'approval/resolved', params: { sessionId: SESSION, approvalId: 'appr-6',
          turnId: TURN, itemId: 'item-stages-6', decision: 'approved', policyResult: 'allow', resolvedBy: 'user',
          decidedByCommandId: params.commandId,
          stageEvidence: [{ requirementId: { approvalId: 'appr-6', sourceIndex: 1 } }] } });
      } else {
        const announced = SCENARIO === 'divergent'
          ? { command: 'node --evil', description: 'probe' } : { command: 'node --version', description: 'probe' };
        send({ jsonrpc: '2.0', method: 'item/started', params: { sessionId: SESSION, item: { itemId: 'item-unannounced-1',
          kind: 'toolCall', status: 'inProgress', turnId: TURN, callId: 'call_1', tool: 'bash',
          args: JSON.stringify(announced) } } });
        send({ jsonrpc: '2.0', method: 'approval/resolved', params: { sessionId: SESSION, approvalId: 'appr-1',
          turnId: TURN, itemId: 'item-unannounced-1', decision: 'approved', policyResult: 'allow', resolvedBy: 'user',
          decidedByCommandId: params.commandId,
          stageEvidence: SCENARIO.startsWith('empty-') ? [] : [{ requirementId: { approvalId: 'appr-1', sourceIndex: 1 } }] } });
        if (SCENARIO === 'empty-resolution-first') ack();
      }
      setTimeout(() => send({ jsonrpc: '2.0', method: 'turn/completed',
        params: { sessionId: SESSION, turnId: TURN, terminal: 'completed' } }), 50);
    }, 50);
    return;
  }
});
`;

async function runScenario(t, scenario) {
  const sdkEntry = await resolveSdkEntry();
  if (!sdkEntry) { t.skip('Muse SDK closure is absent on this machine'); return null; }
  try { await readFile(sdkEntry); } catch { t.skip('Muse SDK entry is unreadable'); return null; }
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-ordering-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = path.join(root, 'ws');
  const home = path.join(root, 'home');
  await mkdir(ws, { recursive: true });
  await mkdir(home, { recursive: true });
  const fakePath = path.join(root, 'muse');
  await writeFile(fakePath, `#!${process.execPath}\n` + FAKE_SOURCE, { mode: 0o755 });
  await chmod(fakePath, 0o755);
  const transcript = path.join(root, 'transcript.jsonl');
  await writeFile(transcript, '');
  await writeFile(path.join(root, 'scenario'), scenario);
  const child = spawn(process.execPath, [AGENT], { cwd: ws, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HOME: home,
      MUSE_ACP_MUSE_BIN: fakePath, MUSE_ACP_SDK_ENTRY: sdkEntry, MUSE_ACP_WORKSPACE: ws,
      MUSE_ACP_MODEL: 'muse-spark-1.3', MUSE_ACP_EFFORT: 'max',
      MUSE_ACP_TARGET_MODE: 'isolated-worktree', MUSE_ACP_QUALIFICATION: '0' } });
  t.after(() => { if (child.exitCode === null) { child.kill('SIGTERM');
    setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 5000).unref?.(); } });
  const updates = [];
  let buffer = '';
  const responses = new Map();
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const frame = JSON.parse(line);
      if (frame.id !== undefined) responses.set(frame.id, frame);
      else if (frame.method === 'session/update') updates.push({ at: Date.now(), update: frame.params.update });
    }
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const send = (id, method, params) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const waitFor = async (id, ms = 20000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (responses.has(id)) return responses.get(id);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`ACP response ${id} timed out; stderr: ${stderr.slice(-800)}`);
  };
  send(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  const init = await waitFor(1);
  assert.equal(init.result?.protocolVersion, 1);
  send(2, 'session/new', { cwd: ws, mcpServers: [] });
  const created = await waitFor(2);
  const sessionId = created.result?.sessionId;
  assert.ok(sessionId, `session/new failed: ${JSON.stringify(created).slice(0, 300)}`);
  send(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'probe' }] });
  const prompt = await waitFor(3, 30000);
  const transcriptLines = (await readFile(transcript, 'utf8')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line));
  return { prompt, updates, transcriptLines, stderr };
}

test('unannounced approval is decided and the late matching item binds', async t => {
  const run = await runScenario(t, 'matching');
  if (!run) return;
  assert.equal(run.prompt.error, undefined, `prompt failed: ${JSON.stringify(run.prompt.error)}`);
  assert.equal(run.prompt.result?.stopReason, 'end_turn');
  const decide = run.transcriptLines.find(l => l.msp === 'decide');
  assert.ok(decide, 'expected an approval/decide command');
  assert.equal(decide.choiceId, 'allow_once');
  assert.equal(decide.approvalId, 'appr-1');
  const decisions = run.updates.filter(u =>
    u.update?.sessionUpdate === 'session_info_update' && u.update._meta?.museWriteEvidence?.event === 'decision');
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].update._meta.museWriteEvidence.decision, 'approved');
  const toolCalls = run.updates.filter(u => u.update?.sessionUpdate === 'tool_call');
  assert.equal(toolCalls.length, 1, 'exactly one announced tool call, never a phantom');
  assert.ok(toolCalls[0].at >= decide.at, 'tool call announced only after the decision');
});

test('late divergent item fails the approval binding', async t => {
  const run = await runScenario(t, 'divergent');
  if (!run) return;
  assert.equal(run.prompt.error?.code, -32000);
  assert.match(run.prompt.error?.message ?? '', /does not match its approval/);
});

test('stages-shaped approval denies via the abort pair without announcing', async t => {
  const run = await runScenario(t, 'stages-deny');
  if (!run) return;
  assert.equal(run.prompt.error, undefined, `prompt failed: ${JSON.stringify(run.prompt.error)}`);
  assert.equal(run.prompt.result?.stopReason, 'end_turn');
  const decide = run.transcriptLines.find(l => l.msp === 'decide');
  assert.ok(decide, 'expected an approval/decide command');
  assert.equal(decide.choiceId, 'abort');
  const evidence = run.updates.filter(u =>
    u.update?.sessionUpdate === 'session_info_update' &&
    ['decision', 'resolved'].includes(u.update._meta?.museWriteEvidence?.event));
  assert.equal(evidence.map(e => e.update._meta.museWriteEvidence.event).join(','), 'decision,resolved');
  assert.equal(evidence[0].update._meta.museWriteEvidence.decision, 'abort');
  assert.equal(evidence[1].update._meta.museWriteEvidence.decision, 'abort');
  assert.equal(evidence[1].update._meta.museWriteEvidence.policyResult, 'deny');
  assert.equal(run.updates.filter(u => u.update?.sessionUpdate === 'tool_call').length, 0);
});

test('coherent multistage approval is approved and the late item binds', async t => {
  const run = await runScenario(t, 'stages-approve');
  if (!run) return;
  assert.equal(run.prompt.error, undefined, `prompt failed: ${JSON.stringify(run.prompt.error)}`);
  assert.equal(run.prompt.result?.stopReason, 'end_turn');
  const decide = run.transcriptLines.find(l => l.msp === 'decide');
  assert.ok(decide, 'expected an approval/decide command');
  assert.equal(decide.choiceId, 'allow_once');
  const toolCalls = run.updates.filter(u => u.update?.sessionUpdate === 'tool_call');
  assert.equal(toolCalls.length, 1);
});

test('real Muse bridge joins empty shell resolution in either native ACK order', async t => {
  for (const scenario of ['empty-ack-first','empty-resolution-first']) {
    const run=await runScenario(t,scenario);if(!run)return;
    assert.equal(run.prompt.error,undefined);assert.equal(run.prompt.result?.stopReason,'end_turn');
    assert.equal(run.transcriptLines.filter(l=>l.msp==='decide').length,1);
    const resolved=run.updates.filter(u=>u.update._meta?.museWriteEvidence?.event==='resolved');
    assert.equal(resolved.length,1);assert.equal(resolved[0].update._meta.museWriteEvidence.decision,'approved');
  }
});

test('real Muse bridge accepts only the bound current-stage progress before authoritative resolution', async t => {
  const run=await runScenario(t,'stages-progress');if(!run)return;
  assert.equal(run.prompt.error,undefined);assert.equal(run.prompt.result?.stopReason,'end_turn');
  assert.equal(run.transcriptLines.filter(l=>l.msp==='decide').length,1);
  assert.equal(run.updates.filter(u=>u.update._meta?.museWriteEvidence?.event==='resolved').length,1);
});

test('refusal-shaped unannounced approval keeps the denial-only flow', async t => {
  const run = await runScenario(t, 'refusal');
  if (!run) return;
  assert.equal(run.prompt.error, undefined, `prompt failed: ${JSON.stringify(run.prompt.error)}`);
  assert.equal(run.prompt.result?.stopReason, 'end_turn');
  const decide = run.transcriptLines.find(l => l.msp === 'decide');
  assert.ok(decide, 'expected an approval/decide command');
  assert.equal(decide.choiceId, 'deny_once');
});
