import { createHash } from 'node:crypto';

const classes = ['unknown', 'timeout', 'rate-limit', 'overloaded', 'auth', 'connection', 'refused',
  'context-limit', 'session-state', 'model-unavailable', 'resource-limit', 'unsupported-surface', 'approval', 'protocol'];
const kinds = ['absent', 'array', 'object', 'string', 'number', 'boolean', 'unknown'];
const tools = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'];
const remoteKinds = ['stepLimit', 'configError', 'projectionError', 'logError', 'workflowLaunchError',
  'environmentError', 'modelError', 'launchError', 'authRequired', 'mcpLinkError', 'unknown'];
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const size = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const classification = value => classes.includes(value) ? value : 'unknown';

export function classifyAgentFailure(text) {
  if (typeof text !== 'string') return 'unknown';
  for (const [code, pattern] of [
    ['context-limit', /context.{0,32}(?:length|window|limit|exceed)|maximum.{0,16}tokens/i],
    ['session-state', /turn already active|session.{0,16}(?:closed|not found)|closed the session|turn\/start not accepted/i],
    ['model-unavailable', /model.{0,20}(?:not found|unavailable|not available)|model_not_found/i],
    ['resource-limit', /muse (?:turn output|early event|item|approval) bound exceeded/i],
    ['unsupported-surface', /muse unexpected execution surface in isolated writer/i],
    ['timeout', /\b(timed? ?out|deadline|etimedout)\b/i],
    ['rate-limit', /rate.?limit|\b429\b|too many requests/i],
    ['overloaded', /overloaded|\b503\b|\b529\b/i],
    ['auth', /unauthorized|\b401\b|\b403\b|forbidden|invalid credentials|authRequired/i],
    ['connection', /econnreset|econnrefused|epipe|socket hang up|network error|dns/i],
    ['approval', /muse (?:approval|refusal|refused item)|MUSE_APPROVAL_/i],
    ['protocol', /muse (?:protocol error|event handling failed|host closed the connection)/i],
    ['refused', /refus|denied|blocked/i],
  ]) if (pattern.test(text)) return code;
  return 'unknown';
}

export function agentFailureShape(value) {
  const text = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  return { kind: value == null ? 'absent' : Array.isArray(value) ? 'array' : typeof value,
    bytes: text ? Buffer.byteLength(text) : 0,
    sha256: text ? createHash('sha256').update(text).digest('hex') : null,
    classification: classifyAgentFailure(text) };
}

export function sanitizeAgentSignals(signals) {
  const shapeOf = shape => ({ kind: kinds.includes(shape?.kind) ? shape.kind : 'unknown',
    bytes: size(shape?.bytes), sha256: sha(shape?.sha256) ? shape.sha256 : null,
    classification: classification(shape?.classification) });
  const calls = (Array.isArray(signals?.calls) ? signals.calls : []).slice(0, 8)
    .filter(call => call && typeof call === 'object' && call.shape && typeof call.shape === 'object')
    .map(call => ({ callId: sha(call.callId) ? call.callId : null,
      kind: tools.includes(call.kind) ? call.kind : null, shape: shapeOf(call.shape) }));
  const stderr = signals?.stderr && typeof signals.stderr === 'object' ? {
    bytes: size(signals.stderr.bytes),
    tailBytes: size(signals.stderr.tailBytes) !== null && signals.stderr.tailBytes <= 8192 ? signals.stderr.tailBytes : null,
    sha256: sha(signals.stderr.sha256) ? signals.stderr.sha256 : null,
    classification: classification(signals.stderr.classification),
  } : null;
  const rpc = signals?.rpc && typeof signals.rpc === 'object' ? {
    code: Number.isSafeInteger(signals.rpc.code) && signals.rpc.code >= -2147483648 && signals.rpc.code <= 2147483647 ? signals.rpc.code : null,
    kind: remoteKinds.includes(signals.rpc.kind) ? signals.rpc.kind : 'unknown',
    shape: shapeOf(signals.rpc.shape),
    completion: ['failed', 'unproved'].includes(signals.rpc.completion) ? signals.rpc.completion : null,
    sessionRetained: typeof signals.rpc.sessionRetained === 'boolean' ? signals.rpc.sessionRetained : null,
  } : null;
  const provider = signals?.provider && typeof signals.provider === 'object' ? {
    requests: size(signals.provider.requests), brokerRefusals: size(signals.provider.brokerRefusals),
    upstreamFailures: size(signals.provider.upstreamFailures),
    responses: (Array.isArray(signals.provider.responses) ? signals.provider.responses : []).slice(-8).map(row => ({
      status: Number.isInteger(row?.status) && row.status >= 100 && row.status <= 599 ? row.status : null,
      terminal: ['response.completed', 'response.failed', 'response.incomplete'].includes(row?.terminal) ? row.terminal : null,
      completed: row?.completed === true, parseComplete: row?.parseComplete === true,
      error: shapeOf(row?.error),
    })),
  } : null;
  return { calls, stderr, ...(rpc ? { rpc } : {}), ...(provider ? { provider } : {}) };
}

