// Shared pure demand contract. Canonical source: shipped council-demand.mjs.
// Host config/continuity and the shipped resolver consume checked identical copies;
// ranking and assignment planning stay in council-round. Unknown is not empty, and a populated unavailable
// council is not a Main producer exception.
export const COUNCIL_ROLE_NAMES = Object.freeze([
  "investigator", "planner", "architect", "workhorse", "critic", "code-reviewer",
]);

// The Pi API-key adapter owns one billing turn per provider, across that
// provider's models and efforts. This is a planning ceiling for this known
// adapter, not evidence of an upstream provider limit or live availability.
// A contract test compares this list with the host's provider registry.
export const PI_API_KEY_SERIAL_PROVIDERS = Object.freeze([
  "deepseek", "xiaomi-token-plan-sgp", "kimi-coding", "minimax", "qwen-token-plan",
]);
const piSerialProviders = new Set(PI_API_KEY_SERIAL_PROVIDERS);
const exactSeatKey = seat => JSON.stringify([seat?.agent, seat?.model, seat?.["reasoning-effort"]]);

export function seatConcurrencyKey(seat) {
  if (seat?.agent !== "pi" || typeof seat.model !== "string") return null;
  const slash = seat.model.indexOf("/");
  const provider = slash > 0 ? seat.model.slice(0, slash) : null;
  return piSerialProviders.has(provider) ? `pi-api-key:${provider}` : null;
}

// Preserve assignment order and identity. A later non-conflicting seat may
// fill a wave, while a repeated exact seat or Pi provider waits for the next.
export function scheduleDemandWaves(seats, { capacity } = {}) {
  if (!Array.isArray(seats) || !Number.isSafeInteger(capacity) || capacity < 0 || (capacity === 0 && seats.length > 0))
    throw new TypeError("demand waves need nonnegative capacity, positive when seats are assigned");
  let pending = [...seats];
  const waves = [];
  while (pending.length) {
    const wave = [], remainder = [], usedSeats = new Set(), usedProviders = new Set();
    for (const seat of pending) {
      const key = exactSeatKey(seat), provider = seatConcurrencyKey(seat);
      if (wave.length >= capacity || usedSeats.has(key) || (provider !== null && usedProviders.has(provider))) {
        remainder.push(seat); continue;
      }
      wave.push(seat); usedSeats.add(key); if (provider !== null) usedProviders.add(provider);
    }
    waves.push(wave); pending = remainder;
  }
  return waves;
}

export function classifyDeclaredCouncil(config) {
  if(config?.ok!==true || !config.roles || COUNCIL_ROLE_NAMES.some(role=>!Array.isArray(config.roles[role]?.seats)))
    return {state:"unknown",mainMayExecute:false,held:true,reason:"missing, invalid or unknown council configuration"};
  const seats=COUNCIL_ROLE_NAMES.reduce((n,role)=>n+config.roles[role].seats.length,0);
  return seats ? {state:"populated",mainMayExecute:false,held:false,reason:"populated declaration; eligibility is separate"}
    : {state:"empty",mainMayExecute:true,held:false,reason:"valid declaration has zero seats across all roles"};
}

export function classifyEffectiveCouncil(config, resolved = null) {
  const declared=classifyDeclaredCouncil(config);
  if(declared.state!=="populated")return declared;
  if (!resolved?.roles) return {state:"unknown",mainMayExecute:false,held:true,reason:"eligibility snapshot missing"};
  const eligible = resolved?.roles
    ? COUNCIL_ROLE_NAMES.reduce((count, role) => count + (resolved.roles[role]?.availableCount ?? 0), 0)
    : null;
  if (eligible === 0) {
    return { state: "populated-unavailable", mainMayExecute: false, held: true,
      reason: "populated council has no eligible available seat" };
  }
  return { state: "populated", mainMayExecute: false, held: false, reason: "populated council", eligible };
}

export function demandWaves(eligibleSeats, { required, capacity, width, independent=true }) {
  if (!Number.isSafeInteger(required) || required < 0) return { ok: false, reason: "required coverage is invalid" };
  if (!Number.isSafeInteger(capacity) || capacity < 1) return { ok: false, reason: "capacity ceiling is invalid" };
  if (!Number.isSafeInteger(width) || width < 1) return { ok: false, reason: "width ceiling is invalid" };
  const pool = eligibleSeats.slice(0, width);
  if (required>0 && (pool.length===0 || independent && pool.length < required)) {
    return { ok: false, held: true, reason: "eligible coverage is short of required demand",
      required, eligible: pool.length, capacity, assigned: [], waves: [] };
  }
  const assigned = independent?pool.slice(0,required):Array.from({length:required},(_,i)=>pool[i%pool.length]);
  capacity=Math.min(capacity,Math.max(1,pool.length));
  const waves = scheduleDemandWaves(assigned,{capacity});
  return { ok: true, held: false, required, eligible: pool.length, capacity, assigned, waves };
}

// Explain the join without probing a provider or treating cached evidence as
// dispatch authority. The caller supplies only task-bound child observations.
export function explainCouncilSeats(roles, grants, observations, children, now=Date.now()) {
  return Object.fromEntries(Object.entries(roles).map(([role,block])=>[role,block.seats.map(seat=>{
    const grant=grants.find(g=>g.kind===seat.agent&&g.modelId===seat.model&&g.effortId===seat['reasoning-effort']);
    const observation=observations[seat.agent];
    const cacheCurrent=!!observation&&Number.isFinite(observation.observedAt)&&now>=observation.observedAt&&now-observation.observedAt<=30000;
    const matches=!!grant&&cacheCurrent&&observation.ready?.eligible===true&&observation.ready.catalogRevision===grant.catalogRevision&&observation.ready.runtimeRevision===grant.runtimeRevision;
    const matchingChildren=children.filter(c=>c.agentKind===seat.agent&&c.modelId===seat.model&&c.effortId===seat['reasoning-effort']);
    const busy=matchingChildren.filter(c=>c.busy===true).map(c=>c.childId);
    const idle=matchingChildren.filter(c=>c.healthyIdle===true).map(c=>c.childId);
    return {seat,granted:!!grant,readinessObservation:matches?'matching-observation':'unknown',observedAt:observation?.observedAt??null,
      busyChildIds:busy,idleChildIds:idle,
      reason:!grant?'not in current exact grant':busy.length?'task-owned tuple busy or unreconciled':
        matches?'candidate; host rechecks readiness at dispatch':'readiness not recently observed; this is not a rejection',
      readinessCheck:'required-at-dispatch'};
  })]));
}
