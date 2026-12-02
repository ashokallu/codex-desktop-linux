// Discovery-only Muse ACP candidate. This module never starts an ACP session,
// reads credentials, or grants a role. Version matching is not admission.

import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveActiveMuseBinary, resolveSystemMuseSdkRuntime } from "./host-muse-runtime.mjs";
import { TESTED_ACP_VERSIONS } from "./host-system-runtime.mjs";

const MUSE_KIND = "muse";
const SDK_PACKAGE = "@muse-code/sdk";
const { adapter: EXPECTED_SDK_VERSION, cli: EXPECTED_CLI_VERSION } = TESTED_ACP_VERSIONS.muse;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

async function observedSdkVersion(home) {
  try {
    const { sdkDir } = await resolveSystemMuseSdkRuntime(home);
    const metadata = JSON.parse(await readFile(path.join(sdkDir, 'package.json'), "utf8"));
    if (metadata?.name === SDK_PACKAGE) return typeof metadata.version === "string" ? metadata.version : "unknown";
  } catch {}
  return null;
}

async function observedMuseCliVersion(home) {
  let binary;
  try {
    binary = await resolveActiveMuseBinary(home);
    const file = await stat(binary);
    if (!file.isFile() || (file.mode & 0o111) === 0) return { found: false, version: null };
  } catch { return { found: false, version: null }; }
  const version = /(?:^|-)muse-bin-(\d+\.\d+\.\d+)(?:-|$)/u.exec(path.basename(binary))?.[1] ?? null;
  return { found: true, version: version && VERSION_PATTERN.test(version) ? version : null };
}

export async function describeMuseCandidate(options = {}) {
  const home = typeof options.home === "string" && path.isAbsolute(options.home) ? options.home : os.homedir();
  const cli = await observedMuseCliVersion(home);
  const cliInstalledVersion = cli.version;
  const installedVersion = await observedSdkVersion(home);
  const sdkMismatch = installedVersion !== null && installedVersion !== EXPECTED_SDK_VERSION;
  const cliMismatch = cliInstalledVersion !== null && cliInstalledVersion !== EXPECTED_CLI_VERSION;
  const status = !cli.found || installedVersion === null ? "adapter-missing" : "not-ready";
  const reason = !cli.found
    ? "Muse CLI was not found on the system."
    : installedVersion === null
      ? "Muse SDK was not found; install @muse-code/sdk for this user."
      : sdkMismatch
        ? `Muse SDK differs from the tested version ${EXPECTED_SDK_VERSION}: ${installedVersion}; checking runtime readiness.`
        : cliMismatch
          ? `Muse CLI differs from the tested version ${EXPECTED_CLI_VERSION}: ${cliInstalledVersion}; checking runtime readiness.`
          : `System Muse SDK ${installedVersion} and CLI ${cliInstalledVersion ?? '(version not reported)'} are present; checking runtime readiness.`;
  return Object.freeze({
    kind: MUSE_KIND, label: "Muse", eligible: false, status, reason,
    expectedVersion: EXPECTED_SDK_VERSION, installedVersion, cliInstalledVersion,
    components: Object.freeze({
      adapter: Object.freeze({ expectedVersion: EXPECTED_SDK_VERSION, installedVersion }),
      cli: Object.freeze({ expectedVersion: EXPECTED_CLI_VERSION, installedVersion: cliInstalledVersion }),
    }),
    modelOptions: Object.freeze([]), modelDiscovery: null, catalogRevision: null, runtimeRevision: null,
    capabilities: Object.freeze({ readOnly: false, isolatedWorktree: false, currentBranch: false }),
  });
}
