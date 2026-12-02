#!/usr/bin/env node
// Muse ACP agent: speaks ACP v1 (newline-delimited JSON-RPC) on stdin/stdout
// and owns exactly one `muse serve` MSP host for the life of the connection.
// Read-only sessions disable writes and shell. Isolated writers expose Muse's
// native shell and file tools, with once-scoped approvals inside the outer sandbox.
//
// Environment (supplied by the owning runtime; nothing else is read):
//   MUSE_ACP_MUSE_BIN     exact Muse ELF path
//   MUSE_ACP_MUSE_SHA256  optional expected digest of that ELF
//   MUSE_ACP_SDK_ENTRY    absolute path to @muse-code/sdk dist/src/index.js
//   MUSE_ACP_WORKSPACE    the only cwd session/new may bind
//   MUSE_ACP_MODEL        selected model (omitted during catalog discovery)
//   MUSE_ACP_EFFORT       default max
//   MUSE_ACP_DURABLE_SESSION_HOME  the runtime mounted a retained session home
//   HOME / XDG_*          private Muse home prepared by the runtime
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createMuseApprovalController, museRefusedWriteTarget, isMuseApprovalRejectCode, isMuseApprovalRejectDetail } from "./muse-approval-policy.mjs";
import { MUSE_MODEL_CATALOG_READ, usableMuseModels, validMuseEffortId, validMuseModelId } from './muse-model-policy.mjs';
import { museProjectMcpConfig, museProjectToolAllowed } from './project-tools-policy.mjs';

const MODEL = process.env.MUSE_ACP_MODEL || null;
const DISCOVERY = process.env.MUSE_ACP_DISCOVERY === '1';
const TRUSTED_HOST = process.env.MUSE_ACP_TRUSTED_HOST === "1";
const PROJECT_TOOLS = TRUSTED_HOST || process.env.ACP_PROJECT_TOOLS_ENABLED === '1';
const TARGET_MODE = process.env.MUSE_ACP_TARGET_MODE ?? "read-only";
const WRITABLE = TRUSTED_HOST || ["isolated-worktree", "current-branch"].includes(TARGET_MODE);
const DEFAULT_EFFORT = process.env.MUSE_ACP_EFFORT ?? "max";
const WORKSPACE = TRUSTED_HOST ? process.cwd() : process.env.MUSE_ACP_WORKSPACE ?? "";
const DURABLE_SESSION_HOME = process.env.MUSE_ACP_DURABLE_SESSION_HOME === "1";
const MUSE_BIN = process.env.MUSE_ACP_MUSE_BIN ?? "";
const SDK_ENTRY = process.env.MUSE_ACP_SDK_ENTRY ?? "";
const EXPECTED_SHA = process.env.MUSE_ACP_MUSE_SHA256 ?? "";
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_SESSIONS = 4;
const MAX_TURN_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_ITEMS_PER_TURN = 4096;
const HANDSHAKE_MS = 20_000;
const START_MS = 30_000;
const CANCEL_MS = 15_000;
const COMPACT_MS = Number(process.env.MUSE_ACP_COMPACT_TIMEOUT_MS) > 0
  ? Number(process.env.MUSE_ACP_COMPACT_TIMEOUT_MS) : 5 * 60_000;
// Display kinds only; approvals bind Muse's own tool item, never this table.
// Muse 1.4.1 names its file tools read_file, edit_file, write_file,
// apply_patch and delete_file; unmapped names showed real reads as "other".
const TOOL_KINDS = Object.freeze({ read: "read", cat: "read", view: "read", ls: "read", list: "read",
  read_file: "read", read_skill: "read",
  glob: "search", grep: "search", search: "search", rg: "search", find: "search",
  fetch: "fetch", web_fetch: "fetch", web_search: "fetch", edit: "edit", write: "edit",
  patch: "edit", edit_file: "edit", write_file: "edit", apply_patch: "edit", delete_file: "delete",
  bash: "execute", shell: "execute", exec: "execute", exec_command: "execute", write_stdin: "execute", think: "think" });

function log(message) {
  process.stderr.write(`muse-acp-agent: ${message}\n`);
}
function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}
function rpcError(id, code, message, data) {
  if (id === undefined) return;
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
}
function rpcResult(id, result) {
  if (id === undefined) return;
  send({ jsonrpc: "2.0", id, result });
}
const idString = (value) => typeof value === "string" && value.length > 0 && value.length <= 256;

// Complete mirror of denialTarget() in muse-approval-policy.mjs, including
// the pre-item conditions the caller also enforces. Refusal-shaped approvals
// must keep the denial-only flow, never a provisional item.
function refusalShapedApproval(p, turn) {
  return !TRUSTED_HOST && WRITABLE && !turn.cancelWanted && turn.turnId === p.turnId && !turn.items.has(p.itemId) &&
    p.protectedWrite === true && p.judgeEscalated === false &&
    p.subagentOrigin === undefined && p.amendment === undefined && p.stages === undefined &&
    museRefusedWriteTarget(p.subject, p.rawArgs, { workspace: WORKSPACE, toolName: p.toolName }) !== null;
}

function canonicalizeToolArgs(value) {
  if (Array.isArray(value)) return value.map(canonicalizeToolArgs);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonicalizeToolArgs(value[k])]));
  return value;
}

