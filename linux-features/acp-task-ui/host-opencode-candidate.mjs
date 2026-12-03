// Discovery-only OpenCode V2 ACP candidate. This module never starts OpenCode,
// reads credentials, or registers the source-only adapter. The historical
// A prior admission does not apply to a different executable or source revision.

import os from "node:os";
import path from "node:path";
import { observedOpenCodeCliVersion, resolveSystemExecutable, TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';

const EXPECTED_VERSION = TESTED_ACP_VERSIONS.opencode.cli;

export async function describeOpenCodeCandidate(options = {}) {
  const home = typeof options.home === "string" && path.isAbsolute(options.home)
    ? options.home : os.homedir();
  let cliInstalledVersion = null;
  let executable = null;
  let ambiguous = false;
  try {
    executable = await resolveSystemExecutable('opencode', { home, env: options.env ?? process.env });
    cliInstalledVersion = await observedOpenCodeCliVersion(executable);
  } catch (error) {
    ambiguous = error?.code === 'SYSTEM_EXECUTABLE_AMBIGUOUS';
  }

  const status = executable ? 'not-ready' : 'adapter-missing';
  const reason = ambiguous
    ? 'Multiple OpenCode installations match. Select one with a launcher in ~/.local/bin/opencode or on Desktop’s PATH.'
    : !executable ? 'OpenCode CLI was not found on the system.' :
    cliInstalledVersion && cliInstalledVersion !== EXPECTED_VERSION
      ? `System OpenCode ${cliInstalledVersion} differs from the tested version ${EXPECTED_VERSION}; checking runtime readiness.`
      : `System OpenCode ${cliInstalledVersion ?? '(version not reported)'} is present; checking runtime readiness.`;
  return Object.freeze({
    kind: "opencode",
    label: "OpenCode",
    eligible: false,
    status,
    reason,
    expectedVersion: null,
    installedVersion: null,
    cliInstalledVersion,
    components: Object.freeze({
      adapter: Object.freeze({ expectedVersion: EXPECTED_VERSION, installedVersion: null }),
      cli: Object.freeze({ expectedVersion: EXPECTED_VERSION, installedVersion: cliInstalledVersion }),
    }),
    modelOptions: Object.freeze([]),
    modelDiscovery: null,
    catalogRevision: null,
    runtimeRevision: null,
    capabilities: Object.freeze({ readOnly: false, isolatedWorktree: false,
      currentBranch: false }),
  });
}
