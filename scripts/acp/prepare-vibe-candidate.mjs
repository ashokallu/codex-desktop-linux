#!/usr/bin/env node
// Prepare an unadmitted comparison candidate in a private guard workspace.
// This copies an existing closure; it never reads credentials, contacts a
// provider, publishes a platform pin or installs a Desktop runtime.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { checkSocketWorkspace, checkBackendSocketWorkspace } from '../../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';
import { provisionVibeCandidate } from '../../linux-features/acp-task-ui/host-vibe-retained-cli.mjs';

const HASH = /^[a-f0-9]{64}$/u;

export function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (!['--candidate-home', '--source', '--candidate-sha256'].includes(name) ||
        options[name] !== undefined || !argv[index + 1] || argv[index + 1].startsWith('--')) {
      throw Error('VIBE_CANDIDATE_INPUT_INVALID');
    }
    options[name] = argv[++index];
  }
  const home = options['--candidate-home'], source = options['--source'], expected = options['--candidate-sha256'];
  if (![home, source].every(value => typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value) ||
      !HASH.test(expected ?? '')) throw Error('VIBE_CANDIDATE_INPUT_INVALID');
  return { home, source, expected };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  checkBackendSocketWorkspace(process.env.TMPDIR);
  checkSocketWorkspace(options.home);
  const candidate = await provisionVibeCandidate(options);
  process.stdout.write(JSON.stringify({ status: candidate.status, candidateOnly: true,
    sha256: candidate.sha256, platform: candidate.nativeArchitecture,
    root: candidate.root, productionPin: false, admitted: false }) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    const reason = /^(?:VIBE_[A-Z_]+|(?:ADMISSION|SOCKET_TMPDIR)_[A-Z_]+(?::[0-9]+){0,2})$/u.test(error?.message ?? '')
      ? error.message : 'VIBE_CANDIDATE_PREPARATION_FAILED';
    process.stderr.write(reason + '\n');
    process.exitCode = 1;
  });
}
