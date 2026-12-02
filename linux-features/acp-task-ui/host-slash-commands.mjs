"use strict";

// Session-scoped ACP slash-command helpers for the shared slash menu.
//
// The ACP `available_commands_update` notification publishes the connected
// runtime's commands and their input hints. The host keeps that catalog per
// exact session binding: a new list replaces the old one wholesale, a
// different session binding discards the previous list, and a released
// session leaves nothing behind. The menu is capability-scoped to the
// adapters observed to publish the update (OpenCode, Pi, MiniMax Code).

// Agent kinds observed publishing `available_commands_update`. Anything not
// listed here never reaches the catalog, so the menu stays empty for it.
export const SLASH_COMMAND_AGENT_KINDS = Object.freeze(["opencode", "pi", "mcode"]);

export const MAX_SLASH_COMMANDS = 256;
const MAX_NAME_LENGTH = 128;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_HINT_LENGTH = 256;
const NAME_PATTERN = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${MAX_NAME_LENGTH - 1}}$`);
// One catalog slot per child session is enough; the map is a safety bound.
const MAX_CATALOG_CHILDREN = 4096;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value, max) {
  return typeof value === "string" ? value.slice(0, max) : null;
}

export function slashCommandAgentKind(kind) {
  return typeof kind === "string" && SLASH_COMMAND_AGENT_KINDS.includes(kind);
}

// Fail-closed normalization of one `available_commands_update`. Like the
// pinned schema's skip-invalid-items semantics, unusable rows are dropped
// rather than guessed at; a malformed envelope is refused as a whole so a
// corrupt update never masquerades as an empty list.
export function normalizeAvailableCommands(update) {
  if (!isRecord(update) || update.sessionUpdate !== "available_commands_update")
    return { ok: false, reason: "not-an-available-commands-update" };
  const raw = update.availableCommands;
  if (!Array.isArray(raw)) return { ok: false, reason: "available-commands-not-an-array" };
  if (raw.length > MAX_SLASH_COMMANDS) return { ok: false, reason: "available-commands-overflow" };
  const commands = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    // Names are identity, never truncated: the pattern bounds them instead.
    const name = typeof entry.name === "string" ? entry.name : null;
    if (name === null || !NAME_PATTERN.test(name) || seen.has(name))
      continue;
    const description = boundedText(entry.description, MAX_DESCRIPTION_LENGTH);
    if (description === null && entry.description !== undefined && entry.description !== null) continue;
    const input = entry.input;
    const hint = isRecord(input) ? boundedText(input.hint, MAX_HINT_LENGTH) : null;
    if (hint === null && isRecord(input) && input.hint !== undefined && input.hint !== null) continue;
    seen.add(name);
    commands.push({
      name,
      description: description ?? "",
      hint: hint ?? "",
    });
  }
  return { ok: true, commands };
}

// The catalog keeps exactly one entry per child: the commands of the session
// binding it was last bound or observed under. Reads require the exact
// current binding, so a rebound session can never serve a predecessor's list.
export function createSlashCommandCatalog() {
  const slots = new Map();

  function prune() {
    while (slots.size > MAX_CATALOG_CHILDREN) slots.delete(slots.keys().next().value);
  }

  return {
    // A published list replaces the previous list for that exact binding.
    observe({ childId, sessionId, update } = {}) {
      if (typeof childId !== "string" || childId === "" ||
          typeof sessionId !== "string" || sessionId === "")
        return { ok: false, reason: "exact-session-binding-required" };
      const normalized = normalizeAvailableCommands(update);
      if (!normalized.ok) return normalized;
      const current = slots.get(childId);
      // A retired binding cannot be repopulated after the host bound a newer
      // session to this child.
      if (current !== undefined && current.sessionId !== sessionId && current.bound === true)
        return { ok: false, reason: "stale-session-binding" };
      slots.delete(childId);
      slots.set(childId, {
        sessionId,
        bound: current?.sessionId === sessionId ? current.bound : false,
        commands: normalized.commands,
        revision: (current?.sessionId === sessionId ? current.revision : 0) + 1,
        observedAt: new Date().toISOString(),
      });
      prune();
      return { ok: true, commands: normalized.commands };
    },

    // The host's session binding is authoritative. Binding a different
    // session discards the previous session's commands.
    bind(childId, sessionId) {
      if (typeof childId !== "string" || childId === "" ||
          typeof sessionId !== "string" || sessionId === "")
        return false;
      const current = slots.get(childId);
      if (current !== undefined && current.sessionId === sessionId) {
        current.bound = true;
        return true;
      }
      slots.delete(childId);
      // The bind-time slot answers revision zero with an empty list: no
      // publication has been observed for this binding yet. Only observe()
      // publishes, counting revisions from one, so readers must never cache
      // a revision-zero answer as a current catalog.
      slots.set(childId, { sessionId, bound: true, commands: [], revision: 0, observedAt: null });
      prune();
      return true;
    },

    read({ childId, sessionId } = {}) {
      const current = typeof childId === "string" && typeof sessionId === "string"
        ? slots.get(childId) : undefined;
      if (current === undefined || current.sessionId !== sessionId)
        return { sessionId: null, commands: [], revision: 0, observedAt: null };
      return {
        sessionId: current.sessionId,
        commands: current.commands.map((command) => ({ ...command })),
        revision: current.revision,
        observedAt: current.observedAt,
      };
    },

    discard(childId) {
      return slots.delete(typeof childId === "string" ? childId : "");
    },
  };
}
