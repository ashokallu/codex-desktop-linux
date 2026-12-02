"use strict";

// This factory is embedded into the upstream settings route at build time.
// The host's Appshot service remains the authority for shortcut registration.
function createAppshotSettings(React, jsx, appshot) {
  const h = jsx.jsx;
  const validState = value => value && typeof value.supported === "boolean" && typeof value.isActive === "boolean" &&
    Object.prototype.hasOwnProperty.call(value, "configuredHotkey") &&
    (value.configuredHotkey === null || typeof value.configuredHotkey === "string");
  const validResumeState = value => value && typeof value.configuredHotkey === "string" &&
    typeof value.isActive === "boolean";
  const styles = {
    page: { maxWidth: 720, margin: "0 auto", padding: "32px 24px", color: "var(--text-token-text-primary, inherit)" },
    title: { fontSize: 24, fontWeight: 650, margin: "0 0 10px" },
    intro: { lineHeight: 1.5, margin: "0 0 28px", color: "var(--text-token-text-secondary, inherit)" },
    section: { borderTop: "1px solid var(--border-token-border-light, #7776)", paddingTop: 22 },
    heading: { fontSize: 16, fontWeight: 650, margin: "0 0 8px" },
    description: { lineHeight: 1.5, margin: "0 0 16px", color: "var(--text-token-text-secondary, inherit)" },
    row: { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "end" },
    label: { display: "flex", flexDirection: "column", gap: 6, flex: "1 1 220px", fontSize: 14 },
    input: { width: "100%", boxSizing: "border-box", minHeight: 38, padding: "8px 10px", border: "1px solid var(--border-token-border-medium, #777)", borderRadius: 8, background: "transparent", color: "inherit" },
    button: { minHeight: 38, padding: "8px 13px", border: "1px solid var(--border-token-border-medium, #777)", borderRadius: 8, background: "transparent", color: "inherit", cursor: "pointer" },
    status: { minHeight: 20, marginTop: 12, fontSize: 13, lineHeight: 1.4, color: "var(--text-token-text-secondary, inherit)" },
  };

  return function AppshotSettings() {
    const [state, setState] = React.useState(null);
    const [shortcut, setShortcut] = React.useState("");
    const [loading, setLoading] = React.useState(true);
    const [busy, setBusy] = React.useState(false);
    const [notice, setNotice] = React.useState("");
    const [resumeState, setResumeState] = React.useState(null);
    const [resumeShortcut, setResumeShortcut] = React.useState("");
    const [resumeNotice, setResumeNotice] = React.useState("");
    const busyRef = React.useRef(false);
    const activeRef = React.useRef(true);

    React.useEffect(() => {
      let active = true;
      activeRef.current = true;
      async function load() {
        try {
          if (!appshot || typeof appshot.getState !== "function") throw new Error("Shortcut service unavailable.");
          const result = await appshot.getState();
          if (!validState(result)) throw new Error("Shortcut status unavailable.");
          if (!active) return;
          setState(result);
          setShortcut(result.configuredHotkey || "");
          if (validResumeState(result.resumeShortcut)) {
            setResumeState(result.resumeShortcut);
            setResumeShortcut(result.resumeShortcut.configuredHotkey);
          } else if (typeof result.resumeShortcutError === "string") {
            setResumeNotice(result.resumeShortcutError);
          }
        } catch (error) {
          if (active) setNotice(error instanceof Error ? error.message : "Shortcut status unavailable.");
        } finally {
          if (active) setLoading(false);
        }
      }
      void load();
      return () => { active = false; activeRef.current = false; };
    }, []);

    async function save(value) {
      if (busyRef.current || !state?.supported || typeof appshot?.setHotkey !== "function") return;
      busyRef.current = true; setBusy(true); setNotice("");
      try {
        const result = await appshot.setHotkey(value);
        if (!activeRef.current) return;
        if (validState(result?.state)) setState(result.state);
        if (result?.success !== true || !validState(result.state) || (result.state.configuredHotkey ?? null) !== value) {
          setNotice(typeof result?.error === "string" ? result.error : "Could not confirm the shortcut change.");
        } else {
          setShortcut(result.state.configuredHotkey || "");
          setNotice(value == null ? "Shortcut cleared." : result.state.isActive ? "Shortcut is active." : "Shortcut saved but is not active.");
        }
      } catch (error) {
        if (activeRef.current) setNotice(error instanceof Error ? error.message : "Could not change the shortcut.");
      } finally {
        busyRef.current = false;
        if (activeRef.current) setBusy(false);
      }
    }

    async function saveResumeShortcut() {
      if (busyRef.current || !resumeState || typeof appshot?.setHotkey !== "function") return;
      busyRef.current = true; setBusy(true); setResumeNotice("");
      try {
        const result = await appshot.setHotkey(`codex-gnome-resume:${resumeShortcut.trim()}`);
        if (!activeRef.current) return;
        if (validResumeState(result?.state)) setResumeState(result.state);
        if (result?.success === true && validResumeState(result.state) && result.state.isActive) {
          setResumeShortcut(result.state.configuredHotkey);
          setResumeNotice(`Resume shortcut saved. ${result.state.configuredHotkey} is active.`);
        } else {
          setResumeNotice(typeof result?.error === "string" && result.error
            ? result.error : "GNOME could not register the resume shortcut.");
        }
      } catch (_) {
        if (activeRef.current) setResumeNotice("Could not change the GNOME resume shortcut.");
      } finally {
        busyRef.current = false;
        if (activeRef.current) setBusy(false);
      }
    }

    const unavailable = !loading && (!state?.supported || typeof appshot?.setHotkey !== "function");
    const status = notice || (loading ? "Checking shortcut availability…" : unavailable ?
      "Keyboard shortcuts are unavailable on this system." : state.configuredHotkey ?
        (state.isActive ? "Current shortcut is active." : "Current shortcut is not active.") : "No shortcut is set.");
    const resumeStatus = resumeNotice || (loading ? "Checking GNOME shortcut…" : !resumeState ?
      "The GNOME Computer Use extension is unavailable." : resumeState.isActive ?
        `${resumeState.configuredHotkey} is active.` :
        `GNOME could not register ${resumeState.configuredHotkey}. Choose another shortcut.`);
    return h("section", { style: styles.page, "data-codex-appshot-settings": "", children: [
      h("h1", { style: styles.title, children: "Appshots" }),
      h("p", { style: styles.intro, children: "Attach a snapshot of a window to a conversation using the composer’s attachment menu." }),
      h("section", { style: styles.section, children: [
        h("h2", { style: styles.heading, children: "Keyboard shortcut" }),
        h("p", { style: styles.description, children: "Set an optional shortcut to capture a window. Use Ctrl or Alt with another key, for example Ctrl+Shift+A." }),
        h("div", { style: styles.row, children: [
          h("label", { style: styles.label, children: ["Shortcut", h("input", { style: styles.input, value: shortcut,
            placeholder: "Ctrl+Shift+A", disabled: loading || unavailable || busy,
            onChange: event => setShortcut(event.target.value), autoComplete: "off", spellCheck: false })] }),
          h("button", { type: "button", style: styles.button, disabled: loading || unavailable || busy || !shortcut.trim(),
            onClick: () => void save(shortcut.trim()), children: "Save shortcut" }),
          h("button", { type: "button", style: styles.button, disabled: loading || unavailable || busy || !state?.configuredHotkey,
            onClick: () => void save(null), children: "Clear" }),
        ] }),
        h("p", { role: "status", "aria-live": "polite", style: styles.status, children: status }),
      ] }),
      h("section", { style: styles.section, children: [
        h("h2", { style: styles.heading, children: "Resume Computer Use" }),
        h("p", { style: styles.description, children: "Resume Computer Use on GNOME when the pause notification is missing. The default is Super+Shift+F12." }),
        h("div", { style: styles.row, children: [
          h("label", { style: styles.label, children: ["Resume shortcut", h("input", { style: styles.input,
            value: resumeShortcut, placeholder: "Super+Shift+F12", disabled: !resumeState || busy,
            onChange: event => setResumeShortcut(event.target.value), autoComplete: "off", spellCheck: false })] }),
          h("button", { type: "button", style: styles.button,
            disabled: !resumeState || busy || !resumeShortcut.trim() || typeof appshot?.setHotkey !== "function",
            onClick: () => void saveResumeShortcut(), children: "Save resume shortcut" }),
        ] }),
        h("p", { role: "status", "aria-live": "polite", style: styles.status, children: resumeStatus }),
      ] }),
    ] });
  };
}

module.exports = { createAppshotSettings };
