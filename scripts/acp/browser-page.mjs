// The page-side logic of the shared browser, and the bounds around it.
//
// The functions in this module that run inside the page are self-contained on
// purpose: the transport serializes them and evaluates them in the page, so
// they may not close over anything here. The agent never supplies code. It
// names a selector and a value, and both are passed to the page as data.
//
// The two transports execute the same function source, so a fixture behaves
// the same way whether the browser is driven by the route's own DevTools
// client or by Playwright.
import fs from 'node:fs';
import path from 'node:path';

export const BROWSER_SELECTOR_LIMIT = 256;
export const BROWSER_VALUE_LIMIT = 4096;
export const BROWSER_FIXTURE_LIMIT_CHARS = 512;
export const BROWSER_FIXTURE_LIMIT_BYTES = 256 * 1024;
export const BROWSER_SNAPSHOT_LIMIT_BYTES = 64 * 1024;
export const BROWSER_FIXTURE_EXTENSIONS = Object.freeze(['.html', '.htm', '.xhtml']);

// A local site is served to the browser from the session's own workspace over
// one synthetic origin. The origin names nothing that is reachable: the
// browser's network namespace has no route out, nothing listens on the port,
// and the host answers every request itself. A page therefore loads its own
// stylesheets, scripts, fonts and images, and cannot reach anything else.
export const BROWSER_SITE_ORIGIN = 'http://127.0.0.1:39411';
export const BROWSER_ASSET_LIMIT_BYTES = 4 * 1024 * 1024;

// A workspace fixture is read through a descriptor, never through a pathname
// that is checked and then read again. A directory below the workspace root is
// opened with O_NOFOLLOW, so a symlink is refused rather than followed, and
// the file itself is opened with O_NOFOLLOW and O_NONBLOCK so a symlink, a
// fifo or a device cannot be read as a fixture.
const FIXTURE_DIRECTORY_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const FIXTURE_FILE_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

// These flags are platform specific. A host that does not provide them cannot
// prove a fixture safe, so every fixture read is refused there.
const FIXTURE_FLAGS_SUPPORTED = Number.isInteger(fs.constants.O_DIRECTORY)
  && Number.isInteger(fs.constants.O_NOFOLLOW) && Number.isInteger(fs.constants.O_NONBLOCK);

// A CSS selector is bounded to a conservative character set and length. The
// value is never executed, so this is a sanity bound rather than the boundary
// itself: it keeps the surface a test can name small and predictable.
const SELECTOR_PATTERN = /^[A-Za-z0-9_\-#.\[\]="':>+~*, ]+$/u;
const FIXTURE_PATTERN = /^[A-Za-z0-9._\-/ ]+$/u;
// A site entry document is named like a fixture. Its assets are named by the
// page itself, so one path component may hold any printable character that
// is not a path separator, a control character or a Windows drive prefix.
const SITE_PATTERN = /^[A-Za-z0-9._\-/ ~@()+,!]+$/u;
const SITE_PART_PATTERN = /^[A-Za-z0-9._\-~@()+,! ]+$/u;

const ASSET_CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.xhtml', 'application/xhtml+xml; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json'],
  ['.map', 'application/json'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.wasm', 'application/wasm'],
]);

export function validateSelector(value) {
  if (typeof value !== 'string' || value === '' || value.length > BROWSER_SELECTOR_LIMIT) {
    throw new Error('BROWSER_SELECTOR_INVALID');
  }
  if (!SELECTOR_PATTERN.test(value)) throw new Error('BROWSER_SELECTOR_INVALID');
  return value;
}

export function validateValue(value) {
  if (typeof value !== 'string' || value.length > BROWSER_VALUE_LIMIT || value.includes('\0')) {
    throw new Error('BROWSER_VALUE_INVALID');
  }
  return value;
}

export function validateFixturePath(value) {
  if (typeof value !== 'string' || value === '' || value.length > BROWSER_FIXTURE_LIMIT_CHARS) {
    throw new Error('BROWSER_FIXTURE_INVALID');
  }
  if (!FIXTURE_PATTERN.test(value)) throw new Error('BROWSER_FIXTURE_INVALID');
  if (path.isAbsolute(value) || value.split('/').includes('..')) throw new Error('BROWSER_FIXTURE_INVALID');
  return value;
}

