import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const wrapper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'agent-call-muse.sh');

test('private Muse context requires explicit data-use authorization for any selected model', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'muse-private-context-'));
  try {
    const prompt = path.join(directory, 'prompt.txt');
    writeFileSync(prompt, 'fixture\n');
    for (const model of ['muse-known', 'future-model']) {
      for (const role of ['reviewer', 'contributor']) {
        assert.throws(() => execFileSync('bash', [wrapper, '--role', role, '--context-class', 'private-approved',
          '--model', model, '--prompt-file', prompt], { encoding: 'utf8', stdio: 'pipe' }),
        error => String(error.stderr).includes('requires --confirm-contributor-data-use'));
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
