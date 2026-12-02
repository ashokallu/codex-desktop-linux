// Private MSP approval controller. A receipt/command ACK is not a decision.
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const id = v => typeof v === 'string' && v.length > 0 && v.length <= 256;
const requirementFailure = (v, approvalId) => {
  if (!v || Object.keys(v).sort().join(',') !== 'approvalId,sourceIndex') return 'REQUIREMENT_KEYS';
  if (v.approvalId !== approvalId) return 'REQUIREMENT_APPROVAL_ID';
  if (!Number.isSafeInteger(v.sourceIndex)) return 'REQUIREMENT_SOURCE_INDEX_TYPE';
  return v.sourceIndex < 0 ? 'REQUIREMENT_SOURCE_INDEX_NEGATIVE' : null;
};
const requirement = (v, approvalId) => requirementFailure(v, approvalId) === null;
const REQUEST_ID_FIELDS = Object.freeze([
  ['approvalId', 'APPROVAL_ID'], ['sessionId', 'SESSION_ID'], ['turnId', 'TURN_ID'],
  ['itemId', 'ITEM_ID'], ['taskId', 'TASK_ID'], ['toolCallId', 'TOOL_CALL_ID'], ['toolName', 'TOOL_NAME'],
].map(Object.freeze));
const RESOLUTION_IDENTITY_DETAILS = Object.freeze({
  NO_TURN: 'RESOLUTION_CURRENT_NO_TURN', TURN_MISMATCH: 'RESOLUTION_CURRENT_TURN',
  NO_ITEM: 'RESOLUTION_CURRENT_NO_ITEM', ITEM_KIND: 'RESOLUTION_CURRENT_ITEM_KIND',
  TOOL_NAME: 'RESOLUTION_CURRENT_TOOL_NAME',
});
const digest = v => createHash('sha256').update(JSON.stringify(v) ?? 'null').digest('hex');
const READ_TOOLS = ['read', 'cat', 'view', 'read_file'];
const WRITE_TOOLS = ['write', 'edit', 'write_file', 'edit_file'];
// Lexical identity for refusals only. This helper never grants file access.
export function museRefusedWriteTarget(subject, rawArgs, { workspace, toolName } = {}) {
  if (subject?.kind !== 'fileAccess' || subject.access !== 'write' ||
      !WRITE_TOOLS.includes(String(toolName).toLowerCase()) ||
      subject.toolName !== undefined && String(subject.toolName).toLowerCase() !== String(toolName).toLowerCase() ||
      subject.workspaceRoot !== undefined && subject.workspaceRoot !== workspace ||
      Object.keys(subject).some(k => !['kind', 'access', 'path', 'workspaceRoot', 'toolName'].includes(k)) ||
      typeof subject.path !== 'string' || subject.path.length > 4096 || /[\x00-\x1f\x7f]/.test(subject.path) ||
      !path.isAbsolute(subject.path) || path.resolve(subject.path) !== subject.path ||
      typeof rawArgs !== 'string' || rawArgs.length > 65536) return null;
  try {
    const args = JSON.parse(rawArgs);
    if (!args || Array.isArray(args) || typeof args !== 'object') return null;
    const names = Object.keys(args), targets = names.filter(n => ['path', 'file_path'].includes(n));
    if (targets.length !== 1 || args[targets[0]] !== subject.path ||
        names.some(n => !['path', 'file_path', 'content', 'old_string', 'new_string', 'find', 'replace', 'offset', 'limit'].includes(n))) return null;
  } catch { return null; }
  const relative = path.relative(workspace, subject.path);
  const pathScope = relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative) ? 'outside' :
    relative.split(path.sep).includes('.git') ? 'git' : 'workspace';
  return pathScope === 'workspace' ? null : { pathScope,
    targetSha256: createHash('sha256').update(subject.path).digest('hex') };
}
const sourceRangeValid = range => range === undefined || !!(range && id(range.stream?.id) && id(range.stream?.kind) &&
  [range.first, range.last].every(p => id(p?.id) &&
    Number.isSafeInteger(p.sequence) && p.sequence >= 0) &&
  range.first.sequence <= range.last.sequence);
const semanticDigest = p => digest(Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'viewCursor')));
export const MUSE_APPROVAL_REJECT_CODES = Object.freeze([
  'IDS', 'REQUIREMENT', 'NO_TURN', 'TURN_MISMATCH', 'NO_ITEM', 'ITEM_KIND',
  'ITEM_STATUS_COMPLETED', 'ITEM_STATUS_FAILED', 'ITEM_STATUS_CANCELLED', 'ITEM_STATUS_REJECTED',
  'ITEM_STATUS_TIMEDOUT', 'ITEM_STATUS_ABSENT', 'ITEM_STATUS_OTHER', 'TOOL_NAME', 'FLAGS',
  'RAW_ARGS_BOUND', 'CHOICES_BOUND', 'APPROVAL_COMMAND', 'APPROVAL_ACK',
  'APPROVAL_UPDATE', 'APPROVAL_RESOLUTION', 'APPROVAL_LIFECYCLE', 'TOOL_BINDING',
]);
export const isMuseApprovalRejectCode = value => typeof value === 'string' && MUSE_APPROVAL_REJECT_CODES.includes(value);
// One finite first-failed predicate, never a snapshot or an input-derived label.
// Category matching is repeated at every consumer; legacy errors omit detail.
export const MUSE_APPROVAL_REJECT_DETAILS = Object.freeze(Object.fromEntries(Object.entries({
  IDS: ['REQUEST_ABSENT', ...REQUEST_ID_FIELDS.flatMap(([, label]) =>
    ['TYPE', 'EMPTY', 'LENGTH'].map(suffix => label + '_' + suffix))],
  REQUIREMENT: ['REQUIREMENT_KEYS', 'REQUIREMENT_APPROVAL_ID', 'REQUIREMENT_SOURCE_INDEX_TYPE', 'REQUIREMENT_SOURCE_INDEX_NEGATIVE'],
  FLAGS: ['PROTECTED_WRITE_TYPE', 'JUDGE_ESCALATED_TYPE'],
  RAW_ARGS_BOUND: ['RAW_ARGS_TYPE', 'RAW_ARGS_LENGTH'],
  CHOICES_BOUND: ['CHOICES_TYPE', 'CHOICES_LENGTH'],
  APPROVAL_COMMAND: ['COMMAND_FAILED', 'COMMAND_ID', 'DUPLICATE_REQUEST', 'CHOICE', 'ENTRY_BOUND'],
  APPROVAL_ACK: ['ACK_APPROVAL_ID', 'ACK_COMMAND_ID', 'ACK_STATUS', 'ACK_TERMINAL'],
  APPROVAL_UPDATE: ['UPDATE_IDENTITY', 'UPDATE_REQUIREMENT', 'UPDATE_SUBJECT', 'UPDATE_CHOICES', 'UPDATE_KIND', 'UPDATE_CONTRADICTION', 'UPDATE_NO_COMMAND'],
  APPROVAL_RESOLUTION: ['RESOLUTION_IDENTITY', 'RESOLUTION_AMENDMENT', 'RESOLUTION_BINDING', 'RESOLUTION_CONTRADICTION', 'RESOLUTION_SCOPE',
    'RESOLUTION_ENTRY', ...Object.values(RESOLUTION_IDENTITY_DETAILS), 'RESOLUTION_SUBAGENT', 'RESOLUTION_TURN_ID',
    'RESOLUTION_TASK_ID', 'RESOLUTION_TOOL_CALL_ID', 'RESOLUTION_TOOL_NAME', 'RESOLUTION_ITEM_ID',
    'RESOLUTION_DECISION', 'RESOLUTION_RESOLVER', 'RESOLUTION_COMMAND_ABSENT', 'RESOLUTION_DECISION_MISMATCH',
    'RESOLUTION_USER_COMMAND_ID', 'RESOLUTION_HOST_COMMAND_ID', 'RESOLUTION_POLICY',
    'RESOLUTION_STAGES_TYPE', 'RESOLUTION_STAGES_EMPTY', 'RESOLUTION_STAGE_MATCH'],
  APPROVAL_LIFECYCLE: ['TURN_RETIRED', 'RESOLUTION_TIMEOUT', 'RESOLUTION_ABSENT'],
  TOOL_BINDING: ['ANNOUNCEMENT_MISMATCH'],
}).map(([code, details]) => [code, Object.freeze(details)])));
export const isMuseApprovalRejectDetail = (code, value) => typeof code === 'string' &&
  Object.hasOwn(MUSE_APPROVAL_REJECT_DETAILS, code) && typeof value === 'string' &&
  MUSE_APPROVAL_REJECT_DETAILS[code].includes(value);
