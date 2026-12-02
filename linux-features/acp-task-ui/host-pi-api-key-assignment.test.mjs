// Provider-free coverage of the Pi trusted-full-host assignment channel:
// the scripted agent receives the assignment MCP entry on session/new, the
// host token socket serves owned read/report, a tokenless outsider is
// refused, and release retires the channel. Uses the real trusted launcher
// with a scripted ACP stand-in and a minimal fixture core.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createPiApiKeyReadOnlyAdapter } from "./host-pi-api-key-adapter.mjs";
import { piTrustedHostClosureDigest } from "./host-pi-trusted-host.mjs";
import { createTrustedHostActiveRegistry, createTrustedHostRoutes,
  createTrustedHostSelection } from "./host-trusted-host-access.mjs";
import { createTrustedHostTransportForSelection, mintTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute } from "./host-trusted-host-launch.mjs";
import { StdioJsonRpcTransport } from "../../scripts/acp/stdio-transport.mjs";
import { holdPromptResponse } from './host-assignment-startup.fixture.mjs';

const featureRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(featureRoot, "../..");
const revision = "b".repeat(64);
const providerId = "deepseek";
const modelId = "deepseek/test-model";
const effortId = "high";
const bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();

function clientCall(socketPath, token, method, params) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.on('error', reject);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('client timeout')); }, 8000);
    let buffer = '';
    socket.once('connect', () => {
      socket.write(JSON.stringify({ token }) + '\n');
      setTimeout(() => socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'), 20);
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          clearTimeout(timer);
          socket.end();
          resolve(JSON.parse(line));
          return;
        }
      });
    });
  });
}

