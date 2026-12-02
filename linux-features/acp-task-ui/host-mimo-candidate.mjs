import os from "node:os";
import { MIMO_CLI_VERSION } from "./host-mimo-contract.mjs";
import { resolveSystemExecutable } from './host-system-runtime.mjs';

export async function describeMimoCandidate({ home = os.homedir(), env = process.env } = {}) {
  let installed = false, cliInstalledVersion = null;
  try {
    await resolveSystemExecutable('mimo', { home, env });
    installed = true;
  } catch {}
  // Presence discovery does not execute an untrusted program with host access.
  return {
    kind: "mimo",
    label: "MiMo Code",
    eligible: false,
    status: installed ? "not-ready" : "cli-missing",
    expectedVersion: MIMO_CLI_VERSION,
    installedVersion: null,
    cliInstalledVersion,
    components: {
      adapter: {
        expectedVersion: MIMO_CLI_VERSION,
        installedVersion: null,
      },
      cli: { expectedVersion: MIMO_CLI_VERSION, installedVersion: cliInstalledVersion },
    },
    modelOptions: [],
    catalogRevision: null,
    runtimeRevision: null,
    reason: installed
      ? "System MiMo is present; check its readiness and discover its available models."
      : "MiMo CLI was not found on the system.",
    capabilities: {
      readOnly: false,
      isolatedWorktree: false,
      currentBranch: false,
    },
  };
}