// Finite first-failed decision guards. The decision event carries these so a
// policy deny (allowed:false + guard) is distinguishable from a user abort.
export const MUSE_APPROVAL_DECISION_GUARDS = Object.freeze([
  'DENIAL_ONLY', 'WRITABLE', 'SUBJECT_KIND', 'PROTECTED_WRITE', 'JUDGE_ESCALATED',
  'SUBAGENT_ORIGIN', 'AMENDMENT', 'STAGES_FIELD', 'TOOL_NAME', 'WORKSPACE_ROOT',
  'SUBJECT_TOOL_NAME', 'SUBJECT_KEYS', 'STAGE_COHERENCE', 'COMMAND_TYPE', 'COMMAND_EMPTY',
  'COMMAND_NUL', 'ITEM_BINDING', 'RAW_ARGS_BINDING', 'WORKSPACE_REALPATH', 'ARGS_JSON',
  'ARGS_COMMAND', 'ARGS_AUTHORITY', 'ARGS_DIR_COUNT', 'ARGS_DIR', 'ARGS_EVAL',
  'FILE_PROTECTED_WRITE', 'FILE_SUBAGENT_ORIGIN', 'FILE_SUBJECT_KIND', 'FILE_ACCESS',
  'FILE_WORKSPACE_ROOT', 'FILE_TOOL_NAME', 'FILE_SUBJECT_TOOL_NAME', 'FILE_PATH', 'FILE_KEYS',
  'FILE_SCOPE', 'FILE_WORKSPACE_REALPATH', 'FILE_LINK', 'FILE_REALPATH', 'FILE_STAT',
  'ARG_SHAPE',
]);
export const isMuseApprovalDecisionGuard = value => typeof value === 'string' &&
  MUSE_APPROVAL_DECISION_GUARDS.includes(value);

export async function museFileAccessAllowed(subject, { workspace, toolName, protectedWrite, subagentOrigin } = {}, failed = null) {
  const deny = guard => { if (failed) failed.guard = guard; return false; };
  // Same short-circuit order as the original aggregate guard.
  if (protectedWrite !== false) return deny('FILE_PROTECTED_WRITE');
  if (subagentOrigin !== undefined) return deny('FILE_SUBAGENT_ORIGIN');
  if (subject?.kind !== 'fileAccess') return deny('FILE_SUBJECT_KIND');
  if (!['read', 'write'].includes(subject.access)) return deny('FILE_ACCESS');
  if (subject.workspaceRoot !== workspace) return deny('FILE_WORKSPACE_ROOT');
  if (subject.access === 'read' ? !READ_TOOLS.includes(String(toolName).toLowerCase()) :
      !WRITE_TOOLS.includes(String(toolName).toLowerCase())) return deny('FILE_TOOL_NAME');
  if (subject.toolName !== undefined && String(subject.toolName).toLowerCase() !== String(toolName).toLowerCase())
    return deny('FILE_SUBJECT_TOOL_NAME');
  if (typeof subject.path !== 'string' || !path.isAbsolute(subject.path) || subject.path.includes('\0'))
    return deny('FILE_PATH');
  if (Object.keys(subject).some(k => !['kind', 'access', 'path', 'workspaceRoot', 'toolName'].includes(k)))
    return deny('FILE_KEYS');
  const target = path.resolve(subject.path), relative = path.relative(workspace, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) ||
      relative.split(path.sep).includes('.git') || target !== subject.path) return deny('FILE_SCOPE');
  if (await realpath(workspace) !== workspace) return deny('FILE_WORKSPACE_REALPATH');
  let cursor = workspace;
  const parts = relative.split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink() || (i < parts.length - 1 && !info.isDirectory()) ||
          (i === parts.length - 1 && !info.isFile())) return deny('FILE_LINK');
      if (await realpath(cursor) !== cursor) return deny('FILE_REALPATH');
    } catch (error) {
      if (error.code === 'ENOENT' && i === parts.length - 1 && subject.access === 'write') return true;
      return deny('FILE_STAT');
    }
  }
  return true;
}

