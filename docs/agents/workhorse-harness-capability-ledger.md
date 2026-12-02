# Workhorse Harness Capability Ledger

## Purpose

Use this document to describe evidence for an external harness or adapter.
Current invocation, access, containment and cost policy belong to the
[cross-harness workflow](../../.codex/skills/cross-harness-workflow/SKILL.md)
and the relevant adapter. A historical observation does not grant authority.

## Evidence Vocabulary

Separate source inspection, executed tests, package verification, installed
behavior and live provider behavior. Name the exact target and the limits of
the evidence. Mark an unverified claim `Pending Verification`.

## Release Retest Protocol

1. Identify the harness, adapter, target and capabilities being tested.
2. Run the relevant deterministic and negative checks before any authorized
   provider work.
3. Test reads, writes, tools, continuation, cancellation and cleanup as
   separate capabilities where they apply.
4. Record the result and remaining gaps without exposing credentials or private
   session identifiers. Do not treat a test result as permission for another
   action or as proof of installed behavior.

## New Snapshot Template

```text
Harness and version:
Adapter and target:
Capabilities tested:
Source and test evidence:
Package, installed or live evidence:
Cleanup result and remaining gaps:
```
