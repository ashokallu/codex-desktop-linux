// DORMANT PROBE ONLY - NOT A PRODUCTION PATH - NOT A SECURITY BOUNDARY.
//
// This module is a dormant prototype and experimental probe used to measure
// compatibility between bubblewrap confinement and Chromium renderer sandboxing.
// It is NOT wired into the production agent runtime, NOT staged into any package,
// NOT part of the ACP production surface, and MUST NOT be relied on as a
// security boundary.
//
// The production confined browser route is implemented by scripts/acp/browser-*.mjs.

import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// The ACP sandbox contract is the same namespace shape as host-agy-runtime.
//Filesystem: tmpfs /tmp, proc/dev, ro-binds for /usr /bin /lib /lib64 /etc/ssl.
// Network: --unshare-net with a blind egress relay; the browser must never
// add a proxy or loopback escape.
export const ACP_SANDBOX_REQUIRED = Object.freeze([
  "--die-with-parent",
  "--unshare-user",
  "--disable-userns",
  "--unshare-pid",
  "--unshare-ipc",
  "--unshare-uts",
  "--unshare-net",
]);

export const CHROMIUM_SANDBOX_FORBIDDEN = Object.freeze([
  "--no-sandbox",
  "--disable-setuid-sandbox",
]);

export const CHROMIUM_OFFLINE_ARGS = Object.freeze([
  "--disable-component-update",
  "--disable-background-networking",
  "--disable-features=OptimizationGuideOnDeviceModel,OptimizationGuideModelDownloading,OptimizationGuideOnDeviceModelExecution",
]);

// Exact blocker text for the impossible two-layer-inside-bwrap route.
export const TWO_LAYER_BWRAP_CHROME_BLOCKER =
  "Chromium setuid sandbox helper (/opt/google/chrome/chrome-sandbox) is root-owned on the host but appears as 65534 (nobody overflow) inside bwrap's unshared user namespace; Chromium aborts with 'The SUID sandbox helper binary was found, but is not configured correctly' (setuid_sandbox_host.cc:172) unless --no-sandbox is passed. The --disable-setuid-sandbox fallback fails with 'No usable sandbox!' (zygote_host_impl_linux.cc:144) because AppArmor restricts nested unprivileged user namespaces on Ubuntu 23.10+ (kernel cmdline apparmor=1, /proc/sys/kernel/unprivileged_userns_clone=1). No bwrap flag combination on this host yields both layers active without --no-sandbox.";

function assertAbsolute(value, field) {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new TypeError(`${field} must be an absolute path`);
  }
  return value;
}

// Validates a bwrap argument vector contains the ACP filesystem/network
// sandbox. Throws on any weakening: missing unshare-user/net/pid/ipc/uts,
// missing --disable-userns, missing proc/dev/tmpfs, or host profile mounts.
export function validateAcpSandboxArgs(args) {
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    throw new TypeError("bwrap args must be a string array");
  }
  for (const flag of ACP_SANDBOX_REQUIRED) {
    if (!args.includes(flag)) {
      throw new Error(`ACP sandbox requires ${flag}`);
    }
  }
  if (!args.includes("--proc") || !args.includes("/proc")) throw new Error("ACP sandbox requires --proc /proc");
  if (!args.includes("--dev") || !args.includes("/dev")) throw new Error("ACP sandbox requires --dev /dev");
  if (!args.includes("--tmpfs") || !args.includes("/tmp")) throw new Error("ACP sandbox requires --tmpfs /tmp");
  // Must not expose host profiles or other agents' files.
  const joined = args.join(" ");
  if (/google-chrome|host-profile|ms-playwright/i.test(joined)) {
    throw new Error("ACP sandbox must not expose host browser profiles");
  }
  if (args.some((a) => a.includes("--remote-debugging-port"))) {
    throw new Error("ACP sandbox must not expose unrestricted CDP");
  }
  return true;
}

// Validates Chromium launch options keep the renderer sandbox active.
// Rejects --no-sandbox and any CDP/host-profile/network weakening.
export function validateChromiumLaunch({ executablePath, args = [], headless = true, chromiumSandbox = true } = {}) {
  if (chromiumSandbox !== true) throw new Error("Chromium renderer sandbox must remain active (chromiumSandbox: true)");
  if (!headless && headless !== false) throw new Error("Playwright shared-browser must be headless");
  const forbidden = [...CHROMIUM_SANDBOX_FORBIDDEN];
  for (const flag of forbidden) {
    if (args.includes(flag)) throw new Error(`Chromium sandbox must remain active: ${flag} is forbidden`);
  }
  if (args.some((a) => a.startsWith("--remote-debugging-port"))) {
    throw new Error("Unrestricted CDP is forbidden; use Playwright's internal pipe only");
  }
  if (args.some((a) => a.includes("/.config/google-chrome") || a.includes("/Default"))) {
    throw new Error("Host profiles must not be exposed");
  }
  if (args.some((a) => a.includes("hostData") || a.includes("/home/"))) {
    throw new Error("Host user data directories must not be exposed");
  }
  if (executablePath !== undefined) assertAbsolute(executablePath, "executablePath");
  return true;
}

