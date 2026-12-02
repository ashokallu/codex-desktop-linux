import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('headless Codex review includes the live reviewer contract', async t => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'codex-review-wrapper-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const shim = path.join(scratch, 'codex');
  const capture = path.join(scratch, 'arguments');
  const output = path.join(scratch, 'result');
  const events = path.join(scratch, 'events');
  await writeFile(shim, `#!/usr/bin/env bash
set -eu
if [[ "$1" == --version ]]; then printf 'codex-cli 0.0.0\\n'; exit; fi
printf '%s\\0' "$@" > "$ACP_WRAPPER_TEST_ARGS"
while [[ $# -gt 0 ]]; do
  if [[ "$1" == --output-last-message ]]; then output=$2; shift 2; else shift; fi
done
printf 'fixture review\\n' > "$output"
printf '%s\\n' '{"type":"thread.started","thread_id":"fixture"}' '{"type":"turn.completed","usage":{}}'
`);
  await chmod(shim, 0o700);
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const result = spawnSync(path.join(root, 'scripts/harness/agent-call-codex.sh'), [
    '--title', 'review fixture', '--prompt', 'Review the requested revision.',
    '--output', output, '--events-output', events, '--no-session-persistence',
  ], { cwd: root, encoding: 'utf8', env: { ...process.env,
    PATH: `${scratch}:${process.env.PATH}`, ACP_WRAPPER_TEST_ARGS: capture } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fixture review/);
  const args = (await readFile(capture, 'utf8')).split('\0');
  assert.ok(args.includes('read-only'));
  const prompt = args.find(value => value.includes('Review the requested revision.'));
  assert.match(prompt, /# Reviewer/);
  assert.match(prompt, /# Codex Review Output Contract/);
  assert.match(prompt, /docs\/agents\/reusable-reviewer-prompt\.md/);
  assert.match(prompt, /# Reusable reviewer prompt/);
  assert.match(prompt, /Verdict: PASS \| PASS WITH FOLLOW-UP \| FAIL/);
});
