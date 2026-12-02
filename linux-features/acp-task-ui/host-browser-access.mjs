import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';

// The host creates the capability while launching one child. The project-tool
// broker captures it in that async context; model-supplied values never select
// the browser or the grant being checked.
//
// The capability is deliberately narrower than the trusted-host browser grant:
// it carries the shared-browser flag and the revalidation check only. A
// sandboxed child never receives a browser handle, a debugging endpoint, a
// profile path or a host path. The broker keeps the browser in its own
// confined namespace with its own disposable profile.
const key = Symbol.for('codex-desktop.acp.browser-access.v1');
const storage = process[key] ??= new AsyncLocalStorage();

// A browser capability is bound to one exact turn grant and to the one child
// that holds it. The owner can revoke that grant, replace it with a later
// turn, or cancel the child while the browser is running, and the browser the
// grant authorized must stop then, not at the next browser call. The signal
// below is that revocation channel: the broker closes the browser and its
// development server when it aborts.
//
// The channel is keyed by the exact grant (thread and turn), not by the
// thread. A thread has one current turn at a time and a later turn replaces
// the earlier one, so a thread-keyed channel would either stop a browser that
// a newer grant authorized or leave the earlier grant's browser running. The
// second index is keyed by the child, so a cancelled child stops its own
// browser and no other child of the same grant.
const grantChannels = new Map();
const childChannels = new Map();

function addChannel(index, key, entry) {
  const entries = index.get(key);
  if (entries === undefined) { index.set(key, new Set([entry])); return; }
  entries.add(entry);
}

function dropChannel(index, key, entry) {
  const entries = index.get(key);
  if (entries === undefined) return;
  entries.delete(entry);
  if (entries.size === 0) index.delete(key);
}

// The revocation channel of one child's browser capability. It is bound to the
// exact grant that authorized the child and to the child itself.
export function browserGrantSignal(threadId, turnId, childId) {
  if (typeof threadId !== 'string' || threadId === '' || typeof turnId !== 'string' || turnId === '' ||
      typeof childId !== 'string' || childId === '') throw Error('ACP_BROWSER_ACCESS_INVALID');
  const grantKey = `${threadId}\u0000${turnId}`;
  const entry = { controller: new AbortController(), grantKey, childId };
  addChannel(grantChannels, grantKey, entry);
  addChannel(childChannels, childId, entry);
  // A spent channel leaves both indexes.
  entry.controller.signal.addEventListener('abort', () => {
    dropChannel(grantChannels, grantKey, entry);
    dropChannel(childChannels, childId, entry);
  }, { once: true });
  return entry.controller.signal;
}

// Aborts the revocation channel of one exact grant. The browser that grant
// authorized stops, and the broker reports the cleanup it could not confirm
// instead of claiming a clean stop. A later grant on the same thread gets a
// fresh channel that the earlier revocation never touches.
export function revokeBrowserGrant(threadId, turnId) {
  if (typeof threadId !== 'string' || threadId === '' || typeof turnId !== 'string' || turnId === '') return false;
  const grantKey = `${threadId}\u0000${turnId}`;
  const entries = grantChannels.get(grantKey);
  if (entries === undefined) return false;
  grantChannels.delete(grantKey);
  for (const entry of [...entries]) {
    dropChannel(childChannels, entry.childId, entry);
    try { entry.controller.abort(Error('ACP_BROWSER_GRANT_UNAVAILABLE')); } catch { /* already aborted */ }
  }
  return true;
}

// Aborts the revocation channel of one child. A cancelled child stops the
// browser it holds without touching the browsers of the other children that
// the same grant authorized.
export function revokeBrowserChild(childId) {
  if (typeof childId !== 'string' || childId === '') return false;
  const entries = childChannels.get(childId);
  if (entries === undefined) return false;
  childChannels.delete(childId);
  for (const entry of [...entries]) {
    dropChannel(grantChannels, entry.grantKey, entry);
    try { entry.controller.abort(Error('ACP_BROWSER_GRANT_UNAVAILABLE')); } catch { /* already aborted */ }
  }
  return true;
}

// Forgets the revocation channel of a child whose session ended. The browser
// is closed by the session teardown, so the channel is only dropped.
export function releaseBrowserChild(childId) {
  if (typeof childId !== 'string' || childId === '') return false;
  const entries = childChannels.get(childId);
  if (entries === undefined) return false;
  childChannels.delete(childId);
  for (const entry of [...entries]) dropChannel(grantChannels, entry.grantKey, entry);
  return true;
}

