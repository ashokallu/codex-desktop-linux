// Content-free ACP child lifecycle phase and elapsed time.
//
// The phase answers one question: where is this request right now? It is
// derived only from host evidence — the durable child record, the
// prompt-scoped activity chain, the prompt-bound durable output and the
// host's own startup milestones.
//
// Rules that this module keeps:
//   * Nothing here contains a prompt, a reply, a session identity, a
//     credential or any other private content. Every value is a slug, a
//     number or a timestamp.
//   * A phase the host cannot prove is `unknown`. Absence of evidence is
//     never reported as progress.
//   * A local write is not provider acceptance. `providerAcceptance` stays
//     `unconfirmed` until the host observed a response for that prompt.
//   * Session-level events are reported with scope `session`. Only evidence
//     that names the current prompt is reported with scope `prompt`.
//   * A failed session-level event is not a failed prompt. The phase only
//     reports `failed` for prompt-scoped failure evidence or a failed child
//     status.

export const SESSION_LIFECYCLE_PHASES = Object.freeze([
  'admission',
  'host-queue',
  'session-creation',
  'review-snapshot',
  'review-identity',
  'review-persistence',
  'runtime-verification',
  'transport-launch',
  'protocol-initialize',
  'protocol-authentication',
  'session-open',
  'model-configuration',
  'prompt-delivery',
  'waiting-provider',
  'working',
  'complete',
  'failed',
  'unknown',
]);

export const SESSION_LIFECYCLE_SCOPES = Object.freeze(['prompt', 'session', 'child']);

const TERMINAL_FAILURE_STAGES = new Set(['failed-unconfirmed', 'failed-after-response', 'write-denied']);
const CHILD_STATUS = Object.freeze({
  starting: 'starting', running: 'running', cancelling: 'cancelling',
  succeeded: 'succeeded', failed: 'failed', cancelled: 'cancelled',
  reconciliationRequired: 'reconciliation-required',
});

// The host startup milestone that last applied, mapped to the phase it
// proves. A milestone the host did not record proves nothing.
const MILESTONE_PHASE = Object.freeze({
  'intent-reserved': 'admission',
  'child-created': 'admission',
  'isolated-worktree-begin': 'host-queue',
  'isolated-worktree-cloned': 'host-queue',
  'isolated-worktree-reused': 'host-queue',
  'isolated-worktree': 'host-queue',
  'inputs-staged': 'host-queue',
  'session-authorize-begin': 'host-queue',
  'session-authorize': 'host-queue',
  'contact-possible': 'host-queue',
  'review-snapshot-begin': 'review-snapshot',
  'review-identity-begin': 'review-identity',
  'review-persist-begin': 'review-persistence',
  'review-capture-complete': 'host-queue',
  'session-create-begin': 'session-creation',
  'session-create': 'session-creation',
  'session-resume-begin': 'session-creation',
  'session-resume': 'session-creation',
  'runtime-verification-begin': 'runtime-verification',
  'adapter-transport-begin': 'transport-launch',
  'acp-initialize-begin': 'protocol-initialize',
  'acp-authenticate-begin': 'protocol-authentication',
  'acp-session-begin': 'session-open',
  'acp-configuration-begin': 'model-configuration',
  'binding-authorize-begin': 'session-creation',
  'binding-authorize': 'session-creation',
  'session-binding': 'session-creation',
  'prompt-authorize-begin': 'prompt-delivery',
  'prompt-authorize': 'prompt-delivery',
  'prompt-output-begin': 'prompt-delivery',
  'prompt-output': 'prompt-delivery',
  'prompt-dispatch-authorize-begin': 'prompt-delivery',
  'prompt-dispatch': 'prompt-delivery',
  'prompt-write-complete': 'waiting-provider',
  'dispatch-ack': 'waiting-provider',
  'dispatch-settled': 'unknown',
});

export function isoTime(value) {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && Math.abs(parsed) <= 8.64e15 ? parsed : null;
}

