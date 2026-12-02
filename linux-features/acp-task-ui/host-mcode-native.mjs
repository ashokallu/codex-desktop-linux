// Exact official modules observed on the private Node loader channel.
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
export const MCODE_NATIVE_MODULES = Object.freeze([
  { relative: 'cli.js', original: 'e8ea1b6553b262f539aec023bc40e9ba35345f3ffe85bd41249c50d15811a7fc' },
  { relative: 'chunks/run-acp-command-3NPGV3IA.js', original: '07145504ac9119f68d65355a58a8db3bdbdd3e251a1658325d2aff5d04e84e50' },
  { relative: 'chunks/chunk-DRSKOR4K.js', original: '2231241bf5462feeb244640d496f551219ddf6fedd5d5a8913888e4a6396c96e' },
].map(Object.freeze));

const names = Object.freeze({ read: 'Read', write: 'Write', edit: 'Edit', bash: 'Bash', glob: 'Glob', grep: 'Grep' });
function input(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const result = {};
  for (const key of Object.keys(raw).sort()) {
    const mapped = { path: 'file_path', oldText: 'old_string', newText: 'new_string' }[key] ?? key;
    if (Object.hasOwn(result, mapped)) throw Error('MCODE_NATIVE_INPUT_AMBIGUOUS');
    result[mapped] = mapped === 'file_path' && typeof raw[key] === 'string'
      ? path.posix.resolve('/workspace', raw[key]) : raw[key];
  }
  return result;
}
export function normalizeMcodeNativeUpdate(update) {
  if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) return update;
  const nativeName = update.name ?? update.title, name = names[nativeName];
  if (update.sessionUpdate === 'tool_call' && !name) throw Error('NATIVE_MCODE_TOOL_UNSUPPORTED');
  let rawOutput = update.rawOutput;
  const execution = rawOutput?.details?.execution, process = rawOutput?.details?.processOutput;
  if (execution?.reason === 'exited' && Number.isSafeInteger(execution.exitCode) &&
      process?.exitCode === execution.exitCode && process.interrupted === false &&
      !['exitCode','exit_code','ExitCode'].some(key => Object.hasOwn(rawOutput, key)))
    rawOutput = { ...rawOutput, exitCode: execution.exitCode };
  const kinds = { Read: 'read', Write: 'edit', Edit: 'edit', Bash: 'execute', Glob: 'search', Grep: 'search' };
  return { ...update, ...(name ? { name, title: name, kind: kinds[name] } : {}),
    ...(update.rawInput ? { rawInput: input(update.rawInput) } : {}),
    ...(rawOutput ? { rawOutput } : {}) };
}
export function mcodeNativePermission(permission, job, updates = []) {
  const call = permission?.toolCall, name = names[call?.name ?? call?.title];
  if (permission?.sessionId !== job?.sessionId || !call ||
      typeof job?.jobId !== 'string' || !job.jobId ||
      typeof call.toolCallId !== 'string' || !call.toolCallId ||
      !['Write', 'Edit', 'Bash'].includes(name) || call.status !== 'pending' ||
      !call.rawInput || typeof call.rawInput !== 'object' || Array.isArray(call.rawInput)) return null;
  const kind = name === 'Bash' ? 'execute' : 'edit';
  let rawInput;
  try { rawInput = input(call.rawInput); } catch { return null; }
  // The official CLI uses request.requestId in permission toolCallId, while
  // session/update uses the native tool id. Join only one live observation
  // with the exact current job, operation and normalized input. The controller
  // still owns scope checks and rejects a second permission for that tool id.
  const rows = updates.filter(row => row.jobId === job.jobId &&
    ['tool_call', 'tool_call_update'].includes(row.update?.sessionUpdate));
  const matches = [...new Set(rows.map(row => row.update.toolCallId))].filter(id => {
    if (typeof id !== 'string' || !id) return false;
    const events = rows.filter(row => row.update.toolCallId === id).map(row => row.update);
    if (events.filter(event => event.sessionUpdate === 'tool_call').length !== 1 ||
        events[0].sessionUpdate !== 'tool_call' ||
        events.some(event => ['completed', 'failed'].includes(event.status))) return false;
    const observed = Object.assign({}, ...events);
    if (observed.name !== name || observed.kind !== kind ||
        !['pending', 'in_progress'].includes(observed.status)) return false;
    try { return isDeepStrictEqual(input(observed.rawInput), rawInput); }
    catch { return false; }
  });
  if (matches.length !== 1) return null;
  return { ...permission, toolCall: { ...call, toolCallId: matches[0], name, title: name,
    kind, rawInput } };
}