// Reads an offline fixture from the session's own workspace. The browser never
// receives a path: the host reads the bytes and hands the content over, so the
// fixture surface stays inside the workspace the agent already owns.
//
// The read is anchored to a descriptor rather than to a pathname. The
// workspace root is opened once, every directory component below it is opened
// relative to its parent descriptor with O_NOFOLLOW, and the fixture is read
// from its own descriptor with a bounded read. A workspace the agent can write
// may therefore swap a component for a symlink between any two checks: the
// descriptor still names the file that was opened, so the read cannot leave
// the workspace. A fixture that cannot be proven safe is refused rather than
// read.
export function resolveFixture({ workspaceRoot, fixture, pinnedWorkspace = null }) {
  const relative = validateFixturePath(fixture);
  if (!BROWSER_FIXTURE_EXTENSIONS.includes(path.extname(relative).toLowerCase())) {
    throw new Error('BROWSER_FIXTURE_INVALID');
  }
  return readWorkspaceBytes({ workspaceRoot, relative, limitBytes: BROWSER_FIXTURE_LIMIT_BYTES, pinnedWorkspace }).toString('utf8');
}

// Pins a host-authorized workspace root directory descriptor and its identity
// (st_dev:st_ino) for the broker lifetime. A swap or symlink replacement of
// the root mid-session is refused by assertCurrent().
//
// The root is resolved once, here, and the pin names the resolved directory.
// A workspace root that is itself a symlink is a legitimate layout, so the
// path is not refused for being one; the directory it names is what is
// pinned, and every entry below it is still opened without following a
// symlink.
//
// The host's own authorization is carried in as `identity`. When the host
// names the directory it authorized, the pin must be that directory: a
// directory that replaced the workspace between the host's check and this pin
// is refused instead of read.
export const BROWSER_WORKSPACE_IDENTITY_CHANGED = 'BROWSER_WORKSPACE_IDENTITY_CHANGED';

// The authorized identity is compared as text, because the host and the
// broker read it from different stat calls.
function authorizedIdentity(identity) {
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity)) return null;
  const dev = identity.dev;
  const ino = identity.ino;
  if (!['string', 'number', 'bigint'].includes(typeof dev) || !['string', 'number', 'bigint'].includes(typeof ino)) return null;
  return { dev: String(dev), ino: String(ino) };
}

export function pinWorkspaceRoot(workspaceRoot, { identity = null } = {}) {
  if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot)) {
    throw new Error('BROWSER_FIXTURE_INVALID');
  }
  let real;
  try {
    real = fs.realpathSync(workspaceRoot);
  } catch {
    throw new Error('BROWSER_FIXTURE_INVALID');
  }
  const before = fs.lstatSync(real, { bigint: true });
  if (!before.isDirectory()) throw new Error('BROWSER_FIXTURE_INVALID');
  const fd = fs.openSync(real, FIXTURE_DIRECTORY_FLAGS);
  try {
    const after = fs.fstatSync(fd, { bigint: true });
    if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) {
      throw new Error('BROWSER_FIXTURE_INVALID');
    }
    const expected = authorizedIdentity(identity);
    if (identity !== null) {
      if (expected === null || expected.dev !== String(after.dev) || expected.ino !== String(after.ino)) {
        throw new Error(BROWSER_WORKSPACE_IDENTITY_CHANGED);
      }
    }
    return {
      workspaceRoot,
      realRoot: real,
      dev: after.dev,
      ino: after.ino,
      fd,
      assertCurrent() {
        const statFd = fs.fstatSync(fd, { bigint: true });
        if (!statFd.isDirectory() || statFd.dev !== after.dev || statFd.ino !== after.ino) {
          throw new Error('BROWSER_FIXTURE_INVALID');
        }
        // A symlinked workspace is valid, but its original path must still
        // resolve to the same directory throughout the browser session.
        let statPath;
        try {
          if (fs.realpathSync(workspaceRoot) !== real) throw new Error('BROWSER_FIXTURE_INVALID');
          statPath = fs.lstatSync(real, { bigint: true });
        } catch {
          throw new Error('BROWSER_FIXTURE_INVALID');
        }
        if (!statPath.isDirectory() || statPath.dev !== after.dev || statPath.ino !== after.ino) {
          throw new Error('BROWSER_FIXTURE_INVALID');
        }
      },
      close() {
        try { fs.closeSync(fd); } catch { /* already closed */ }
      },
    };
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    throw error;
  }
}

