// Source-only guard for the restricted Qwen assignment pilot. This validates
// one known native permission shape; it does not authenticate an MCP peer or
// establish a host job lease, and is not registered by itself.
const READ = 'mcp__codex-assignment__task_assignment_read';
const REPORT = 'mcp__codex-assignment__task_assignment_report';
const STATUS = new Set(['pending', 'in_progress', 'blocked', 'reported_done']);
const OPERATION = /^[A-Za-z0-9_-]{1,128}$/u;
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0') &&
  Array.from(value).length <= limit && Buffer.from(value, 'utf8').toString('utf8') === value;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const identity = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value);

export function qwenAssignmentPermission(permission, job, updates, approved) {
  const call = permission?.toolCall, name = call?._meta?.toolName, input = call?.rawInput;
  if (!object(input) || ![READ, REPORT].includes(name)) return null;
  if (name === READ) {
    if (Object.keys(input).length) return null;
  } else {
    if (Object.keys(input).some(key => !['operation_id', 'expected_assignment_revision', 'expected_report_revision',
      'status', 'summary', 'evidence_refs'].includes(key)) ||
      typeof input.operation_id !== 'string' || !OPERATION.test(input.operation_id) || input.operation_id === 'assignment-init' ||
      !Number.isSafeInteger(input.expected_assignment_revision) || input.expected_assignment_revision < 1 ||
      !Number.isSafeInteger(input.expected_report_revision) || input.expected_report_revision < 0 || input.expected_report_revision > 4094 ||
      !STATUS.has(input.status) || input.summary != null && !text(input.summary, 1200) ||
      input.evidence_refs != null && (!Array.isArray(input.evidence_refs) || input.evidence_refs.length > 4 ||
        input.evidence_refs.some(ref => !text(ref, 400)))) return null;
  }
  // Qwen uses `read` for a server advertising readOnlyHint and `other` for
  // some unannotated MCP tools. The generic project-tool helper accepts only
  // `other`, so join the same preparing event here without broadening names.
  const kinds = name === READ ? ['read', 'other'] : ['edit', 'other'];
  if (permission?._meta != null || !identity(job?.sessionId) || permission?.sessionId !== job.sessionId ||
      !identity(job?.jobId) || !identity(call.toolCallId) ||
      call.status !== 'pending' || !kinds.includes(call.kind) || Object.keys(call._meta ?? {}).join(',') !== 'toolName' ||
      !Array.isArray(updates) || !(approved instanceof Set)) return null;
  const rows = updates.filter(row => row?.jobId === job.jobId && row.update?.toolCallId === call.toolCallId).map(row => row.update);
  if (rows.length !== 1 || rows[0].sessionUpdate !== 'tool_call' || rows[0].status !== 'pending' ||
      rows[0]._meta?.toolName !== 'tool_call' || rows[0]._meta?.provenance !== 'builtin' ||
      rows[0]._meta?.phase !== 'preparing' || !object(rows[0].rawInput) || Object.keys(rows[0].rawInput).length) return null;
  const options = Array.isArray(permission.options) ? permission.options : [];
  if (options.length > 32 || options.some(option => !object(option))) return null;
  const ids = options.map(option => option.optionId);
  if (ids.some(id => !identity(id) || !id.trim()) ||
      new Set(ids).size !== ids.length) return null;
  const once = options.filter(option => option.kind === 'allow_once');
  // Share the existing Qwen ledger key so another permission route cannot
  // approve the same observed call a second time.
  const key = job.jobId + '\0' + call.toolCallId;
  if (once.length !== 1 || approved.has(key)) return null;
  approved.add(key);
  return once[0].optionId;
}
