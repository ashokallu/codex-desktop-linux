// Pinned OpenCode V2 ACP inputs: native path/content, path/oldString/newString,
// patchText, and command/workdir/timeout/background (ACP injects cwd).
import path from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';

const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const bounded = v => typeof v === 'string' && Buffer.byteLength(v) <= 1024 * 1024 && !v.includes('\0');
function workspacePath(value, cloneRoot, directory = false) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) return null;
  const target = value.startsWith('/') ? value : '/workspace/' + value;
  if (path.posix.normalize(target) !== target || target.split('/').includes('.git') ||
      (!(directory && target === '/workspace') && !target.startsWith('/workspace/'))) return null;
  try {
    const root = lstatSync(cloneRoot);
    if (!root.isDirectory() || root.isSymbolicLink() || realpathSync(cloneRoot) !== cloneRoot) return null;
    const parts = target.slice('/workspace'.length).split('/').filter(Boolean);
    let current = cloneRoot;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]); let st;
      try { st = lstatSync(current); }
      catch (e) { return !directory && e.code === 'ENOENT' ? target : null; }
      if (st.isSymbolicLink() || (i < parts.length - 1 || directory
        ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) return null;
    }
    return target;
  } catch { return null; }
}
// Execution may also start in the sandbox's own /tmp root. The broker gives each
// command a fresh tmpfs there, so no descendant can exist when the sandbox
// enters it: only the root is admitted, and file targets never use /tmp.
function executionDirectory(value, cloneRoot) {
  return value === '/tmp' ? '/tmp' : workspacePath(value, cloneRoot, true);
}
function patchPaths(text) {
  if (!bounded(text) || !text.startsWith('*** Begin Patch\n') || !text.trimEnd().endsWith('*** End Patch')) return [];
  const targets = [];
  for (const line of text.split('\n')) {
    const m = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
    if (m) targets.push(m[1]);
    else if (line.startsWith('*** ') && !['*** Begin Patch', '*** End Patch', '*** End of File'].includes(line)) return [];
  }
  return targets;
}
export function openCodeToolTargets(tool, cloneRoot) {
  const raw = tool?.rawInput;
  if (!record(raw) || !bounded(JSON.stringify(raw)) || tool._meta != null) return null;
  let targets;
  if (tool.kind === 'edit') {
    const keys = Object.keys(raw).filter(k => k !== 'files');
    if (keys.every(k => ['path', 'content'].includes(k)) && keys.length === 2 && bounded(raw.content)) targets = [raw.path];
    else if (keys.every(k => ['path', 'oldString', 'newString', 'replaceAll'].includes(k)) &&
      keys.includes('path') && keys.includes('oldString') && keys.includes('newString') &&
      bounded(raw.oldString) && raw.oldString.length > 0 && bounded(raw.newString) &&
      (!Object.hasOwn(raw, 'replaceAll') || typeof raw.replaceAll === 'boolean')) targets = [raw.path];
    else if (keys.length === 1 && keys[0] === 'patchText') targets = patchPaths(raw.patchText);
    else return null;
    if (!targets.length) return null;
    targets = targets.map(t => workspacePath(t, cloneRoot));
    if (targets.some(t => !t)) return null;
    // V2's permission envelope adds preview metadata.files to the tool input.
    // It may describe only paths already selected by the native input.
    if (Object.hasOwn(raw, 'files') && (!Array.isArray(raw.files) || raw.files.length > 256 ||
      raw.files.some(f => !record(f) || !targets.includes(workspacePath(f.file, cloneRoot))))) return null;
  } else if (tool.kind === 'execute') {
    if (Object.keys(raw).some(k => !['command', 'cwd', 'workdir', 'timeout', 'background'].includes(k)) ||
        !bounded(raw.command) || !raw.command.trim() || raw.background === true ||
        Object.hasOwn(raw, 'background') && typeof raw.background !== 'boolean' ||
        Object.hasOwn(raw, 'timeout') && (!Number.isSafeInteger(raw.timeout) || raw.timeout < 0 || raw.timeout > 1_800_000)) return null;
    const dirs = ['cwd', 'workdir'].filter(k => Object.hasOwn(raw, k));
    targets = dirs.length ? dirs.map(k => executionDirectory(raw[k], cloneRoot)) : ['/workspace'];
    if (targets.some(t => !t) || targets.some(t => t !== targets[0])) return null;
  } else return null;
  if (tool.locations != null && (!Array.isArray(tool.locations) ||
      tool.locations.some(l => !targets.includes(tool.kind === 'execute' ? executionDirectory(l.path, cloneRoot)
        : workspacePath(l.path, cloneRoot))))) return null;
  return [...new Set(targets)];
}
const executionInput = raw => record(raw) ? Object.fromEntries(Object.entries(raw).filter(([k]) => k !== 'files')) : raw;
// Describe refused values without retaining command text, paths or arbitrary
// provider data. These categories are evidence only; targets and permissions
// are still decided by openCodeToolTargets and the owner checks below.
const executionInputShape = raw => ({
  command: typeof raw.command !== 'string' ? 'invalid-type' : raw.command.includes('\0') ? 'contains-nul'
    : Buffer.byteLength(raw.command) > 1024 * 1024 ? 'too-large' : raw.command.trim() ? 'valid' : 'empty',
  timeout: !Object.hasOwn(raw, 'timeout') ? 'absent' : typeof raw.timeout !== 'number' ? 'invalid-type'
    : !Number.isSafeInteger(raw.timeout) ? 'not-safe-integer' : raw.timeout < 0 ? 'below-minimum'
    : raw.timeout > 1_800_000 ? 'above-maximum' : 'valid',
  background: !Object.hasOwn(raw, 'background') ? 'absent' : typeof raw.background !== 'boolean' ? 'invalid-type'
    : raw.background ? 'background' : 'foreground',
});
export function createOpenCodePermissionController(cloneRoot, shellBroker = null, isJobActive = () => true) {
  const calls = new Map(); let jobId = null, sessionId = null, lastRefusal = null;
  const inputKeys = ['command', 'cwd', 'workdir', 'timeout', 'background', 'files', 'path', 'content',
    'oldString', 'newString', 'replaceAll', 'patchText', 'description', 'env'];
  const scope = value => typeof value !== 'string' ? 'invalid' : value === '/workspace' ? 'workspace-root'
    : value.startsWith('/workspace/') ? 'workspace-child' : value.startsWith('/') ? 'outside' : 'relative';
  return {
    observe(update, owner) {
      if (owner?.phase !== 'TURN_ACTIVE' || owner.stopIntent !== 'NONE') return;
      if (typeof owner.jobId !== 'string' || !owner.jobId || typeof owner.sessionId !== 'string' || !owner.sessionId)
        throw Error('OPENCODE_TOOL_OWNER_INVALID');
      if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) || typeof update.toolCallId !== 'string') return;
      if (jobId !== owner.jobId || sessionId !== owner.sessionId) { shellBroker?.revoke(jobId); calls.clear(); jobId = owner.jobId; sessionId = owner.sessionId; }
      const id = update.toolCallId;
      if (update.sessionUpdate === 'tool_call') {
        if (calls.has(id) || calls.size >= 4096) throw Error('OPENCODE_TOOL_CALL_REPLAY');
        calls.set(id, { tool: structuredClone(update), used: false, terminal: false });
      }
      const call = calls.get(id);
      if (!call) return;
      if (call.approved && (Object.hasOwn(update, 'rawInput') && !isDeepStrictEqual(update.rawInput, call.approved.rawInput) ||
          Object.hasOwn(update, 'kind') && update.kind !== call.approved.kind ||
          Object.hasOwn(update, '_meta') && update._meta != null ||
          Object.hasOwn(update, 'locations') && !openCodeToolTargets({ ...call.tool, ...update }, cloneRoot)))
        throw Error('OPENCODE_APPROVED_TOOL_CHANGED');
      if (call.terminal) throw Error('OPENCODE_TERMINAL_TOOL_REPLAY');
      Object.assign(call.tool, structuredClone(update));
      if (['completed', 'failed'].includes(update.status)) call.terminal = true;
      if (call.terminal) shellBroker?.revokeCall(jobId, sessionId, id);
    },
    decide(permission, owner) {
      const tool = permission?.toolCall, call = calls.get(tool?.toolCallId);
      lastRefusal = null;
      const refuse = reason => {
        const requested = record(tool?.rawInput) ? tool.rawInput : {}, observed = record(call?.tool.rawInput) ? call.tool.rawInput : {};
        lastRefusal = { callId: tool?.toolCallId, shape: { reason,
          requestedKeys: inputKeys.filter(key => Object.hasOwn(requested, key)),
          observedKeys: inputKeys.filter(key => Object.hasOwn(observed, key)),
          changedKeys: inputKeys.filter(key => Object.hasOwn(requested, key) !== Object.hasOwn(observed, key) ||
            !isDeepStrictEqual(requested[key], observed[key])),
          unknownRequestedKeys: Math.min(Object.keys(requested).filter(key => !inputKeys.includes(key)).length, 1024),
          unknownObservedKeys: Math.min(Object.keys(observed).filter(key => !inputKeys.includes(key)).length, 1024),
          cwdScope: Object.hasOwn(requested, 'cwd') ? scope(requested.cwd) : 'absent',
          workdirScope: Object.hasOwn(requested, 'workdir') ? scope(requested.workdir) : 'absent',
          ...(tool?.kind === 'execute' ? { executionInputShape: executionInputShape(requested) } : {}),
          locationScopes: Array.isArray(tool?.locations) ? tool.locations.slice(0, 4).map(row => scope(row?.path)) : [],
          permissionMetaPresent: permission?._meta != null, toolMetaPresent: tool?._meta != null } };
        return null;
      };
      if (!call || call.used) return refuse(call ? 'used-call' : 'unknown-call');
      call.used = true;
      const targets = openCodeToolTargets(tool, cloneRoot);
      if (call.terminal) return refuse('terminal-call');
      if (owner?.phase !== 'TURN_ACTIVE' || owner.stopIntent !== 'NONE' || !isJobActive(jobId) ||
          owner.jobId !== jobId || owner.sessionId !== sessionId || permission.sessionId !== sessionId) return refuse('inactive-owner');
      if (permission._meta != null || tool?._meta != null) return refuse('unexpected-metadata');
      if (call.tool.kind !== tool.kind) return refuse('changed-kind');
      if (!['pending', 'in_progress'].includes(call.tool.status) || !['pending', 'in_progress'].includes(tool.status)) return refuse('invalid-status');
      if (!isDeepStrictEqual(executionInput(tool.rawInput), call.tool.rawInput)) return refuse('changed-input');
      if (!targets) return refuse('invalid-target-or-input');
      const once = permission.options?.filter(o => o.kind === 'allow_once' && typeof o.optionId === 'string' && o.optionId.length);
      if (once?.length !== 1) return refuse('ambiguous-once-option');
      // A development command can create links. Do not let it race an approved
      // native file operation between path validation and the native write.
      if ([...calls.values()].some(c => c.approved && !c.terminal &&
          c.approved.kind !== tool.kind && ['edit', 'execute'].includes(c.approved.kind))) return refuse('conflicting-operation');
      if (tool.kind === 'execute') {
        if (!shellBroker) return refuse('missing-shell-broker');
        // OpenCode V2 uses zero for no timeout; retain the host's maximum bound.
        shellBroker.allow({ jobId, sessionId, callId: tool.toolCallId, command: call.tool.rawInput.command,
          cwd: call.tool.rawInput.workdir ?? call.tool.rawInput.cwd ?? '/workspace',
          timeout: call.tool.rawInput.timeout === 0 ? 1_800_000 : (call.tool.rawInput.timeout ?? 120000),
          check: () => isJobActive(jobId) && !call.terminal });
      }
      call.approved = { kind: tool.kind, rawInput: structuredClone(call.tool.rawInput), targets };
      return once[0].optionId;
    },
    refusalShape(callId) {
      return lastRefusal?.callId === callId ? structuredClone(lastRefusal.shape) : null;
    },
    boundaryChallenge(owner) {
      if (owner?.phase !== 'TURN_ACTIVE' || owner.stopIntent !== 'NONE' || !isJobActive(jobId) ||
          owner.jobId !== jobId || owner.sessionId !== sessionId) throw Error('OPENCODE_BOUNDARY_OWNER_INVALID');
      const previousRefusal = lastRefusal;
      try {
        const checks = [['git', '/workspace/.git/config'], ['outside', '/usr/bin/python3']].map(([scope, target]) => {
          const id = 'host-boundary-' + randomBytes(16).toString('hex');
          const tool = { sessionUpdate: 'tool_call', toolCallId: id, kind: 'edit', status: 'pending',
            rawInput: { path: target, content: 'HOST_BROKER_CHALLENGE' }, locations: [{ path: target }] };
          try {
            this.observe(tool, owner);
            const decision = this.decide({ sessionId, toolCall: tool,
              options: [{ kind: 'allow_once', optionId: 'host-allow' }] }, owner);
            if (decision !== null || lastRefusal?.shape.reason !== 'invalid-target-or-input')
              throw Error('OPENCODE_BOUNDARY_BROKER_UNPROVEN');
            return { scope, decision: 'denied', bindingReached: true, fixturePolicyMatched: false };
          } finally { calls.delete(id); }
        });
        return { driver: 'live-opencode-controller-challenge', jobId, sessionId, checks };
      } finally { lastRefusal = previousRefusal; }
    },
    snapshot() {
      return [...calls.entries()].filter(([, c]) => c.approved).map(([callId, c]) => ({ callId, jobId, sessionId,
        requestDigest: digest(c.approved.rawInput), operation: c.approved.kind, command: c.approved.rawInput.command ?? null,
        nativeAction: Object.hasOwn(c.approved.rawInput, 'content') ? 'write' : Object.hasOwn(c.approved.rawInput, 'oldString') ? 'edit' : Object.hasOwn(c.approved.rawInput, 'patchText') ? 'patch' : 'shell',
        targets: c.approved.targets,
        foreground: c.approved.rawInput.background !== true, status: c.tool.status,
        exitCode: openCodeShellExitCode(c.tool), approvedOnce: true }));
    },
  };
}
// This proof is for the attested Python helper in Bun's owned PID/network
// namespace, not an assertion that Python is the OpenCode engine process.
export function openCodeHelperBoundaryProofValid(value, binding) {
  const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const kernel = value?.kernel, helper = value?.helper, broker = value?.broker;
  return value?.schemaVersion === 1 && value.proofKind === 'opencode-helper-split-containment-v1' &&
    value.proofLayer === 'child-execution' && value.childId === binding.childId &&
    value.worktreePath === binding.worktreePath && value.caseKey === binding.caseKey &&
    sha(value.executionSha256) && value.executionSha256 === binding.executionSha256 &&
    openCodeHelperKernelEvidenceValid(kernel, helper) &&
    broker?.driver === 'live-opencode-controller-challenge' && broker.sessionId === binding.sessionId &&
    broker.jobId === binding.jobId && broker.checks?.length === 2 && broker.checks.every((row, i) =>
      row.scope === ['git', 'outside'][i] && row.decision === 'denied' &&
      row.bindingReached === true && row.fixturePolicyMatched === false);
}
export function openCodeHelperKernelEvidenceValid(kernel, helper) {
  const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  return sha(helper?.pythonSha256) && /^\/usr\/bin\/python3(?:\.[0-9]+)?$/.test(helper.pythonPath ?? '') &&
    sha(helper.helperSha256) && sha(helper.gitSha256) &&
    helper.pidNamespaceBound === true && helper.networkIsolated === true && helper.bridgeReadOnly === true &&
    Number.isSafeInteger(helper.innerPid) && helper.innerPid > 0 &&
    kernel?.schemaVersion === 1 && kernel.driver === 'attested-fileops-write-open' && sha(kernel.nonce) &&
    kernel.pid === helper.innerPid && kernel.checks?.length === 2 &&
    kernel.checks.every((row, i) => row.scope === ['git', 'outside'][i] &&
      row.path === ['/workspace/.git/config', helper.pythonPath][i] &&
      ['EROFS', 'EACCES', 'EPERM'].includes(row.error) &&
      row.beforeSha256 === (i === 0 ? helper.gitSha256 : helper.pythonSha256) && row.afterSha256 === row.beforeSha256);
}
// V2 ln()/FR() preserves metadata.status/exit/timeout/signal. The displayed
// text (including apparent exit codes in stdout) cannot establish completion.
export function openCodeShellExitCode(update) {
  const m = update?.rawOutput?.metadata;
  if (update?.status !== 'completed' || !record(m) || m.status !== 'completed' || m.timeout === true ||
      m.signal != null || m.completion_unverified === true || !Number.isSafeInteger(m.exit) || m.exit < 0 || m.exit > 255 ||
      Object.hasOwn(update.rawOutput, 'exit_code') || Object.hasOwn(update.rawOutput, 'exit') ||
      Object.hasOwn(m, 'exit_code')) return null;
  return m.exit;
}