// Reads one file from the session's own workspace and returns its bytes.
//
// The read is anchored to a descriptor rather than to a pathname. The
// workspace root descriptor is pinned for the broker lifetime, every directory component
// below it is opened relative to its parent descriptor with O_NOFOLLOW, and the file is read
// from its own descriptor with a bounded read. A workspace the agent can write
// may therefore swap a component for a symlink between any two checks: the
// descriptor still names the file that was opened, so the read cannot leave
// the workspace. A file that cannot be proven safe is refused rather than read.
export function readWorkspaceBytes({ workspaceRoot, relative, limitBytes, pinnedWorkspace = null }) {
  if (!FIXTURE_FLAGS_SUPPORTED) throw new Error('BROWSER_FIXTURE_INVALID');
  if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot)) {
    throw new Error('BROWSER_FIXTURE_INVALID');
  }
  if (typeof relative !== 'string' || relative === '' || relative.length > BROWSER_FIXTURE_LIMIT_CHARS) {
    throw new Error('BROWSER_FIXTURE_INVALID');
  }
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 0) throw new Error('BROWSER_FIXTURE_INVALID');
  const components = relative.split('/').filter((part) => part.length > 0);
  if (components.length === 0) throw new Error('BROWSER_FIXTURE_INVALID');
  const opened = [];
  let ownedPin = null;
  try {
    let activePin = pinnedWorkspace;
    if (activePin === null) {
      ownedPin = pinWorkspaceRoot(workspaceRoot);
      activePin = ownedPin;
    }
    activePin.assertCurrent();
    const rootFd = activePin.fd;
    let dirFd = rootFd;
    for (const component of components.slice(0, -1)) {
      const next = openAnchoredDirectory(dirFd, component);
      opened.push(next);
      dirFd = next;
    }
    const fileFd = fs.openSync(anchoredPath(dirFd, components[components.length - 1]), FIXTURE_FILE_FLAGS);
    try {
      return readBoundedDescriptor(fileFd, limitBytes);
    } finally {
      fs.closeSync(fileFd);
    }
  } catch (error) {
    if (error?.message === 'BROWSER_FIXTURE_INVALID') throw error;
    // Every other failure is a refusal: the read cannot be proven safe.
    throw new Error('BROWSER_FIXTURE_INVALID');
  } finally {
    for (const fd of opened) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
    ownedPin?.close();
  }
}

// A path anchored at an open directory descriptor. The kernel resolves the
// components inside that directory, so a later rename or symlink cannot move
// the lookup somewhere else.
function anchoredPath(dirFd, name) {
  return path.join('/proc/self/fd', String(dirFd), name);
}

// A directory component below the workspace root is opened with O_NOFOLLOW, so
// a symlink is refused instead of followed. The open is relative to the parent
// descriptor, so the component is the one that was inside the workspace when
// it was opened, whatever the path says now.
function openAnchoredDirectory(dirFd, name) {
  const fd = fs.openSync(anchoredPath(dirFd, name), FIXTURE_DIRECTORY_FLAGS);
  try {
    if (!fs.fstatSync(fd, { bigint: true }).isDirectory()) throw new Error('BROWSER_FIXTURE_INVALID');
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  return fd;
}

// The fixture is read from its own descriptor with a bounded read. The size
// comes from that descriptor, not from a path, so a file that grew or was
// replaced after the open can neither exceed the bound nor make the read
// return a different file.
function readBoundedDescriptor(fileFd, limitBytes) {
  const stats = fs.fstatSync(fileFd, { bigint: true });
  if (!stats.isFile() || stats.size > BigInt(limitBytes)) {
    throw new Error('BROWSER_FIXTURE_INVALID');
  }
  const size = Number(stats.size);
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const read = fs.readSync(fileFd, bytes, offset, size - offset, offset);
    if (read <= 0) throw new Error('BROWSER_FIXTURE_INVALID');
    offset += read;
  }
  // The file must not have grown past the bound while it was read.
  const extra = Buffer.alloc(1);
  if (fs.readSync(fileFd, extra, 0, 1, offset) !== 0) throw new Error('BROWSER_FIXTURE_INVALID');
  return bytes;
}