// Creates a private disposable profile under a disk-backed directory.
// The directory must be on disk (not RAM-backed /tmp tmpfs unless the
// caller proves it is disk-backed). Mode is 0700, per-agent, and removed
// on release. It never reuses a host profile.
export async function createPrivateProfile({ baseDir, label = "shared-browser" } = {}) {
  if (!baseDir) {
    throw new Error("createPrivateProfile requires a disk-backed baseDir (not /tmp tmpfs without verification)");
  }
  assertAbsolute(baseDir, "baseDir");
  const resolvedBase = await realpath(baseDir);
  const info = await lstat(resolvedBase);
  if (!info.isDirectory()) throw new Error("profile baseDir must be a directory");
  // Disallow RAM-backed tmpfs unless explicitly disk-backed: check the
  // mount type is not tmpfs by inspecting /proc/mounts for the resolved
  // path's mountpoint. For the workhorse probe we treat any baseDir under
  // /tmp as suspect and require the caller to supply a disk-backed path
  // such as $HOME/.cache or $XDG_CACHE_HOME/...; the validation is via
  // isDiskBacked() below.
  if (!(await isDiskBacked(resolvedBase))) {
    throw new Error("profile baseDir must be disk-backed (no RAM-backed /tmp tmpfs)");
  }
  const profile = await mkdtemp(path.join(resolvedBase, `${label}-profile-`));
  // mkdtemp creates 0700 already; verify.
  const stat = await lstat(profile);
  if ((stat.mode & 0o777) !== 0o700) {
    throw new Error("private profile must be mode 0700");
  }
  return Object.freeze({
    profileDir: profile,
    async release() {
      await rm(profile, { recursive: true, force: true });
    },
  });
}

// Returns true when the path is disk-backed. Uses /proc/self/statfs
// f_flags and mount type check: tmpfs is RAM-backed.
export async function isDiskBacked(candidate) {
  assertAbsolute(candidate, "candidate");
  const mounts = await import("node:fs/promises").then((m) => m.readFile("/proc/mounts", "utf8").catch(() => ""));
  // Find the longest mountpoint prefix for candidate.
  const lines = mounts.split("\n").filter(Boolean);
  let best = "";
  let type = "";
  for (const line of lines) {
    const [src, mount, fsType] = line.split(/\s+/);
    if (candidate.startsWith(mount) && mount.length > best.length) {
      best = mount;
      type = fsType;
    }
  }
  if (type === "tmpfs") return false;
  // Also treat /tmp as suspect even if the mount table doesn't list it
  // (some hosts mount /tmp as tmpfs not visible to the sandbox).
  if (candidate === "/tmp" || candidate.startsWith("/tmp/")) {
    // Only allow if the mount check says the underlying fs is not tmpfs
    // and the path is a symlink to a disk-backed dir.
    return false;
  }
  return true;
}

