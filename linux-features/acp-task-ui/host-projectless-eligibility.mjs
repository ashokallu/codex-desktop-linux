// Projectless ACP eligibility and installed-version gating.
//
// Projectless chats (projectRoot === null) initially show every supported
// Agent card disabled/unchecked with a per-agent Check eligibility affordance.
// No adapters are launched and no model catalogs are fetched until the owner
// explicitly checks a single agent. The check verifies the required installed
// CLI and, where the harness ships a separate ACP adapter, that adapter.
// Missing or outdated (installed < tested) keeps the agent unselectable and
// points to ACP-INSTALL.md. Newer (installed > tested) retains the existing
// advisory drift notice and stays selectable after the check; grants and
// authority are never changed by this module.

import { TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';

export const ACP_INSTALL_GUIDE_REF = 'ACP-INSTALL.md';
const appDir = process.env.CODEX_LINUX_APP_DIR;
export const ACP_INSTALL_GUIDE_PATH =
  (appDir?.startsWith('/') ? appDir.replace(/\/+$/, '') : '/opt/rosterloom') +
  '/resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/ACP-INSTALL.md';

const SEPARATE_ADAPTERS = new Set(['claude-code', 'codex-acp', 'muse', 'pi']);

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const m = value.match(VERSION_RE);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] || '' };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  const aParts = pa.prerelease.split('.');
  const bParts = pb.prerelease.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const av = aParts[i];
    const bv = bParts[i];
    if (av === undefined) return -1;
    if (bv === undefined) return 1;
    if (av === bv) continue;
    const an = /^\d+$/u.test(av);
    const bn = /^\d+$/u.test(bv);
    if (an && bn) return Number(av) - Number(bv);
    if (an) return -1;
    if (bn) return 1;
    return av < bv ? -1 : 1;
  }
  return 0;
}

// installed < expected  => -1 (outdated, block)
// installed > expected  =>  1 (newer, advisory, allow)
// installed == expected =>  0 (allow)
// missing/unparsable    => null (unknown, treat as missing when expected present)
export function compareToTested(installed, expected) {
  if (expected == null) return null;
  if (installed == null) return null;
  if (typeof installed !== 'string' || typeof expected !== 'string') return null;
  return compareSemver(installed, expected);
}

function componentEntries(candidate) {
  const { kind, components = {} } = candidate;
  const tested = TESTED_ACP_VERSIONS[kind] ?? {};
  const entries = [{
    component: 'CLI',
    expected: components.cli?.expectedVersion ?? candidate.expectedCliVersion ?? tested.cli,
    installed: components.cli?.installedVersion ?? candidate.cliInstalledVersion,
  }];
  if (SEPARATE_ADAPTERS.has(kind)) entries.push({
    component: 'adapter',
    expected: components.adapter?.expectedVersion ?? candidate.expectedVersion ?? tested.adapter,
    installed: components.adapter?.installedVersion ?? candidate.installedVersion,
  });
  if (kind === 'agy') entries.push({
    component: 'server',
    expected: components.server?.expectedVersion ?? candidate.expectedServerVersion ?? tested.server,
    installed: components.server?.installedVersion ?? candidate.serverInstalledVersion,
  });
  return entries.filter(entry => entry.expected != null);
}

const MISSING_STATUSES = new Set([
  'adapter-missing', 'cli-missing', 'server-missing', 'runtime-invalid',
  'install-path-mismatch', 'identity-incomplete',
]);

