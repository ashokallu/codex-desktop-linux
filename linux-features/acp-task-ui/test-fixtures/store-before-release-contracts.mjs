// Frozen pre-contract v2 reader from b9dca3d6; only shared import paths adjusted.
// Compatibility fixture only: production never imports this module.
// Journal-backed store. The legacy state-machine validators remain authoritative;
// only a bounded projection is passed to them. All history stays in the journal.
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { validAgentSignals } from '../agent-failure-signals.mjs';
import { createChildTaskStore as createLegacyStore, validateRecord, childSummary, messageTiming, requireId } from '../child-task-store.mjs';
import { createChildJournal, withJournalLock, publishFile, safeDirectory, syncDirectory,
  readFileBounded, digest, journalError } from '../child-task-journal.mjs';
const MAX_PROJECTION_BYTES = 512 * 1024;
const MAX_CACHE = 8;
const metadataKeys = ['childId','parentTaskId','agentKind','targetMode','target','projectRoot','label',
  'reopenedFromChildId','originTurnId','modelId','effortId','catalogRevision','admissionRevision',
  'continuity','progress','branch','worktree','status','binding','usageUsd','usageSource','usageObservedAt','messageTiming'];
const projectionValue = (state) => ({ record: state.record, totalMessages: state.totalMessages, totalActivity: state.totalActivity, createdAt: state.createdAt, ...(state.objective ? { objective: state.objective } : {}), ...(state.output ? { output: state.output } : {}), ...(state.checkpoint ? { checkpoint: state.checkpoint } : {}), ...(state.failure ? { failure: state.failure } : {}), ...(state.legacyDigest ? { legacyDigest: state.legacyDigest } : {}) });
const metadata = (record) => Object.fromEntries(metadataKeys.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]));
function objectiveExcerpt(text) {
  if (typeof text !== 'string') return undefined;
  let value = text.slice(0, 6000);
  while (Buffer.byteLength(JSON.stringify(value)) > 6000) value = value.slice(0, Math.floor(value.length * 0.8));
  return value.replace(/[\uD800-\uDBFF]$/, '');
}
function trimProjection(record) {
  const latestPrompt = record.messages.findLast((message) => message.actor !== 'agent');
  const keep = []; let bytes = 0;
  // Always retain the current prompt for activity validation, within the same
  // byte budget. Other messages are selected newest first without truncation.
  if (latestPrompt) { keep.push(latestPrompt); bytes += Buffer.byteLength(JSON.stringify(latestPrompt)); }
  for (const message of [...record.messages].reverse()) {
    if (message === latestPrompt) continue;
    const size = Buffer.byteLength(JSON.stringify(message));
    if (keep.length >= 16 || bytes + size > MAX_PROJECTION_BYTES) break;
    keep.push(message); bytes += size;
  }
  const ids = new Set(keep.map((message) => message.messageId));
  record.messages = record.messages.filter((message) => ids.has(message.messageId));
  record.activity = (record.activity ?? []).filter((entry) => ids.has(entry.messageId)).slice(-128);
  return record;
}
export function createChildTaskStore({ rootDir, fault } = {}) {
  if (!path.isAbsolute(rootDir ?? '')) throw journalError('INVALID_ROOT', 'An absolute store root is required');
  const root = path.resolve(rootDir); const cache = new Map(); const journals = new Map();
  const pointer = (id) => path.join(root, 'children', `${id}.json`);
  const journal = (id) => {
    let value = journals.get(id);
    if (!value) {
      value = createChildJournal({ rootDir: root, childId: id, ...(fault ? { fault } : {}) });
      journals.set(id, value);
      if (journals.size > MAX_CACHE) journals.delete(journals.keys().next().value);
    }
    return value;
  };
  function remember(id, value) {
    cache.delete(id); cache.set(id, value);
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  }
  async function messageIndex(id, messageId) {
    const hash = digest(messageId);
    return path.join(root, 'message-index', id, hash.slice(0, 2), `${hash}.json`);
  }
  async function indexMessages(id, frame) {
    for (const message of frame.body.messages ?? []) {
      const file = await messageIndex(id, message.messageId);
      const index = { messageId: message.messageId, seq: frame.seq, frameHash: frame.hash };
      try {
        const prior = JSON.parse(await readFileBounded(file, 1024));
        if (JSON.stringify(prior) !== JSON.stringify(index)) throw journalError('CONFLICT', 'Conflicting durable message index');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await publishFile(file, JSON.stringify(index));
      }
    }
  }
  async function evidenceIndex(id, evidenceId) {
    return path.join(root, 'evidence-index', id, evidenceId.slice(0, 2), `${evidenceId}.json`);
  }
  async function indexEvidence(id, frame) {
    if (!frame.body.evidenceId) return;
    const file = await evidenceIndex(id, frame.body.evidenceId);
    const value = { seq: frame.seq, hash: frame.hash };
    try { await publishFile(file, JSON.stringify(value)); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (JSON.stringify(JSON.parse(await readFileBounded(file, 1024))) !== JSON.stringify(value)) throw journalError('CONFLICT', 'Evidence index conflict');
    }
  }
  function apply(state, frame) {
    const body = frame.body;
    if (body.kind === 'record') {
      state.record = { ...metadata(body.meta), messages: [...(state.record?.messages ?? []), ...(body.messages ?? [])],
        activity: [...(state.record?.activity ?? []), ...(body.activity ?? [])] };
      state.totalMessages += (body.messages ?? []).length;
      state.totalActivity += (body.activity ?? []).length;
      state.createdAt ??= body.messages?.[0]?.createdAt;
      state.objective ??= objectiveExcerpt(body.messages?.find((message) => message.actor !== 'agent')?.text);
      if (body.legacyDigest) state.legacyDigest = body.legacyDigest;
      trimProjection(state.record); validateRecord(state.record);
    } else if (body.kind === 'migration-activity') {
      state.totalActivity += body.activity.length;
      state.record.activity.push(...body.activity); trimProjection(state.record); validateRecord(state.record);
    }
    if (body.kind === 'chunk' || body.kind === 'turn-final') {
      requireId(body.promptMessageId, 'prompt message');
      // Core job IDs are protocol identities (coreInstanceId:job-N), not file names.
      // Keep the stricter child/message path validators unchanged.
      requireId(body.jobId, 'job ID', /^[A-Za-z0-9:._-]{1,256}$/);
      if (!state.record.messages.some((m) => m.messageId === body.promptMessageId && m.actor !== 'agent')) throw journalError('CONFLICT', 'Output does not name an owner prompt');
      if (state.output?.promptMessageId !== body.promptMessageId) state.output = {
        promptMessageId: body.promptMessageId, jobId: body.jobId, lastOrdinal: -1, bytes: 0, preview: '', partial: true,
      };
      if (state.output.jobId !== body.jobId || state.output.finalObserved === true) throw journalError('CONFLICT', 'Output identity/finality conflict');
      if (body.kind === 'chunk') {
        if (!Array.isArray(body.fragments) || !body.fragments.length || body.fragments.length > 8192) throw journalError('INVALID_INPUT', 'Invalid output fragment batch');
        for (const fragment of body.fragments) {
          if (fragment.ordinal !== state.output.lastOrdinal + 1 || typeof fragment.text !== 'string' ||
              Buffer.byteLength(fragment.text) > 32 * 1024 || digest(fragment.text) !== fragment.sha256) throw journalError('CONFLICT', 'Output fragment identity/digest mismatch');
          state.output.lastOrdinal = fragment.ordinal; state.output.bytes += Buffer.byteLength(fragment.text);
          if (state.output.bytes > 16 * 1024 * 1024) throw journalError('HISTORY_FULL', 'Output turn bound exceeded');
          state.output.preview = (state.output.preview + fragment.text).slice(-8000);
        }
      } else {
        if (typeof body.complete !== 'boolean' || !/^[a-f0-9]{64}$/.test(body.sha256 ?? '') ||
            (state.output.lastOrdinal >= 0 && (body.fragments !== state.output.lastOrdinal + 1 || body.bytes !== state.output.bytes))) throw journalError('CONFLICT', 'Final output does not match durable fragment count/length');
        state.output.partial = !body.complete; state.output.finalObserved = true;
        state.output.sha256 = body.sha256; state.output.finalMessageId = body.finalMessageId;
      }
    }
    if (body.kind === 'turn-failure') {
      requireId(body.promptMessageId, 'prompt message');
      if (body.jobId !== null) requireId(body.jobId, 'job ID', /^[A-Za-z0-9:._-]{1,256}$/);
      const diagnostic = body.diagnostic;
      const diagnosticKeys = Object.keys(diagnostic ?? {}).filter(key => key !== 'agentSignals').sort().join(',');
      if (!state.record.messages.some((m) => m.messageId === body.promptMessageId && m.actor !== 'agent') ||
          !diagnostic || typeof diagnostic !== 'object' || Array.isArray(diagnostic) ||
          !['cleanupComplete,completeness,detail,outcome,reason,sessionClosed',
            'cleanupComplete,completeness,detail,outcome,reason,sessionClosed,sessionRetained']
            .includes(diagnosticKeys) ||
          (Object.hasOwn(diagnostic, 'agentSignals') && !validAgentSignals(diagnostic.agentSignals)) ||
          !['outcome','completeness','reason'].every((key) => /^[A-Z][A-Z0-9_]{1,63}$/.test(diagnostic[key] ?? '')) ||
          typeof diagnostic.sessionClosed !== 'boolean' || typeof diagnostic.cleanupComplete !== 'boolean' ||
          (diagnostic.sessionRetained !== undefined && typeof diagnostic.sessionRetained !== 'boolean') ||
          typeof diagnostic.detail !== 'string' || !/^(?:; phase=(?:session\/new|session\/prompt|authenticate|initialize); deadline=(?:idle|absolute|cancel|none); updates=(?:unknown|\d{1,5}); replay=unsafe)?(?:; cause=[a-z][a-z0-9-]{1,47})?(?:; exit=(?:SIG[A-Z0-9]{1,12}|\d{1,3}))?$/.test(diagnostic.detail)) {
        throw journalError('INVALID_INPUT', 'Invalid bounded turn failure evidence');
      }
      state.failure = { promptMessageId: body.promptMessageId, jobId: body.jobId, diagnostic };
    }
    if (body.kind === 'checkpoint') state.checkpoint = body.checkpoint;
    if (body.projectionDigest) {
      if (digest(JSON.stringify(projectionValue(state))) !== body.projectionDigest) throw journalError('STORE_CORRUPT', 'Projection digest mismatch');
      state.checkpointSeq = frame.seq; state.checkpointHash = frame.hash;
    }
    state.seq = frame.seq; state.hash = frame.hash;
  }
  async function publishProjection(state) {
    const value = { schema: 2, childId: state.record.childId, parentTaskId: state.record.parentTaskId,
      seq: state.checkpointSeq, hash: state.checkpointHash, ...projectionValue(state) };
    await publishFile(pointer(state.record.childId), JSON.stringify(value), { replace: true });
  }
  async function importLegacy(id, raw, legacy) {
    validateRecord(legacy);
    if (legacy.childId !== id) throw journalError('STORE_CORRUPT', 'Legacy child identity mismatch');
    const hash = digest(raw);
    const migrations = path.join(root, 'migration');
    await safeDirectory(migrations);
    // Only incomplete stages for this exact unchanged legacy input are ours
    // to retry. They are never an alternative source of committed history.
    for (const name of await fs.readdir(migrations)) {
      if (name.slice(0, -37) !== id || name.at(-37) !== '-' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(name.slice(-36))) continue;
      const old = path.join(migrations, name);
      const stat = await fs.lstat(old);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw journalError('STORE_CORRUPT', 'Unsafe migration stage');
      let marker;
      try { marker = JSON.parse(await readFileBounded(path.join(old, 'migration.json'), 1024)); }
      catch (error) { if (error.code === 'ENOENT') throw journalError('MIGRATION_FAILED', `Unidentified stage requires inspection: ${old}`); throw error; }
      if (marker.childId !== id || marker.legacyDigest !== hash) throw journalError('MIGRATION_FAILED', 'Migration input changed; preserved stage needs inspection');
      await fs.rm(old, { recursive: true }); await syncDirectory(migrations);
    }
    const stagedRoot = path.join(migrations, `${id}-${randomUUID()}`);
    await safeDirectory(stagedRoot);
    await publishFile(path.join(stagedRoot, 'migration.json'), JSON.stringify({ childId: id, legacyDigest: hash }));
    const stage = createChildJournal({ rootDir: stagedRoot, childId: id });
    const meta = metadata(legacy);
    // Each migration frame remains page-readable. Activity always follows the
    // message it references; original timestamps remain unchanged.
    let first = true;
    const stagedState = { seq: 0, totalMessages: 0, totalActivity: 0, record: null };
    async function stageBody(body) {
      apply(stagedState, { seq: stagedState.seq + 1, body });
      body.projectionDigest = digest(JSON.stringify(projectionValue(stagedState)));
      return stage.append(body);
    }
    for (const message of legacy.messages) {
      await stageBody({ kind: 'record', meta, messages: [message], activity: [], ...(first ? { legacyDigest: hash } : {}) });
      first = false;
    }
    for (let offset = 0; offset < (legacy.activity ?? []).length; offset += 64) {
      await stageBody({ kind: 'migration-activity', activity: legacy.activity.slice(offset, offset + 64) });
    }
    const head = await stage.recover();
    let count = 0; const messageDigest = []; const activityDigest = [];
    for (let seq = 1; seq <= head.seq; seq++) {
      const frame = await stage.readEntry(seq);
      for (const message of frame.body.messages ?? []) { count++; messageDigest.push(digest(JSON.stringify(message))); }
      for (const entry of frame.body.activity ?? []) activityDigest.push(digest(JSON.stringify(entry)));
    }
    if (count !== legacy.messages.length || digest(messageDigest.join('')) !== digest(legacy.messages.map((message) => digest(JSON.stringify(message))).join(''))) throw journalError('MIGRATION_FAILED', 'Legacy message verification failed');
    if (digest(activityDigest.join('')) !== digest((legacy.activity ?? []).map((entry) => digest(JSON.stringify(entry))).join(''))) throw journalError('MIGRATION_FAILED', 'Legacy activity verification failed');
    await safeDirectory(path.join(root, 'legacy-archive'));
    const archive = path.join(root, 'legacy-archive', `${id}-${hash}.json`);
    try { await publishFile(archive, raw); } catch (error) {
      if (error.code !== 'EEXIST' || digest(await readFileBounded(archive, 160 * 1024 * 1024)) !== hash) throw error;
    }
    await safeDirectory(path.join(root, 'history'));
    await fs.rename(path.join(stagedRoot, 'history', id), path.join(root, 'history', id));
    await syncDirectory(path.join(root, 'history'));
    // Original v1 file stays in place until loadState publishes its verified
    // v2 projection. Crash here is reconciled by matching the legacy digest.
  }
  async function loadState(id) {
    requireId(id, 'childId');
    await safeDirectory(path.join(root, 'children'));
    let parsed; let raw;
    try { raw = await readFileBounded(pointer(id), 160 * 1024 * 1024); parsed = JSON.parse(raw); }
    catch (error) { if (error.code === 'ENOENT') throw journalError('NOT_FOUND', `Unknown child: ${id}`); throw error; }
    const log = journal(id);
    let head = await log.head();
    if (parsed.schema !== 2) {
      validateRecord(parsed);
      if (!head.seq) { await importLegacy(id, raw, parsed); head = await log.recover(); }
      const first = await log.readEntry(1);
      if (first.body.legacyDigest !== digest(raw)) throw journalError('STORE_CORRUPT', 'Legacy record changed during migration');
    }
    let state = cache.has(id) ? structuredClone(cache.get(id)) : null;
    if (state && state.seq === head.seq && state.hash !== head.hash) throw journalError('STORE_CORRUPT', 'Cached child head changed');
    if (!state || state.seq > head.seq) {
      state = { seq: 0, totalMessages: 0, totalActivity: 0, record: null };
      if (parsed.schema === 2) {
        if (parsed.childId !== id || !Number.isSafeInteger(parsed.seq) || parsed.seq < 1 || parsed.seq > head.seq) throw journalError('STORE_CORRUPT', 'Invalid projection head');
        const frame = await log.readEntry(parsed.seq);
        if (frame.hash !== parsed.hash) throw journalError('STORE_CORRUPT', 'Projection diverges from journal');
        validateRecord(parsed.record);
        const value = projectionValue(parsed);
        if (digest(JSON.stringify(value)) !== frame.body.projectionDigest) throw journalError('STORE_CORRUPT', 'Projection bytes do not match committed digest');
        state = { ...value, seq: parsed.seq, hash: parsed.hash, checkpointSeq: parsed.seq, checkpointHash: parsed.hash };
      }
    }
    for (let seq = state.seq + 1; seq <= head.seq; seq++) {
      const frame = await log.readEntry(seq);
      if (state.seq && frame.prev !== state.hash) throw journalError('STORE_CORRUPT', 'Checkpoint replay chain mismatch');
      apply(state, frame);
      await indexMessages(id, frame); await indexEvidence(id, frame);
    }
    if (!state.record) throw journalError('STORE_CORRUPT', 'Missing record genesis');
    if (state.record.childId !== id) throw journalError('STORE_CORRUPT', 'Journal record identity mismatch');
    if (parsed.schema !== 2 || parsed.seq !== state.checkpointSeq) await publishProjection(state);
    remember(id, state);
    return state;
  }
  async function save(record) {
    const id = record.childId;
    let previous = cache.get(id);
    if (!previous) {
      try { previous = await loadState(id); } catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
    }
    if (previous) {
      for (const key of ['parentTaskId','agentKind','targetMode','projectRoot','modelId','effortId','originTurnId']) {
        if (JSON.stringify(previous.record[key]) !== JSON.stringify(record[key])) throw journalError('CONFLICT', `Immutable child field changed: ${key}`);
      }
      if (previous.record.binding && JSON.stringify(previous.record.binding) !== JSON.stringify(record.binding)) throw journalError('CONFLICT', 'Immutable provider binding changed');
    }
    const messages = record.messages.filter((message) => !previous?.record.messages.some((prior) => prior.messageId === message.messageId));
    const priorActivity = new Set((previous?.record.activity ?? []).map((entry) => JSON.stringify(entry)));
    const activity = (record.activity ?? []).filter((entry) => !priorActivity.has(JSON.stringify(entry)));
    const log = journal(id);
    const meta = metadata(record);
    // Keep timestamps even when an oversized reply is omitted from the bounded
    // text projection. Historical checkpoints without this metadata stay unknown.
    if (messages.length) meta.messageTiming = messageTiming(messages, previous?.record.messageTiming);
    const body = { kind: 'record', meta, messages, activity };
    const candidate = previous ? structuredClone(previous) : { seq: 0, totalMessages: 0, totalActivity: 0, record: null };
    // Validate the complete bounded state BEFORE publishing irreversible history.
    apply(candidate, { seq: candidate.seq + 1, body });
    body.projectionDigest = digest(JSON.stringify(projectionValue(candidate)));
    const ack = await log.append(body);
    const frame = await log.readEntry(ack.seq);
    candidate.seq = ack.seq; candidate.hash = ack.hash;
    candidate.checkpointSeq = ack.seq; candidate.checkpointHash = ack.hash;
    await indexMessages(id, frame); await publishProjection(candidate); remember(id, candidate);
  }
  const legacy = createLegacyStore({ rootDir: root, storageBackend: {
    load: async (id) => structuredClone((await loadState(id)).record), save,
  } });
  const locked = (fn) => (args) => withJournalLock(root, () => fn(args));
  async function appendMessage(args) {
    await loadState(args.childId);
    try {
      const ref = JSON.parse(await readFileBounded(await messageIndex(args.childId, args.messageId), 1024));
      const frame = await journal(args.childId).readEntry(ref.seq);
      const message = frame.body.messages?.find((item) => item.messageId === args.messageId);
      if (!message || ref.messageId !== args.messageId || frame.hash !== ref.frameHash) throw journalError('STORE_CORRUPT', 'Invalid message index');
      if (message.actor !== args.actor || message.text !== args.text) throw journalError('CONFLICT', 'Conflicting duplicate message ID');
      return { childId: args.childId, messageId: args.messageId, deduplicated: true };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return legacy.appendMessage(args);
  }
  async function read(args) {
    const result = await legacy.read(args); const state = cache.get(args.childId);
    return { child: { ...result.child, totalMessages: state.totalMessages,
      objective: state.objective, totalActivity: state.totalActivity, historyTruncated: state.totalMessages > result.child.messages.length,
      historyHead: { seq: state.seq, hash: state.hash },
      ...(state.output ? { durableOutput: state.output } : {}),
      ...(state.failure ? { lastFailure: state.failure } : {}),
      ...(state.checkpoint ? { recoveryCheckpoint: state.checkpoint } : {}) } };
  }
  async function list({ parentTaskId }) {
    if (typeof parentTaskId !== 'string' || !/^[A-Za-z0-9:._-]{1,256}$/.test(parentTaskId)) throw journalError('INVALID_INPUT', 'Invalid parent identity');
    await safeDirectory(path.join(root, 'children')); const children = [];
    for (const name of await fs.readdir(path.join(root, 'children'))) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      const state = await loadState(id);
      if (state.record.parentTaskId === parentTaskId) children.push({ ...childSummary(state.record), createdAt: state.createdAt,
        messageTiming: state.record.messageTiming ?? null });
    }
    return { children: children.sort((a, b) => a.childId.localeCompare(b.childId)) };
  }
  const api = { create: locked(legacy.create), appendMessage: locked(appendMessage), read: locked(read), list: locked(list) };
  for (const method of ['recordActivity','setBinding','setStatus','setProgress','setWorktree','setWorktreeState']) api[method] = locked(legacy[method]);
  api.readHistory = locked(async ({ childId, ...bounds }) => { await loadState(childId); return journal(childId).readPage(bounds); });
  api.appendEvidence = locked(async ({ childId, kind, ...body }) => {
    if (!['chunk','turn-final','turn-failure','checkpoint','cleanup-proof','lease','lease-end'].includes(kind)) throw journalError('INVALID_INPUT', 'Unknown evidence kind');
    const state = await loadState(childId); const log = journal(childId);
    const payload = { kind, ...body }; payload.evidenceId = digest(JSON.stringify(payload));
    try {
      const prior = JSON.parse(await readFileBounded(await evidenceIndex(childId, payload.evidenceId), 1024));
      const frame = await log.readEntry(prior.seq);
      if (frame.hash !== prior.hash || frame.body.evidenceId !== payload.evidenceId) throw journalError('STORE_CORRUPT', 'Invalid evidence index');
      return { seq: prior.seq, hash: prior.hash, durable: true, deduplicated: true };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const candidate = structuredClone(state);
    apply(candidate, { seq: state.seq + 1, body: payload });
    payload.projectionDigest = digest(JSON.stringify(projectionValue(candidate)));
    const ack = await log.append(payload); const frame = await log.readEntry(ack.seq);
    candidate.seq = ack.seq; candidate.hash = ack.hash; candidate.checkpointSeq = ack.seq; candidate.checkpointHash = ack.hash;
    await indexEvidence(childId, frame); await publishProjection(candidate); remember(childId, candidate); return ack;
  });
  api.putArtifact = locked(async ({ childId, content }) => { await loadState(childId); return journal(childId).putArtifact(content); });
  api.readArtifact = locked(async ({ childId, ...ref }) => { await loadState(childId); return journal(childId).readArtifact(ref); });
  return Object.freeze(api);
}
