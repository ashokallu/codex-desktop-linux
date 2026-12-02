import { createHmac, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { qwenAssignmentPermission } from './host-assignment-qwen-permission.mjs';

// Source-only call correlation. The caller supplies a host-owned job lease
// and a separately authenticated peer lease; neither the model's IDs nor a
// matching permission event authenticates the peer. This is not a transport.
const PREFIX = 'mcp__codex-assignment__';
const TOOLS = new Set(['task_assignment_read', 'task_assignment_report']);
const MAX_PENDING = 64, TTL_MS = 10000;
const ID = /^[a-f0-9]{32}$/u;
const name = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value);
function check(callback) {
  if (typeof callback !== 'function') throw Error('witness unavailable');
  const value = callback();
  if (value !== undefined && value !== true) {
    if (value && typeof value.then === 'function') Promise.resolve(value).catch(() => {});
    throw Error('witness unavailable');
  }
}
function canonical(value) {
  return JSON.stringify(value, (_key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
}

export function createAssignmentWitnessLedger({ binding, assertJobCurrent, now = () => performance.now() }) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding) ||
      Object.keys(binding).some(key => !['profile', 'parentTask', 'childId', 'assignmentId', 'assignmentRevision',
        'jobGeneration', 'jobId', 'sessionId'].includes(key)) ||
      ![binding.profile, binding.parentTask, binding.childId, binding.jobId, binding.sessionId].every(name) ||
      typeof binding.assignmentId !== 'string' || !ID.test(binding.assignmentId) ||
      !Number.isSafeInteger(binding.assignmentRevision) || binding.assignmentRevision < 1 ||
      !Number.isSafeInteger(binding.jobGeneration) || binding.jobGeneration < 1 ||
      typeof assertJobCurrent !== 'function' || typeof now !== 'function')
    throw Error('invalid witness binding');
  const identity = Object.freeze({ ...binding });
  const key = randomBytes(32), pending = new Set(), approved = new Set();
  let retired = false, lastTime = 0;
  function current() {
    if (retired) throw Error('witness retired');
    check(() => assertJobCurrent(identity));
    if (retired) throw Error('witness retired');
  }
  function clock() {
    const value = now();
    if (!Number.isFinite(value) || value < lastTime) throw Error('witness clock unavailable');
    lastTime = value; return value;
  }
  function fingerprint(name, args) {
    const value = canonical({ name, args });
    if (typeof value !== 'string' || Buffer.byteLength(value) > 128 * 1024) throw Error('invalid witness input');
    return createHmac('sha256', key).update(value).digest('hex');
  }
  function expire(at) {
    for (const entry of pending) if (entry.deadline <= at) { entry.active = false; pending.delete(entry); }
  }

  function admit(permission, job, updates) {
    try {
      current(); const at = clock(); expire(at);
      if (job?.jobId !== identity.jobId || job?.sessionId !== identity.sessionId ||
          pending.size >= MAX_PENDING || approved.size >= 8192) return null;
      const decision = qwenAssignmentPermission(permission, job, updates, approved);
      if (!decision) return null;
      const fullName = permission.toolCall._meta.toolName;
      const name = fullName.startsWith(PREFIX) ? fullName.slice(PREFIX.length) : '';
      if (!TOOLS.has(name)) return null;
      const digest = fingerprint(name, permission.toolCall.rawInput);
      // Identical concurrent calls cannot be assigned to a transport request
      // without a call ID supplied by a trusted witness. Refuse the later one.
      if ([...pending].some(entry => entry.active && entry.name === name && entry.digest === digest)) return null;
      pending.add({ name, digest, deadline: at + TTL_MS, active: true, claimed: false });
      return decision;
    } catch { return null; }
  }

  function consume(name, args, peerLease) {
    try {
      current(); const at = clock(); expire(at);
      if (!TOOLS.has(name) || !peerLease || typeof peerLease.assertCurrent !== 'function') return null;
      check(() => peerLease.assertCurrent(identity));
      const digest = fingerprint(name, args);
      const matches = [...pending].filter(entry => entry.active && !entry.claimed && entry.name === name && entry.digest === digest);
      if (matches.length !== 1) return null;
      const entry = matches[0]; entry.claimed = true;
      const lease = { assertCurrent() {
        current(); check(() => peerLease.assertCurrent(identity));
        if (!entry.active || clock() >= entry.deadline) throw Error('witness expired');
      }, release() { entry.active = false; pending.delete(entry); } };
      if (typeof peerLease.verifyCurrent === 'function') lease.verifyCurrent = async () => {
        lease.assertCurrent();
        const result = await peerLease.verifyCurrent();
        if (result !== undefined && result !== true) throw Error('witness unavailable');
        lease.assertCurrent();
      };
      return Object.freeze(lease);
    } catch { return null; }
  }

  function retire() { retired = true; for (const entry of pending) entry.active = false; pending.clear(); }
  return Object.freeze({ admit, consume, retire });
}