// The owner grants the shared browser to exact agent tuples. A tuple that is
// not named in the current turn grant has no browser, and a revoked, pending
// or differently selected grant removes it again.
export function isCurrentBrowserGrant({ enabled, pending, grant, config, projectRoot, policyCurrent }) {
  if (enabled !== true || pending === true || !grant || grant.revoked !== false || policyCurrent !== true ||
      !Array.isArray(grant.browserAgents) || !config) return false;
  const tuple = JSON.stringify([config.kind, config.modelId, config.effortId]);
  if (!grant.browserAgents.some((entry) => entry !== null && typeof entry === 'object' &&
      JSON.stringify([entry.kind, entry.modelId, entry.effortId]) === tuple)) return false;
  // The browser grant is bound to the same project scope as the turn that
  // carries it, so a grant cannot follow a child to another checkout.
  return (grant.projectRoot ?? null) === (projectRoot ?? null);
}

export function createAcpBrowserAccess({ isGranted, transport, signal = null, onRevoke = null }) {
  if (typeof isGranted !== 'function') throw Error('ACP_BROWSER_ACCESS_INVALID');
  const selected = transport === undefined ? resolveBrowserTransport() : transport;
  if (selected === null || typeof selected !== 'object' || Array.isArray(selected)) {
    throw Error('ACP_BROWSER_ACCESS_INVALID');
  }
  if (selected.kind !== 'cdp' && selected.kind !== 'playwright') throw Error('ACP_BROWSER_ACCESS_INVALID');
  const resolved = selected.kind === 'playwright'
    ? Object.freeze({
      kind: 'playwright',
      modulesRoot: selected.modulesRoot,
      sha256: typeof selected.sha256 === 'string' ? selected.sha256 : null,
    })
    : Object.freeze({ kind: 'cdp' });
  return Object.freeze({
    sharedBrowser: true,
    assertCurrent: () => { if (isGranted() !== true) throw Error('ACP_BROWSER_GRANT_UNAVAILABLE'); },
    transport: resolved,
    ...(signal ? { signal } : {}),
    ...(typeof onRevoke === 'function' ? { onRevoke } : {}),
  });
}

export function withAcpBrowserAccess(access, action) {
  // Clear any outer launch context when this child has no browser capability.
  return storage.run(access ?? null, action);
}

// The browser transport is a deployment decision, not an owner selection and
// never an agent input. The committed configuration keeps the browser on the
// route's own DevTools client; the Playwright transport is opt-in and stays
// disabled until its pin names a tree this host can prove.
//
// The operator may also select the transport with CODEX_PLAYWRIGHT_MODULES,
// which names the staged tree. That is a deliberate deployment act by the
// operator: the agent runs inside its own sandbox and cannot set this
// process's environment, and the tree still has to match the committed pin.
// An override never relaxes the pin and never selects a tree that cannot be
// proved.
//
// The transport never changes the boundary. Both transports drive the same
// confined browser, answer the same fixed operations and are proved by the
// same isolation check.
export function resolveBrowserTransport({ configPath = new URL('./browser-playwright.json', import.meta.url) } = {}) {
  let config = null;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    config = null;
  }
  const pinned = config !== null && typeof config === 'object' && !Array.isArray(config);
  const sha256 = pinned && typeof config.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(config.sha256)
    ? config.sha256 : null;
  const roots = pinned && Array.isArray(config.moduleRoots)
    ? config.moduleRoots.filter(root => typeof root === 'string' && path.isAbsolute(root))
    : [];
  const override = process.env.CODEX_PLAYWRIGHT_MODULES;
  const overrideRoot = typeof override === 'string' && override !== '' ? override : null;
  const enabled = pinned && config.enabled === true;
  if (overrideRoot === null && !enabled) return Object.freeze({ kind: 'cdp' });
  if (sha256 === null) {
    throw Error('ACP_PLAYWRIGHT_PIN_MISSING');
  }
  const candidates = [...(overrideRoot !== null ? [overrideRoot] : []), ...roots];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) {
        return Object.freeze({ kind: 'playwright', modulesRoot: candidate, sha256 });
      }
    } catch { /* try the next candidate */ }
  }
  // Nothing is staged. The transport stays Playwright so the browser refuses
  // to start rather than silently falling back to another client.
  return Object.freeze({ kind: 'playwright', modulesRoot: candidates[0] ?? '/opt/playwright-core', sha256 });
}