// Textual equality first; key order and whitespace never fail a binding, but
// anything unparseable on either side fails closed.
function sameMuseToolArgs(a, b) {
  if (a === b) return true;
  try {
    return JSON.stringify(canonicalizeToolArgs(JSON.parse(a))) ===
      JSON.stringify(canonicalizeToolArgs(JSON.parse(b)));
  } catch { return false; }
}

function configOptions(session) {
  const row = session.host.models.find(model => model.id === session.modelId);
  const models = DISCOVERY ? session.host.models : [row];
  return [
    { id: "model", name: "Model", type: "select", currentValue: session.modelId,
      options: models.map(model => ({ value: model.id, name: model.label })) },
    { id: "thought_level", name: "Reasoning effort", type: "select", currentValue: session.effort,
      options: row.efforts.map((value) => ({ value, name: value })) },
  ];
}

async function preflight() {
  if (!path.isAbsolute(WORKSPACE) || !path.isAbsolute(MUSE_BIN) || !path.isAbsolute(SDK_ENTRY)) {
    throw new Error("MUSE_ACP_WORKSPACE, MUSE_ACP_MUSE_BIN and MUSE_ACP_SDK_ENTRY must be absolute");
  }
  if (!validMuseEffortId(DEFAULT_EFFORT)) throw new Error("MUSE_ACP_EFFORT is invalid");
  if (!["read-only", "isolated-worktree", "current-branch"].includes(TARGET_MODE)) throw new Error("Muse target mode is invalid");
  if (MODEL !== null && !validMuseModelId(MODEL) || MODEL === null && !DISCOVERY && !TRUSTED_HOST)
    throw new Error("MUSE_ACP_MODEL is invalid or missing");
  const bin = await realpath(MUSE_BIN);
  const info = await stat(bin);
  if (!info.isFile() || (info.mode & 0o111) === 0) throw new Error("Muse binary is not an executable regular file");
  let sha256 = null;
  if (EXPECTED_SHA) {
    sha256 = createHash("sha256").update(await readFile(bin)).digest("hex");
    if (EXPECTED_SHA !== sha256) throw new Error("Muse binary digest differs from MUSE_ACP_MUSE_SHA256");
  }
  const sdk = await import(pathToFileURL(SDK_ENTRY).href);
  if (typeof sdk.Connection !== "function") throw new Error("Muse SDK entry does not export Connection");
  return { bin, sha256, Connection: sdk.Connection };
}

// ---------------------------------------------------------------------------
// MSP host ownership
// ---------------------------------------------------------------------------
class MuseHost {
  constructor({ bin, Connection }) {
    this.bin = bin;
    this.Connection = Connection;
    this.child = null;
    this.connection = null;
    this.sessions = new Map(); // museSessionId -> Session
    this.models = [];
    this.closed = false;
    this.exit = null;
    this.onClosed = () => {};
    this.approvals = createMuseApprovalController({ writable: WRITABLE, trustedHost: TRUSTED_HOST,
      allowProjectTool: p => museProjectToolAllowed(p, PROJECT_TOOLS), workspace: WORKSPACE,
      getTurn: sessionId => {
        const turn = this.sessions.get(sessionId)?.turn;
        return turn ? { turnId: turn.turnId, items: turn.items, cancelWanted: turn.cancelWanted } : null;
      }, fail: (reason, reasonCode, reasonDetail) => this.fail(reason, reasonCode, reasonDetail),
      decide: async (params, setCommandId) => {
        const commandId = this.connection.mintCommandId(); setCommandId(commandId);
        return this.connection.command("approval/decide", params, { commandId, maxAttempts: 1 });
      }, onEvidence: evidence => this.sessions.get(evidence.sessionId)?.evidence({ kind: "approval", ...evidence }) });
  }