export function evaluateProjectlessCandidate(candidate) {
  if (!candidate || typeof candidate.kind !== 'string' || !candidate.kind) {
    return { eligible: false, status: 'not-ready', reason: 'Agent descriptor is missing.', guidance: null, advisory: [] };
  }
  const kind = candidate.kind;
  const label = typeof candidate.label === 'string' && candidate.label ? candidate.label : kind;
  const guideSuffix = `See ${ACP_INSTALL_GUIDE_REF} (${ACP_INSTALL_GUIDE_PATH}) for install and version requirements.`;
  // Missing-component statuses block regardless of version text.
  if (MISSING_STATUSES.has(candidate.status)) {
    const base = typeof candidate.reason === 'string' && candidate.reason.trim() ? candidate.reason.trim() : `${label} is not installed.`;
    return {
      eligible: false,
      status: candidate.status,
      reason: `${base} ${guideSuffix}`,
      guidance: guideSuffix,
      advisory: [],
      blocked: true,
    };
  }
  const entries = componentEntries(candidate);
  if (entries.length === 0) {
    // No version evidence to gate on; treat presence (not-ready) as a
    // version-unknown pass that still needs explicit runtime readiness.
    // Harness adapters that never report a package version (e.g. agy, mimo)
    // or an adapter-only fixture with no candidate are gated on existence
    // alone and remain selectable after the check; version gating is
    // advisory only when a version was reported.
    return {
      eligible: true,
      status: typeof candidate.status === 'string' ? candidate.status : 'not-ready',
      reason: typeof candidate.reason === 'string' && candidate.reason ? candidate.reason : `${label} is present; checking runtime readiness.`,
      guidance: null,
      advisory: [],
      checkPassed: true,
      versionState: 'unknown',
    };
  }
  const advisory = [];
  const blocked = [];
  for (const { component, expected, installed } of entries) {
    if (installed == null) {
      // These native runtimes can verify executable presence without a
      // readable version. Their explicit missing statuses still block.
      if (kind === 'agy' || kind === 'mimo') continue;
      // For other kinds, a null installed with a non-null expected is a
      // missing component.
      blocked.push({ component, expected, installed });
      continue;
    }
    const cmp = compareToTested(installed, expected);
    if (cmp == null) {
      // Unparsable installed version cannot be compared; treat as outdated.
      blocked.push({ component, expected, installed });
    } else if (cmp < 0) {
      blocked.push({ component, expected, installed });
    } else if (cmp > 0) {
      advisory.push({ component, expected, installed });
    }
  }
  if (blocked.length) {
    const parts = blocked.map(b => {
      if (b.installed == null) return `${b.component} version is unavailable (tested ${b.expected})`;
      if (compareSemver(b.installed, b.expected) == null)
        return `${b.component} ${b.installed} could not be compared with tested ${b.expected}`;
      return `${b.component} ${b.installed} is older than tested ${b.expected}`;
    });
    return {
      eligible: false,
      status: 'not-ready',
      reason: `${label}: ${parts.join('; ')}. Install or update to a tested version. ${guideSuffix}`,
      guidance: guideSuffix,
      advisory,
      blocked: true,
      versionState: 'outdated',
    };
  }
  if (advisory.length) {
    const parts = advisory.map(b => `${b.component} ${b.installed} is newer than tested ${b.expected}`);
    return {
      eligible: true,
      status: typeof candidate.status === 'string' && candidate.status !== 'not-ready' ? candidate.status : 'not-ready',
      reason: `${label}: ${parts.join('; ')}; advisory only. Checking runtime readiness.`,
      guidance: null,
      advisory,
      blocked: false,
      versionState: 'newer-advisory',
    };
  }
  return {
    eligible: true,
    status: typeof candidate.status === 'string' ? candidate.status : 'not-ready',
    reason: typeof candidate.reason === 'string' && candidate.reason ? candidate.reason : `${label} is present; checking runtime readiness.`,
    guidance: null,
    advisory,
    blocked: false,
    versionState: 'exact',
  };
}

export function projectlessCheckRequiredReason(candidate) {
  const label = candidate?.label ?? candidate?.kind ?? 'Agent';
  return `${label} needs Check eligibility to verify its installed CLI${SEPARATE_ADAPTERS.has(candidate?.kind) ? ' and adapter' : ''} before it can be selected.`;
}