// The entry document of a local site. The agent names a workspace-relative
// path to an HTML file; the host maps it to the synthetic origin and serves
// the page and its assets from the session's own workspace.
export function validateSitePath(value) {
  if (typeof value !== 'string' || value === '' || value.length > BROWSER_FIXTURE_LIMIT_CHARS) {
    throw new Error('BROWSER_FIXTURE_INVALID');
  }
  if (!SITE_PATTERN.test(value)) throw new Error('BROWSER_FIXTURE_INVALID');
  if (path.isAbsolute(value) || value.split('/').includes('..')) throw new Error('BROWSER_FIXTURE_INVALID');
  if (!BROWSER_FIXTURE_EXTENSIONS.includes(path.extname(value).toLowerCase())) {
    throw new Error('BROWSER_FIXTURE_INVALID');
  }
  return value;
}

// The URL the browser navigates to for a site entry document. The agent never
// supplies a URL: the host derives it from the workspace path it validated.
export function siteUrl(relative) {
  return `${BROWSER_SITE_ORIGIN}/${relative.split('/').map(encodeURIComponent).join('/')}`;
}

// Maps a request the browser made to a workspace-relative path. A request for
// another origin is not part of the session's site and is refused by the
// caller, so a page can never reach the network or another origin.
export function siteAssetPath(url) {
  if (typeof url !== 'string' || url.length > 4096) return null;
  let parsed = null;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.origin !== BROWSER_SITE_ORIGIN) return null;
  let pathname = parsed.pathname;
  try { pathname = decodeURIComponent(pathname); } catch { return null; }
  if (pathname.includes('\0') || pathname.includes('\\')) return null;
  const relative = pathname.replace(/^\/+/, '');
  if (relative === '' || relative.length > BROWSER_FIXTURE_LIMIT_CHARS) return null;
  const parts = relative.split('/');
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) return null;
  if (parts.some((part) => !SITE_PART_PATTERN.test(part))) return null;
  return parts.join('/');
}

// The content type a workspace file is served with. An unknown extension is
// served as an opaque byte stream rather than guessed at.
export function assetContentType(relative) {
  return ASSET_CONTENT_TYPES.get(path.extname(relative).toLowerCase()) ?? 'application/octet-stream';
}

// A development server the agent asked for.
//
// The agent names the command, the directory it runs in and the port it
// listens on. The host starts that server beside the browser, inside the
// browser's own namespace, and the browser reaches it over that namespace's
// loopback. The agent still never names a URL: the host derives the one the
// browser opens from the port it was given.
export const BROWSER_DEV_COMMAND_LIMIT = 32;
export const BROWSER_DEV_ARGUMENT_LIMIT = 256;
export const BROWSER_DEV_PATH_LIMIT = 256;

export function validateDevSource(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('BROWSER_DEV_INVALID');
  }
  if (Object.keys(value).some((key) => !['command', 'cwd', 'port', 'path'].includes(key))) {
    throw new Error('BROWSER_DEV_INVALID');
  }
  const command = value.command;
  if (!Array.isArray(command) || command.length < 1 || command.length > BROWSER_DEV_COMMAND_LIMIT) {
    throw new Error('BROWSER_DEV_INVALID');
  }
  for (const argument of command) {
    if (typeof argument !== 'string' || argument === '' || argument.length > BROWSER_DEV_ARGUMENT_LIMIT ||
        /[\0\r\n]/u.test(argument)) {
      throw new Error('BROWSER_DEV_INVALID');
    }
  }
  const cwd = value.cwd === undefined || value.cwd === null ? '' : value.cwd;
  if (typeof cwd !== 'string' || cwd.length > BROWSER_FIXTURE_LIMIT_CHARS) {
    throw new Error('BROWSER_DEV_INVALID');
  }
  if (cwd !== '') {
    if (!SITE_PATTERN.test(cwd) || path.isAbsolute(cwd) ||
        cwd.split('/').some((part) => part === '..' || part === '.')) {
      throw new Error('BROWSER_DEV_INVALID');
    }
  }
  const port = value.port;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('BROWSER_DEV_INVALID');
  }
  const requestPath = value.path === undefined || value.path === null ? '/' : value.path;
  if (typeof requestPath !== 'string' || !requestPath.startsWith('/') ||
      requestPath.length > BROWSER_DEV_PATH_LIMIT || /[\0\r\n?#]/u.test(requestPath) ||
      requestPath.split('/').includes('..')) {
    throw new Error('BROWSER_DEV_INVALID');
  }
  return { command: [...command], cwd, port, path: requestPath };
}

// The URL the browser opens for a development server. The agent names the
// port; the host derives the origin from it.
export function devServerUrl({ port, path: requestPath }) {
  return `http://127.0.0.1:${port}${requestPath}`;
}