// The activity chain of one prompt, oldest first. Only entries that name the
// prompt are prompt-scoped evidence.
export function promptStagesFor(record, promptMessageId) {
  if (promptMessageId === null || promptMessageId === undefined) return [];
  const activity = Array.isArray(record?.activity) ? record.activity : [];
  return activity
    .filter((entry) => entry?.messageId === promptMessageId)
    .map((entry) => ({ stage: typeof entry.stage === 'string' ? entry.stage : null, at: entry.at ?? null }));
}

/**
 * @param {object} input
 * @param {string|null} input.status durable child status
 * @param {{messageId:string,createdAt?:string}|null} input.prompt current prompt
 * @param {{stage:string|null,at:string|null}[]} input.stages activity chain of that prompt
 * @param {number} input.durableBytes prompt-bound durable output bytes
 * @param {number|null} input.createdAt epoch ms the child record was created
 * @param {{phase:string,at?:string}|null} input.milestone last host startup milestone
 * @param {number|null} input.sessionActivityAt epoch ms of the latest session-level activity
 * @param {number} input.now epoch milliseconds
 */
export function deriveSessionLifecycle({
  status = null,
  prompt = null,
  stages = [],
  promptCancelled = false,
  durableBytes = 0,
  createdAt = null,
  milestone = null,
  sessionActivityAt = null,
  now = Date.now(),
} = {}) {
  const chain = Array.isArray(stages) ? stages.filter((entry) => entry && typeof entry.stage === 'string') : [];
  const last = chain.length > 0 ? chain[chain.length - 1] : null;
  const lastStage = last?.stage ?? null;
  const stageAt = isoTime(last?.at);
  const milestoneAt = isoTime(milestone?.at);
  const sessionAt = typeof sessionActivityAt === 'number' && Number.isFinite(sessionActivityAt)
    ? sessionActivityAt : null;
  const promptAt = isoTime(prompt?.createdAt);
  // A child can serve multiple prompts. Its previous startup milestone must
  // not be presented as progress on a newer prompt.
  const milestonePhase = typeof milestone?.phase === 'string' &&
    (promptAt === null || (milestoneAt !== null && milestoneAt >= promptAt))
    ? (MILESTONE_PHASE[milestone.phase] ?? null) : null;
  const bytes = Number.isSafeInteger(durableBytes) && durableBytes > 0 ? durableBytes : 0;

  let phase = 'unknown';
  let scope = null;
  let since = null;
  let evidence = 'no-host-evidence';
  let providerAcceptance = 'unknown';
  let terminalCause = null;

  if (lastStage === 'complete') {
    phase = 'complete';
    scope = 'prompt';
    since = stageAt;
    evidence = 'prompt-complete';
    providerAcceptance = 'observed';
  } else if (TERMINAL_FAILURE_STAGES.has(lastStage)) {
    phase = 'failed';
    scope = 'prompt';
    since = stageAt;
    evidence = promptCancelled ? 'prompt-cancelled' : `prompt-${lastStage}`;
    providerAcceptance = lastStage === 'failed-after-response' ? 'observed' : 'unconfirmed';
    terminalCause = promptCancelled ? 'cancelled' : 'prompt-failure';
  } else if (status === CHILD_STATUS.succeeded) {
    phase = 'complete';
    scope = 'child';
    since = stageAt ?? milestoneAt ?? createdAt;
    evidence = 'child-succeeded';
    providerAcceptance = 'unknown';
  } else if (status === CHILD_STATUS.failed) {
    phase = 'failed';
    scope = 'child';
    since = stageAt ?? milestoneAt ?? createdAt;
    evidence = 'child-failed';
    providerAcceptance = 'unknown';
    terminalCause = 'child-failure';
  } else if (status === CHILD_STATUS.cancelled) {
    phase = 'failed';
    scope = 'child';
    since = stageAt ?? milestoneAt ?? createdAt;
    evidence = 'child-cancelled';
    providerAcceptance = 'not-applicable';
    terminalCause = 'cancelled';
  } else if (status === CHILD_STATUS.reconciliationRequired) {
    phase = 'unknown';
    scope = 'child';
    since = stageAt ?? milestoneAt ?? createdAt;
    evidence = 'reconciliation-required';
    providerAcceptance = 'unknown';
    terminalCause = 'reconciliation-required';
  } else if (prompt === null || prompt === undefined) {
    // No prompt yet: the host is still admitting or starting the session.
    phase = milestonePhase ?? (status === CHILD_STATUS.starting ? 'host-queue' : 'unknown');
    scope = 'child';
    since = milestoneAt ?? createdAt;
    evidence = milestonePhase === null
      ? (status === CHILD_STATUS.starting ? 'child-starting' : 'no-host-evidence')
      : `milestone-${milestone.phase}`;
    providerAcceptance = 'not-applicable';
  } else if (lastStage === 'response-observed') {
    phase = 'working';
    scope = 'prompt';
    since = stageAt;
    evidence = 'prompt-response-observed';
    providerAcceptance = 'observed';
  } else if (bytes > 0) {
    // The host assigns a sink to the prompt, but streamed session events can
    // arrive late. Bytes alone do not prove their provider or prompt origin.
    phase = 'working';
    scope = 'session';
    since = sessionAt ?? stageAt;
    evidence = 'host-output-origin-unverified';
    providerAcceptance = 'unconfirmed';
  } else if (lastStage === 'local-write-complete') {
    // The local transport write finished. That is not provider acceptance.
    phase = 'waiting-provider';
    scope = 'prompt';
    since = stageAt;
    evidence = 'prompt-local-write-complete';
    providerAcceptance = 'unconfirmed';
  } else if (lastStage === 'local-write-unconfirmed') {
    phase = 'prompt-delivery';
    scope = 'prompt';
    since = stageAt;
    evidence = 'prompt-local-write-unconfirmed';
    providerAcceptance = 'unknown';
  } else if (lastStage === 'recorded' && milestonePhase !== null &&
      milestoneAt !== null && (stageAt === null || milestoneAt >= stageAt)) {
    phase = milestonePhase;
    scope = 'child';
    since = milestoneAt;
    evidence = `milestone-${milestone.phase}`;
    providerAcceptance = 'not-applicable';
  } else if (lastStage === 'adapter-invoked' || lastStage === 'recorded') {
    phase = 'prompt-delivery';
    scope = 'prompt';
    since = stageAt;
    evidence = `prompt-${lastStage}`;
    providerAcceptance = 'not-applicable';
  } else if (sessionAt !== null) {
    // Session-level activity. The host saw the session work; it cannot prove
    // that the work belongs to this prompt.
    phase = 'working';
    scope = 'session';
    since = sessionAt;
    evidence = 'session-activity';
    providerAcceptance = 'unconfirmed';
  } else if (milestonePhase !== null) {
    phase = milestonePhase;
    scope = 'child';
    since = milestoneAt;
    evidence = `milestone-${milestone.phase}`;
    providerAcceptance = 'not-applicable';
  } else {
    phase = 'unknown';
    scope = null;
    since = null;
    evidence = 'no-host-evidence';
    providerAcceptance = 'unknown';
  }

  const phaseAt = isoTime(since);
  // The request is measured from the current prompt. Before a prompt exists
  // the child record is the only reference point the host has.
  const requestAt = promptAt ?? (typeof createdAt === 'number' ? createdAt : null);
  const terminalAt = lastStage === 'complete' || TERMINAL_FAILURE_STAGES.has(lastStage)
    ? stageAt : null;
  const terminalChild = [CHILD_STATUS.succeeded, CHILD_STATUS.failed, CHILD_STATUS.cancelled].includes(status);
  const result = {
    phase,
    scope,
    since: phaseAt === null ? null : new Date(phaseAt).toISOString(),
    phaseElapsedMs: phaseAt === null ? null : Math.max(0, now - phaseAt),
    elapsedMs: requestAt === null || (terminalChild && terminalAt === null)
      ? null : Math.max(0, (terminalAt ?? now) - requestAt),
    providerAcceptance,
    evidence,
  };
  if (terminalCause !== null) result.terminalCause = terminalCause;
  return result;
}
