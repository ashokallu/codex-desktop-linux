"use strict";

// The session-aware ACP slash menu for a session's follow-up composer.
//
// The factory is injected into the activity bundles as it is, so it carries
// no imports and stays self-contained. It consumes the host's
// session-scoped slash command catalog (fed by `available_commands_update`)
// and is capability-scoped to the adapters observed publishing that update.
// Selecting an item fills the composer only; the session's normal Send or
// Queue follow-up control still owns dispatch. Commands and their input
// hints always belong to the exact session the composer targets, and a
// changed session binding discards the previous list.

function acpSlashMenuFactory() {
  "use strict";

  // Keep in sync with SLASH_COMMAND_AGENT_KINDS in host-slash-commands.mjs;
  // the renderer cannot import the host helper, so the tests pin both lists.
  var SLASH_KINDS = ["opencode", "pi", "mcode"];
  var MAX_COMMANDS = 256;
  var NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
  var MAX_MENU_ROWS = 12;

  function kindAdmitted(kind) {
    return typeof kind === "string" && SLASH_KINDS.indexOf(kind) !== -1;
  }

  // "/review" keeps typing the name; "/review " has chosen it and started the
  // input; the input hint shows only while no input has been provided yet.
  function queryFromText(text) {
    if (typeof text !== "string" || text.charAt(0) !== "/") {
      return { open: false, query: "", name: null, input: null };
    }
    var open = /^[^\s]*$/.test(text);
    if (open) return { open: true, query: text.slice(1), name: null, input: null };
    var chosen = /^\/([A-Za-z0-9._-]*)(?:\s([\s\S]*))?$/.exec(text);
    return { open: false, query: "", name: chosen ? chosen[1] : null,
      input: chosen && chosen[2] !== undefined ? chosen[2] : null };
  }

  function matchQuery(commands, query) {
    var rows = Array.isArray(commands) ? commands : [];
    var needle = typeof query === "string" ? query.toLowerCase() : "";
    var matched = [];
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      if (!row || typeof row.name !== "string") continue;
      if (needle && row.name.toLowerCase().indexOf(needle) !== 0) continue;
      matched.push(row);
    }
    // The runtime's published order is its own ranking; keep it.
    return matched.slice(0, MAX_MENU_ROWS);
  }

  function fillValue(command) {
    return command && typeof command.name === "string" ? "/" + command.name + " " : "";
  }

  function normalizeRows(value) {
    if (!Array.isArray(value) || value.length > MAX_COMMANDS) return null;
    var rows = [];
    for (var i = 0; i < value.length; i += 1) {
      var row = value[i];
      if (!row || typeof row !== "object") return null;
      var name = typeof row.name === "string" ? row.name : null;
      var description = typeof row.description === "string" ? row.description : null;
      var hint = typeof row.hint === "string" ? row.hint : null;
      if (name === null || description === null || hint === null || !NAME_PATTERN.test(name) ||
          description.length > 1024 || hint.length > 256) return null;
      rows.push({ name: name, description: description, hint: hint });
    }
    return rows;
  }

  function textOf(textarea) {
    return typeof textarea.value === "string" ? textarea.value : "";
  }

  function dispatchInput(textarea) {
    try {
      if (typeof Event === "function") textarea.dispatchEvent(new Event("input", { bubbles: true }));
    } catch (_) { /* A stale composer node keeps its text; nothing is sent. */ }
  }

  function attach(options) {
    options = options === null || typeof options !== "object" ? {} : options;
    var textarea = options.textarea;
    if (!textarea || typeof textarea.addEventListener !== "function") return null;
    var context = typeof options.context === "function" ? options.context : null;
    var hostOf = typeof options.host === "function" ? options.host : function () {
      return typeof globalThis !== "undefined" ? globalThis.__codexLinuxAcpTaskUiBridge : null;
    };

    var state = {
      destroyed: false, open: false, dismissed: false, lastQuery: null,
      highlight: -1, rows: [], commands: [],
      // `revision` tracks the host's last adopted publication; the host
      // counts publications from one and answers revision zero before the
      // first announcement, so -1 means "no publication adopted yet" and a
      // zero answer is never cached. Keep in sync with the revision
      // semantics of the catalog in host-slash-commands.mjs.
      sessionId: null, revision: -1, fetchSeq: 0,
      identity: null, menu: null, hint: null,
    };

    function readContext() {
      var value = context ? context() : null;
      if (!value || typeof value.conversationId !== "string" || !value.conversationId ||
          typeof value.childId !== "string" || !value.childId ||
          !kindAdmitted(value.agentKind)) return null;
      return { conversationId: value.conversationId, childId: value.childId, agentKind: value.agentKind };
    }

    // The exact child identity of a binding: two bindings name the same
    // composer target only when conversation, child and agent all match.
    function sameBinding(a, b) {
      return a !== null && b !== null &&
        a.conversationId === b.conversationId &&
        a.childId === b.childId && a.agentKind === b.agentKind;
    }

    // Any identity change is a binding change to this composer: the old
    // session's commands and hints are discarded, never carried over. The
    // invalidation is synchronous with the observation of the switch, so a
    // later fetch or render can never surface the previous child's rows.
    function adoptContext(value) {
      if (sameBinding(value, state.identity)) return true;
      // Nothing is bound and nothing is observed, so nothing can be stale.
      if (value === null && state.identity === null) return false;
      closeMenu();
      state.identity = value;
      state.rows = [];
      state.commands = [];
      state.sessionId = null;
      state.revision = -1;
      state.dismissed = false;
      state.lastQuery = null;
      state.fetchSeq += 1;
      if (state.menu) {
        if (typeof state.menu.replaceChildren === "function") state.menu.replaceChildren();
        else state.menu.textContent = "";
      }
      if (state.hint) { state.hint.textContent = ""; state.hint.hidden = true; }
      return value !== null;
    }

    function ensureNodes() {
      if (state.menu !== null || typeof document === "undefined" || !document ||
          typeof document.createElement !== "function") return;
      var parent = textarea.parentNode;
      if (!parent || typeof parent.appendChild !== "function") return;
      var menu = document.createElement("div");
      menu.setAttribute("data-acp-slash-menu", "");
      menu.setAttribute("role", "listbox");
      menu.style.cssText = "position:absolute;z-index:30;max-width:min(420px,90vw);" +
        "background:Canvas;color:CanvasText;border:1px solid color-mix(in srgb,currentColor 28%,transparent);" +
        "border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.18);padding:4px;font:inherit";
      menu.hidden = true;
      var hint = document.createElement("p");
      hint.setAttribute("data-acp-slash-hint", "");
      hint.style.cssText = "margin:4px 0 0;font-size:.82em;opacity:.85";
      hint.hidden = true;
      if (typeof parent.insertBefore === "function" && textarea.nextSibling !== undefined) {
        parent.insertBefore(menu, textarea.nextSibling);
        parent.insertBefore(hint, menu.nextSibling !== undefined ? menu.nextSibling : null);
      } else {
        parent.appendChild(menu);
        parent.appendChild(hint);
      }
      state.menu = menu;
      state.hint = hint;
    }

    function closeMenu() {
      state.open = false;
      state.highlight = -1;
      if (state.menu) state.menu.hidden = true;
    }

    function renderMenu(parsed) {
      ensureNodes();
      if (!state.menu) return;
      state.rows = parsed.open ? matchQuery(state.commands, parsed.query) : [];
      if (state.highlight >= state.rows.length) state.highlight = -1;
      state.menu.replaceChildren ? state.menu.replaceChildren() : (state.menu.textContent = "");
      for (var i = 0; i < state.rows.length; i += 1) {
        (function (row, index) {
          var item = document.createElement("div");
          item.setAttribute("role", "option");
          item.setAttribute("data-acp-slash-option", row.name);
          item.setAttribute("aria-selected", index === state.highlight ? "true" : "false");
          item.style.cssText = "padding:5px 8px;border-radius:6px;cursor:pointer" +
            (index === state.highlight ? ";background:color-mix(in srgb,currentColor 12%,transparent)" : "");
          var title = document.createElement("strong");
          title.textContent = "/" + row.name;
          item.appendChild(title);
          if (row.description) {
            var copy = document.createElement("span");
            copy.textContent = " " + row.description;
            item.appendChild(copy);
          }
          if (row.hint) {
            var hint = document.createElement("small");
            hint.textContent = " · " + row.hint;
            hint.setAttribute("data-acp-slash-option-hint", "");
            item.appendChild(hint);
          }
          function choose(event) {
            if (event && typeof event.preventDefault === "function") event.preventDefault();
            select(row);
          }
          item.addEventListener("mousedown", choose);
          item.addEventListener("click", choose);
          state.menu.appendChild(item);
        })(state.rows[i], i);
      }
      // A dismissed popup stays dismissed until the query changes. Nothing
      // polls for commands: the menu refreshes once per reopen and once per
      // valid host revision publication that a fetch observes.
      state.open = parsed.open;
      state.menu.hidden = !(parsed.open && state.rows.length > 0 && !state.dismissed);
    }

    function renderHint(parsed) {
      ensureNodes();
      if (!state.hint) return;
      // The hint belongs to the exact command and shows only while the
      // command's input has not been provided yet.
      var name = parsed.name !== null ? parsed.name : (parsed.open && parsed.query ? parsed.query : null);
      var row = null;
      if (name) {
        for (var i = 0; i < state.commands.length; i += 1) {
          if (state.commands[i].name === name) { row = state.commands[i]; break; }
        }
      }
      var noInputYet = parsed.name !== null ? parsed.input === "" : true;
      var show = row !== null && row.hint && noInputYet;
      state.hint.textContent = show ? row.hint : "";
      state.hint.hidden = !show;
    }

    function update() {
      if (state.destroyed) return;
      // Check the fresh binding before any render: a composer whose selection
      // switched renders nothing of the previous child.
      adoptContext(readContext());
      var parsed = queryFromText(textOf(textarea));
      var queryKey = parsed.open ? parsed.query : null;
      if (queryKey !== state.lastQuery) {
        state.lastQuery = queryKey;
        state.dismissed = false;
      }
      renderMenu(parsed);
      renderHint(parsed);
    }

    function select(row) {
      // A click or Enter can land after the composer's selection switched;
      // the previous child's rows are already invalid and fill nothing.
      adoptContext(readContext());
      if (state.rows.indexOf(row) === -1) return;
      var value = fillValue(row);
      textarea.value = value;
      dispatchInput(textarea);
      if (typeof textarea.focus === "function") { try { textarea.focus(); } catch (_) {} }
      if (typeof textarea.setSelectionRange === "function") {
        try { textarea.setSelectionRange(value.length, value.length); } catch (_) {}
      }
      // Fill only: the user's normal Send or Queue control owns dispatch.
      state.highlight = -1;
      update();
    }

    function fetchCommands() {
      var contextNow = readContext();
      if (state.destroyed || !adoptContext(contextNow)) return Promise.resolve();
      var host = hostOf();
      if (!host || typeof host.sessionSlashCommands !== "function") return Promise.resolve();
      var seq = state.fetchSeq += 1;
      return Promise.resolve().then(function () {
        return host.sessionSlashCommands({
          conversationId: contextNow.conversationId, childId: contextNow.childId });
      }).then(function (value) {
        if (state.destroyed || seq !== state.fetchSeq || !value || value.error) return;
        if (value.childId !== contextNow.childId) return;
        // Check the fresh binding before the first render: a response that
        // completes after the composer's selection switched is dropped, and
        // the observed switch invalidates the old list synchronously.
        var fresh = readContext();
        if (!sameBinding(fresh, contextNow)) { adoptContext(fresh); return; }
        var rows = normalizeRows(value.commands);
        if (rows === null) return;
        var sessionId = typeof value.sessionId === "string" ? value.sessionId : null;
        // Commands without a confirmed session binding are never shown: the
        // menu is scoped to an exact session or it is empty.
        if (sessionId === null && rows.length > 0) return;
        var bindingChanged = state.sessionId !== null && sessionId !== state.sessionId;
        state.sessionId = sessionId;
        state.commands = rows;
        // Only a valid host revision publication marks this list current: the
        // host counts publications from one, so a revision-zero answer (its
        // bind-time empty cache before the first announcement) is never
        // cached and cannot starve a later list.
        if (sessionId !== null && Number.isSafeInteger(value.revision) && value.revision > 0)
          state.revision = value.revision;
        // A changed session binding discards the previous list wholesale;
        // only the new binding's commands remain.
        if (bindingChanged) state.highlight = -1;
        update();
      }).catch(function () { /* The menu degrades to empty; it never fabricates. */ });
    }

    function onInput() {
      // The binding is observed before the fetch decision, so a switched
      // composer refetches instead of trusting the old child's revision.
      adoptContext(readContext());
      var parsed = queryFromText(textOf(textarea));
      // Refresh exactly once per reopen: the query opens again after closing
      // (or after a binding switch reset the menu), or a dismissed menu
      // reopens because the query changed. Keystrokes inside one open query
      // never refetch, and no timer polls.
      var queryKey = parsed.open ? parsed.query : null;
      if (parsed.open &&
          (!state.open || (state.dismissed && queryKey !== state.lastQuery)))
        fetchCommands();
      update();
    }

    function dismissIfOpen() {
      adoptContext(readContext());
      if (!state.open || state.dismissed || !state.rows.length) return false;
      state.dismissed = true;
      state.highlight = -1;
      update();
      return true;
    }

    function consumeKey(event) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
    }

    function onKeydown(event) {
      adoptContext(readContext());
      var parsed = queryFromText(textOf(textarea));
      if (!parsed.open || !state.rows.length) return;
      // Escape permanently dismisses this menu's navigation until the query
      // changes again: while the menu is hidden it intercepts nothing, so
      // Enter and the arrows keep working in the composer.
      if (event.key === "Escape") {
        if (dismissIfOpen()) consumeKey(event);
        return;
      }
      if (state.dismissed) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        consumeKey(event);
        var step = event.key === "ArrowDown" ? 1 : -1;
        // From no highlight, ArrowDown takes the first option and ArrowUp
        // the last one.
        state.highlight = state.highlight === -1
          ? (step === 1 ? 0 : state.rows.length - 1)
          : (state.highlight + step + state.rows.length) % state.rows.length;
        update();
      } else if (event.key === "Enter" && state.highlight >= 0 && state.rows[state.highlight]) {
        consumeKey(event);
        select(state.rows[state.highlight]);
      }
    }

    function onMousedown(event) {
      if (!state.open) return;
      var target = event && event.target;
      // A click in the composer only moves the caret; it never dismisses.
      if (target === textarea) return;
      if (state.menu && target && typeof state.menu.contains === "function" &&
          (state.menu.contains(target) || state.menu === target)) return;
      state.dismissed = true;
      state.highlight = -1;
      update();
    }

    textarea.addEventListener("input", onInput);
    textarea.addEventListener("keydown", onKeydown);
    if (typeof document !== "undefined" && document && typeof document.addEventListener === "function")
      document.addEventListener("mousedown", onMousedown);

    return {
      refresh: function () { return fetchCommands(); },
      sync: function () { adoptContext(readContext()); },
      dismissIfOpen: dismissIfOpen,
      detach: function () {
        if (state.destroyed) return;
        state.destroyed = true;
        closeMenu();
        textarea.removeEventListener("input", onInput);
        textarea.removeEventListener("keydown", onKeydown);
        if (typeof document !== "undefined" && document && typeof document.removeEventListener === "function")
          document.removeEventListener("mousedown", onMousedown);
        if (state.menu && typeof state.menu.remove === "function") state.menu.remove();
        if (state.hint && typeof state.hint.remove === "function") state.hint.remove();
        state.menu = null;
        state.hint = null;
      },
      state: function () {
        return { open: state.open, sessionId: state.sessionId, revision: state.revision,
          commandNames: state.commands.map(function (row) { return row.name; }) };
      },
    };
  }

  return {
    KINDS: SLASH_KINDS.slice(),
    kindAdmitted: kindAdmitted,
    queryFromText: queryFromText,
    matchQuery: matchQuery,
    fillValue: fillValue,
    attach: attach,
  };
}

module.exports = { acpSlashMenuFactory };