test("trusted assignment channel serves owned read/report and refuses strangers", { timeout: 120000 }, async t => {
  let hold = null;
  t.after(() => hold?.release());
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-assign-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const node = path.join(root, "retained-node");
  await copyFile(process.execPath, node); await chmod(node, 0o755);
  const project = path.join(root, "project"); await mkdir(project);
  const coreDir = await (async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pi-assign-core-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, "acp"));
    await copyFile(path.join(repositoryRoot, "scripts/acp/pi-compat-transport.mjs"),
      path.join(dir, "acp/pi-compat-transport.mjs"));
    // The assignment host resolves the packaged Node through the core's
    // project-tools module; re-export the real one from this fixture dir.
    await writeFile(path.join(dir, "acp/project-tools.mjs"),
      `export { resolveDesktopProjectToolsNode } from ${JSON.stringify(path.join(repositoryRoot, 'scripts/acp/project-tools.mjs'))};\n`);
    await writeFile(path.join(dir, "acp/core.mjs"), String.raw`
      export function appendSessionUpdate(list, row) { list.push(row); }
      export class AcpControlCore {
        constructor(options) {
          this.transport = options.transport; this.onUpdate = options.onSessionUpdate;
          this.state = "READY"; this.serial = 0; this.jobSerial = 0; this.pending = new Map();
          this.transport.onMessage(frame => {
            if (frame.id !== undefined && this.pending.has(frame.id)) {
              const pending = this.pending.get(frame.id); this.pending.delete(frame.id);
              if (frame.error) pending.reject(Error(frame.error.message || "fixture RPC error"));
              else pending.resolve(frame.result);
            } else if (frame.method === "session/update") {
              this.onUpdate?.(frame.params.update, { jobId: this.jobId });
            }
          });
        }
        request(method, params) {
          const id = "fixture-" + ++this.serial;
          return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.transport.send({ jsonrpc: "2.0", id, method, params });
          });
        }
        async initialize() { await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }); }
        async createSession({ cwd }) {
          const result = await this.request("session/new", { cwd, mcpServers: [] });
          this.sessionId = result.sessionId;
          this.jobId = "job-" + ++this.jobSerial;
          this.job = { jobId: this.jobId, sessionId: this.sessionId, phase: "BOUND", stopIntent: "NONE", configSelections: result.configOptions };
          return this.job;
        }
        async setConfigOption(jobId, configId, value) {
          const result = await this.request("session/set_config_option", { sessionId: this.sessionId, configId, value });
          this.job = { ...this.job, configSelections: result.configOptions }; return this.job;
        }
        observe() { return this.job; }
        async prompt(jobId, text) {
          this.job = { ...this.job, phase: "TURN_ACTIVE" };
          const result = await this.request("session/prompt", { sessionId: this.sessionId,
            prompt: [{ type: "text", text }] });
          this.job = { ...this.job, phase: "TERMINAL" };
          if (result.stopReason === "cancelled") return { outcome: "CANCELLED", completeness: "COMPLETE",
            admissible: false, reason: "CANCELLED_BY_PARENT", stopReason: "cancelled" };
          return { outcome: "SUCCEEDED", completeness: "COMPLETE", admissible: true,
            stopReason: result.stopReason };
        }
        continueSession() {
          this.jobId = "job-" + ++this.jobSerial;
          this.job = { ...this.job, jobId: this.jobId, phase: "BOUND", stopIntent: "NONE" };
          return this.job;
        }
        cancel() { this.transport.send({ jsonrpc: "2.0", method: "session/cancel",
          params: { sessionId: this.sessionId } }); }
        async release() { await this.request("session/close", { sessionId: this.sessionId });
          return { released: true, releaseMode: "wire" }; }
        shutdown() { this.transport.close(); }
      }
    `);
    return dir;
  })();
  const fixtureAgent = String.raw`
    const fs = require("node:fs");
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    const send = value => process.stdout.write(JSON.stringify(value) + "\n");
    const state = { model: null, thought_level: null };
    let session = null;
    const options = () => [
      { id: "model", type: "select", currentValue: state.model,
        options: [{ value: "${modelId}", name: "fixture model" }] },
      { id: "thought_level", type: "select", currentValue: state.thought_level,
        options: [{ value: "${effortId}", name: "fixture effort" }] },
    ];
    rl.on("line", line => {
      const frame = JSON.parse(line);
      if (frame.method === "initialize") send({ jsonrpc: "2.0", id: frame.id, result: {
        protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } },
        authMethods: [{ id: "pi_terminal_login", type: "terminal", name: "Launch pi in the terminal",
          args: ["--terminal-login"] }] } });
      else if (frame.method === "session/new") {
        session = frame.params;
        fs.writeFileSync(process.env.PI_ASSIGN_MCP_LOG, JSON.stringify(session.mcpServers ?? null));
        state.model = "${modelId}"; state.thought_level = "${effortId}";
        send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "pi-host-fixture", configOptions: options() } });
      } else if (frame.method === "session/set_config_option") {
        state[frame.params.configId] = frame.params.value;
        send({ jsonrpc: "2.0", id: frame.id, result: { configOptions: options() } });
      } else if (frame.method === "session/prompt") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pi host fixture ok" } } } });
        send({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      } else if (frame.method === "session/close") send({ jsonrpc: "2.0", id: frame.id, result: {} });
    });
    process.stdin.on("end", () => process.exit(0));
  `;
  const mcpLog = path.join(root, "mcp.json");
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: "pi", command: node,
    args: ["-e", fixtureAgent], cwd: project, cwdMode: "workspace",
    env: { PATH: "/usr/bin:/bin", PI_ASSIGN_MCP_LOG: mcpLog },
    executableSha256: createHash("sha256").update(await readFile(node)).digest("hex"),
    dependencyClosureDigest: piTrustedHostClosureDigest({ sourceSha256: "c".repeat(64),
      systemIdentityDigest: "d".repeat(64) }) });
  assert.equal(minted.ok, true, minted.reason);
  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
  assert.equal(registered.ok, true, registered.reason);
  const config = { kind: "pi", modelId, effortId };
  const grant = { active: true, taskId: "pi-host-task", turnId: "pi-host-turn", ownerEpoch: 1, agentConfigs: [config] };
  const selected = createTrustedHostSelection({ currentGrant: () => grant, route: registered.route,
    agentConfig: config, osUid: process.getuid(), bootId });
  assert.equal(selected.ok, true, selected.reason);
  const activeRegistry = createTrustedHostActiveRegistry();
  const proof = { eligible: true, providerId, roleId: "pi-104-deepseek-api-key-readonly-contributor",
    adapterVersion: "0.0.34", cliVersion: "1.5.0", runtimeIdentityVerified: true,
    confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision };
  const offered = [{ id: modelId, label: modelId, effortOptions: [{ id: effortId, label: effortId }] }];
  const worktreeRole = { agentKind: "pi", providerId, roleId: "pi-deepseek-worktree-contributor" };
  const billingProbe = async () => ({ providerId, source: "deepseek-user-balance",
    remainingUsd: 10, observedAt: new Date().toISOString() });
  const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir: coreDir, providerId, runtimeRevision: revision, worktreeRole, billingProbe,
    verifyRuntime: async () => proof, ownerHome: root,
    probeModelOptions: async () => ({ providerId, modelOptions: offered,
      acpConfigEchoVerified: true, cleanupComplete: true,
      providerEgress: { connectAuthority: "api.deepseek.com:443", acceptedConnections: 0,
        rejectedAuthorities: 0, closed: true, socketRemoved: true },
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      runtimeRevision: revision }),
    createConfinedInstance: async () => { throw Error("confined fallback forbidden"); },
    shutdownRuntime: async () => ({ confirmedEmpty: true, remainingOwnedInstances: 0 }),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: minted.descriptor }),
    trustedHostPreflight: async () => ({ ok: true }),
    createTrustedHostTransport: async ({ trustedHost, childId, workspaceClaim, assertTargetCurrent }) => {
      const launched = await createTrustedHostTransportForSelection({ selection: trustedHost.selection, routes,
        sessionId: childId, StdioJsonRpcTransport, workspaceClaim, activeRegistry,
        assertSelectionCurrent: assertTargetCurrent, readyTimeoutMs: 10_000 });
      if (launched.ok) hold = holdPromptResponse(launched.transport);
      return launched;
    } });
  t.after(() => adapter.shutdown());
  assert.equal(adapter.trustedHost, true);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const selection = { modelId, effortId, runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision };
  const binding = { profile: root, parentTask: "pi-host-task", childId: "pi-child",
    assignmentId: "c".repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: "Probe relay" };
  const session = await adapter.createSession({ childId: "pi-child", parentTaskId: "pi-host-task",
    projectRoot: project, targetMode: "read-only", target: "/workspace", selection,
    trustedHost: { selection: selected.selection }, assignment: { binding } });
  assert.equal(session.accessMode, "trusted-full-host");
  // The agent received the assignment entry on session/new (interception).
  const mcpServers = JSON.parse(await readFile(mcpLog, "utf8"));
  assert.deepEqual(mcpServers?.map(s => s.name), ["codex-assignment"]);
  const socketPath = mcpServers[0].env.find(e => e.name === "ACP_ASSIGNMENT_MCP_SOCKET").value;
  const token = mcpServers[0].env.find(e => e.name === "ACP_ASSIGNMENT_MCP_TOKEN").value;
  const running = adapter.sendMessage({ childId: "pi-child", sessionId: session.sessionId,
    jobId: session.jobId, text: 'fixture' });
  await hold.wait();
  // Admit and drive the real channel as the child would.
  const admit = (toolCallId, tool, input) => {
    const job = { jobId: session.jobId, sessionId: session.sessionId };
    const updates = [{ jobId: job.jobId, update: { toolCallId, sessionUpdate: "tool_call",
      status: "pending", rawInput: {}, _meta: { toolName: "tool_call", provenance: "builtin", phase: "preparing" } } }];
    const permission = { sessionId: job.sessionId,
      toolCall: { toolCallId, status: "pending", kind: tool === "task_assignment_read" ? "read" : "other",
        _meta: { toolName: `mcp__codex-assignment__${tool}` }, rawInput: input },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] };
    return session.assignment.ledger.admit(permission, job, updates);
  };
  assert.equal(admit('pi-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('pi-report', 'task_assignment_report', {
    operation_id: 'pi_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'PI_PEER' }), 'allow');
  const list = await clientCall(socketPath, token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'pi_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'PI_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'PI_PEER');
  // A stranger without the token is refused.
  await assert.rejects(clientCall(socketPath, '0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  hold.release();
  const completed = await running;
  await adapter.cancel({ childId: "pi-child", sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(existsSync(socketPath), false, 'retirement unlinks the socket');
});