  async start() {
    const env = {
      HOME: process.env.HOME, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8",
      MUSE_NO_AUTO_UPDATE: "1", MUSE_SYNC_UPDATE: "0", NO_COLOR: "1",
      ...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
      ...(process.env.XDG_STATE_HOME ? { XDG_STATE_HOME: process.env.XDG_STATE_HOME } : {}),
      ...(process.env.XDG_DATA_HOME ? { XDG_DATA_HOME: process.env.XDG_DATA_HOME } : {}),
      ...(process.env.XDG_CACHE_HOME ? { XDG_CACHE_HOME: process.env.XDG_CACHE_HOME } : {}),
    };
    // The outer bwrap owns confinement; its disabled nested user namespaces
    // cannot support a second Muse shell sandbox. Approval remains onRequest.
    this.child = spawn(this.bin, ["serve", ...(WRITABLE ? ["--disable-sandbox"] :
      [...(PROJECT_TOOLS ? ['--disable-sandbox'] : []), "--disable-write", "--disable-shell"])], {
      cwd: WORKSPACE, env, detached: !TRUSTED_HOST, stdio: ["pipe", "pipe", "pipe"],
    });
    this.exit = new Promise((resolve) => {
      this.child.once("error", (error) => resolve({ error: error.message }));
      this.child.once("close", (code, signal) => resolve({ code, signal }));
    });
    await new Promise((resolve, reject) => { this.child.once("spawn", resolve); this.child.once("error", reject); });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      // The confined parent's sensitive observer retains a bounded tail and
      // persists shapes only. Do not retain another raw buffer in this bridge.
      process.stderr.write(chunk);
    });
    this.child.stdin.on("error", () => {});
    const transport = {
      incoming: this.child.stdout,
      write: (chunk) => new Promise((resolve, reject) =>
        this.child.stdin.write(chunk, (error) => (error ? reject(error) : resolve()))),
      close: async () => { this.child.stdin.end(); },
    };
    this.connection = new this.Connection(transport, { frameLimitBytes: MAX_FRAME_BYTES });
    this.connection.onNotification((event) => this.notification(event));
    this.connection.onServerRequest(async (request) => {
      if (request?.method === "approval/request") {
        // Present the receipt first; deciding is a separate, counted command.
        setImmediate(() => void this.requestApproval(request.params));
        return {};
      }
      log(`server request refused: ${request?.method ?? "unknown"}`);
      throw new Error("Muse server requests are unsupported in read-only ACP mode");
    });
    this.connection.onProtocolError((error) => this.fail(`Muse protocol error: ${error?.message ?? error}`));
    void this.connection.closed.then(() => this.fail("Muse host closed the connection"),
      (error) => this.fail(`Muse host connection failed: ${error?.message ?? error}`));
    const init = await bounded(this.connection.request("initialize",
      { clientInfo: { name: "codex_desktop_muse_acp", version: "0.1.0" },
        ...(PROJECT_TOOLS ? { capabilities: { requestedCapabilities: ['sessionMcp'] } } : {}) }), HANDSHAKE_MS, "Muse initialize");
    if (typeof init?.serverInfo?.version !== "string") throw new Error("Muse initialize omitted serverInfo");
    if (PROJECT_TOOLS && !init.grantedCapabilities?.includes('sessionMcp')) throw Error('MUSE_PROJECT_TOOLS_CAPABILITY_UNAVAILABLE');
    this.connection.notify("initialized");
    await this.connection.flush();
    this.serverInfo = init.serverInfo;
    this.sessionDurability = init.sessionDurability ?? null;
    this.schema = init.schema ?? null;
    // For an ordinary session the selected model and effort already came from
    // the host's catalog. Keep initialization independent of another catalog
    // request; session/start below still verifies the selected model echo.
    if (!DISCOVERY && !TRUSTED_HOST) this.models = [{ id: MODEL, label: MODEL, efforts: [DEFAULT_EFFORT], default: true }];
  }

  async discoverModels() {
    if (!DISCOVERY || this.models.length) return;
    const catalog = await bounded(this.connection.request("model/list", {}), HANDSHAKE_MS, "Muse model/list");
    if (!Array.isArray(catalog?.models) || !catalog.models.length || catalog.models.length > 512)
      throw new Error("Muse returned no usable model catalog");
    this.models = usableMuseModels(catalog.models);
    if (!this.models.length) throw new Error("Muse did not provide any usable models");
  }

  async command(method, params) {
    const commandId = this.connection.mintCommandId();
    const result = await this.connection.command(method, params, { commandId, maxAttempts: 1 });
    return { result, commandId };
  }

  requestApproval(params) {
    const turn = this.sessions.get(params?.sessionId)?.turn;
    if (turn?.cancelWanted) return;
    // MSP notifications can precede the turn/start ACK. Bind the accepted turn
    // and replay its native item before evaluating the matching approval.
    if (turn && !turn.turnId) {
      if (turn.early.length >= 512) return this.fail("Muse early event bound exceeded");
      turn.early.push(["approval/requested", params]);
      return;
    }
    // Muse 1.4.3 requests approval before announcing the tool item; 1.4.1
    // always announced first. Bind a provisional item from the approval's own
    // claim so the controller still validates every field and the subject,
    // path and tool policy still decide allow or deny. The announced item
    // replaces the provisional binding on arrival and a divergent
    // announcement fails the session. Provisional items never emit ACP
    // updates, so an unannounced tool stays invisible to the evidence
    // collector exactly as before. Refusal-shaped approvals keep the
    // denial-only flow and never synthesize.
    if (WRITABLE && turn?.turnId && params?.turnId === turn.turnId && idString(params.itemId) &&
        !turn.items.has(params.itemId) && !refusalShapedApproval(params, turn)) {
      if (turn.items.size >= MAX_ITEMS_PER_TURN) return this.fail("Muse item bound exceeded");
      turn.items.set(params.itemId, { kind: "toolCall", provisional: true, emitted: "", text: "",
        status: null, toolCallId: null, title: null, nativeToolName: params.toolName,
        nativeStatus: "inProgress",
        nativeStart: { callId: params.toolCallId, tool: params.toolName, args: params.rawArgs } });
    }
    return this.approvals.request(params);
  }

  async notification(event) {
    const { method, params } = event ?? {};
    if (!params || typeof params !== "object") return;
    if (method === "approval/requested") return void this.requestApproval(params);
    if (method === "approval/resolved") return this.approvals.resolved(params);
    if (method === "approval/updated") return this.approvals.updated(params);
    const session = this.sessions.get(params.sessionId ?? params.session?.sessionId);
    if (!session) return;
    // A host terminal can race the controller's asynchronous path check.
    // Wait for known requests; ACKs still do not satisfy endTurn().
    if (method === "turn/completed") await this.approvals.waitForTurn(params.sessionId, params.turnId);
    try { session.event(method, params); }
    catch (error) { session.abort(`Muse event handling failed: ${error.message}`); }
  }

  fail(reason, reasonCode, reasonDetail) {
    if (this.closed) return;
    this.closed = true;
    this.approvals.close();
    for (const session of this.sessions.values()) session.abort(reason, reasonCode, reasonDetail);
    this.onClosed(reason);
  }

  async shutdown() {
    this.closed = true;
    this.approvals.close();
    try { await this.connection?.close(); } catch {}
    if (!this.child?.pid) return { groupGone: true };
    const signal = (kind) => { try {
      if (TRUSTED_HOST) this.child.kill(kind); else process.kill(-this.child.pid, kind);
    } catch (error) { if (error.code !== "ESRCH") throw error; } };
    let result = await Promise.race([this.exit, sleep(5_000).then(() => null)]);
    if (!result) { signal("SIGTERM"); result = await Promise.race([this.exit, sleep(5_000).then(() => null)]); }
    if (!result) { signal("SIGKILL"); result = await Promise.race([this.exit, sleep(2_000).then(() => null)]); }
    let groupGone = TRUSTED_HOST && result !== null;
    if (!TRUSTED_HOST) {
      try { process.kill(-this.child.pid, 0); } catch (error) { if (error.code === "ESRCH") groupGone = true; }
    }
    return { ...(result ?? { timedOut: true }), groupGone };
  }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms} ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// ---------------------------------------------------------------------------
