import assert from 'node:assert/strict';
import test from 'node:test';

import { createMcodePromptBudget } from './host-mcode-prompt-budget.mjs';

test('a live prompt is not stopped after 128 provider requests by default', () => {
  const budget = createMcodePromptBudget();
  const token = budget.begin('job-1');
  for (let index = 0; index < 130; index += 1) assert.equal(budget.reserve(), true);
  assert.equal(budget.snapshot().maxRequestsPerPrompt, null);
  budget.end(token);
  assert.equal(budget.reserve(), false);
  assert.throws(() => budget.begin('job-1'), /SCOPE_INVALID/);
});

test('an explicit request limit and revocation still bind a prompt', () => {
  const budget = createMcodePromptBudget({ maxRequestsPerPrompt: 2 });
  const token = budget.begin('job-1');
  assert.equal(budget.reserve(), true);
  assert.equal(budget.reserve(), true);
  assert.equal(budget.reserve(), false);
  budget.end(token);
  budget.begin('job-2');
  budget.revoke();
  assert.equal(budget.reserve(), false);
});