// The elements a UI test names: the interactive ones, and the ones a test can
// address by an id, a name, a placeholder, a label or a role.
export function browserSnapshot() {
  const MAX_ENTRIES = 300;
  const MAX_TEXT = 200;
  const MAX_FIELD = 128;
  const MAX_VALUE = 200;
  const INTERACTIVE = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A', 'OPTION', 'LABEL', 'SUMMARY']);
  const entries = [];
  const all = document.querySelectorAll('*');
  for (let index = 0; index < all.length && entries.length < MAX_ENTRIES; index += 1) {
    const element = all[index];
    const tag = element.tagName;
    const id = element.getAttribute('id') || '';
    const name = element.getAttribute('name') || '';
    const label = element.getAttribute('aria-label') || element.getAttribute('placeholder') || '';
    const role = element.getAttribute('role') || '';
    if (!INTERACTIVE.has(tag) && id === '' && name === '' && label === '' && role === '') continue;
    const text = (element.innerText || '').replace(/\s+/gu, ' ').trim().slice(0, MAX_TEXT);
    const value = typeof element.value === 'string' ? element.value.slice(0, MAX_VALUE) : '';
    entries.push({
      tag: tag.toLowerCase(),
      id: id.slice(0, MAX_FIELD),
      name: name.slice(0, MAX_FIELD),
      label: label.slice(0, MAX_FIELD),
      role: role.slice(0, 64),
      text,
      value,
      disabled: element.disabled === true,
      checked: element.checked === true,
    });
  }
  return { url: String(location.href || '').slice(0, 512), entries, truncated: entries.length >= MAX_ENTRIES };
}

// Sets a field the way a test expects: the value changes and the page sees
// the input and change events.
export function browserFill(args) {
  try {
    const element = document.querySelector(args.selector);
    if (element === null) return { ok: false, reason: 'BROWSER_SELECTOR_NOT_FOUND' };
    if (typeof element.value !== 'string') return { ok: false, reason: 'BROWSER_TARGET_UNSUPPORTED' };
    element.focus();
    element.value = args.value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: element.value.slice(0, 200) };
  } catch {
    return { ok: false, reason: 'BROWSER_SELECTOR_INVALID' };
  }
}

// Finds the point a real pointer click lands on. The element is scrolled into
// view first, so the coordinates are the ones the user would click.
export function browserClickPoint(args) {
  try {
    const element = document.querySelector(args.selector);
    if (element === null) return { ok: false, reason: 'BROWSER_SELECTOR_NOT_FOUND' };
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: 'BROWSER_TARGET_UNSUPPORTED' };
    return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  } catch {
    return { ok: false, reason: 'BROWSER_SELECTOR_INVALID' };
  }
}

// The element's box in page coordinates, for a clipped screenshot.
export function browserElementRect(args) {
  try {
    const element = document.querySelector(args.selector);
    if (element === null) return { ok: false, reason: 'BROWSER_SELECTOR_NOT_FOUND' };
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: 'BROWSER_TARGET_UNSUPPORTED' };
    return {
      ok: true,
      x: rect.left + window.scrollX,
      y: rect.top + window.scrollY,
      width: rect.width,
      height: rect.height,
    };
  } catch {
    return { ok: false, reason: 'BROWSER_SELECTOR_INVALID' };
  }
}

// The page functions a transport may evaluate, with the source each one needs.
export const BROWSER_PAGE_FUNCTIONS = Object.freeze({
  snapshot: browserSnapshot.toString(),
  fill: browserFill.toString(),
  clickPoint: browserClickPoint.toString(),
  elementRect: browserElementRect.toString(),
});

// A DOM snapshot is the one result that can grow with the page, so it is
// bounded here rather than in each transport: the entries are kept until the
// serialized result would cross the limit.
export function boundSnapshot(snapshot) {
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  const bounded = {
    url: String(snapshot?.url ?? '').slice(0, 512),
    entries: [],
    truncated: snapshot?.truncated === true,
  };
  let size = Buffer.byteLength(JSON.stringify(bounded), 'utf8');
  for (const entry of entries) {
    const text = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (size + text > BROWSER_SNAPSHOT_LIMIT_BYTES) {
      bounded.truncated = true;
      break;
    }
    size += text;
    bounded.entries.push(entry);
  }
  return bounded;
}