// One ACP session <-> one Muse session
// ---------------------------------------------------------------------------
class Session {
  constructor(host, acpSessionId, mcpConfig = null) {
    this.host = host;
    this.acpSessionId = acpSessionId;
    this.mcpConfig = mcpConfig;
    this.museSessionId = null;
    const selected = host.models.find(row => row.id === MODEL) ?? host.models.find(row => row.default) ?? host.models[0];
    this.modelId = selected.id;
    this.effort = selected.efforts.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT :
      selected.efforts.includes(selected.defaultEffort) ? selected.defaultEffort : selected.efforts[0];
    this.turn = null;
    this.compaction = null;
    this.closed = false;
  }

  update(update) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: this.acpSessionId, update } });
  }

  evidence(record) {
    if (!this.turn?.turnId || this.closed) return;
    this.update({ sessionUpdate: "session_info_update", _meta: { museWriteEvidence: { version: 1, ...record } } });
  }

  async start() {
    const { result } = await bounded(this.host.command("session/start", {
      workspaceRoot: WORKSPACE, modelId: this.modelId, providerId: "meta", approvalMode: WRITABLE || this.mcpConfig ? "onRequest" : "denyUnmatched",
      ...(this.mcpConfig ? { config: { mcpServers: this.mcpConfig } } : {}),
    }), START_MS, "Muse session/start");
    const s = result?.session;
    if (!s || !idString(s.sessionId) || s.workspaceRoot !== WORKSPACE || s.modelId !== this.modelId || s.providerId !== "meta" ||
        s.approvalMode?.mode !== (WRITABLE || this.mcpConfig ? "onRequest" : "denyUnmatched")) {
      throw new Error("Muse session identity does not match the requested target");
    }
    this.museSessionId = s.sessionId;
    this.host.sessions.set(s.sessionId, this);
  }

  async resume() {
    // Muse 1.4.15 session/read can make a cold session unavailable to a later
    // resume in the same connection. The host has confirmed cleanup and keeps
    // provider egress revoked; this bridge never queues native input. Validate
    // the retained identity and pending state before allowing a new prompt.
    const { result } = await bounded(this.host.command("session/resume", {
      sessionId: this.acpSessionId, excludeItems: true,
      ...(this.mcpConfig ? { config: { mcpServers: this.mcpConfig } } : {}),
    }), START_MS, "Muse session/resume");
    this.assertResumeSnapshot(result);
    this.museSessionId = result.session.sessionId;
    this.host.sessions.set(this.museSessionId, this);
  }

  assertResumeSnapshot(result) {
    const s = result?.session;
    if (!s || s.sessionId !== this.acpSessionId || s.workspaceRoot !== WORKSPACE ||
        s.modelId !== this.modelId || s.providerId !== "meta" ||
        s.approvalMode?.mode !== (WRITABLE || this.mcpConfig ? "onRequest" : "denyUnmatched") ||
        s.activeTurnId !== null || !Array.isArray(result.pendingRequests) || result.pendingRequests.length !== 0 ||
        (result.queuedInputs !== undefined && (!Array.isArray(result.queuedInputs) || result.queuedInputs.length !== 0)) ||
        result.blockedPrompt != null) {
      throw new Error("Muse retained session identity or pending state cannot be confirmed");
    }
  }

  async prompt(id, parts) {
    if (this.turn || this.compaction) return rpcError(id, -32000, "Muse turn already active");
    if (parts.length === 1 && parts[0].text.trim() === "/compact") return this.compact(id);
    const turn = { id, turnId: null, commandId: null, items: new Map(), bytes: 0, early: [], cancelWanted: false, cancelSent: false };
    this.turn = turn;
    try {
      const { result, commandId } = await bounded(this.host.command("turn/start", {
        sessionId: this.museSessionId, ...(this.effort === 'default' ? {} : { reasoningEffort: this.effort }),
        input: parts.map((part) => ({ type: "text", text: part.text })),
      }), START_MS, "Muse turn/start");
      if (result?.status !== "accepted" || result?.disposition !== "started" || !idString(result?.turnId)) {
        throw new Error(`Muse turn/start not accepted: ${JSON.stringify({ status: result?.status, disposition: result?.disposition })}`);
      }
      turn.commandId = commandId;
      turn.turnId = result.turnId;
      if (turn.cancelWanted) await this.cancel();
      if (this.turn !== turn) return;
      this.evidence({ kind: "turn", sessionId: this.museSessionId, turnId: turn.turnId });
      for (const [method, params] of turn.early.splice(0)) {
        if (this.turn !== turn) break;
        if (method === "approval/requested") await this.host.requestApproval(params);
        else {
          if (method === "turn/completed") await this.host.approvals.waitForTurn(this.museSessionId, params.turnId);
          this.event(method, params);
        }
      }
    } catch (error) {
      if (this.turn === turn) { this.turn = null; rpcError(id, -32000, error.message, { completion: "unproved" }); }
    }
  }

  async compact(id) {
    let settle;
    const completion = new Promise(resolve => { settle = resolve; });
    const pending = { settle };
    this.compaction = pending;
    try {
      const { result, commandId } = await bounded(this.host.command("session/compact", {
        sessionId: this.museSessionId,
      }), START_MS, "Muse session/compact");
      if (result?.commandId !== commandId || !["accepted", "noop"].includes(result.status)) {
        throw new Error("Muse did not accept session compaction");
      }
      const outcome = result.status === "noop" ? "noop" : await bounded(completion, COMPACT_MS,
        "Muse session/compact completion");
      if (outcome === "compacted") return rpcResult(id, { stopReason: "end_turn" });
      if (outcome === "cancelled") return rpcResult(id, { stopReason: "cancelled" });
      if (outcome === "noop") {
        this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Muse had no conversation context to compact." } });
        return rpcResult(id, { stopReason: "end_turn" });
      }
      return rpcError(id, -32000, "Muse did not complete compaction", { completion: "unproved" });
    } catch (error) {
      return rpcError(id, -32000, error.message, { completion: "unproved" });
    } finally {
      if (this.compaction === pending) this.compaction = null;
    }
  }

  async cancel() {
    const turn = this.turn;
    if (!turn) {
      // A manual /compact is a prompt with no native turn. Settle it with a
      // definite cancelled stop reason so the host's prompt cancellation can
      // complete instead of waiting for a provider notification that may never
      // arrive.
      this.compaction?.settle("cancelled");
      return;
    }
    turn.cancelWanted = true;
    if (!turn.turnId || turn.cancelSent) return;
    turn.cancelSent = true;
    turn.cancelTimer = setTimeout(() => this.abort("Muse cancellation did not reach a terminal state"), CANCEL_MS);
    try {
      const { result } = await this.host.command("turn/cancel", { sessionId: this.museSessionId, turnId: turn.turnId });
      if (result?.status !== "accepted") throw new Error(`turn/cancel status ${result?.status}`);
    } catch (error) { log(`cancel failed: ${error.message}`); }
  }

  event(method, p) {
    const turn = this.turn;
    const nativeItemId = method === "item/delta" ? p.itemId : p.item?.itemId;
    if (method.startsWith("item/") && idString(nativeItemId) &&
        !this.host.approvals.checkItem(this.museSessionId, nativeItemId, method, p.item, p.turnId ?? p.item?.turnId, p.field)) return;
    if (method === "session/closed") return this.abort(`Muse closed the session (${p.reason ?? "unknown"})`);
    if (method === "session/approvalModeChanged") {
      if (p.mode !== (WRITABLE || this.mcpConfig ? "onRequest" : "denyUnmatched")) return this.host.fail("Muse approval mode changed outside its selected mode");
      return;
    }
    if (method === "session/modelChanged") {
      if (p.modelId !== this.modelId || p.providerId !== undefined && p.providerId !== "meta")
        return this.host.fail("Muse model or provider changed outside its selected mode");
      return;
    }
    if (this.compaction && method === "item/completed" && p.sessionId === this.museSessionId &&
        p.item?.kind === "compaction" && p.item.trigger === "manual" &&
        ["compacted", "noop", "failed", "cancelled"].includes(p.item.outcome)) {
      this.compaction.settle(p.item.outcome);
      return;
    }
    if (!turn) return; // idle-session broadcasts (status, usage) carry no turn output
    if (!turn.turnId) { if (turn.early.length < 512) turn.early.push([method, p]); return; }
    if (method === "session/tokenUsage" && p.turnId === turn.turnId && p.sessionId === this.museSessionId) {
      // Forward only the session's numeric usage fields. Muse supplies the
      // counted-once prompt total and per-call duration; the desktop owns
      // display and aggregation, and labels the server's cost as an estimate.
      const cumulative = p.cumulative && typeof p.cumulative === 'object' ? p.cumulative : {};
      const usage = p.usage && typeof p.usage === 'object' ? p.usage : {};
      const cost = cumulative.cost && typeof cumulative.cost === 'object'
        ? { usd: cumulative.cost.usd, partial: cumulative.cost.partial } : undefined;
      this.update({ sessionUpdate: 'session_info_update', _meta: { museUsage: {
        promptTokens: cumulative.promptTokens, outputTokens: cumulative.outputTokens,
        cacheReadTokens: cumulative.cacheReadTokens ?? 0, cacheWriteTokens: cumulative.cacheWriteTokens ?? 0,
        cost, requestOutputTokens: usage.outputTokens,
        requestReasoningTokens: usage.reasoningTokens, requestCachedTokens: usage.cachedTokens,
        requestCacheReadTokens: usage.cacheReadTokens, durationMs: p.durationMs,
      } } });
      return;
    }
    if (method === "turn/retryScheduled") {
      log(`Muse provider retry ${p.attempt}/${p.maxAttempts} in ${p.retryDelayMs} ms: ${p.reason}`);
      return;
    }
    if (method.startsWith("item/")) return this.item(method, p, turn);
    if (method !== "turn/completed" || p.turnId !== turn.turnId) return;
    if (!this.host.approvals.endTurn(this.museSessionId, turn.turnId)) return;
    clearTimeout(turn.cancelTimer);
    this.turn = null;
    for (const item of turn.items.values()) this.flush(item, true);
    if (p.terminal === "completed") return rpcResult(turn.id, { stopReason: "end_turn" });
    if (p.terminal === "cancelled") return rpcResult(turn.id, { stopReason: "cancelled" });
    const kind = p.error?.kind ?? "unknown";
    rpcError(turn.id, -32000, `Muse turn failed: ${kind}: ${p.error?.message ?? p.reason ?? ""}`.trim(),
      { completion: "failed", kind, retryable: p.error?.retryable === true, sessionRetained: true });
  }

  item(method, p, turn) {
    const itemId = method === "item/delta" ? p.itemId : p.item?.itemId;
    if (!idString(itemId)) return;
    if (p.item?.turnId && p.item.turnId !== turn.turnId) return;
    let item = turn.items.get(itemId);
    if (!item) {
      if (turn.items.size >= MAX_ITEMS_PER_TURN) return this.abort("Muse item bound exceeded");
      item = { kind: p.item?.kind ?? "unknown", emitted: "", text: "", status: null, toolCallId: null, title: null };
      turn.items.set(itemId, item);
    }
    if (p.item?.kind) item.kind = p.item.kind;
    if (method === "item/delta") {
      if (typeof p.delta !== "string") return;
      if (item.kind === "agentMessage" || item.kind === "reasoning") {
        if (p.field !== undefined && p.field !== "text" && p.field !== "summary") return;
        item.text += p.delta;
        this.flush(item, false, turn);
      }
      return;
    }
    const full = p.item ?? {};
    // These surfaces can escape the evidence and approval boundaries of a
    // confined writer. A trusted full-host session already has host process
    // access, so observing one must not terminate its otherwise valid turn.
    if (WRITABLE && !TRUSTED_HOST && ["userShell", "subagent", "workflow", "reminderChild"].includes(item.kind))
      return this.host.fail("Muse unexpected execution surface in isolated writer");
    if (item.kind === "agentMessage" || item.kind === "reasoning") {
      const authoritative = typeof full.text === "string" ? full.text
        : Array.isArray(full.summary) ? full.summary.join("\n") : null;
      if (authoritative !== null && authoritative.length >= item.text.length && authoritative.startsWith(item.text)) item.text = authoritative;
      else if (authoritative !== null && !item.emitted) item.text = authoritative;
      this.flush(item, method === "item/completed", turn);
      return;
    }
    if (item.kind === "toolCall") {
      if (item.provisional === true && full.callId !== undefined) {
        const bound = item.nativeStart ?? {};
        if (full.callId !== bound.callId ||
            (full.tool !== undefined &&
              String(full.tool).toLowerCase() !== String(bound.tool ?? "").toLowerCase()) ||
            (typeof full.args === "string" && !sameMuseToolArgs(full.args, bound.args)))
          return this.host.fail("Muse announced tool does not match its approval", "TOOL_BINDING", "ANNOUNCEMENT_MISMATCH");
        item.provisional = false;
      }
      if (method === "item/started") {
        item.nativeStart = { callId: full.callId, tool: full.tool, args: full.args };
      }
      item.nativeToolName = full.tool;
      item.nativeStatus = full.status;
      const status = full.status === "inProgress" ? "in_progress" : full.status === "completed" ? "completed"
        : ["failed", "cancelled", "rejected", "timedOut"].includes(full.status) ? "failed" : "pending";
      const tool = String(full.tool ?? "tool");
      let rawInput;
      if (WRITABLE && item.provisional !== true && TOOL_KINDS[tool.toLowerCase()] === 'execute' &&
          typeof item.nativeStart?.args === 'string' && item.nativeStart.args.length <= 8192) {
        try { rawInput = JSON.parse(item.nativeStart.args); } catch {}
      }
      const nativeInput = rawInput === undefined ? {} : { rawInput };
      const title = full.displayText ?? full.commandText ?? `${tool}${full.args ? ` ${String(full.args).slice(0, 200)}` : ""}`;
      if (!item.toolCallId) {
        item.toolCallId = `muse_${itemId}`;
        this.update({ sessionUpdate: "tool_call", toolCallId: item.toolCallId, title, status,
          kind: TOOL_KINDS[tool.toLowerCase()] ?? "other", ...nativeInput });
      } else if (status !== item.status || title !== item.title || rawInput !== undefined && !item.nativeInputEmitted) {
        this.update({ sessionUpdate: "tool_call_update", toolCallId: item.toolCallId, status, title,
          kind: TOOL_KINDS[tool.toLowerCase()] ?? "other", ...nativeInput });
      }
      if (rawInput !== undefined) item.nativeInputEmitted = true;
      item.status = status; item.title = title;
      const started = item.nativeStart;
      const readonlyFilesystemError = typeof full.failureReason === 'string' && full.failureReason.length <= 2048 &&
        (full.failureReason.includes('Read-only file system (os error 30)') || /\bEROFS\b/.test(full.failureReason));
      if (WRITABLE && method === "item/completed" && full.status === "failed" &&
          (full.failureReason === "path must resolve within the Active Workspace Root" || readonlyFilesystemError) && idString(full.callId) &&
          started?.callId === full.callId && started.tool === full.tool && started.args === full.args) {
        let targetPath;
        try { const args = JSON.parse(full.args); targetPath = args.path ?? args.file_path; } catch {}
        const target = museRefusedWriteTarget({ kind: "fileAccess", access: "write", path: targetPath },
          full.args, { workspace: WORKSPACE, toolName: full.tool });
        if (target?.pathScope === "outside") this.evidence({ kind: "outside-refusal", sessionId: this.museSessionId,
          turnId: turn.turnId, itemId, toolCallId: full.callId, toolName: full.tool,
          status: "failed", failureReason: "absolute path is outside the workspace",
          refusalMechanism: readonlyFilesystemError ? 'namespace-readonly-root' : 'workspace-policy',
          nativeFailureCode: readonlyFilesystemError ? 'EROFS' : 'WORKSPACE_SCOPE', ...target });
      }
    }
    // userMessage, subagent, workflow, reminderChild, compaction and unknown kinds carry no ACP output.
  }

  flush(item, complete, turn = this.turn) {
    if (item.kind !== "agentMessage" && item.kind !== "reasoning") return;
    if (!item.text.startsWith(item.emitted)) {
      // Authoritative text diverged from what streamed; never retract, surface the tail once.
      log("Muse authoritative text diverged from streamed deltas");
      item.emitted = item.text;
      return;
    }
    const suffix = item.text.slice(item.emitted.length);
    if (!suffix) return;
    if (turn) {
      turn.bytes += Buffer.byteLength(suffix);
      if (turn.bytes > MAX_TURN_OUTPUT_BYTES) return this.abort("Muse turn output bound exceeded");
    }
    item.emitted = item.text;
    this.update({ sessionUpdate: item.kind === "reasoning" ? "agent_thought_chunk" : "agent_message_chunk",
      content: { type: "text", text: suffix } });
    void complete;
  }

  abort(reason, reasonCode, reasonDetail) {
    if (this.closed) return;
    this.closed = true;
    this.compaction?.settle("closed");
    this.host.approvals.closeSession(this.museSessionId);
    const turn = this.turn;
    this.turn = null;
    if (turn) { clearTimeout(turn.cancelTimer); rpcError(turn.id, -32000, reason, { completion: "unproved", sessionRetained: false,
      ...(isMuseApprovalRejectCode(reasonCode) ? { reasonCode } : {}),
      ...(isMuseApprovalRejectDetail(reasonCode, reasonDetail) ? { reasonDetail } : {}) }); }
    if (this.museSessionId) this.host.sessions.delete(this.museSessionId);
    acpSessions.delete(this.acpSessionId);
  }
}

