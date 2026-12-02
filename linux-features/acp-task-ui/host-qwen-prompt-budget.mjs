// Host-only prompt scopes. A follow-up gets its own allowance, but the same
// job cannot reset an exhausted allowance or reopen after its terminal.
export function createQwenPromptBudget({ maxRequestsPerPrompt = null } = {}) {
  if (maxRequestsPerPrompt !== null && (!Number.isSafeInteger(maxRequestsPerPrompt) || maxRequestsPerPrompt < 1)) {
    throw Error('QWEN_PROMPT_LIMIT_INVALID');
  }
  const jobs = new Set();
  let current = null, revoked = false;
  return Object.freeze({
    begin(jobId) {
      if (revoked || current || typeof jobId !== 'string' || !jobId || jobId.length > 256 ||
          /[\x00-\x1f\x7f]/.test(jobId) || jobs.has(jobId) || jobs.size >= 4096) {
        throw Error('QWEN_PROMPT_SCOPE_INVALID');
      }
      const token = Object.freeze({ jobId });
      jobs.add(jobId); current = { token, requests: 0 };
      return token;
    },
    reserve() {
      if (revoked || !current || (maxRequestsPerPrompt !== null && current.requests >= maxRequestsPerPrompt)) return false;
      current.requests++;
      return true;
    },
    end(token, pendingRequests = 0) {
      if (!current || current.token !== token) throw Error('QWEN_PROMPT_SCOPE_INVALID');
      current = null;
      if (!revoked && pendingRequests !== 0) {
        revoked = true;
        throw Error('QWEN_PROMPT_UPSTREAM_NOT_QUIESCENT');
      }
    },
    revoke() { revoked = true; },
    snapshot: () => ({ jobId: current?.token.jobId ?? null, requests: current?.requests ?? 0,
      prompts: jobs.size, maxRequestsPerPrompt, revoked }),
  });
}
