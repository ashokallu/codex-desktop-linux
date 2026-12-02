#!/usr/bin/env node
// Maintainer entrypoint for the installed CLI's prompt-free auth check.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkSocketWorkspace } from '../../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';
import { ensureMcodeAuth as ensure, safeAuthFailure, MIN_VALIDITY_MS } from '../../linux-features/acp-task-ui/host-mcode-auth.mjs';
import { readRouteCredentialExpiry } from '../../linux-features/acp-task-ui/host-credential-expiry.mjs';
const coreDir = path.dirname(fileURLToPath(import.meta.url));
export { safeAuthFailure, MIN_VALIDITY_MS };
export const ensureMcodeAuth = options => ensure({ ...options, coreDir });
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const invocationFailure = process.argv.length !== 2 ? 'MCODE_AUTH_NO_ARGUMENTS_EXPECTED'
    : process.getuid() === 0 ? 'MCODE_AUTH_RUN_AS_OWNER' : null;
  if (invocationFailure) {
    console.log(JSON.stringify({ state: invocationFailure, ok: false, ownerLoginRequired: false, providerModelPrompts: 0 }));
    process.exitCode = 1;
  } else {
  try {
    checkSocketWorkspace(process.env.TMPDIR ?? '');
    console.log(JSON.stringify(await ensureMcodeAuth({ readExpiry: () => readRouteCredentialExpiry('mcode') })));
  } catch (error) {
    console.log(JSON.stringify(safeAuthFailure(error)));
    process.exitCode = 1;
  }
  }
}
