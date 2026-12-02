<!-- markdownlint-disable MD013 -->

# Codex Review Output Contract

## Purpose

Use this document when `scripts/harness/agent-call-codex.sh` supplies context to
a bounded Codex review. It keeps a local working-diff, commit, or branch review
compact and target-aware without replacing the canonical
[reviewer skill](../../.codex/skills/reviewer/SKILL.md).

The reviewer owns judgment. This document owns only final serialization for the
headless helper.

## Required Output

```text
Return a compact repository review packet, not a raw transcript.

Target shape:
- target mode: <uncommitted | staged | commit | branch/base diff>
- base/head or commit: <exact ref or Pending Verification>
- intent source: <user request | accepted plan | factual handoff | Pending Verification>

Output shape:
- Verdict: PASS | PASS WITH FOLLOW-UP | FAIL
- Review target: <mode and exact identity>
- Scope basis: <ordered changed-file inventory, commit, or base...head>
- Confidence: HIGH | MEDIUM | LOW, with one short reason
- Findings:
  - list only material, reachable, evidenced, actionable findings
  - include severity, trigger, file:line, violated contract, consequence,
    evidence, confidence, demonstrated versus inferred behavior, and the smallest
    safe fix
- Verification: <exact commands, filters, pass/fail/skip counts, or none>
  - distinguish independently executed checks from author-reported results
- Accepted findings: <items to fix, or none>
- Rejected findings: <item plus one-line reason, or none>
- Validation or proof gaps: <exact artifact needed, or none>
- Files or checks to rerun: <focused repository-owned commands, or none>
- Residual risk: <only non-finding residuals, or none>

Lead with the verdict, then findings, verification, and remaining gaps. Use
PASS WITH FOLLOW-UP only for non-blocking findings or gaps. A FAIL can mean a
blocking defect or missing required proof; say which. Missing proof is not a
demonstrated defect. When the target cannot be identified, FAIL states that
the decision cannot be made; it does not assert a defect in unknown bytes.

Hard limits:
- Do not emit full diffs, long excerpts, raw logs, or repeated boilerplate.
- Do not include chain-of-thought, secrets, tokens, private state, or machine-local paths.
- Prefer fewer than 120 lines. Save unusually large raw output only to an ignored task artifact.
```

## Target Adaptation

- **Uncommitted or staged:** name whether staged, unstaged, or both were read.
- **Single commit:** inspect only that commit and name its full identity.
- **Branch:** compare the exact base to `HEAD`; do not let a clean worktree
  produce an empty uncommitted review for a branch target.
- **Follow-up fix:** refresh target identity and treat earlier review output as
  stale when behavior or evidence changed.

## Follow-up

Verify each finding against current source before applying any fix. After a
change, rerun the affected checks and record the result.

Keep findings and excerpts small and redact private context.
