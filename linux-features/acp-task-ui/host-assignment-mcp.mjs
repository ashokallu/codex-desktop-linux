// Pure MCP tool handlers for a single host-bound assignment. This is not a
// server or transport registration. The launcher must authenticate the actual
// peer and supply a live lease; peer-supplied IDs or tokens are not proof.
export const ASSIGNMENT_MCP_TOOLS = Object.freeze([
  { name: 'task_assignment_read',
    description: 'Read the host-provided summary and latest report for your own assignment. This is a snapshot; it does not expose a parent task list or another child.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'task_assignment_report',
    description: 'Report progress on your own assignment using the revisions from task_assignment_read. A reported_done status asks the parent to verify the work; it does not complete a parent task. Reuse an operation_id only for the same report. Reconcile an unknown outcome before retrying.',
    inputSchema: { type: 'object', additionalProperties: false,
      required: ['operation_id', 'expected_assignment_revision', 'expected_report_revision', 'status'],
      properties: {
        operation_id: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' },
        expected_assignment_revision: { type: 'integer', minimum: 1 },
        expected_report_revision: { type: 'integer', minimum: 0, maximum: 4094 },
        status: { type: 'string', enum: ['pending', 'in_progress', 'blocked', 'reported_done'] },
        summary: { type: 'string', minLength: 1, maxLength: 1200, pattern: '\\S', description: 'Optional non-blank summary, at most 1,200 Unicode characters.' },
        evidence_refs: { type: 'array', maxItems: 4, items: { type: 'string', minLength: 1, maxLength: 400, pattern: '\\S' } },
      } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
]);

function textResult(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(result.ok === true ? {} : { isError: true }) };
}
const refused = code => textResult({ ok: false, code, delivery: 'not_applied' });
function releaseLease(lease) {
  try {
    const released = lease?.release?.();
    if (released && typeof released.then === 'function') Promise.resolve(released).catch(() => {});
  } catch {}
}

export function createAssignmentMcpHandlers({ lane, authenticatePeer = null, workspaceRefresh = null }) {
  if (!lane || typeof lane.read !== 'function' || typeof lane.report !== 'function' ||
      authenticatePeer !== null && typeof authenticatePeer !== 'function') throw Error('invalid assignment MCP dependencies');
  return Object.freeze({
    listTools() { return { tools: structuredClone(ASSIGNMENT_MCP_TOOLS) }; },
    async callTool(name, args, peerContext) {
      if (!ASSIGNMENT_MCP_TOOLS.some(tool => tool.name === name)) return refused('unknown_tool');
      let captured;
      try {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('invalid arguments');
        const serialized = JSON.stringify(args);
        if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > 128 * 1024) throw Error('invalid arguments');
        captured = JSON.parse(serialized);
        if (!captured || typeof captured !== 'object' || Array.isArray(captured) ||
            name === 'task_assignment_read' && Object.keys(captured).length !== 0) throw Error('invalid arguments');
      } catch { return refused('invalid_arguments'); }
      if (authenticatePeer === null) return refused('mcp_peer_unverified');
      let lease;
      try {
        // peerContext must be the accepted transport's host-owned witness,
        // never a field supplied by the tool call itself.
        lease = await authenticatePeer(peerContext, Object.freeze({ name, args: structuredClone(captured) }));
        if (!lease || typeof lease.assertCurrent !== 'function') {
          releaseLease(lease);
          return refused('mcp_peer_unverified');
        }
      } catch { return refused('mcp_peer_unverified'); }
      try {
        const check = () => lease.assertCurrent();
        if (typeof lease.verifyCurrent === 'function') check.verifyCurrent = () => lease.verifyCurrent();
        const result = name === 'task_assignment_read' ? await lane.read(check) : await lane.report(captured, check);
        if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') throw Error('invalid lane result');
        return textResult(name === 'task_assignment_read' && result.ok && workspaceRefresh !== null
          ? { ...result, workspaceRefresh } : result);
      } catch {
        return textResult({ ok: false, code: 'assignment_outcome_unknown',
          delivery: name === 'task_assignment_read' ? 'not_applied' : 'unknown' });
      } finally {
        // A call witness remains live until the lane has settled. Release it
        // only afterward; a release failure must not fabricate a new result.
        releaseLease(lease);
      }
    },
  });
}
