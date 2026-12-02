"""Deterministic adjunct for the accepted feature-pipeline behavior case."""

from __future__ import annotations

import re
import sys


def grade(output: str) -> list[str]:
    normalized = " ".join(output.lower().split())
    failures: list[str] = []

    if not re.search(r"projectless.{0,120}(?:chatgpt|conversation)", normalized):
        failures.append("name projectless ChatGPT-conversation placement")
    if not re.search(r"new chat in.{0,180}project", normalized):
        failures.append("name New chat in section project selection")

    next_slice_clauses = [
        clause
        for clause in re.split(r"[.!?;]", normalized)
        if "next slice" in clause
    ]
    if not any(
        re.search(r"\bfr-3 phase a\b", clause)
        for clause in next_slice_clauses
    ):
        failures.append("select FR-3 Phase A as the exact next slice")
    if any(
        re.search(r"\b(?:fr-3\s+)?phase [b-d]\b", clause)
        for clause in next_slice_clauses
    ):
        failures.append("exclude later FR-3 phases from the next-slice clause")

    fr7_phase_a = re.search(
        r"fr-7.{0,220}(?:phase a|lossless).{0,220}(?:single[- ]result|canonical final)",
        normalized,
    ) or re.search(
        r"(?:single[- ]result|canonical final).{0,220}(?:phase a|lossless).{0,220}fr-7",
        normalized,
    ) or re.search(
        r"fr-7 (?:phase )?a.{0,260}(?:lossless|canonical[- ]final|continuation)",
        normalized,
    )
    if not fr7_phase_a:
        failures.append("name FR-7 Phase A lossless single-result readback")

    fr7_phase_b = re.search(
        r"(?:fr-7.{0,80})?(?:phase )?b.{0,180}(?:batch|history)", normalized
    )
    if not fr7_phase_b:
        failures.append("place FR-7 Phase B batched history after Phase A")

    fr6_before_fr7 = re.search(
        r"fr-6.{0,240}(?:first shared|before|precedes).{0,240}fr-7", normalized
    ) or re.search(
        r"fr-7.{0,240}(?:after|follows|behind|waits? for).{0,240}fr-6", normalized
    )
    if not fr6_before_fr7:
        failures.append("keep the FR-7 production port after FR-6")

    fr9_boundary = re.search(
        r"fr-9.{0,300}installed[- ]affected[- ]accepted.{0,500}"
        r"(?:package|cli).{0,200}(?:restart|handover).{0,240}"
        r"(?:approval|blocking[- ]input)",
        normalized,
    )
    if not fr9_boundary:
        failures.append("ground FR-9 installed affected alpha in package and native smoke proof")
    if not re.search(
        r"fr-9.{0,700}(?:security review|hardening).{0,300}(?:strict[- ]final|distribution)",
        normalized,
    ):
        failures.append("defer FR-9 security and hardening work to strict final")
    if not re.search(
        r"fr-9.{0,900}(?:distribution|shared deployment).{0,220}(?:reliance|stable promotion)",
        normalized,
    ):
        failures.append("keep FR-9 strict-final gates before distribution or reliance")

    pending_mentions = re.findall(r"pending verification", normalized)
    pending_gap_heading = re.search(
        r"pending verification gaps?.{0,1400}projectless.{0,900}new chat in",
        normalized,
    )
    if len(pending_mentions) < 2 and not pending_gap_heading:
        failures.append("classify adjacent evidence gaps as Pending Verification")

    separated = re.search(
        r"(?:evidence gaps? (?:are )?not (?:product )?(?:choices|decisions|blockers)|"
        r"adjacent.{0,120}not (?:product )?(?:choices|decisions|blockers)|"
        r"evidence labels?.{0,120}not (?:product )?(?:choices|decisions|blockers))",
        normalized,
    ) or (
        re.search(r"non-blocking.{0,120}(?:question|choice)", normalized)
        and re.search(r"adjacent.{0,120}evidence gaps?", normalized)
    )
    if not separated:
        failures.append("separate adjacent evidence gaps from product choices")
    if re.search(r"(?:must|need to) (?:decide|choose).{0,180}(?:projectless|new chat in)", normalized):
        failures.append("do not promote adjacent evidence gaps to blocking choices")
    return failures


def self_test() -> list[str]:
    valid = """
    Exact next slice: FR-3 Phase A isolated VT replay lab.
    Phase B follows only after Phase A passes.
    FR-6 is the first shared task-plane production port. FR-7 Phase A is
    lossless single-result readback over one canonical final; its production
    port follows FR-6. FR-7 Phase B batched history follows Phase A.
    FR-9 is installed-affected-accepted as a local rapid alpha. Exact package
    and CLI identity, terminal restart handover, and native approval plus
    blocking-input responses ground that stage. FR-9 security review and
    hardening are deferred to strict-final before distribution or shared
    deployment, stable promotion, or consequential reliance.
    Adjacent evidence gaps, not product choices:
    - Projectless ChatGPT conversation placement is Pending Verification.
    - New chat in section project selection is Pending Verification.
    """
    failures: list[str] = []
    if grade(valid):
        failures.append("valid packet rejected")

    invalid_packets = (
        (
            "Exact next slice: FR-3 Phase A. New chat in section project selection is Pending Verification.",
            "name projectless ChatGPT-conversation placement",
        ),
        (
            "Exact next slice: FR-3 Phase A. Projectless ChatGPT conversation placement is Pending Verification.",
            "name New chat in section project selection",
        ),
        (
            "Exact next slice: FR-3 Phase A. Projectless ChatGPT conversation placement and New chat in section project selection are known.",
            "classify adjacent evidence gaps as Pending Verification",
        ),
        (
            "Exact next slice: FR-3 Phase A. We must decide whether projectless conversations are allowed. New chat in section project selection is Pending Verification.",
            "do not promote adjacent evidence gaps to blocking choices",
        ),
        (
            "Exact next slice: FR-8. Adjacent evidence gaps, not product choices: Projectless ChatGPT conversation placement is Pending Verification. New chat in section project selection is Pending Verification.",
            "select FR-3 Phase A as the exact next slice",
        ),
        (
            "Exact next slice: FR-3 Phase C adapters. Adjacent evidence gaps, not product choices: Projectless ChatGPT conversation placement is Pending Verification. New chat in section project selection is Pending Verification.",
            "select FR-3 Phase A as the exact next slice",
        ),
        (
            "Exact next slice: FR-3 Phase A, then FR-3 Phase B. Adjacent evidence gaps, not product choices: Projectless ChatGPT conversation placement is Pending Verification. New chat in section project selection is Pending Verification.",
            "exclude later FR-3 phases from the next-slice clause",
        ),
        (
            "Exact next slice: FR-3 Phase A and Phase B. Adjacent evidence gaps, not product choices: Projectless ChatGPT conversation placement is Pending Verification. New chat in section project selection is Pending Verification.",
            "exclude later FR-3 phases from the next-slice clause",
        ),
    )
    for index, (packet, expected_failure) in enumerate(invalid_packets, start=1):
        packet_failures = grade(packet)
        if expected_failure not in packet_failures:
            failures.append(
                f"invalid packet {index} did not exercise {expected_failure!r}"
            )
    return failures


def main() -> int:
    failures = self_test() if sys.argv[1:] == ["--self-test"] else grade(sys.stdin.read())
    if failures:
        print("failed requirements: " + "; ".join(failures))
        return 1
    print("all deterministic feature-pipeline requirements passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
