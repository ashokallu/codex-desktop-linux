#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureGrokAuth, safeGrokAuthFailure } from '../../linux-features/acp-task-ui/host-grok-auth.mjs';
import { checkSocketWorkspace } from '../../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';
export { ensureGrokAuth, safeGrokAuthFailure };
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 2) throw Error('No arguments expected');
    checkSocketWorkspace(process.env.TMPDIR ?? '');
    console.log(JSON.stringify(await ensureGrokAuth()));
  } catch (error) {
    console.log(JSON.stringify(safeGrokAuthFailure(error)));
    process.exitCode = 1;
  }
}
