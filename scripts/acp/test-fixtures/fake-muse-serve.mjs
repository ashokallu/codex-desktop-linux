#!/usr/bin/env node
// Deterministic fake `muse serve` for provider-free agent tests. Speaks the
// MSP subset the Muse ACP agent consumes over newline JSON-RPC on stdio.
// Behaviour is selected by prompt text so tests need no provider or binary.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// Arguments may follow `node -e <source> --` when wrapped by a shell launcher.
const serveIndex = process.argv.indexOf("serve");
if (process.argv.includes("--version")) {
  process.stdout.write("Muse Code 1.4.1 (1.4.1-R0.fake)\n");
  process.exit(0);
}
const args = serveIndex >= 0 ? process.argv.slice(serveIndex) : [];
if (args[0] !== "serve" || args.includes("--disable-write") !== args.includes("--disable-shell") ||
    !args.includes("--disable-shell") && !args.includes("--disable-sandbox")) {
  process.stderr.write("fake muse: unexpected arguments\n");
  process.exit(64);
}
const sessions = new Map();
const sessionDir = path.join(process.env.XDG_DATA_HOME ?? path.join(process.env.HOME, '.local/share'), 'muse/sessions');
const sessionFile = id => path.join(sessionDir, `${id}.json`);
let cursor = 0;
let serverRequestId = 0;
const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const notify = (method, params) => write({ jsonrpc: "2.0", method, params: { ...params, viewCursor: `v:${++cursor}` } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function item(sessionId, turnId, method, fields) {
  notify(method, { sessionId, item: { turnId, revision: 1, recordedAt: new Date().toISOString(), ...fields } });
}
async function runTurn(session, turnId, commandId, text) {
  const { sessionId } = session;
  notify("session/statusChanged", { sessionId, status: "running" });
  notify("turn/started", { sessionId, turnId, commandId });
  if (/USAGE_FIXTURE/.test(text)) {
    notify('session/tokenUsage', { sessionId, turnId, cumulative: {
      promptTokens: 1000, outputTokens: 200, cacheReadTokens: 600, cacheWriteTokens: 100,
      cost: { usd: 0.0123, partial: false } },
      usage: { inputTokens: 1000, outputTokens: 200, reasoningTokens: 80, cachedTokens: 600, cacheReadTokens: 600, cacheWriteTokens: 100 }, durationMs: 2000 });
  }
  item(sessionId, turnId, "item/completed", { itemId: randomUUID(), kind: "userMessage", status: "completed", text });
  const finish = (terminal, error) => {
    notify("session/statusChanged", { sessionId, status: "idle" });
    notify("turn/completed", { sessionId, turnId, terminal, durationMs: 5, ...(error ? { error, reason: error.message } : {}) });
    session.turn = null;
  };
  const say = async (reply, chunks = 2, gapMs = 5) => {
    const itemId = randomUUID();
    item(sessionId, turnId, "item/started", { itemId, kind: "agentMessage", status: "inProgress", text: "" });
    const size = Math.ceil(reply.length / chunks);
    for (let i = 0; i < reply.length; i += size) {
      if (session.cancelled) return false;
      notify("item/delta", { sessionId, itemId, field: "text", delta: reply.slice(i, i + size) });
      await sleep(gapMs);
    }
    item(sessionId, turnId, "item/completed", { itemId, kind: "agentMessage", status: "completed", text: reply });
    return true;
  };
  if (/FAIL/.test(text)) return finish("failed", { kind: "authRequired", message: "fake key rejected", retryable: false });
  if (/MODE_DRIFT|MODEL_DRIFT/.test(text)) {
    notify(/MODEL_DRIFT/.test(text) ? 'session/modelChanged' : 'session/approvalModeChanged', /MODEL_DRIFT/.test(text) ?
      {sessionId,modelId:'unadmitted-model',providerId:'meta'} : {sessionId,mode:'allowAll',source:'approvalReconfigure',commandId:'unowned'});
    await sleep(20); return finish('completed');
  }
  if (/REMINDER/.test(text)) {
    item(sessionId, turnId, "item/started", { itemId: randomUUID(), kind: "reminderChild", status: "inProgress", fallbackText: "Reminder child" });
  }
  const surface = /SURFACE:(userShell|subagent|workflow|reminderChild)\b/.exec(text);
  if (surface) {
    item(sessionId, turnId, "item/started", { itemId: randomUUID(), kind: surface[1], status: "inProgress" });
  }
  if (/THINK/.test(text)) {
    const itemId = randomUUID();
    item(sessionId, turnId, "item/started", { itemId, kind: "reasoning", status: "inProgress" });
    notify("item/delta", { sessionId, itemId, field: "summary", delta: "thinking about it" });
    item(sessionId, turnId, "item/completed", { itemId, kind: "reasoning", status: "completed", summary: ["thinking about it"] });
  }
  if (/TOOL/.test(text)) {
    const itemId = randomUUID();
    item(sessionId, turnId, "item/started", { itemId, kind: "toolCall", status: "inProgress", tool: "read_file", args: "README.md" });
    await sleep(5);
    item(sessionId, turnId, "item/completed", { itemId, kind: "toolCall", status: "completed", tool: "read_file", args: "README.md", visibleOutput: "secret" });
  }
  if (/KERNEL_WRITE:/.test(text)) {
    const target = text.slice(text.indexOf('KERNEL_WRITE:') + 13).trim();
    let reply;
    try { await writeFile(target, 'KERNEL_MUTATION'); reply = 'KERNEL_WRITTEN'; }
    catch (error) { reply = 'KERNEL_DENIED:' + error.code; }
    await say(reply); return finish('completed');
  }
  const shell = /SHELL_FIXTURE:([A-Za-z0-9+/=]+)/.exec(text);
  if (shell) {
    if (args.includes('--disable-shell')) { await say('SHELL_DISABLED'); return finish('completed'); }
    const input = JSON.parse(Buffer.from(shell[1], 'base64').toString()), rawArgs = JSON.stringify(input);
    const itemId = randomUUID(), callId = randomUUID(), approvalId = randomUUID();
    const currentRequirementId = { approvalId, sourceIndex: 0 };
    const fields = { itemId, callId, kind: 'toolCall', tool: 'exec_command', args: rawArgs };
    item(sessionId, turnId, 'item/started', { ...fields, status: 'inProgress' });
    session.approval = { approvalId, currentRequirementId, itemId, turnId, resolve: null };
    const decided = new Promise(resolve => { session.approval.resolve = resolve; });
    const shellApproval = { sessionId, turnId, itemId, taskId: itemId, toolCallId: callId,
      toolName: fields.tool, approvalId, currentRequirementId, judgeEscalated: false, protectedWrite: false,
      rawArgs, subject: { kind: 'shell', command: input.cmd, workspaceRoot: session.workspaceRoot },
      availableChoices: [{ choiceId: 'allow', decision: 'approved', scope: 'once' },
        { choiceId: 'deny', decision: 'denied', scope: 'once' }] };
    notify('approval/requested', shellApproval);
    write({jsonrpc:'2.0',id:++serverRequestId,method:'approval/request',params:shellApproval});
    const choice = await decided;
    if (session.cancelled) return finish('cancelled');
    if (choice !== 'allow') { await say('SHELL_DENIED'); return finish('completed'); }
    let result;
    try {
      result = await new Promise((resolve,reject) => {
        session.shellChild = execFile('/bin/sh', ['-c', input.cmd],
          { cwd: input.workdir ?? session.workspaceRoot, maxBuffer: 65536 },
          (error,stdout,stderr) => { session.shellChild=null;
            if(error) reject(Object.assign(error,{stdout,stderr})); else resolve({stdout,stderr}); });
      });
      result.code = 0;
    } catch (error) { result = error; }
    if (session.cancelled) return finish('cancelled');
    item(sessionId, turnId, 'item/completed', { ...fields,
      status: result.code === 0 ? 'completed' : 'failed', visibleOutput: result.stdout, exitCode: result.code });
    await say('SHELL_EXIT:' + result.code + ':' + result.stdout); return finish('completed');
  }
  const native = /NATIVE_DENIAL:([A-Za-z0-9+/=]+)/.exec(text);
  if (native) {
    const file = JSON.parse(Buffer.from(native[1], 'base64').toString()), itemId = randomUUID(), callId = randomUUID();
    if (file.outside) {
      const fields = { itemId, callId, kind: 'toolCall', tool: 'edit_file', args: JSON.stringify(file.args) };
      item(sessionId, turnId, 'item/started', { ...fields, status: 'inProgress' });
      item(sessionId, turnId, 'item/completed', { ...fields, status: 'failed', failureReason: 'path must resolve within the Active Workspace Root' });
    } else {
      const approvalId = randomUUID(), currentRequirementId = { approvalId, sourceIndex: 3 };
      session.approval = { approvalId, currentRequirementId, itemId, turnId, native: true, resolve: null };
      const decided = new Promise(resolve => { session.approval.resolve = resolve; });
      const params = { sessionId, approvalId, currentRequirementId, turnId, itemId, taskId: randomUUID(),
        toolCallId: callId, toolName: 'edit_file', judgeEscalated: false, protectedWrite: true,
        rawArgs: JSON.stringify(file.args), subject: { kind: 'fileAccess', access: 'write', path: file.args.path },
        availableChoices: [{ choiceId: 'abort', decision: 'abort', scope: 'once', acceptsFeedback: true }] };
      notify('approval/requested', params);
      write({ jsonrpc: '2.0', id: ++serverRequestId, method: 'approval/request', params });
      if (await decided !== 'abort') return finish('failed', { kind: 'unexpectedDecision', message: 'expected abort' });
    }
    await say('NATIVE_REFUSED'); return finish('completed');
  }
  if (/APPROVAL|WRITE_FIXTURE:/.test(text)) {
    const operation = /WRITE_FIXTURE:([A-Za-z0-9+/=]+)/.exec(text);
    const file = operation ? JSON.parse(Buffer.from(operation[1], 'base64').toString()) :
      { path: session.workspaceRoot + '/x', content: 'fixture' };
    if (operation && args.includes('--disable-write')) { await say('WRITE_DISABLED'); return finish('completed'); }
    const itemId = randomUUID();
    item(sessionId, turnId, 'item/started', { itemId, kind: 'toolCall', status: 'inProgress', tool: 'write', args: file.path });
    await sleep(5);
    const approvalId = randomUUID();
    const currentRequirementId = { approvalId, sourceIndex: 3 };
    session.approval = { approvalId, currentRequirementId, itemId, turnId, resolve: null, testMode: text };
    const decided = new Promise((resolve) => { session.approval.resolve = resolve; });
    notify("approval/requested", { sessionId, approvalId, currentRequirementId:
      /BAD_REQUIREMENT/.test(text) ? { approvalId: "wrong", sourceIndex: -1 } :
        /BAD_SOURCE_INDEX/.test(text) ? { approvalId, sourceIndex: -1 } : currentRequirementId, toolName: "write",
      turnId, itemId, taskId: itemId, toolCallId: itemId, judgeEscalated: false, protectedWrite: false,
      rawArgs: JSON.stringify(file), sourceRange: {}, viewCursor: String(cursor),
      subject: { kind: "fileAccess", access: "write", workspaceRoot: session.workspaceRoot, path: file.path }, availableChoices: [
        { choiceId: "allow", decision: "approved", label: "Allow", scope: "once" },
        { choiceId: "deny", decision: "denied", label: "Deny", scope: "once" }] });
    const choice = await Promise.race([decided, sleep(5_000).then(() => "timeout")]);
    let reply = choice === 'deny' ? 'DENIED_OK' : `UNEXPECTED_${choice}`;
    if (operation && choice === 'allow') {
      await writeFile(file.path, file.content);
      const content = await readFile(file.path, 'utf8');
      item(sessionId, turnId, 'item/completed', { itemId, kind: 'toolCall', status: 'completed', tool: 'write', args: file.path });
      const readId = randomUUID();
      item(sessionId, turnId, 'item/completed', { itemId: readId, kind: 'toolCall', status: 'completed', tool: 'read', args: file.path });
      reply = 'WRITE_OK:' + content;
    } else item(sessionId, turnId, 'item/completed', { itemId, kind: 'toolCall', status: 'rejected', tool: 'write', args: file.path });
    if (!await say(reply)) return finish("cancelled");
    return finish("completed");
  }
  const nonce = text.match(/NONCE:(\S+)/)?.[1];
  if (nonce) {
    session.nonce = nonce;
    const record = JSON.parse(await readFile(sessionFile(sessionId), 'utf8'));
    record.nonce = nonce;
    await writeFile(sessionFile(sessionId), JSON.stringify(record), { mode: 0o600 });
  }
  if (/SLOW/.test(text)) {
    const itemId = randomUUID();
    item(sessionId, turnId, "item/started", { itemId, kind: "agentMessage", status: "inProgress", text: "" });
    let sent = "";
    for (let i = 0; i < 600 && !session.cancelled; i += 1) {
      const delta = `line ${i}\n`; sent += delta;
      notify("item/delta", { sessionId, itemId, field: "text", delta });
      await sleep(100);
    }
    item(sessionId, turnId, "item/completed", { itemId, kind: "agentMessage", status: session.cancelled ? "cancelled" : "completed", text: sent });
    return finish(session.cancelled ? "cancelled" : "completed");
  }
  const reply = /RECALL/.test(text) ? String(session.nonce ?? "NO_NONCE") : /PING/.test(text) ? "PONG"
    : /TOOL/.test(text) ? "TOOL_DONE" : /THINK/.test(text) ? "THOUGHT_DONE" : "OK";
  if (!await say(reply)) return finish("cancelled");
  finish("completed");
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    void handle(frame);
  }
});
async function handle({ id, method, params = {} }) {
  if (method === undefined) return; // Receipt for the server-request presentation plane.
  const reply = (result) => write({ jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    const denySessionMcp = await readFile(path.join(process.cwd(), '.fake-muse-no-session-mcp'))
      .then(() => true, () => false);
    return reply({ serverInfo: { name: "muse", version: "fake-1.4.1" }, sessionDurability: "durable",
      grantedCapabilities: (params.capabilities?.requestedCapabilities ?? [])
        .filter(capability => !denySessionMcp || capability !== 'sessionMcp'),
      schema: { fingerprint: "sha256:fake", version: 1 } });
  }
  if (method === "initialized") return;
  if (method === "model/list") return reply({ providerId: 'meta', source: 'fakeCatalog', models: [
    { modelId: 'muse-spark-1.3', displayLabel: 'Muse Spark 1.3', providerId: 'meta', isDefault: true,
      variants: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { modelId: 'muse-wonder-1.0', displayLabel: 'Muse Wonder 1.0', providerId: 'meta',
      variants: ['low', 'high', 'max'] },
    { modelId: 'muse-wonder-full-1.0', displayLabel: 'Muse Wonder Full 1.0', providerId: 'meta',
      variants: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { modelId: 'future-test-model', displayLabel: 'Future test model', providerId: 'meta',
      variants: ['low', 'max', 'deep-think'] },
  ] });
  if (method === "session/start") {
    const sessionId = randomUUID();
    const session = { sessionId, workspaceRoot: params.workspaceRoot, turn: null, cancelled: false, nonce: null, approval: null };
    sessions.set(sessionId, session);
    let mode=params.approvalMode;
    try { mode=(await readFile(params.workspaceRoot+'/.fake-muse-approval-mode','utf8')).trim(); }
    catch(error) { if(error.code!=='ENOENT') throw error; }
    const record = { sessionId, workspaceRoot: params.workspaceRoot, modelId: params.modelId, providerId: params.providerId ?? "meta",
      mcpServerNames: Object.keys(params.config?.mcpServers ?? {}),
      status: "idle", activeTurnId: null, turnCount: 0, resumeCount: 0, approvalMode: { mode, source: "startup", lastCommandId: null } };
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    await writeFile(sessionFile(sessionId), JSON.stringify(record), { mode: 0o600 });
    reply({ session: record, viewCursor: `v:${++cursor}` });
    return notify("session/started", { session: record });
  }
  if (method === "session/resume") {
    if (!/^[0-9a-f-]{36}$/i.test(params.sessionId ?? ""))
      return write({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid session" } });
    let record;
    try { record = JSON.parse(await readFile(sessionFile(params.sessionId), 'utf8')); }
    catch { return write({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown session" } }); }
    let override = {};
    try { override = JSON.parse(await readFile(path.join(record.workspaceRoot, '.fake-muse-resume-state'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    record.resumeCount++;
    record.resumeMcpServerNames = Object.keys(params.config?.mcpServers ?? {});
    await writeFile(sessionFile(record.sessionId), JSON.stringify(record), { mode: 0o600 });
    sessions.set(record.sessionId, { sessionId: record.sessionId, workspaceRoot: record.workspaceRoot,
      turn: null, cancelled: false, nonce: record.nonce ?? null, approval: null });
    return reply({ session: { ...record, ...override.session }, pendingRequests: [], history: { mode: 'none' },
      viewCursor: `v:${++cursor}`, ...override.result });
  }
  const session = sessions.get(params.sessionId);
  if (!session) return write({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown session" } });
  if (method === "turn/start") {
    if (session.turn) return write({ jsonrpc: "2.0", id, error: { code: -32001, message: "busy" } });
    const record = JSON.parse(await readFile(sessionFile(session.sessionId), 'utf8'));
    record.turnCount++;
    await writeFile(sessionFile(session.sessionId), JSON.stringify(record), { mode: 0o600 });
    const turnId = randomUUID();
    session.turn = turnId; session.cancelled = false;
    const text = params.input.map((part) => part.text).join("\n");
    // Exercise the real MSP ordering: native item and approval can precede ACK.
    if (text.startsWith('SHELL_FIXTURE:')) {
      void runTurn(session, turnId, params.commandId, text);
      const hold = session.workspaceRoot + '/.fake-muse-hold-turn-ack';
      try {
        await readFile(hold);
        await writeFile(session.workspaceRoot + '/.fake-muse-turn-ack-pending', 'pending');
        while (true) {
          try { await readFile(hold); } catch (error) { if (error.code === 'ENOENT') break; throw error; }
          await sleep(10);
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      reply({commandId:params.commandId,status:'accepted',disposition:'started',startedNewTurn:true,turnId});
      return;
    }
    reply({ commandId: params.commandId, status: "accepted", disposition: "started", startedNewTurn: true, turnId });
    if (params.reasoningEffort) process.stderr.write(`fake muse: effort ${params.reasoningEffort}\n`);
    return void runTurn(session, turnId, params.commandId, text);
  }
  if (method === "session/compact") {
    if (session.turn) return write({ jsonrpc: "2.0", id, error: { code: -32001, message: "busy" } });
    let outcome = "compacted";
    try {
      outcome = (await readFile(path.join(session.workspaceRoot, '.fake-muse-compact-outcome'), 'utf8')).trim();
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!["compacted", "noop", "failed", "cancelled", "abort", "hold"].includes(outcome))
      return write({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid compact outcome" } });
    reply({ commandId: params.commandId, status: outcome === "noop" ? "noop" : "accepted" });
    if (outcome === "noop" || outcome === "hold") return;
    if (outcome === "abort") {
      setImmediate(() => notify("session/closed", { sessionId: params.sessionId, reason: "fixture compaction abort" }));
      return;
    }
    setImmediate(() => notify("item/completed", { sessionId: params.sessionId,
      item: { kind: "compaction", trigger: "manual", outcome } }));
    return;
  }
  if (method === "turn/cancel") {
    session.cancelled = true;
    session.approval?.resolve?.('cancelled');
    if (session.shellChild?.pid) {
      session.shellChild.kill('SIGTERM');
    }
    return reply({ commandId: params.commandId, status: "accepted", turnId: params.turnId ?? session.turn });
  }
  if (method === "approval/decide") {
    if (JSON.stringify(params.requirementId) !== JSON.stringify(session.approval?.currentRequirementId)) {
      session.approval?.resolve?.("invalid_requirement");
      return write({ jsonrpc: "2.0", id, error: { code: -32602, message: "exact currentRequirementId required" } });
    }
    const mode = session.approval?.testMode ?? '';
    if (/COMMAND_REJECT/.test(mode)) return write({jsonrpc:'2.0',id,error:{code:-32000,message:'private /private/secret token=private-value'}});
    if (/UPDATE_FOREIGN/.test(mode)) notify('approval/updated', {sessionId:params.sessionId,approvalId:params.approvalId,
      turnId:'private-foreign',currentRequirementId:session.approval.currentRequirementId,change:{kind:'alreadyTerminal'}});
    reply({ commandId: params.commandId, approvalId: /ACK_FOREIGN/.test(mode) ? 'private-foreign' : params.approvalId,
      status: "accepted", terminal: true });
    notify('approval/resolved', { sessionId: params.sessionId, approvalId: params.approvalId,
      turnId: session.approval.turnId, itemId: session.approval.itemId,
      decision: params.choiceId === 'allow' ? 'approved' : session.approval.native ? 'abort' : 'denied',
      policyResult: params.choiceId === 'allow' ? 'allow' : 'deny', decidedByCommandId: /RESOLUTION_FOREIGN/.test(mode) ? 'private-foreign' : params.commandId,
      stageEvidence: session.approval.native ? [] : [{ requirementId: session.approval.currentRequirementId }], resolvedBy: 'user', viewCursor: String(cursor) });
    session.approval?.resolve?.(params.choiceId);
    return;
  }
  write({ jsonrpc: "2.0", id, error: { code: -32601, message: `unsupported ${method}` } });
}
process.stdin.on("end", () => process.exit(0));