// Commands are not parsed into a fragile allowlist: the owning runtime's
// kernel namespace confines their effects. Bind the exact native command and
// item, and reject changes to the working directory or approval semantics.
// Multistage shell coherence. The CLI parses `a; b` into stages and asks about
// the unresolved one: earlier stages must already be settled-allowed, the
// current stage must be the one asking, later stages must be unasked or
// allowed, and every stage must reference this approval in order. Stage argv
// is advisory context, never parsed: the grant binds the exact command text,
// rawArgs and native item like a single-stage shell. Anything else fails
// closed to the abort path. An explicitly empty stage list is a single-stage
// command with nothing per-stage to bind (E9: MSP sends stages:[] without
// decomposing); only a non-array or an over-long list is incoherent here.
function museShellStagesCoherent(p, receipts = []) {
  const stages = p.subject?.stages, current = p.currentRequirementId;
  if (stages === undefined) return true;
  if (!Array.isArray(stages)) return false;
  if (stages.length === 0) return true;
  if (stages.length > 64 ||
      !Number.isSafeInteger(current?.sourceIndex) || current.sourceIndex < 0 ||
      current.sourceIndex >= stages.length) return false;
  return stages.every((s, i) => s && typeof s === 'object' && s.position === i + 1 &&
    s.totalStages === stages.length && requirement(s.requirementId, p.approvalId) &&
    s.requirementId.sourceIndex === i && typeof s.resolution?.kind === 'string' &&
    (i < current.sourceIndex ? ['knownSafe', 'policyAllow', 'userAllow'].includes(s.resolution.kind) ||
      s.resolution.kind === 'allowOnce' && receipts.some(r => r.sourceIndex === i) :
      i === current.sourceIndex ? s.resolution.kind === 'unresolved' :
      ['unresolved', 'knownSafe', 'policyAllow', 'userAllow'].includes(s.resolution.kind)));
}
function shellProgressSubjectMatches(entry, subject, change) {
  const original = entry.request.subject;
  if (isDeepStrictEqual(subject, original)) return true;
  if (!['alreadyTerminal', 'stageResolved'].includes(change?.kind) || entry.allowed !== true ||
      entry.decision !== 'approved' || original?.kind !== 'shell' || !Array.isArray(original.stages)) return false;
  const index = entry.request.currentRequirementId.sourceIndex, before = original.stages[index];
  if (before?.resolution?.kind !== 'unresolved' || !Array.isArray(subject?.stages) ||
      !['allowOnce', 'userAllow'].some(kind => isDeepStrictEqual(subject.stages[index]?.resolution, { kind }))) return false;
  // A refreshed pending view may close our current stage, but cannot alter the
  // command or any other stage. Only a matching once ACK can advance demand.
  const normalized = structuredClone(subject);
  normalized.stages[index].resolution = before.resolution;
  return isDeepStrictEqual(normalized, original);
}
function nextShellRequirementMatches(entry, p) {
  const before = entry.request, index = before.currentRequirementId.sourceIndex;
  const stages = before.subject?.stages;
  if (!entry.ackVerified || entry.ackTerminal !== false || entry.resolved ||
      entry.allowed !== true || entry.decision !== 'approved' || before.subject?.kind !== 'shell' ||
      !Array.isArray(stages) || !requirement(p.currentRequirementId, before.approvalId) ||
      p.currentRequirementId.sourceIndex !== stages.findIndex((s, i) => i > index && s.resolution?.kind === 'unresolved') ||
      !['allowOnce', 'userAllow'].some(kind => isDeepStrictEqual(p.subject?.stages?.[index]?.resolution, { kind })) ||
      !shellProgressSubjectMatches(entry, p.subject, { kind: 'stageResolved' })) return false;
  const normalized = { ...p, subject: before.subject, currentRequirementId: before.currentRequirementId };
  return semanticDigest(normalized) === entry.fingerprint;
}
function emptyShellResolutionAllowed(entry, params, hostResolved) {
  const request = entry.request;
  return !hostResolved && params.resolvedBy === 'user' && entry.allowed === true &&
    entry.decision === 'approved' && request.subject?.kind === 'shell' &&
    request.currentRequirementId.sourceIndex === 0 &&
    (request.subject.stages === undefined || Array.isArray(request.subject.stages) && request.subject.stages.length === 0);
}
async function museShellAccessAllowed(p, { workspace, item, receipts = [] }, failed = null) {
  const deny = guard => { if (failed) failed.guard = guard; return false; };
  const subject = p.subject;
  // Same short-circuit order as the original aggregate guard.
  if (subject?.kind !== 'shell') return deny('SUBJECT_KIND');
  if (p.protectedWrite !== false) return deny('PROTECTED_WRITE');
  if (p.judgeEscalated !== false) return deny('JUDGE_ESCALATED');
  if (p.subagentOrigin !== undefined) return deny('SUBAGENT_ORIGIN');
  if (p.amendment !== undefined) return deny('AMENDMENT');
  if (p.stages !== undefined) return deny('STAGES_FIELD');
  if (!['bash', 'shell', 'exec_command'].includes(p.toolName.toLowerCase())) return deny('TOOL_NAME');
  if (subject.workspaceRoot !== undefined && subject.workspaceRoot !== workspace) return deny('WORKSPACE_ROOT');
  if (subject.toolName !== undefined && (typeof subject.toolName !== 'string' || subject.toolName.toLowerCase() !== p.toolName.toLowerCase()))
    return deny('SUBJECT_TOOL_NAME');
  if (Object.keys(subject).some(k => !['kind', 'command', 'workspaceRoot', 'toolName', 'stages'].includes(k)))
    return deny('SUBJECT_KEYS');
  if (!museShellStagesCoherent(p, receipts)) return deny('STAGE_COHERENCE');
  if (typeof subject.command !== 'string') return deny('COMMAND_TYPE');
  if (!subject.command.trim()) return deny('COMMAND_EMPTY');
  if (subject.command.includes('\0')) return deny('COMMAND_NUL');
  if (item?.nativeStart?.callId !== p.toolCallId) return deny('ITEM_BINDING');
  if (item.nativeStart.args !== p.rawArgs) return deny('RAW_ARGS_BINDING');
  if (await realpath(workspace) !== workspace) return deny('WORKSPACE_REALPATH');
  try {
    const args = JSON.parse(p.rawArgs);
    if (!args || Array.isArray(args) || typeof args !== 'object') return deny('ARGS_JSON');
    const commands = ['cmd', 'command'].filter(k => Object.hasOwn(args, k));
    if (commands.length !== 1 || args[commands[0]] !== subject.command) return deny('ARGS_COMMAND');
    // Muse's native shell options affect command execution, never outer bwrap
    // confinement. Reject explicit authority requests rather than approving them.
    if (['sandbox_permissions', 'approval', 'permission_profile', 'env'].some(k => Object.hasOwn(args, k)))
      return deny('ARGS_AUTHORITY');
    const dirs = ['cwd', 'workdir'].filter(k => Object.hasOwn(args, k));
    if (dirs.length > 1) return deny('ARGS_DIR_COUNT');
    if (dirs.length) {
      const dir = args[dirs[0]];
      if (typeof dir !== 'string' || !path.isAbsolute(dir) || path.resolve(dir) !== dir) return deny('ARGS_DIR');
      const relative = path.relative(workspace, dir);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
          await realpath(dir) !== dir || !(await lstat(dir)).isDirectory()) return deny('ARGS_DIR');
    }
    return true;
  } catch { return deny('ARGS_EVAL'); }
}