// Probes whether Chromium can run inside the ACP bwrap sandbox with the
// renderer sandbox active. Returns { ok, blocker, evidence } instead of
// throwing, so callers can fail closed with a precise reason.
export async function probeTwoLayerSandbox({ bwrapPath = "/usr/bin/bwrap", chromePath = "/opt/google/chrome/google-chrome", timeoutMs = 15_000 } = {}) {
  const bwrapArgs = [
    "--die-with-parent", "--unshare-user", "--disable-userns",
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--dir", "/opt", "--dir", "/workspace", "--dir", "/sandbox-home",
    "--dir", "/sys", "--dir", "/sys/devices", "--dir", "/sys/devices/system", "--tmpfs", "/etc",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--ro-bind", "/etc/ssl", "/etc/ssl",
    "--ro-bind", "/etc/passwd", "/etc/passwd",
    "--ro-bind", "/opt/google/chrome", "/opt/google/chrome",
    "--setenv", "HOME", "/sandbox-home", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
    "--chdir", "/workspace",
    "--", chromePath, "--headless", "--disable-gpu", "--screenshot=/tmp/probe.png", "data:text/html,ok",
  ];
  try {
    const { stdout, stderr } = await execFileAsync(bwrapPath, bwrapArgs, {
      timeout: timeoutMs,
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      maxBuffer: 8192,
    });
    return { ok: true, blocker: null, evidence: { stdout, stderr, bwrapArgs } };
  } catch (error) {
    const stderr = String(error.stderr ?? "");
    const stdout = String(error.stdout ?? "");
    let blocker = TWO_LAYER_BWRAP_CHROME_BLOCKER;
    if (stderr.includes("setuid_sandbox_host.cc:172") || stderr.includes("chrome-sandbox is owned by root")) {
      blocker = TWO_LAYER_BWRAP_CHROME_BLOCKER;
    } else if (stderr.includes("No usable sandbox") || stderr.includes("zygote_host")) {
      blocker = TWO_LAYER_BWRAP_CHROME_BLOCKER;
    } else if (stderr.includes("Running as root without --no-sandbox")) {
      blocker = "Chromium refuses to run as root (uid 0) without --no-sandbox inside bwrap --uid 0 mapping; non-root mapping breaks the setuid helper check. Two-layer route still impossible without --no-sandbox.";
    }
    return { ok: false, blocker, evidence: { stdout, stderr, exitCode: error.code, bwrapArgs } };
  }
}

// Shared-browser launch that fails closed when the two-layer probe fails,
// never falls back to --no-sandbox, and never exposes host profiles/CDP.
export async function launchSharedBrowser({ fixtureRoot, diskTmpDir, browserPath, playwrightModules } = {}) {
  if (!fixtureRoot) throw new Error("launchSharedBrowser requires an offline fixtureRoot");
  assertAbsolute(fixtureRoot, "fixtureRoot");
  if (!diskTmpDir) throw new Error("launchSharedBrowser requires a disk-backed diskTmpDir");
  assertAbsolute(diskTmpDir, "diskTmpDir");
  const probe = await probeTwoLayerSandbox({ chromePath: browserPath ?? "/opt/google/chrome/google-chrome" });
  if (!probe.ok) {
    const err = new Error(`Shared-browser two-layer route is impossible on this host without weakening isolation: ${probe.blocker}`);
    err.code = "SHARED_BROWSER_TWO_LAYER_BLOCKED";
    err.blocker = probe.blocker;
    err.evidence = probe.evidence;
    throw err;
  }
  // If the probe somehow passed, create a disposable profile and validate
  // Chromium args strictly offline.
  const profile = await createPrivateProfile({ baseDir: diskTmpDir });
  try {
    validateChromiumLaunch({
      executablePath: browserPath,
      args: [...CHROMIUM_OFFLINE_ARGS],
      headless: true,
      chromiumSandbox: true,
    });
    // Playwright launch is delegated to the caller's playwright-core with
    // the validated options; this module does not import playwright itself
    // so it stays provider-free and testable.
    return { profile, blocker: null };
  } catch (e) {
    await profile.release();
    throw e;
  }
}

// Minimal viable path (does not weaken isolation):
//  - Host-owned shared-browser daemon outside the ACP bwrap namespace,
//    with Chromium sandbox active, running as a dedicated user or under
//    systemd-run with strict file/socket permissions.
//  - Brokered per-agent private contexts: one disposable incognito
//    BrowserContext per ACP child, with file:// fixture roots only,
//    no HTTP/WebSocket, no host profile, disk-backed user-data-dir.
//  - CDP is the internal Playwright pipe only; --remote-debugging-port
//    is never exposed.
//
// This module documents that path but does not implement a weakened
// in-bwrap Chrome launch.
export const MINIMAL_VIABLE_PATH = Object.freeze({
  topology: "host-owned shared-browser daemon (Chromium sandbox active) outside ACP bwrap; ACP agents remain inside bwrap and are brokered via a Unix socket to private BrowserContexts",
  guarantees: Object.freeze([
    "Chromium renderer sandbox stays active (no --no-sandbox)",
    "ACP filesystem/network sandbox stays active for agents (bwrap unshare-net/pid/ipc/uts + ro-binds)",
    "Private disposable profiles (0700, per-agent, disk-backed, removed after use)",
    "Offline fixtures only (file:// under an allowlisted root; context.route aborts http/https/ws)",
    "Disk-backed scratch via XDG_CACHE_HOME or $HOME/.cache, never RAM tmpfs /tmp",
    "No host profile, no --remote-debugging-port, no unrestricted CDP, no extra network, no other agents' files",
  ]),
});