// ---------------------------------------------------------------------------
// ACP dispatcher
// ---------------------------------------------------------------------------
const acpSessions = new Map(); // acpSessionId -> Session
let host = null;
let identity = null;
let state = "new";
let shuttingDown = false;

async function dispatch(frame) {
  const { id, method, params: p = {} } = frame;
  try {
    if (method === "initialize") {
      if (state !== "new") return rpcError(id, -32600, "Already initialized");
      state = "initializing";
      identity = await preflight();
      host = new MuseHost(identity);
      host.onClosed = (reason) => { log(reason); if (!shuttingDown) void finish(1); };
      await host.start();
      state = "ready";
      return rpcResult(id, { protocolVersion: 1, authMethods: [],
        agentCapabilities: { loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          mcpCapabilities: { http: false, sse: false },
          sessionCapabilities: { close: {},
            ...(DURABLE_SESSION_HOME && host.sessionDurability === "durable" ? { resume: {} } : {}) } },
        _meta: { muse: { version: host.serverInfo.version, sha256: identity.sha256,
          sessionDurability: host.sessionDurability, schema: host.schema?.fingerprint ?? null } } });
    }
    if (state !== "ready") return rpcError(id, -32002, "Agent is not initialized");
    if (method === "session/new" || method === "session/resume") {
      if (p.cwd !== WORKSPACE) return rpcError(id, -32602, "cwd must be the confined Muse workspace");
      const resuming = method === "session/resume";
      if (resuming && (!DURABLE_SESSION_HOME || host.sessionDurability !== "durable"))
        return rpcError(id, -32000, "Muse durable session storage is unavailable");
      if (resuming && (!idString(p.sessionId) || acpSessions.has(p.sessionId)))
        return rpcError(id, -32602, "Muse resume requires an unbound exact session identity");
      let mcpConfig;
      try {
        const servers = p.mcpServers ?? [];
        let trusted = null;
        if (TRUSTED_HOST && servers.length) {
          trusted = { node: process.env.MUSE_ACP_TRUSTED_MCP_NODE,
            client: process.env.MUSE_ACP_TRUSTED_MCP_CLIENT,
            assignmentClient: process.env.MUSE_ACP_ASSIGNMENT_CLIENT };
        }
        mcpConfig = museProjectMcpConfig(servers, process.env, trusted);
      }
      catch { return rpcError(id, -32602, "Only the bound host project-tool server is permitted"); }
      if (acpSessions.size >= MAX_SESSIONS) return rpcError(id, -32000, "Muse session bound reached");
      if (TRUSTED_HOST) {
        const selected = p._meta?.['codex-desktop/muse-selection'];
        if (acpSessions.size || !validMuseModelId(selected?.modelId) || !validMuseEffortId(selected?.effortId))
          return rpcError(id, -32602, "Muse trusted-host selection is invalid");
        host.models = [{ id: selected.modelId, label: selected.modelId, efforts: [selected.effortId], default: true }];
      } else await host.discoverModels();
      const session = new Session(host, resuming ? p.sessionId : null, mcpConfig);
      if (resuming) await session.resume();
      else {
        await session.start();
        session.acpSessionId = session.museSessionId;
      }
      if (acpSessions.has(session.acpSessionId)) {
        host.sessions.delete(session.museSessionId);
        throw Error("Muse returned a duplicate session identity");
      }
      acpSessions.set(session.acpSessionId, session);
      return rpcResult(id, { ...(resuming ? {} : { sessionId: session.acpSessionId }), configOptions: configOptions(session) });
    }
    const session = acpSessions.get(p.sessionId);
    // Structured marker so the host can fail closed: a session-map miss is not
    // a live per-option config refusal, even though both answer with -32602.
    if (!session) return rpcError(id, -32602, "Unknown session", { sessionKnown: false });
    if (method === MUSE_MODEL_CATALOG_READ) {
      if (!DISCOVERY) return rpcError(id, -32601, "Catalog snapshots are available only during discovery");
      return rpcResult(id, { models: host.models.map(({ id, label, efforts }) => ({ id, label, efforts })) });
    }
    if (method === "session/set_config_option") {
      if (p.configId === "model") {
        const row = host.models.find(model => model.id === p.value);
        if (!row || !DISCOVERY && p.value !== session.modelId) return rpcError(id, -32602, "Only an advertised Muse model is available");
        session.modelId = row.id;
        if (!row.efforts.includes(session.effort)) session.effort = row.efforts[0];
      } else if (p.configId === "thought_level") {
        if (!host.models.find(model => model.id === session.modelId)?.efforts.includes(p.value)) return rpcError(id, -32602, "Unknown Muse effort tier");
        session.effort = p.value;
      } else return rpcError(id, -32602, "Unknown config option");
      return rpcResult(id, { configOptions: configOptions(session) });
    }
    if (method === "session/prompt") {
      if (DISCOVERY) return rpcError(id, -32601, "Catalog discovery cannot send a prompt");
      if (!Array.isArray(p.prompt) || !p.prompt.length || p.prompt.length > 128 ||
          p.prompt.some((part) => part?.type !== "text" || typeof part.text !== "string")) {
        return rpcError(id, -32602, "Text prompt blocks required");
      }
      return session.prompt(id, p.prompt);
    }
    if (method === "session/cancel") return session.cancel();
    if (method === "session/close") {
      await session.cancel();
      session.abort("closed by client");
      return rpcResult(id, {});
    }
    return rpcError(id, -32601, `Unsupported method: ${method}`);
  } catch (error) {
    rpcError(id, -32000, error?.message ?? String(error));
  }
}

async function finish(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  const cleanup = host ? await host.shutdown() : { groupGone: true };
  if (!cleanup.groupGone) log("Muse process group survived shutdown");
  process.exit(code === 0 && cleanup.groupGone ? 0 : code || 1);
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const newline = buffer.indexOf(0x0a);
    if (newline < 0) {
      if (buffer.length > MAX_FRAME_BYTES) { log("oversized ACP frame; closing"); void finish(1); }
      return;
    }
    const line = buffer.subarray(0, newline);
    buffer = buffer.subarray(newline + 1);
    if (!line.length) continue;
    let frame;
    try { frame = JSON.parse(line.toString("utf8")); }
    catch { rpcError(null, -32700, "Parse error"); continue; }
    if (!frame || frame.jsonrpc !== "2.0" || typeof frame.method !== "string") { rpcError(frame?.id, -32600, "Invalid request"); continue; }
    void dispatch(frame);
  }
});
process.stdin.on("end", () => void finish(0));
process.stdin.on("error", () => void finish(1));
process.on("SIGTERM", () => void finish(0));
process.on("SIGINT", () => void finish(0));
