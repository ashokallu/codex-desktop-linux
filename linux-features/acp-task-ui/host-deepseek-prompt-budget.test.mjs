import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeepSeekPromptBudget } from './host-deepseek-prompt-budget.mjs';

test('the production HTTP allowance resets only for a legitimate new prompt', () => {
  const budget = createDeepSeekPromptBudget({ maxRequestsPerPrompt: 1024 });
  assert.equal(budget.reserve(), false);
  const first = budget.begin('job-1');
  for (let i = 0; i < 1024; i++) assert.equal(budget.reserve(), true);
  assert.equal(budget.reserve(), false);
  assert.throws(() => budget.begin('job-1'), /SCOPE_INVALID/);
  assert.throws(() => budget.begin('job-2'), /SCOPE_INVALID/);
  assert.throws(() => budget.end({ jobId: first.jobId }), /SCOPE_INVALID/);
  budget.end(first);
  assert.equal(budget.reserve(), false);
  assert.throws(() => budget.begin('job-1'), /SCOPE_INVALID/);
  const followup = budget.begin('job-2');
  assert.equal(budget.reserve(), true);
  budget.end(followup);
  assert.equal(budget.snapshot().prompts, 2);
});

test('revocation cannot be reset by a follow-up or alternate prompt identity', () => {
  const budget = createDeepSeekPromptBudget(), token = budget.begin('job-1');
  budget.revoke();
  assert.equal(budget.reserve(), false);
  budget.end(token);
  assert.throws(() => budget.begin('job-2'), /SCOPE_INVALID/);
});

test('a configured allowance is enforced', () => {
  const budget = createDeepSeekPromptBudget({ maxRequestsPerPrompt: 2 });
  budget.begin('probe');
  assert.equal(budget.reserve(), true);
  assert.equal(budget.reserve(), true);
  assert.equal(budget.reserve(), false);
});

test('invalid limits and job identities fail before reservation', () => {
  for (const maxRequestsPerPrompt of [0, 1.5, Infinity]) {
    assert.throws(() => createDeepSeekPromptBudget({ maxRequestsPerPrompt }), /LIMIT_INVALID/);
  }
  const budget = createDeepSeekPromptBudget();
  for (const id of [null, '', 'x\ny', 'a'.repeat(257)]) assert.throws(() => budget.begin(id), /SCOPE_INVALID/);
  assert.equal(budget.snapshot().prompts, 0);
});
test('the default prompt stays authorized beyond the previous request cap', () => {
  const budget = createDeepSeekPromptBudget(), token = budget.begin('long-job');
  for (let index = 0; index < 1200; index++) assert.equal(budget.reserve(), true);
  assert.equal(budget.snapshot().maxRequestsPerPrompt, null);
  budget.end(token);
  assert.equal(budget.reserve(), false);
});
test('a terminal cannot leave an upstream request running or borrow a follow-up scope', () => {
  const budget = createDeepSeekPromptBudget(), token = budget.begin('job-1');
  assert.throws(() => budget.end(token, 1), /UPSTREAM_NOT_QUIESCENT/);
  assert.equal(budget.snapshot().revoked, true);
  assert.equal(budget.reserve(), false);
  assert.throws(() => budget.begin('job-2'), /SCOPE_INVALID/);
});