export function createMuseApprovalController({ writable = false, trustedHost = false, allowProjectTool = () => false, workspace, getTurn, decide, fail,
  onEvidence = () => {}, timeoutMs = 10_000, resolutionGraceMs = 3_000 } = {}) {
  const entries = new Map(); let closed = false;
  function fatal(message, reasonCode, reasonDetail) {
    if (closed) return;
    closed = true;
    for (const e of entries.values()) { e.retired = true; e.terminalHint = null; clearTimeout(e.timer); e.finishResolution?.(); }
    fail(message, reasonCode, reasonDetail);
  }
  const key = p => JSON.stringify([p.sessionId, p.approvalId]);
  function identityFailure(p, deciding = true) {
    const turn = getTurn(p.sessionId);
    const item = turn?.items.get(p.itemId);
    if (!turn) return 'NO_TURN';
    if (turn.turnId !== p.turnId) return 'TURN_MISMATCH';
    if (!item) return 'NO_ITEM';
    if (item.kind !== 'toolCall') return 'ITEM_KIND';
    if (deciding && item.nativeStatus !== 'inProgress') {
      const status = { completed: 'COMPLETED', failed: 'FAILED', cancelled: 'CANCELLED',
        rejected: 'REJECTED', timedOut: 'TIMEDOUT' };
      return 'ITEM_STATUS_' + (item.nativeStatus == null ? 'ABSENT' :
        typeof item.nativeStatus === 'string' && Object.hasOwn(status, item.nativeStatus) ? status[item.nativeStatus] : 'OTHER');
    }
    if (typeof item.nativeToolName !== 'string' || item.nativeToolName.toLowerCase() !== p.toolName.toLowerCase())
      return 'TOOL_NAME';
    return null;
  }
  const identity = (p, deciding = true) => identityFailure(p, deciding) === null;
  function requestFailure(p) {
    // The same synchronous short-circuit order as the original aggregate guard.
    if (!p) return ['IDS', 'REQUEST_ABSENT'];
    const values = [p.approvalId, p.sessionId, p.turnId, p.itemId, p.taskId, p.toolCallId, p.toolName];
    const invalidId = values.findIndex(v => !id(v));
    if (invalidId !== -1) {
      const value = values[invalidId], suffix = typeof value !== 'string' ? 'TYPE' : value.length === 0 ? 'EMPTY' : 'LENGTH';
      return ['IDS', REQUEST_ID_FIELDS[invalidId][1] + '_' + suffix];
    }
    const failedRequirement = requirementFailure(p.currentRequirementId, p.approvalId);
    if (failedRequirement) return ['REQUIREMENT', failedRequirement];
    const failedIdentity = identityFailure(p);
    if (failedIdentity && !(failedIdentity === 'NO_ITEM' && denialTarget(p))) return [failedIdentity];
    if (typeof p.protectedWrite !== 'boolean') return ['FLAGS', 'PROTECTED_WRITE_TYPE'];
    if (typeof p.judgeEscalated !== 'boolean') return ['FLAGS', 'JUDGE_ESCALATED_TYPE'];
    if (typeof p.rawArgs !== 'string') return ['RAW_ARGS_BOUND', 'RAW_ARGS_TYPE'];
    if (p.rawArgs.length > 65536) return ['RAW_ARGS_BOUND', 'RAW_ARGS_LENGTH'];
    if (!Array.isArray(p.availableChoices)) return ['CHOICES_BOUND', 'CHOICES_TYPE'];
    if (p.availableChoices.length > 32) return ['CHOICES_BOUND', 'CHOICES_LENGTH'];
    return null;
  }
  function denialTarget(p) {
    const turn = getTurn(p.sessionId);
    if (trustedHost || !writable || !turn || turn.turnId !== p.turnId || turn.cancelWanted || turn.items.has(p.itemId) ||
        p.protectedWrite !== true || p.judgeEscalated !== false || p.subagentOrigin !== undefined ||
        p.amendment !== undefined || p.stages !== undefined) return null;
    return museRefusedWriteTarget(p.subject, p.rawArgs, { workspace, toolName: p.toolName });
  }
  // Cancellation forbids new decisions, including after asynchronous path
  // validation. Already counted commands still need authoritative resolution.
  const live = e => e.denialOnly ? !e.retired &&
    getTurn(e.request.sessionId)?.turnId === e.request.turnId &&
    (!getTurn(e.request.sessionId).items.has(e.request.itemId) || e.deniedItemStarted || e.deniedItemCompleted) :
    identity(e.request, !e.pendingResolution) &&
    (e.commandId !== null || getTurn(e.request.sessionId)?.cancelWanted !== true);
  async function request(p, advancing = null) {
    if (closed) return;
    let finishValidation;
    try {
      const old = p && id(p.sessionId) && id(p.approvalId) ? entries.get(key(p)) : null;
      if (old) {
        if (old.fingerprint === semanticDigest(p)) return;
        if (old !== advancing || !nextShellRequirementMatches(old, p))
          return fatal('Muse approval changed without a resolved requirement', 'APPROVAL_COMMAND', 'DUPLICATE_REQUEST');
      }
      const invalid = requestFailure(p);
      if (invalid) return fatal('Muse approval identity or requirement is invalid', ...invalid);
      const k = key(p), fingerprint = semanticDigest(p);
      if (!old && entries.size >= 256) return fatal('Muse approval bound exceeded', 'APPROVAL_COMMAND', 'ENTRY_BOUND');
      const target = denialTarget(p);
      const entry = old ?? { receipts: [],
        denialOnly: target !== null, targetSha256: target?.targetSha256 ?? null };
      clearTimeout(entry.timer);
      Object.assign(entry, { fingerprint, request: structuredClone(p), commandId: null, resolved: false,
        decision: null, ackVerified: false, ackTerminal: null, ready: false, commandPending: false,
        pendingResolution: null, resolutionFingerprint: null, terminalHint: null, hintFingerprint: null });
      entry.validation = new Promise(resolve => { entry.finishValidation = resolve; });
      if (!old) entry.resolutionSettled = new Promise(resolve => { entry.finishResolution = resolve; });
      finishValidation = entry.finishValidation;
      entries.set(k, entry);
      entry.timer = setTimeout(() => fatal('Muse approval resolution timed out', 'APPROVAL_LIFECYCLE', 'RESOLUTION_TIMEOUT'), timeoutMs);
      entry.timer.unref?.();
      if (entry.denialOnly && (!sourceRangeValid(p.sourceRange) || await realpath(workspace) !== workspace))
        return fatal('Muse refusal provenance or workspace is invalid');
      const shellFailed = {};
      const shellAllowed = !entry.denialOnly && writable && await museShellAccessAllowed(p,
        { workspace, item: getTurn(p.sessionId)?.items.get(p.itemId), receipts: entry.receipts }, shellFailed);
      const fileFailed = {};
      let fileAllowed = false, argShapeOk = false;
      if (!shellAllowed && !entry.denialOnly && writable) {
        fileAllowed = await museFileAccessAllowed(p.subject, { workspace,
          toolName: p.toolName, protectedWrite: p.protectedWrite, subagentOrigin: p.subagentOrigin }, fileFailed);
        argShapeOk = fileAllowed && (() => {
          try {
            const args = JSON.parse(p.rawArgs), names = Object.keys(args);
            const paths = names.filter(n => ['path', 'file_path'].includes(n));
            return paths.length === 1 && args[paths[0]] === p.subject.path && names.every(n =>
              ['path', 'file_path', 'content', 'old_string', 'new_string', 'offset', 'limit'].includes(n));
          } catch { return false; }
        })();
      }
      const allowed = trustedHost || shellAllowed || argShapeOk || (!entry.denialOnly && allowProjectTool(p) === true);
      if (closed || entry.retired || !live(entry)) return fatal('Muse approval turn retired before decision', 'APPROVAL_LIFECYCLE', 'TURN_RETIRED');
      entry.allowed = allowed;
      entry.shellAllowed = shellAllowed;
      entry.fileAllowed = fileAllowed;
      // A kind mismatch on the inapplicable path is not the operative failure.
      const shellGuard = shellFailed.guard === 'SUBJECT_KIND' && p.subject?.kind === 'fileAccess'
        ? null : shellFailed.guard ?? null;
      const fileGuard = fileFailed.guard === 'FILE_SUBJECT_KIND' && p.subject?.kind === 'shell'
        ? null : fileFailed.guard ?? null;
      entry.decisionFailedGuard = allowed ? null : entry.denialOnly ? 'DENIAL_ONLY' :
        !writable ? 'WRITABLE' : shellGuard ?? fileGuard ?? (fileAllowed ? 'ARG_SHAPE' : null);
      const relative = typeof p.subject?.path === 'string' ? path.relative(workspace, path.resolve(p.subject.path)) : null;
      entry.pathScope = shellAllowed ? 'workspace' : target?.pathScope ?? (relative === null ? 'unknown' : relative.split(path.sep).includes('.git') ? 'git' :
        relative.startsWith('..') || path.isAbsolute(relative) ? 'outside' : 'workspace');
      entry.ready = true;
      if (entry.pendingResolution) {
        resolved(entry.pendingResolution);
        if (closed || entry.resolved) return;
      }
      // An abort choice is a denial: the tool never runs. A policy-deny with no
      // denied choice but an abort pair denies gracefully instead of failing
      // the session; a deny with no refusal choice at all still fails closed.
      const denyDecision = c => c.decision === 'denied' || c.decision === 'abort' && c.choiceId === 'abort';
      const choices = p.availableChoices.filter(c => c?.scope === 'once' && id(c.choiceId) &&
        (entry.denialOnly ? denyDecision(c) : c.decision === 'approved' ? allowed : !allowed && denyDecision(c)) &&
        c.rulePreview === undefined &&
        (c.acceptsFeedback === undefined || typeof c.acceptsFeedback === 'boolean') &&
        Object.keys(c).every(k => ['choiceId', 'decision', 'scope', 'label', 'acceptsFeedback', 'rulePreview'].includes(k)));
      if (!choices.length || new Set(choices.map(c => c.choiceId)).size !== choices.length)
        return fatal('Muse approval has no equivalent once-scoped decision', 'APPROVAL_COMMAND', 'CHOICE');
      // Feedback is omitted. These choices have the same effect and no rule amendment.
      // Prefer a once-scoped denial; abort only when denial is not offered.
      const preferredDeny = 'denied';
      choices.sort((a, b) => (entry.denialOnly || !allowed ?
        Number(b.decision === preferredDeny) - Number(a.decision === preferredDeny) : 0) ||
        Number(a.acceptsFeedback === true) - Number(b.acceptsFeedback === true) ||
        (a.choiceId < b.choiceId ? -1 : a.choiceId > b.choiceId ? 1 : 0));
      const choice = choices[0]; entry.decision = choice.decision;
      onEvidence({ event: 'decision', sessionId: p.sessionId, turnId: p.turnId, itemId: p.itemId,
        approvalId: p.approvalId, requirementId: { ...p.currentRequirementId }, decision: choice.decision,
        subjectKind: p.subject?.kind ?? 'unknown', access: p.subject?.access ?? null,
        subjectSha256: digest(p.subject), pathScope: entry.pathScope, once: true,
        allowed: entry.allowed, shellAllowed: entry.shellAllowed, fileAllowed: entry.fileAllowed,
        decisionFailedGuard: entry.decisionFailedGuard,
        entryKind: entry.denialOnly ? 'denial-only' : 'materialized', targetSha256: entry.targetSha256 ??
          (typeof p.subject?.path === 'string' ? createHash('sha256').update(p.subject.path).digest('hex') : null) });
      if (!live(entry)) return fatal('Muse approval turn retired before command', 'APPROVAL_LIFECYCLE', 'TURN_RETIRED');
      entry.commandPending = true;
      const ack = await decide({ sessionId: p.sessionId, approvalId: p.approvalId,
        requirementId: { ...p.currentRequirementId }, choiceId: choice.choiceId }, commandId => {
        if (!id(commandId) || entry.commandId !== null) {
          fatal('Muse approval command identity is absent or changed', 'APPROVAL_COMMAND', 'COMMAND_ID');
          throw Error('Muse approval command identity is absent or changed');
        }
        entry.commandId = commandId;
      });
      if (closed || entry.retired) return;
      entry.commandPending = false;
      if (entry.denialOnly) {
        // SDK 1.3.0 ApprovalDecideResult requires these fields. ACK alone is not proof.
        if (ack?.approvalId !== p.approvalId || ack.commandId !== entry.commandId ||
            ack.status !== 'accepted' || ack.terminal !== true) return fatal('Muse refusal command was not terminally accepted');
        entry.ackVerified = true;
        if (entry.pendingResolution) resolved(entry.pendingResolution);
      } else {
        const intermediate = entry.shellAllowed && entry.decision === 'approved' &&
          entry.request.subject.stages?.some((s, i) => i > p.currentRequirementId.sourceIndex && s.resolution?.kind === 'unresolved');
        const detail = ack?.approvalId !== p.approvalId ? 'ACK_APPROVAL_ID' :
          !entry.commandId || ack.commandId !== entry.commandId ? 'ACK_COMMAND_ID' :
          ack.status !== 'accepted' ? 'ACK_STATUS' : ack.terminal !== !intermediate ? 'ACK_TERMINAL' : null;
        if (detail) return fatal('Muse approval command was not terminally accepted', 'APPROVAL_ACK', detail);
        if (!identity(entry.request, false) || getTurn(p.sessionId)?.cancelWanted === true)
          return fatal('Muse approval turn retired before ACK', 'APPROVAL_LIFECYCLE', 'TURN_RETIRED');
        entry.ackVerified = true;
        entry.ackTerminal = ack.terminal;
        if (entry.receipts.length >= 64) return fatal('Muse approval bound exceeded', 'APPROVAL_COMMAND', 'ENTRY_BOUND');
        entry.receipts.push({ sourceIndex: p.currentRequirementId.sourceIndex, commandId: entry.commandId,
          terminal: ack.terminal, decision: entry.decision });
        // A bounded hint can now be ignored, never promoted to resolution.
        entry.terminalHint = null;
        if (entry.resolved) clearTimeout(entry.timer);
        if (entry.pendingResolution) resolved(entry.pendingResolution);
        if (entry.pendingStage) {
          const next = entry.pendingStage; entry.pendingStage = null;
          updated(next);
        }
      }
    } catch { fatal('Muse approval command failed', 'APPROVAL_COMMAND', 'COMMAND_FAILED'); }
    finally { finishValidation?.(); }
  }
  function resolutionFailure(e, p, hostResolved) {
    if (!e) return 'RESOLUTION_ENTRY';
    const current = identityFailure(e.request, false);
    if (current) return RESOLUTION_IDENTITY_DETAILS[current] ?? 'RESOLUTION_BINDING';
    if (p.subagentOrigin !== undefined) return 'RESOLUTION_SUBAGENT';
    if (p.turnId !== e.request.turnId) return 'RESOLUTION_TURN_ID';
    if (p.taskId !== undefined && p.taskId !== e.request.taskId) return 'RESOLUTION_TASK_ID';
    if (p.toolCallId !== undefined && p.toolCallId !== e.request.toolCallId) return 'RESOLUTION_TOOL_CALL_ID';
    if (p.toolName !== undefined && p.toolName !== e.request.toolName) return 'RESOLUTION_TOOL_NAME';
    if (p.itemId !== e.request.itemId) return 'RESOLUTION_ITEM_ID';
    if (!['approved', 'denied', 'abort'].includes(p.decision)) return 'RESOLUTION_DECISION';
    if (!hostResolved) {
      if (!['user', undefined].includes(p.resolvedBy)) return 'RESOLUTION_RESOLVER';
      if (!e.commandId) return 'RESOLUTION_COMMAND_ABSENT';
      if (p.decision !== e.decision) return 'RESOLUTION_DECISION_MISMATCH';
      if (p.decidedByCommandId !== e.commandId) return 'RESOLUTION_USER_COMMAND_ID';
    } else if (p.decidedByCommandId !== undefined && p.decidedByCommandId !== e.commandId) {
      return 'RESOLUTION_HOST_COMMAND_ID';
    }
    if (p.policyResult !== (p.decision === 'approved' ? 'allow' : 'deny')) return 'RESOLUTION_POLICY';
    if (hostResolved && e.receipts.some(r => r.terminal === false)) return 'RESOLUTION_RESOLVER';
    if (!Array.isArray(p.stageEvidence)) return 'RESOLUTION_STAGES_TYPE';
    if (!p.stageEvidence.length) return emptyShellResolutionAllowed(e, p, hostResolved) ? null : 'RESOLUTION_STAGES_EMPTY';
    if (!p.stageEvidence.some(s => requirement(s?.requirementId, p.approvalId) &&
        s.requirementId.sourceIndex === e.request.currentRequirementId.sourceIndex)) return 'RESOLUTION_STAGE_MATCH';
    if (e.receipts.length > 1 && (p.stageEvidence.length > 64 ||
        new Set(p.stageEvidence.map(s => s?.requirementId?.sourceIndex)).size !== p.stageEvidence.length ||
        e.receipts.some(r => !p.stageEvidence.some(s => requirement(s?.requirementId, p.approvalId) &&
          s.requirementId.sourceIndex === r.sourceIndex &&
          ['allowOnce', 'userAllow'].some(kind => isDeepStrictEqual(s.resolution, { kind })))))) return 'RESOLUTION_STAGE_MATCH';
    return null;
  }
  function resolved(p) {
    if (closed) return;
    if (!p || ![p.sessionId, p.approvalId, p.turnId, p.itemId].every(id))
      return fatal('Muse approval resolution identity is invalid', 'APPROVAL_RESOLUTION', 'RESOLUTION_IDENTITY');
    if (p.amendment !== undefined) return fatal('MUSE_APPROVAL_RULE_AMENDMENT_UNQUALIFIED', 'APPROVAL_RESOLUTION', 'RESOLUTION_AMENDMENT');
    const e = entries.get(key(p));
    if (e?.denialOnly) {
      const matchingStage = s => requirement(s?.requirementId, p.approvalId) &&
        s.requirementId.sourceIndex === e.request.currentRequirementId.sourceIndex;
      if (p.subagentOrigin !== undefined || p.turnId !== e.request.turnId || p.itemId !== e.request.itemId ||
          p.decision !== e.decision || p.policyResult !== 'deny' || p.resolvedBy !== 'user' ||
          !e.commandId || p.decidedByCommandId !== e.commandId || !sourceRangeValid(p.sourceRange) ||
          !Array.isArray(p.stageEvidence) ||
          (p.decision === 'abort' ? p.stageEvidence.length !== 0 :
            p.stageEvidence.length !== 1 || !matchingStage(p.stageEvidence[0])))
        return fatal('Muse refusal resolution does not match its command');
      const fingerprint = semanticDigest(p);
      if (e.resolutionFingerprint && e.resolutionFingerprint !== fingerprint)
        return fatal('Muse refusal has contradictory resolutions');
      e.resolutionFingerprint = fingerprint;
      if (e.resolved) return;
      if (!e.ackVerified) { e.pendingResolution = structuredClone(p); return; }
      if (!live(e)) return fatal('Muse refusal turn retired before resolution');
      e.resolved = true; clearTimeout(e.timer); e.finishResolution();
      onEvidence({ event: 'resolved', entryKind: 'denial-only', sessionId: p.sessionId, turnId: p.turnId,
        itemId: p.itemId, toolCallId: e.request.toolCallId, taskId: e.request.taskId, approvalId: p.approvalId,
        requirementId: { ...e.request.currentRequirementId }, decision: p.decision, policyResult: 'deny',
        commandId: e.commandId, resolvedBy: p.resolvedBy, pathScope: e.pathScope,
        targetSha256: e.targetSha256, sourceRangeSha256: digest(p.sourceRange), once: true,
        hostApprovedOutOfScope: false });
      return;
    }
    const hostResolved = ['policy', 'llmJudge'].includes(p.resolvedBy);
    if (e && !e.ready && hostResolved) {
      if (e.pendingResolution && digest(e.pendingResolution) !== digest(p))
        return fatal('Muse approval has contradictory pending resolutions', 'APPROVAL_RESOLUTION', 'RESOLUTION_CONTRADICTION');
      e.pendingResolution = structuredClone(p);
      return;
    }
    const invalid = resolutionFailure(e, p, hostResolved);
    if (invalid) return fatal('Muse approval resolution does not match the counted decision', 'APPROVAL_RESOLUTION', invalid);
    const fingerprint = semanticDigest(p);
    if (e.resolutionFingerprint && e.resolutionFingerprint !== fingerprint)
      return fatal('Muse approval has contradictory resolutions', 'APPROVAL_RESOLUTION', 'RESOLUTION_CONTRADICTION');
    e.resolutionFingerprint = fingerprint;
    if (e.resolved) return;
    // A native frame may arrive before the final command ACK. Join both; an
    // intermediate stage ACK never closes the whole approval.
    if (!hostResolved && !e.ackVerified) { e.pendingResolution = structuredClone(p); return; }
    if (!hostResolved && e.ackTerminal !== true)
      return fatal('Muse approval resolved before its final stage', 'APPROVAL_RESOLUTION', 'RESOLUTION_STAGE_MATCH');
    const hostApprovedOutOfScope = p.decision === 'approved' && e.allowed !== true;
    e.resolved = true;
    if (!e.commandPending) clearTimeout(e.timer);
    e.finishResolution();
    onEvidence({ event: 'resolved', sessionId: p.sessionId, turnId: p.turnId, itemId: p.itemId,
      approvalId: p.approvalId, requirementId: { ...e.request.currentRequirementId }, decision: p.decision,
      commandId: p.decidedByCommandId ?? null, resolvedBy: p.resolvedBy ?? 'user',
      allowed: e.allowed ?? null,
      pathScope: e.pathScope, once: true, hostApprovedOutOfScope, entryKind: 'materialized',
      policyResult: p.policyResult, toolCallId: e.request.toolCallId, taskId: e.request.taskId,
      targetSha256: typeof e.request.subject?.path === 'string' ?
        createHash('sha256').update(e.request.subject.path).digest('hex') : null });
    if (hostApprovedOutOfScope) fatal('MUSE_APPROVAL_HOST_APPROVED_OUT_OF_SCOPE', 'APPROVAL_RESOLUTION', 'RESOLUTION_SCOPE');
  }
  function updated(p) {
    if (closed) return;
    if (!p || ![p.sessionId, p.approvalId].every(id)) return fatal('Muse approval update identity is invalid', 'APPROVAL_UPDATE', 'UPDATE_IDENTITY');
    const e = entries.get(key(p));
    if (e?.lastAdvanceFingerprint === semanticDigest(p)) return;
    if (e?.denialOnly) {
      if (p.subagentOrigin !== undefined || p.amendment !== undefined ||
          !requirement(p.currentRequirementId, p.approvalId) ||
          p.currentRequirementId.sourceIndex !== e.request.currentRequirementId.sourceIndex ||
          ['turnId', 'itemId', 'taskId', 'toolCallId'].some(k => p[k] !== undefined && p[k] !== e.request[k]) ||
          p.subject !== undefined && digest(p.subject) !== digest(e.request.subject) ||
          p.availableChoices !== undefined && digest(p.availableChoices) !== digest(e.request.availableChoices) ||
          !['alreadyTerminal', 'stageResolved'].includes(p.change?.kind))
        fatal('Muse refusal requirement changed');
      return;
    }
    if (e?.request.subject?.kind === 'shell' && Array.isArray(e.request.subject.stages) &&
        e.request.subject.stages.length && requirement(p.currentRequirementId, p.approvalId) &&
        p.currentRequirementId.sourceIndex !== e.request.currentRequirementId.sourceIndex) {
      if (e.retired || !identity(e.request) || getTurn(p.sessionId)?.cancelWanted === true ||
          p.subagentOrigin !== undefined || p.amendment !== undefined || p.change?.kind !== 'stageResolved' ||
          ['turnId', 'itemId', 'taskId', 'toolCallId', 'toolName', 'rawArgs', 'protectedWrite', 'judgeEscalated'].some(k =>
            p[k] !== undefined && !isDeepStrictEqual(p[k], e.request[k])) ||
          p.availableChoices !== undefined && !isDeepStrictEqual(p.availableChoices, e.request.availableChoices) ||
          !shellProgressSubjectMatches(e, p.subject, p.change))
        return fatal('Muse approval stage changed its binding', 'APPROVAL_UPDATE', 'UPDATE_SUBJECT');
      const next = { ...e.request, subject: p.subject, currentRequirementId: p.currentRequirementId };
      if (e.commandPending) {
        if (!e.commandId || e.pendingStage && semanticDigest(e.pendingStage) !== semanticDigest(p))
          return fatal('Muse pending stages contradict', 'APPROVAL_UPDATE', 'UPDATE_CONTRADICTION');
        e.pendingStage = structuredClone(p);
        return;
      }
      if (!nextShellRequirementMatches(e, next))
        return fatal('Muse approval stage has no matching once ACK', 'APPROVAL_UPDATE', 'UPDATE_REQUIREMENT');
      e.lastAdvanceFingerprint = semanticDigest(p);
      return request(next, e);
    }
    const detail = !e || !identity(e.request, false) || e.retired ||
      getTurn(p.sessionId)?.cancelWanted === true || p.subagentOrigin !== undefined || p.amendment !== undefined ||
      ['turnId', 'itemId', 'taskId', 'toolCallId', 'toolName'].some(k => p[k] !== undefined && p[k] !== e.request[k]) ? 'UPDATE_IDENTITY' :
      !requirement(p.currentRequirementId, p.approvalId) ||
      e.request.subject?.kind === 'shell' && e.request.currentRequirementId.sourceIndex === 0 &&
        (e.request.subject.stages === undefined || Array.isArray(e.request.subject.stages) && !e.request.subject.stages.length) &&
        p.currentRequirementId.sourceIndex !== 0 ? 'UPDATE_REQUIREMENT' :
      p.subject !== undefined && !shellProgressSubjectMatches(e, p.subject, p.change) ? 'UPDATE_SUBJECT' :
      p.availableChoices !== undefined && digest(p.availableChoices) !== digest(e.request.availableChoices) ? 'UPDATE_CHOICES' : null;
    if (detail) return fatal('Muse approval requirement changed; multistage approval is unqualified', 'APPROVAL_UPDATE', detail);
    if (['alreadyTerminal', 'stageResolved'].includes(p.change?.kind)) {
      // A host-policy resolution validated before our command needs no ACK.
      const hostSettled = e.resolved && e.commandId === null;
      if (!hostSettled && (!e.commandId || !e.commandPending && !e.ackVerified))
        return fatal('Muse terminal hint has no counted command', 'APPROVAL_UPDATE', 'UPDATE_NO_COMMAND');
      // Retain only a normalized fixed-size fingerprint, never the native view.
      const fingerprint = digest({ requirement: p.currentRequirementId,
        subject: digest(e.request.subject), choices: digest(p.availableChoices ?? e.request.availableChoices) });
      if (e.hintFingerprint && e.hintFingerprint !== fingerprint)
        return fatal('Muse terminal hints contradict', 'APPROVAL_UPDATE', 'UPDATE_CONTRADICTION');
      e.hintFingerprint = fingerprint;
      e.terminalHint = e.ackVerified || hostSettled ? null : fingerprint;
      return;
    }
    // Remaining hints and unknown update kinds never acquire another decision.
    if (p.currentRequirementId.sourceIndex !== e.request.currentRequirementId.sourceIndex ||
        p.change !== undefined || p.subject === undefined || p.availableChoices === undefined)
      fatal('Muse approval requirement changed; multistage approval is unqualified', 'APPROVAL_UPDATE', 'UPDATE_KIND');
  }
  function endTurn(sessionId, turnId) {
    for (const [k, e] of entries) if (e.request.sessionId === sessionId && e.request.turnId === turnId) {
      if (!e.resolved || e.commandPending) { fatal('Muse turn ended before authoritative approval resolution', 'APPROVAL_LIFECYCLE', 'RESOLUTION_ABSENT'); return false; }
      clearTimeout(e.timer);
      if (e.denialOnly && e.deniedItemStarted && !e.deniedItemCompleted) {
        fatal('Muse refused item did not finish as refused'); return false;
      }
      if (!e.denialOnly) entries.delete(k); // Denial tombstones remain until session closure; no eviction.
    }
    return !closed;
  }
  return Object.freeze({ request: p => request(p), resolved, updated, endTurn,
    checkItem(sessionId, itemId, method, item, turnId, field) {
      const refused = [...entries.values()].filter(e => e.denialOnly && e.request.sessionId === sessionId && e.request.itemId === itemId);
      for (const e of refused) {
        const request = e.request;
        const active = getTurn(sessionId)?.turnId === request.turnId;
        if (active && method === 'item/delta' && field === 'output' &&
            e.deniedItemStarted && !e.deniedItemCompleted) continue;
        let argsMatch = false;
        if (typeof item?.args === 'string' && item.args.length <= 65536) {
          try { argsMatch = isDeepStrictEqual(JSON.parse(item.args), JSON.parse(request.rawArgs)); } catch {}
        }
        // A denied tool may be displayed, but may never report successful execution.
        const bound = active && item?.kind === 'toolCall' && item.itemId === itemId &&
          turnId === request.turnId && (item.turnId === undefined || item.turnId === request.turnId) &&
          item.callId === request.toolCallId && item.tool === request.toolName &&
          argsMatch;
        if (bound && ['item/started', 'item/updated'].includes(method) && item.status === 'inProgress' && !e.deniedItemCompleted) {
          e.deniedItemStarted = true; continue;
        }
        if (bound && method === 'item/completed' &&
            ['failed', 'rejected', 'cancelled'].includes(item.status)) {
          e.deniedItemCompleted = true; continue;
        }
        onEvidence({ event: 'refused-item-rejected', sessionId, turnId: request.turnId, itemId,
          method: ['item/started', 'item/updated', 'item/completed', 'item/delta'].includes(method) ? method : 'other',
          active, argsMatch, itemMatched: item?.itemId === itemId, callMatched: item?.callId === request.toolCallId,
          toolMatched: item?.tool === request.toolName, turnMatched: turnId === request.turnId,
          status: ['inProgress', 'completed', 'failed', 'rejected', 'cancelled'].includes(item?.status) ? item.status : 'other' });
        fatal('Muse refused item materialized');
      }
      return !closed;
    }, closeSession(sessionId) {
      for (const [k, e] of entries) if (e.request.sessionId === sessionId) {
        e.retired = true; e.terminalHint = null; clearTimeout(e.timer); e.finishResolution(); entries.delete(k);
      }
    },
    // A resolution already on the wire lands in milliseconds; a decision the
    // CLI will not confirm still fails at endTurn after the grace expires.
    waitForTurn: async (sessionId, turnId) => {
      const mine = () => [...entries.values()]
        .filter(e => e.request.sessionId === sessionId && e.request.turnId === turnId);
      await Promise.all(mine().map(e => e.validation));
      const pending = mine().filter(e => !e.resolved);
      if (!pending.length || closed) return;
      let timer;
      try {
        await Promise.race([Promise.all(pending.map(e => e.resolutionSettled)),
          new Promise(resolve => { timer = setTimeout(resolve, resolutionGraceMs); timer.unref?.(); })]);
      } finally { clearTimeout(timer); }
    }, close() {
    closed = true;
    for (const e of entries.values()) { e.retired = true; e.terminalHint = null; clearTimeout(e.timer); e.finishResolution(); }
    entries.clear();
  } });
}