export function agentProviderTurnSignals(before, after) {
  if (!before || !after) return null;
  const delta = key => size(before[key]) !== null && size(after[key]) !== null && after[key] >= before[key]
    ? after[key] - before[key] : null;
  const prior = Array.isArray(before.evidence) ? before.evidence : [];
  const cursor = Number.isSafeInteger(prior.at(-1)?.sequence) ? prior.at(-1).sequence : 0;
  return { requests: delta('requests'), brokerRefusals: delta('rejectedAuthorities'), upstreamFailures: delta('upstreamFailures'),
    responses: (Array.isArray(after.evidence) ? after.evidence : []).filter(row => row && Number.isSafeInteger(row.sequence) && row.sequence > cursor)
      .slice(-8).map(row => ({ status: row.status, terminal: row.terminal, completed: row.completed,
        parseComplete: row.parseComplete, error: agentFailureShape(row.error) })) };
}

// Journal input must already be sanitized. Reject extra keys instead of silently
// accepting them into the immutable log before rebuilding its projection.
export function validAgentSignals(value) {
  const exact = (item, fields) => item && typeof item === 'object' && !Array.isArray(item) &&
    Object.keys(item).sort().join(',') === fields.sort().join(',');
  const nullableSize = item => item === null || size(item) !== null;
  const nullableSha = item => item === null || sha(item);
  const shape = item => exact(item, ['kind', 'bytes', 'sha256', 'classification']) &&
    kinds.includes(item.kind) && nullableSize(item.bytes) && nullableSha(item.sha256) && classes.includes(item.classification);
  if (!exact(value, ['calls', 'stderr', ...(value?.rpc ? ['rpc'] : []), ...(value?.provider ? ['provider'] : [])]) ||
      !Array.isArray(value.calls) || value.calls.length > 8 ||
      value.calls.some(call => !exact(call, ['callId', 'kind', 'shape']) || !nullableSha(call.callId) ||
        call.kind !== null && !tools.includes(call.kind) || !shape(call.shape))) return false;
  if (value.stderr !== null && (!exact(value.stderr, ['bytes', 'tailBytes', 'sha256', 'classification']) ||
      !nullableSize(value.stderr.bytes) || !nullableSize(value.stderr.tailBytes) || value.stderr.tailBytes > 8192 ||
      !nullableSha(value.stderr.sha256) || !classes.includes(value.stderr.classification))) return false;
  if (value.provider && (!exact(value.provider, ['requests', 'brokerRefusals', 'upstreamFailures', 'responses']) ||
      !['requests', 'brokerRefusals', 'upstreamFailures'].every(key => nullableSize(value.provider[key])) ||
      !Array.isArray(value.provider.responses) || value.provider.responses.length > 8 ||
      value.provider.responses.some(row => !exact(row, ['status', 'terminal', 'completed', 'parseComplete', 'error']) ||
        row.status !== null && (!Number.isInteger(row.status) || row.status < 100 || row.status > 599) ||
        row.terminal !== null && !['response.completed', 'response.failed', 'response.incomplete'].includes(row.terminal) ||
        typeof row.completed !== 'boolean' || typeof row.parseComplete !== 'boolean' || !shape(row.error)))) return false;
  return !value.rpc || (exact(value.rpc, ['code', 'kind', 'shape']) ||
      exact(value.rpc, ['code', 'kind', 'shape', 'completion', 'sessionRetained']) &&
      [null, 'failed', 'unproved'].includes(value.rpc.completion) &&
      (value.rpc.sessionRetained === null || typeof value.rpc.sessionRetained === 'boolean')) &&
    (value.rpc.code === null || Number.isSafeInteger(value.rpc.code) && value.rpc.code >= -2147483648 && value.rpc.code <= 2147483647) &&
    remoteKinds.includes(value.rpc.kind) && shape(value.rpc.shape);
}
