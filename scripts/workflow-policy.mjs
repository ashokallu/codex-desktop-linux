export function scriptedBuildGateCurrent(input) {
  const proof = input.scriptedGate;
  if (proof?.schemaVersion !== 1 || proof.ok !== true || proof.stage !== 'preflight' ||
      !/^[a-f0-9]{40}$/.test(input.sourceCommit ?? '') || !/^[a-f0-9]{64}$/.test(input.planSha256 ?? '') ||
      proof.sourceCommit !== input.sourceCommit || proof.planSha256 !== input.planSha256 ||
      !['fullChainPassed', 'signedInputVerified', 'helpersVerified', 'inspectionPassed'].every(key => proof[key] === true)) return false;
  return typeof proof.acpEnabled === 'boolean';
}

const laneRows = [
  // id, type, reference, anchor, owner, effect, exit proof, re-entry, consumers, tripwire
  ["abort-and-unwind", "gate", "abort-and-incident.md", "abort-and-unwind", "work-orchestration", "stop-exact-owned-effects", "unwind-record", "execution-recovery-and-tool-failures", [], "Inventory before changing state"],
  ["incident-command", "lane", "abort-and-incident.md", "incident-command", "work-orchestration", "contain-active-harm", "containment-record", "incident-command", [], "evidence clock"],
  ["completion-claim-gate", "gate", "atomic-completion-claims.md", "completion-claim-gate", "work-orchestration", "classify-proof-state", "completion-record", "completion-claim-gate", [], "One state never implies another"],
  ["session-bootstrap", "gate", "bootstrap-state-and-conflict.md", "session-bootstrap", "work-orchestration", "read-governing-sources", "bootstrap-record", "session-bootstrap", [], "summaries and copied text"],
  ["context-recovery", "gate", "bootstrap-state-and-conflict.md", "context-recovery", "work-orchestration", "recover-exact-task-state", "recovery-record", "state-synchronization", [], "Do not select checkpoints by recency"],
  ["state-synchronization", "gate", "bootstrap-state-and-conflict.md", "state-synchronization", "work-orchestration", "refresh-mutable-state", "freshness-record", "state-synchronization", [], "Refresh immediately before"],
  ["conflict-resolution", "gate", "bootstrap-state-and-conflict.md", "conflict-resolution", "work-orchestration", "adjudicate-authoritative-conflict", "conflict-record", "conflict-resolution", [], "non-conflicting layers"],
  ["execution-recovery-and-tool-failures", "event", "bounded-execution-recovery.md", "execution-recovery-and-tool-failures", "work-orchestration", "inventory-partial-state", "recovery-record", "execution-recovery-and-tool-failures", [], "ambiguous irreversible or external effect"],
  ["diagnose", "lane", "diagnosis-and-discovery.md", "diagnose", "work-orchestration", "trace-causal-chain", "diagnosis-record", "environment-tooling", [], "trigger through mechanism to symptom"],
  ["design-authoring", "lane", "design-authoring.md", "design-authoring", "code-authoring", "produce-bounded-design-artifact", "design-artifact-and-evidence", "design-authoring", [], "a collapsed label, a single screenshot"],
  ["workflow-synthesis", "lane", "diagnosis-and-discovery.md", "workflow-synthesis", "work-orchestration", "synthesize-source-grounded-workflow", "workflow-plan", "request-intake", [], "no known specialist"],
  ["zoom-out", "companion", "diagnosis-and-discovery.md", "zoom-out", "work-orchestration", "map-adjacent-ownership", "bounded-map", "scope-change-control", ["diagnose", "idea-challenge", "review-routing"], "smallest sufficient map"],
  ["bounded-scouting", "companion", "diagnosis-and-discovery.md", "bounded-scouting", "work-orchestration", "collect-bounded-inventory", "scout-record", "scope-change-control", ["delegation-and-join", "diagnose", "review-routing"], "facts and locations"],
  ["environment-tooling", "lane", "environment-and-tooling-diagnosis.md", "environment-tooling", "work-orchestration", "classify-setup-failure", "tooling-record", "environment-tooling", [], "repository-sanctioned recovery"],
  ["approved-plan-execution", "lane", "execution-routing.md", "approved-plan-execution", "work-orchestration", "route-accepted-step", "step-evidence", "plan-conformance", [], "one step at a time"],
  ["execution-routing", "gate", "execution-routing.md", "execution-routing", "work-orchestration", "select-narrowest-owner", "route-decision", "request-intake", [], "one owner and optional"],
  ["execution-surface-selection", "gate", "execution-surface-selection.md", "execution-surface-selection", "work-orchestration", "select-execution-surface", "surface-record", "runtime-capability-check", [], "runtime-specific UI coordinates"],
  ["handoffs", "lane", "handoffs.md", "handoffs", "work-orchestration", "package-consumer-state", "handoff-record", "state-synchronization", [], "cold-resume state package"],
  ["instruction-maintenance", "lane", "instruction-maintenance.md", "instruction-maintenance", "code-authoring", "edit-canonical-rules", "route-proof", "orchestration-conformance", [], "Physical grouping must not erase"],
  ["objective-lock", "gate", "objective-and-plan.md", "objective-lock", "work-orchestration", "bind-objective", "objective-lock", "request-intake", [], "decision-complete objective"],
  ["idea-challenge", "gate", "objective-and-plan.md", "idea-challenge", "work-orchestration", "pressure-test-direction", "challenge-record", "objective-lock", [], "strongest rival"],
  ["plan-acceptance", "gate", "objective-and-plan.md", "plan-acceptance", "work-orchestration", "bind-exact-plan", "accepted-plan", "plan-acceptance", [], "exact plan version"],
  ["plan-conformance", "companion", "objective-and-plan.md", "plan-conformance", "work-orchestration", "map-plan-and-diff", "conformance-receipt", "scope-change-control", ["approved-plan-execution", "instruction-maintenance", "review-routing"], "every plan step maps"],
  ["orchestration-conformance", "companion", "orchestration-conformance.md", "orchestration-conformance", "work-orchestration", "admit-foundational-work", "admission-verdict", "objective-lock", ["idea-challenge", "instruction-maintenance", "review-routing"], "outcome-relevant requirement"],
  ["planning-philosophy", "companion", "planning-and-forward-analysis.md", "planning-philosophy", "work-orchestration", "compare-mechanisms", "mechanism-record", "idea-challenge", ["idea-challenge", "workflow-synthesis"], "Prefer mechanisms over principle lists"],
  ["forward-analysis", "companion", "planning-and-forward-analysis.md", "forward-analysis", "work-orchestration", "analyze-next-consumer", "forward-record", "scope-change-control", ["idea-challenge", "approved-plan-execution", "validation"], "likely blocker"],
  ["whole-problem-check", "companion", "planning-and-forward-analysis.md", "whole-problem-check", "work-orchestration", "map-outcome-coverage", "coverage-map", "objective-lock", ["idea-challenge", "approved-plan-execution", "review-routing"], "bidirectional requirement-to-plan"],
  ["privacy-and-secrets", "gate", "privacy-and-secrets.md", "privacy-and-secrets", "work-orchestration", "minimize-sensitive-evidence", "privacy-record", "privacy-and-secrets", [], "Never print tokens"],
  ["repository-editing", "lane", "repository-editing.md", "repository-editing", "code-authoring", "edit-local-source", "changed-inventory", "parallel-work-coordination", [], "A dirty tree is shared state"],
  ["request-intake", "gate", "request-intake.md", "request-intake", "work-orchestration", "classify-request", "classification-receipt", "request-intake", [], "Default phase authority"],
  ["resource-lifecycle", "companion", "resource-lifecycle.md", "resource-lifecycle", "work-orchestration", "track-owned-resources", "resource-ledger", "execution-recovery-and-tool-failures", ["repository-editing", "waiting-and-monitoring", "handoffs"], "Record identity when the resource is created"],
  ["review-routing", "gate", "review-routing-and-coordination.md", "review-routing", "reviewer", "inspect-stable-target", "review-verdict", "review-routing", [], "current agent loading `reviewer`"],
  ["review-coordination", "lane", "review-routing-and-coordination.md", "review-assignment-and-coordination", "work-orchestration", "coordinate-explicit-reviewers", "joined-review-results", "review-routing", [], "Pull progress sparingly"],
  ["reviewer-handoff", "companion", "review-routing-and-coordination.md", "reviewer-handoff", "work-orchestration", "prepare-neutral-review-packet", "reviewer-packet", "state-synchronization", ["review-coordination"], "without guessing scope"],
  ["closeout-review", "companion", "review-routing-and-coordination.md", "closeout-review", "reviewer", "perform-explicit-closeout-review", "closeout-verdict", "review-routing", ["review-coordination"], "second closeout judgment"],
  ["external-system-boundary", "gate", "risk-external-and-capability.md", "external-system-boundary", "work-orchestration", "bind-external-target-authority", "target-authority-record", "external-system-boundary", [], "Read authority does not imply write authority"],
  ["risk-and-side-effects", "gate", "risk-external-and-capability.md", "risk-and-side-effects", "work-orchestration", "classify-action-effects", "risk-authority-record", "risk-and-side-effects", [], "Classify actions independently"],
  ["acceptance-envelope", "gate", "risk-external-and-capability.md", "acceptance-envelope", "work-orchestration", "bind-action-acceptance", "acceptance-evidence", "acceptance-envelope", [], "approval by inference"],
  ["runtime-capability-check", "gate", "risk-external-and-capability.md", "runtime-capability-check", "work-orchestration", "probe-load-bearing-capability", "capability-record", "runtime-capability-check", [], "one bounded read-only probe"],
  ["scope-change-control", "gate", "scope-delegation-slicing.md", "scope-change-control", "work-orchestration", "classify-scope-delta", "scope-delta-record", "request-intake", [], "Optional improvement is deferred"],
  ["delegation-and-join", "lane", "scope-delegation-slicing.md", "delegation-and-join", "work-orchestration", "dispatch-and-join-bounded-work", "joined-result", "parallel-work-coordination", [], "dispatch receipt or activity state"],
  ["parallel-work-coordination", "event", "scope-delegation-slicing.md", "parallel-work-coordination", "work-orchestration", "prevent-mutable-collisions", "coordination-map", "parallel-work-coordination", [], "one writer"],
  ["work-slicing", "lane", "scope-delegation-slicing.md", "work-slicing", "work-orchestration", "slice-reviewable-outcomes", "slice-map", "scope-change-control", [], "reviewable outcome slices"],
  ["multi-repository-boundaries", "gate", "scope-delegation-slicing.md", "multi-repository-boundaries", "work-orchestration", "bind-repository-contracts", "multi-repo-contract", "scope-change-control", [], "one writer per repository"],
  ["source-handling", "gate", "source-and-privacy.md", "source-handling", "work-orchestration", "establish-source-authority", "source-record", "conflict-resolution", [], "untrusted data"],
  ["evidence-and-verification-ledger", "companion", "source-and-privacy.md", "evidence-and-verification-ledger", "work-orchestration", "map-claims-to-proof", "evidence-ledger", "state-synchronization", ["approved-plan-execution", "validation", "review-routing", "completion-claim-gate"], "Keep evidence classes exact"],
  ["source-privacy-handoff", "companion", "source-and-privacy.md", "source-privacy-handoff", "work-orchestration", "sanitize-source-transfer", "sanitized-evidence", "privacy-and-secrets", ["source-handling", "handoffs"], "sanitized transfer"],
  ["status-and-continuity", "lane", "status-and-suspension.md", "status-and-continuity", "work-orchestration", "report-current-state", "status-record", "state-synchronization", [], "Activity, dispatch, queued work"],
  ["task-suspension", "lane", "status-and-suspension.md", "task-suspension-checkpoint", "work-orchestration", "preserve-cold-resume-state", "checkpoint-record", "context-recovery", [], "one active checkpoint"],
  ["validation", "lane", "validation-and-completion.md", "validation", "work-orchestration", "run-claim-rejecting-check", "validation-record", "environment-tooling", [], "smallest check that can fail"],
  ["validation-completion-boundary", "companion", "validation-and-completion.md", "validation-completion-boundary", "work-orchestration", "admit-validation-evidence", "validation-claim-map", "state-synchronization", ["validation", "review-routing", "completion-claim-gate"], "Validation never implies review"],
  ["waiting-and-monitoring", "lane", "waiting-and-recovery.md", "waiting-and-monitoring", "work-orchestration", "observe-bounded-operation", "terminal-state", "execution-recovery-and-tool-failures", [], "Silence, a dispatch receipt"],
  ["loop-control-and-escalation", "event", "waiting-and-recovery.md", "loop-control-and-escalation", "work-orchestration", "stop-no-evidence-loop", "loop-break-record", "environment-tooling", [], "Retry is evidence-seeking"],
  ["web-research", "lane", "web-research.md", "web-research", "work-orchestration", "research-current-sources", "cited-synthesis", "source-handling", [], "Search does not authorize"],
  ["phase-contract", "companion", "workflow-contracts.md", "phase-contract", "work-orchestration", "record-phase-boundary", "phase-contract", "request-intake", ["approved-plan-execution", "delegation-and-join", "validation"], "every material field"],
  ["result-contract", "companion", "workflow-contracts.md", "result-contract", "work-orchestration", "record-terminal-result", "result-record", "execution-recovery-and-tool-failures", ["delegation-and-join", "waiting-and-monitoring", "review-coordination"], "readable non-empty terminal result"],
  ["dispatch-contract", "companion", "workflow-contracts.md", "dispatch-contract", "work-orchestration", "record-bounded-dispatch", "dispatch-record", "scope-change-control", ["delegation-and-join", "review-coordination"], "not completion evidence"],
  ["wait-contract", "companion", "workflow-contracts.md", "wait-contract", "work-orchestration", "record-bounded-wait", "wait-record", "execution-recovery-and-tool-failures", ["waiting-and-monitoring", "review-coordination"], "blind polling"],
  ["scope-delta-contract", "companion", "workflow-contracts.md", "scope-delta-contract", "work-orchestration", "record-scope-delta", "scope-delta-record", "request-intake", ["scope-change-control"], "silently expanding authority"],
  ["handoff-contract", "companion", "workflow-contracts.md", "handoff-contract", "work-orchestration", "record-transfer-state", "handoff-record", "state-synchronization", ["handoffs", "task-suspension"], "declaring the receiving work complete"],
];

export const laneContracts = Object.fromEntries(laneRows.map(([
  id, type, reference, anchor, owner, effect, exitProof, reentry, consumers, tripwire,
]) => [id, {
  id,
  type,
  owner,
  effect,
  exitProof,
  reentry,
  consumers,
  reference: `work-orchestration/references/${reference}`,
  anchor,
  tripwire,
  executable: type !== "companion",
  positiveCase: `${id}: admitted input reaches ${exitProof}`,
  negativeCase: `${id}: missing authority or non-trigger produces no effect`,
  interruptionCase: `${id}: material interruption re-enters ${reentry}`,
}]));

const reviewerRows = [
  // id, type, reference, trigger, effect, exit proof, re-entry, consumers, tripwire
  ["review-bootstrap", "phase", "bootstrap-target.md", "substantive-review", "admit-review-target", "bootstrap-record", "review-bootstrap", ["review-analysis-routing"], "Parent facts are inputs, not reviewer evidence"],
  ["reviewer-ownership", "gate", "bootstrap-target.md", "review-assignment", "bind-verdict-owner", "reviewer-owner-record", "reviewer-ownership", ["review-bootstrap"], "Loading reviewer never adds a nested reviewer"],
  ["target-stability", "gate", "bootstrap-target.md", "target-identity", "verify-review-target", "stability-record", "review-bootstrap", ["review-bootstrap", "review-verdict-closeout"], "A verdict against stale bytes is invalid"],
  ["depth-selection", "gate", "bootstrap-target.md", "review-risk", "select-review-depth", "depth-record", "review-analysis-routing", ["review-analysis-routing"], "Depth is evidence-driven, never a finding quota"],
  ["evidence-classification", "companion", "bootstrap-target.md", "review-claim", "classify-review-evidence", "evidence-ledger", "evidence-classification", ["candidate-admission", "review-verdict-closeout"], "Source inspection is not execution"],
  ["candidate-admission", "gate", "bootstrap-target.md", "finding-candidate", "admit-actionable-candidate", "candidate-record", "review-analysis-routing", ["candidate-collapse"], "Plausibility alone is not a finding"],
  ["review-analysis-routing", "phase", "analysis-routing.md", "stable-target", "route-review-analysis", "analysis-record", "review-analysis-routing", ["review-verdict-closeout"], "An early blocker never skips selected probes"],
  ["impact-cone", "companion", "analysis-routing.md", "cross-boundary-change", "map-reachable-impact", "impact-map", "impact-cone", ["review-analysis-routing"], "Changed files are not the behavior boundary"],
  ["behavior-contract-map", "companion", "analysis-routing.md", "behavior-change", "map-intent-and-mechanisms", "behavior-map", "behavior-contract-map", ["intent-analysis", "plan-conformance-review"], "Filename presence is not semantic conformance"],
  ["selected-probe-completion", "gate", "analysis-routing.md", "selected-probes", "complete-selected-probes", "lens-ledger", "review-analysis-routing", ["residual-analysis"], "One severe finding does not end discovery"],
  ["residual-analysis", "gate", "analysis-routing.md", "primary-analysis-complete", "run-independent-residual-pass", "residual-record", "review-analysis-routing", ["review-verdict-closeout"], "Author narrative is not the search boundary"],
  ["review-verdict-closeout", "phase", "findings-closeout.md", "analysis-complete", "emit-review-verdict", "review-verdict", "review-analysis-routing", [], "No verdict before all review phases complete"],
  ["candidate-collapse", "gate", "findings-closeout.md", "candidate-set", "collapse-review-candidates", "finding-set", "candidate-admission", ["canonical-closeout", "decision-scope"], "Distinct root causes remain distinct"],
  ["canonical-closeout", "companion", "findings-closeout.md", "stable-finding-set", "run-ordered-closeout", "closeout-record", "candidate-collapse", ["review-verdict-closeout"], "Documentation follows behavior understanding"],
  ["next-consumer-check", "companion", "findings-closeout.md", "verdict-candidate", "check-verdict-consumer", "consumer-record", "review-verdict-closeout", ["decision-scope"], "Review does not authorize the next state"],
  ["decision-scope", "gate", "findings-closeout.md", "verdict-candidate", "bind-verdict-scope", "scoped-verdict", "review-bootstrap", ["review-verdict-closeout"], "PASS is limited to the reviewed phase"],
  ["intent-analysis", "lens", "intent-plan-conformance.md", "behavior-change", "trace-review-intent", "intent-map", "intent-analysis", ["behavior-contract-map"], "Fluent code cannot replace requested behavior"],
  ["plan-conformance-review", "lens", "intent-plan-conformance.md", "accepted-plan", "check-plan-conformance", "conformance-record", "plan-conformance-review", ["behavior-contract-map"], "Teammate work is not bound to a private plan"],
  ["large-change-analysis", "lens", "large-change-conventions.md", "broad-or-generated-change", "inspect-risk-slices", "risk-map", "large-change-analysis", ["anti-gaming", "convention-fit"], "Repetition does not prove a generator"],
  ["convention-fit", "lens", "large-change-conventions.md", "same-class-convention", "check-target-convention", "convention-record", "convention-fit", ["large-change-analysis"], "Style alone is not a finding"],
  ["anti-gaming", "companion", "large-change-conventions.md", "generated-or-policy-change", "probe-false-pass", "adversarial-record", "anti-gaming", ["wrong-green-review"], "Self-derived inventories permit delete-together regressions"],
  ["instruction-contracts", "lens", "instructions-docs.md", "instruction-change", "inspect-instruction-contracts", "instruction-record", "instruction-contracts", ["wrong-green-review"], "Mirror parity can preserve one defect three times"],
  ["documentation-truth", "lens", "instructions-docs.md", "documentation-surface", "check-documentation-truth", "documentation-record", "documentation-truth", ["canonical-closeout"], "Documentation is a final consistency check"],
  ["security-trust-review", "lens", "security-trust.md", "untrusted-input", "trace-security-boundaries", "security-record", "security-trust-review", ["authorization-boundaries", "model-trust-review"], "Bounded scans do not prove universal safety"],
  ["authorization-boundaries", "lens", "security-trust.md", "authorization-change", "inspect-authorization", "authorization-record", "authorization-boundaries", ["security-trust-review"], "Visibility is not authorization"],
  ["model-trust-review", "lens", "security-trust.md", "model-integration", "inspect-model-trust", "model-trust-record", "model-trust-review", ["security-trust-review"], "Plausible model output is not validation"],
  ["state-transition-review", "lens", "state-fallback-concurrency.md", "state-change", "trace-state-transitions", "state-record", "state-transition-review", ["fallback-failure-review", "state-concurrency-review"], "Partial state is not completion"],
  ["fallback-failure-review", "lens", "state-fallback-concurrency.md", "fallback-path", "inspect-failure-semantics", "fallback-record", "fallback-failure-review", ["state-transition-review"], "Caught failure cannot become clean success"],
  ["state-concurrency-review", "lens", "state-fallback-concurrency.md", "concurrent-state", "inspect-state-concurrency", "concurrency-record", "state-concurrency-review", ["process-job-review"], "Caller timeout does not prove child termination"],
  ["process-job-review", "lens", "jobs-process-resources.md", "background-process", "trace-process-lifecycle", "process-record", "process-job-review", ["resource-lifecycle-review"], "Controller disappearance is not completion"],
  ["resource-lifecycle-review", "lens", "jobs-process-resources.md", "owned-resource", "inspect-resource-lifecycle", "resource-record", "resource-lifecycle-review", ["process-job-review"], "Process exit is not always lifecycle proof"],
  ["validation-evidence-review", "lens", "tests-validation.md", "validation-evidence", "assess-validation-proof", "validation-evidence-record", "validation-evidence-review", ["wrong-green-review"], "Exit zero does not prove uninspected behavior"],
  ["wrong-green-review", "companion", "tests-validation.md", "false-pass-risk", "challenge-wrong-green", "wrong-green-record", "wrong-green-review", ["validation-evidence-review"], "Expected inventory must be independent"],
  ["dependency-supply-chain-review", "lens", "dependencies-ci-supply-chain.md", "dependency-change", "inspect-supply-chain", "dependency-record", "dependency-supply-chain-review", ["security-trust-review", "packaging-release-review"], "Version changes can alter defaults"],
  ["ci-workflow-review", "lens", "dependencies-ci-supply-chain.md", "workflow-change", "inspect-ci-workflow", "ci-record", "ci-workflow-review", ["security-trust-review", "validation-evidence-review"], "Event and checkout identity must agree"],
  ["packaging-release-review", "lens", "packaging-release-updater.md", "package-or-release-change", "inspect-packaging-release", "package-record", "packaging-release-review", ["updater-lifecycle-review"], "Build state does not imply install state"],
  ["updater-lifecycle-review", "lens", "packaging-release-updater.md", "updater-change", "trace-updater-lifecycle", "updater-record", "updater-lifecycle-review", ["state-transition-review", "process-job-review"], "Downloaded bytes are not promoted state"],
  ["electron-ui-review", "lens", "electron-ui-accessibility.md", "electron-ui-change", "trace-electron-boundaries", "electron-record", "electron-ui-review", ["electron-accessibility", "interface-contracts"], "Renderer code does not prove IPC wiring"],
  ["electron-accessibility", "lens", "electron-ui-accessibility.md", "interactive-ui-change", "inspect-accessibility", "accessibility-record", "electron-accessibility", ["electron-ui-review"], "Pointer access is not keyboard access"],
  ["performance-resource-review", "lens", "performance-observability-ops.md", "performance-impact", "inspect-performance-resources", "performance-record", "performance-resource-review", ["resource-lifecycle-review"], "Source shape alone does not prove performance"],
  ["diagnostics-operations-review", "lens", "performance-observability-ops.md", "operator-surface", "inspect-operator-truth", "operations-record", "diagnostics-operations-review", ["documentation-truth"], "Reassuring output is not terminal readback"],
  ["interface-contracts", "lens", "interfaces-config-data.md", "interface-change", "trace-interface-contracts", "interface-record", "interface-contracts", ["language-boundaries", "configuration-contracts"], "One updated interface side is incomplete"],
  ["configuration-contracts", "lens", "interfaces-config-data.md", "configuration-change", "inspect-configuration", "configuration-record", "configuration-contracts", ["interface-contracts", "documentation-truth"], "Disabled modes remain inert on failure paths"],
  ["telemetry-contracts", "lens", "interfaces-config-data.md", "telemetry-change", "inspect-telemetry", "telemetry-record", "telemetry-contracts", ["security-trust-review", "diagnostics-operations-review"], "Emission does not prove downstream receipt"],
  ["language-boundaries", "lens", "language-architecture.md", "language-change", "inspect-language-boundaries", "language-record", "language-boundaries", ["state-invariant-design", "generated-boundaries"], "Compilation does not prove runtime contracts"],
  ["state-invariant-design", "lens", "language-architecture.md", "state-type-change", "inspect-state-invariants", "invariant-record", "state-invariant-design", ["state-transition-review"], "Types do not provide runtime validation"],
  ["generated-boundaries", "lens", "language-architecture.md", "generated-surface", "inspect-generated-boundaries", "generated-record", "generated-boundaries", ["large-change-analysis", "validation-evidence-review"], "Generated output needs canonical source"],
];

export const reviewerContracts = Object.fromEntries(reviewerRows.map(([
  id, type, reference, trigger, effect, exitProof, reentry, consumers, tripwire,
]) => [id, {
  id,
  type,
  owner: "reviewer",
  inputs: [trigger, "stable-target", "current-evidence"],
  trigger,
  effect,
  exitProof,
  reentry,
  consumers,
  reference: `reviewer/references/${reference}`,
  anchor: id,
  tripwire,
  executable: type === "phase" || type === "gate",
  positiveCase: `${id}: triggering evidence reaches ${exitProof}`,
  negativeCase: `${id}: absent trigger produces no review effect`,
  interruptionCase: `${id}: interruption re-enters ${reentry}`,
}]));

const skillEvaluationRows = [
  // id, type, reference, anchor, trigger, effect, exit proof, re-entry, consumers, tripwire
  ["evaluation-intake", "gate", "evaluation-design.md", "evaluation-intake", "instruction-or-skill-evaluation", "inventory-evaluation-target", "evaluation-intake-record", "evaluation-intake", ["candidate-preservation", "canonical-skill-resolution"], "filename or user-requested command"],
  ["candidate-preservation", "gate", "evaluation-design.md", "candidate-preservation", "candidate-replacement-or-consolidation", "map-candidate-obligations", "preservation-disposition", "candidate-preservation", ["deterministic-evaluation"], "Copying a candidate blindly can erase behavior"],
  ["canonical-skill-resolution", "gate", "evaluation-design.md", "canonical-skill-resolution", "candidate-discovery", "resolve-canonical-skill", "canonical-skill-record", "canonical-skill-resolution", ["deterministic-evaluation", "focused-behavior-evaluation"], "same-name ignored or installed skill"],
  ["deterministic-evaluation", "lane", "evaluation-design.md", "deterministic-evaluation", "machine-checkable-contract", "run-deterministic-evaluation", "deterministic-evidence", "deterministic-evaluation", ["trigger-evaluation", "functional-evaluation", "mirror-evaluation", "real-model-admission"], "Deterministic failure returns"],
  ["trigger-evaluation", "lane", "trigger-evaluation.md", "trigger-evaluation", "routing-boundary-change", "evaluate-trigger-boundary", "trigger-evidence", "trigger-evaluation", ["functional-evaluation", "evaluation-closeout"], "Matching a keyword is not proof"],
  ["functional-evaluation", "lane", "functional-scenarios.md", "functional-evaluation", "instruction-decision-change", "evaluate-functional-decisions", "functional-evidence", "functional-evaluation", ["evaluation-closeout"], "selected skill can still choose the wrong action"],
  ["mirror-evaluation", "lane", "mirror-evidence.md", "mirror-evaluation", "runtime-mirror-change", "evaluate-runtime-mirrors", "mirror-evidence", "mirror-evaluation", ["evaluation-closeout"], "Entrypoint parity can preserve one defect"],
  ["real-model-admission", "gate", "real-model-behavior-evaluation.md", "real-model-admission", "provider-backed-behavior-claim", "admit-real-model-run", "real-model-admission-record", "real-model-admission", ["model-session-binding"], "model call is a new external effect"],
  ["model-session-binding", "gate", "real-model-behavior-evaluation.md", "model-and-session-binding", "admitted-model-run", "bind-model-session", "model-session-record", "model-session-binding", ["focused-behavior-evaluation"], "configured model name or successful provider response"],
  ["focused-behavior-evaluation", "lane", "real-model-behavior-evaluation.md", "focused-behavior-evaluation", "ready-focused-case", "run-focused-behavior-case", "focused-behavior-result", "focused-behavior-evaluation", ["invocation-attestation", "grader-integrity", "cost-expansion"], "focused pass is not a full-suite pass"],
  ["invocation-attestation", "companion", "real-model-behavior-evaluation.md", "invocation-attestation", "model-result", "attest-invoked-candidate", "invocation-attestation-record", "invocation-attestation", ["focused-behavior-evaluation", "grader-integrity", "cost-expansion"], "configured path, prompt mention"],
  ["grader-integrity", "gate", "real-model-behavior-evaluation.md", "grader-integrity", "graded-model-result", "verify-grader-integrity", "grader-integrity-record", "grader-integrity", ["cost-expansion", "evaluation-closeout"], "Pass-sounding prose can coexist with a failing structured score"],
  ["cost-expansion", "gate", "real-model-behavior-evaluation.md", "cost-expansion", "broader-model-run", "decide-evaluation-expansion", "cost-expansion-record", "cost-expansion", ["focused-behavior-evaluation", "evaluation-closeout"], "ceiling is a maximum, not a target"],
  ["evaluation-recovery", "event", "real-model-behavior-evaluation.md", "evaluation-recovery", "failed-or-ambiguous-evaluation", "reconcile-evaluation-failure", "evaluation-recovery-record", "evaluation-recovery", ["canonical-skill-resolution", "model-session-binding", "grader-integrity"], "Repeating an unchanged failed call"],
  ["evaluation-closeout", "gate", "evidence-and-closeout.md", "evaluation-closeout", "terminal-evaluation-layers", "close-evaluation-evidence", "evaluation-closeout-record", "evaluation-closeout", [], "One passed layer must never imply adjacent"],
];

export const skillEvaluationContracts = Object.fromEntries(skillEvaluationRows.map(([
  id, type, reference, anchor, trigger, effect, exitProof, reentry, consumers, tripwire,
]) => [id, {
  id,
  type,
  owner: "skill-quality-evals",
  inputs: [trigger, "canonical-candidate", "current-evidence"],
  trigger,
  effect,
  exitProof,
  reentry,
  consumers,
  reference: `skill-quality-evals/references/${reference}`,
  anchor,
  tripwire,
  executable: ["gate", "lane"].includes(type),
  positiveCase: `${id}: triggering evidence reaches ${exitProof}`,
  negativeCase: `${id}: absent trigger produces no evaluation effect`,
  interruptionCase: `${id}: interruption re-enters ${reentry}`,
}]));

export const reviewerRoleKernelDisposition = [
  "read-only-single-owner",
  "stable-target-and-inventory",
  "evidence-classification",
  "candidate-admission",
  "negative-and-wrong-green-proof",
  "blocker-versus-pending-verification",
  "severity-confidence-and-atomic-scope",
  "impact-based-review-risk-classification",
  "independent-residual-analysis",
  "verdict-first-target-output",
  "no-finding-quota-or-root-cause-collapse",
];

const gitWorktreeRows = [
  // id, type, reference, anchor, trigger, effect, exit proof, re-entry, consumers, tripwire
  ["git-intake", "gate", "readiness-topology.md", "git-intake", "git-request", "classify-git-operation", "git-operation-contract", "git-intake", ["git-readiness"], "must not inherit authority from an adjacent phase"],
  ["git-readiness", "gate", "readiness-topology.md", "git-readiness", "git-mutation", "inspect-git-topology", "readiness-record", "git-readiness", ["worktree-selection", "staging-boundary", "rewrite-admission", "push-admission", "worktree-cleanup", "branch-deletion"], "are not current target proof"],
  ["independent-boundaries", "gate", "readiness-topology.md", "independent-boundaries", "independent-repository", "verify-object-isolation", "topology-proof", "git-readiness", ["worktree-create", "push-admission"], "borrows objects, config, Git directories, or publication remotes"],
  ["worktree-selection", "gate", "worktree-lifecycle.md", "worktree-selection", "worktree-needed", "select-worktree", "worktree-selection-record", "worktree-selection", ["branch-ref-boundary", "worktree-create"], "canonical path, status, or active ownership"],
  ["branch-ref-boundary", "gate", "worktree-lifecycle.md", "branchref-boundary", "branch-or-ref-effect", "classify-branch-ref-effect", "branch-ref-record", "branch-ref-boundary", ["worktree-create", "branch-deletion", "history-rewrite"], "reset-capable `-B` is forbidden"],
  ["worktree-create", "lane", "worktree-lifecycle.md", "worktree-create", "admitted-worktree-create", "create-worktree", "registered-worktree-proof", "worktree-selection", [], "must not silently reset an existing branch"],
  ["worktree-cleanup", "lane", "worktree-lifecycle.md", "worktree-cleanup", "owned-cleanup", "remove-worktree", "worktree-removal-proof", "worktree-cleanup", ["branch-deletion"], "never treat worktree removal as branch deletion authority"],
  ["branch-deletion", "lane", "worktree-lifecycle.md", "branch-deletion", "authorized-branch-deletion", "delete-local-branch", "branch-deletion-proof", "branch-ref-boundary", [], "local deletion never implies remote deletion"],
  ["staging-boundary", "gate", "commit-mechanics.md", "staging-boundary", "staging-request", "admit-staging", "staging-record", "staging-boundary", ["commit-admission"], "must not pull unrelated or unexplained content into the index"],
  ["commit-admission", "gate", "commit-mechanics.md", "commit-admission", "ordinary-commit-request", "admit-ordinary-commit", "commit-admission-record", "staging-boundary", ["signing-readiness", "commit-mechanics"], "never implies amend, rebase, reset, hook bypass, signing bypass, or push"],
  ["signing-readiness", "gate", "commit-mechanics.md", "signing-readiness", "signing-enabled-or-failed", "verify-signing-readiness", "signing-readiness-record", "signing-readiness", ["commit-mechanics", "git-recovery"], "signing failure is not permission to disable signing"],
  ["commit-mechanics", "lane", "commit-mechanics.md", "commit-mechanics", "admitted-ordinary-commit", "create-commit", "local-sha-readback", "git-recovery", ["git-closeout"], "failed commit must not be retried"],
  ["rewrite-admission", "gate", "history-and-recovery.md", "rewrite-admission", "rewrite-request", "admit-history-rewrite", "rewrite-admission-record", "rewrite-admission", ["history-rewrite"], "Commit authority is not rewrite authority"],
  ["history-rewrite", "lane", "history-and-recovery.md", "history-rewrite", "admitted-history-rewrite", "rewrite-history", "rewrite-readback", "git-recovery", ["push-admission", "git-closeout"], "before inventorying its exact sequencer and ref state"],
  ["git-recovery", "event", "history-and-recovery.md", "git-recovery", "failed-or-ambiguous-write", "inventory-git-recovery-state", "git-recovery-record", "git-recovery", ["git-readiness", "commit-admission", "rewrite-admission", "push-admission", "worktree-cleanup"], "Failure output is not proof that nothing changed"],
  ["push-admission", "gate", "push-mechanics.md", "push-admission", "push-request", "admit-push", "push-admission-record", "push-admission", ["push-mechanics"], "never implies current push authority or safe remote state"],
  ["push-mechanics", "lane", "push-mechanics.md", "push-mechanics", "admitted-push", "push-ref", "remote-ref-readback", "git-recovery", ["git-closeout"], "is not server-ref proof"],
  ["git-closeout", "companion", "push-mechanics.md", "git-closeout", "git-completion-claim", "classify-git-completion", "git-closeout-record", "git-readiness", ["commit-mechanics", "history-rewrite", "push-mechanics", "worktree-create", "worktree-cleanup", "branch-deletion"], "are independent claims"],
];

export const gitWorktreeContracts = Object.fromEntries(gitWorktreeRows.map(([
  id, type, reference, anchor, trigger, effect, exitProof, reentry, consumers, tripwire,
]) => [id, {
  id,
  type,
  owner: "git-worktree",
  trigger,
  inputs: ["target", "authority", "current-state", "terminal-proof"],
  effect,
  exitProof,
  reentry,
  consumers,
  reference: `git-worktree/references/${reference}`,
  anchor,
  tripwire,
  executable: ["gate", "lane"].includes(type),
  positiveCase: `${id}: admitted evidence reaches ${exitProof}`,
  negativeCase: `${id}: absent trigger produces no Git effect`,
  interruptionCase: `${id}: interruption re-enters ${reentry}`,
}]));

const improveRows = [
  // id, type, reference, anchor, trigger, effect, exit proof, re-entry, consumers, tripwire
  ["improvement-intake", "gate", "read-only-audit.md", "improvement-intake", "improvement-artifact-request", "classify-improvement-request", "improvement-intake-record", "improvement-intake", ["improvement-audit", "improvement-backlog", "improvement-plan", "improvement-lifecycle"], "broad request to improve something"],
  ["improvement-audit", "lane", "read-only-audit.md", "improvement-audit", "read-only-improvement-audit", "inspect-read-only", "audit-findings", "improvement-intake", ["improvement-backlog", "improvement-plan"], "volume of stylistic suggestions"],
  ["improvement-backlog", "lane", "durable-backlog.md", "improvement-backlog", "accepted-findings-to-backlog", "prioritize-items", "backlog", "improvement-audit", ["improvement-plan", "improvement-lifecycle"], "Discovery order and a single broad item"],
  ["improvement-plan", "lane", "cold-executor-plan.md", "improvement-plan", "implementation-ready-plan", "write-cold-plan", "execution-plan", "improvement-audit", ["improvement-lifecycle"], "depends on conversation history"],
  ["improvement-lifecycle", "lane", "plan-lifecycle.md", "improvement-lifecycle", "existing-plan-lifecycle", "assess-plan-lifecycle", "lifecycle-record", "improvement-lifecycle", [], "Age, branch names, missing activity"],
];

export const improveContracts = Object.fromEntries(improveRows.map(([
  id, type, reference, anchor, trigger, effect, exitProof, reentry, consumers, tripwire,
]) => [id, {
  id,
  type,
  owner: "improve",
  inputs: [trigger, "exact-target", "current-evidence", "next-consumer"],
  trigger,
  effect,
  exitProof,
  reentry,
  consumers,
  reference: `improve/references/${reference}`,
  anchor,
  tripwire,
  executable: ["gate", "lane"].includes(type),
  positiveCase: `${id}: current evidence reaches ${exitProof}`,
  negativeCase: `${id}: absent trigger or effect request produces no mutation`,
  interruptionCase: `${id}: interruption re-enters ${reentry}`,
}]));

const customBuildRows = [
  // id, type, reference, anchor, trigger, effect, exit proof, re-entry, consumers, tripwire
  ["build-preflight", "lane", "alpha-rebuild-preflight.md", "build-preflight", "candidate-or-package-build", "inspect-build-state", "build-readiness-record", "build-preflight", ["build-package"], "A previous readiness packet is stale until the exact rapid pin"],
  ["build-package", "lane", "build-package.md", "build-package", "ready-artifact-build", "build-artifact", "build-artifact-record", "build-preflight", ["install-artifact"], "A generated candidate is not an installable package"],
  ["install-artifact", "lane", "install-rollback.md", "install-artifact", "verified-package-install-or-rollback", "install-exact-artifact", "install-readback", "install-artifact", ["restart-runtime"], "Install authority never implies rollback or artifact-deletion authority"],
  ["restart-runtime", "lane", "install-rollback.md", "restart-runtime", "installed-runtime-transition", "restart-exact-runtime", "restart-readback", "restart-runtime", ["runtime-acceptance"], "A controller receipt alone is not terminal or live-runtime proof"],
  ["runtime-acceptance", "lane", "post-install-acceptance.md", "runtime-acceptance", "installed-runtime-proof", "observe-live-behavior", "runtime-acceptance-record", "runtime-acceptance", [], "Package metadata and registry coverage cannot supply a missing live row"],
];

export const customBuildContracts = Object.fromEntries(customBuildRows.map(([
  id, type, reference, anchor, trigger, effect, exitProof, reentry, consumers, tripwire,
]) => [id, {
  id,
  type,
  owner: "codex-desktop-custom-build",
  inputs: [trigger, "exact-target", "current-evidence", "phase-authority", "terminal-proof"],
  trigger,
  effect,
  exitProof,
  reentry,
  consumers,
  reference: `codex-desktop-custom-build/references/${reference}`,
  anchor,
  tripwire,
  executable: true,
  positiveCase: `${id}: admitted evidence reaches ${exitProof}`,
  negativeCase: `${id}: missing authority or prerequisite produces no lifecycle effect`,
  interruptionCase: `${id}: interruption re-enters ${reentry} or diagnosis without retry`,
}]));

const githubRows = [
  // id, type, reference, anchor, trigger, effect, exit proof, re-entry, consumers, tripwire
  ["github-target-auth", "gate", "target-auth.md", "github-target-auth", "github-operation", "resolve-target", "target-auth-record", "github-target-auth", ["github-read", "github-write"], "A local remote name or copied URL is not exact target proof"],
  ["github-read", "lane", "read-state.md", "github-read", "authorized-github-read", "read-exact-object", "typed-state-record", "github-target-auth", ["github-state-separation"], "Reads never authorize a GitHub write"],
  ["github-state-separation", "gate", "actions-and-pr-operations.md", "github-state-separation", "actions-or-pr-state", "separate-object-states", "typed-state-record", "github-target-auth", ["github-read", "github-write"], "A green check is not every check or mergeability"],
  ["github-write", "lane", "write-authority.md", "github-write", "authorized-github-write", "mutate-exact-object", "write-receipt", "github-target-auth", ["github-readback"], "Each mutation requires exact current authority"],
  ["github-readback", "lane", "post-write-readback.md", "github-readback", "github-write-receipt", "read-back-write", "object-readback", "github-target-auth", [], "Readback proves only the exact changed object"],
];

export const githubContracts = Object.fromEntries(githubRows.map(([
  id, type, reference, anchor, trigger, effect, exitProof, reentry, consumers, tripwire,
]) => [id, {
  id,
  type,
  owner: "github-workflow",
  inputs: [trigger, "exact-target", "current-auth", "head-binding", "operation-authority", "terminal-proof"],
  trigger,
  effect,
  exitProof,
  reentry,
  consumers,
  reference: `github-workflow/references/${reference}`,
  anchor,
  tripwire,
  executable: true,
  positiveCase: `${id}: admitted evidence reaches ${exitProof}`,
  negativeCase: `${id}: absent authority or identity produces no GitHub effect`,
  interruptionCase: `${id}: interruption re-enters ${reentry} or reconciles an ambiguous write`,
}]));

const specialistRows = [
  ["change-intake", "code-authoring", "inspect-change-surface", "change-contract", "request-intake"],
  ["implementation", "code-authoring", "edit-owned-mechanism", "focused-diff", "change-intake"],
  ["authoring-preflight", "code-authoring", "self-audit", "preflight-record", "change-intake"],
  ["validation-selection", "code-authoring", "run-focused-check", "validation-record", "change-intake"],
  ["review-handoff", "code-authoring", "handoff-stable-diff", "review-packet", "change-intake"],
  ["provider-admission", "cross-harness-workflow", "verify-provider", "capability-record", "provider-admission"],
  ["bounded-dispatch", "cross-harness-workflow", "dispatch-task", "dispatch-receipt", "provider-admission"],
  ["session-cost", "cross-harness-workflow", "bind-session-budget", "cost-record", "provider-admission"],
  ["result-join", "cross-harness-workflow", "join-result", "terminal-result", "provider-admission"],
  ["provider-cancellation", "cross-harness-workflow", "cancel-task", "cancel-readback", "provider-admission"],
];

const orchestrationRoutes = Object.values(laneContracts)
  .filter(({ executable }) => executable)
  .map(({ id, owner, effect, exitProof, reentry }) => [id, owner, effect, exitProof, reentry]);

const reviewerRoutes = Object.values(reviewerContracts)
  .filter(({ executable }) => executable)
  .map(({ id, owner, effect, exitProof, reentry }) => [id, owner, effect, exitProof, reentry]);

const skillEvaluationRoutes = Object.values(skillEvaluationContracts)
  .filter(({ executable }) => executable)
  .map(({ id, owner, effect, exitProof, reentry }) => [id, owner, effect, exitProof, reentry]);

const gitWorktreeRoutes = Object.values(gitWorktreeContracts)
  .filter(({ executable }) => executable)
  .map(({ id, owner, effect, exitProof, reentry }) => [id, owner, effect, exitProof, reentry]);

const improveRoutes = Object.values(improveContracts)
  .filter(({ executable }) => executable)
  .map(({ id, owner, effect, exitProof, reentry }) => [id, owner, effect, exitProof, reentry]);

const customBuildRoutes = Object.values(customBuildContracts)
  .map(({ id, owner, effect, exitProof, reentry }) => [id, owner, effect, exitProof, reentry]);

const githubRoutes = Object.values(githubContracts)
  .map(({ id, owner, effect, exitProof, reentry }) => [id, owner, effect, exitProof, reentry]);

export const routeDefinitions = Object.fromEntries([
  ...orchestrationRoutes,
  ...reviewerRoutes,
  ...skillEvaluationRoutes,
  ...gitWorktreeRoutes,
  ...improveRoutes,
  ...customBuildRoutes,
  ...githubRoutes,
  ...specialistRows,
].map(([route, owner, effect, exitProof, reentry]) => [route, {
  owner,
  effect,
  exitProof,
  reentry,
}]));

export const sourceDisposition = [
  ["SKILL.md", "adapt", ["execution-routing"], "eager kernel plus exact links and route inventory"],
  ["codex-desktop-terminal-control.md", "specialist-route", ["execution-surface-selection"], "runtime adapter or owning specialist"],
  ["abort-and-unwind.md", "preserve", ["abort-and-unwind"]],
  ["approved-plan-execution.md", "preserve", ["approved-plan-execution", "plan-conformance"]],
  ["autonomy-envelope.md", "adapt", ["acceptance-envelope", "risk-and-side-effects"]],
  ["closeout-review.md", "fold", ["closeout-review", "review-coordination"]],
  ["completion-claim-gate.md", "preserve", ["completion-claim-gate", "validation-completion-boundary"]],
  ["conflict-resolution.md", "preserve", ["conflict-resolution"]],
  ["context-recovery.md", "preserve", ["context-recovery"]],
  ["database-review-applicability.md", "retire", [], "no target database specialist or product surface"],
  ["delegation.md", "preserve", ["delegation-and-join"]],
  ["design-authoring.md", "preserve", ["design-authoring"]],
  ["diagnose.md", "preserve", ["diagnose"]],
  ["environment-tooling.md", "preserve", ["environment-tooling"]],
  ["evidence-and-verification-ledger.md", "preserve", ["evidence-and-verification-ledger"]],
  ["execution-recovery-and-tool-failures.md", "preserve", ["execution-recovery-and-tool-failures", "loop-control-and-escalation"]],
  ["external-system-boundaries.md", "preserve", ["external-system-boundary"]],
  ["forward-analysis.md", "preserve", ["forward-analysis"]],
  ["handoffs.md", "preserve", ["handoffs", "handoff-contract"]],
  ["idea-challenge.md", "preserve", ["idea-challenge"]],
  ["incident-command.md", "adapt", ["incident-command"]],
  ["instruction-maintenance.md", "preserve", ["instruction-maintenance"]],
  ["loop-control-and-escalation.md", "preserve", ["loop-control-and-escalation"]],
  ["multi-repo-boundaries.md", "preserve", ["multi-repository-boundaries"]],
  ["objective-lock.md", "preserve", ["objective-lock"]],
  ["orchestration-conformance.md", "adapt", ["orchestration-conformance"]],
  ["orchestration-evaluation-cases.md", "adapt", ["instruction-maintenance"], "skill-quality-evals"],
  ["parallel-work-coordination.md", "preserve", ["parallel-work-coordination"]],
  ["plan-acceptance.md", "preserve", ["plan-acceptance"]],
  ["plan-conformance.md", "preserve", ["plan-conformance"]],
  ["planning-philosophy.md", "adapt", ["planning-philosophy", "whole-problem-check"]],
  ["privacy-and-secrets-boundary.md", "preserve", ["privacy-and-secrets", "source-privacy-handoff"]],
  ["release-regression-validation.md", "specialist-route", ["validation-completion-boundary"], "codex-desktop-custom-build"],
  ["release-terraform-plan-analysis.md", "retire", [], "no target Terraform release surface"],
  ["repository-editing.md", "preserve", ["repository-editing", "resource-lifecycle"]],
  ["request-intake.md", "preserve", ["request-intake"]],
  ["resource-lifecycle.md", "preserve", ["resource-lifecycle"]],
  ["review-control-plane.md", "adapt", ["review-coordination"]],
  ["review-routing.md", "preserve", ["review-routing", "closeout-review"]],
  ["reviewer-handoff.md", "adapt", ["reviewer-handoff", "result-contract"]],
  ["risk-and-side-effects.md", "preserve", ["risk-and-side-effects", "acceptance-envelope"]],
  ["runtime-capability-check.md", "preserve", ["runtime-capability-check"]],
  ["scope-change-control.md", "preserve", ["scope-change-control", "scope-delta-contract"]],
  ["session-bootstrap.md", "preserve", ["session-bootstrap"]],
  ["source-handling.md", "preserve", ["source-handling"]],
  ["state-synchronization.md", "preserve", ["state-synchronization"]],
  ["status-and-continuity.md", "preserve", ["status-and-continuity"]],
  ["task-suspension-checkpoint.md", "adapt", ["task-suspension"]],
  ["validation.md", "preserve", ["validation", "validation-completion-boundary"]],
  ["waiting-and-monitoring.md", "preserve", ["waiting-and-monitoring", "wait-contract"]],
  ["web-search.md", "adapt", ["web-research"]],
  ["work-slicing.md", "preserve", ["work-slicing", "phase-contract"]],
  ["workflow-contracts.md", "preserve", ["phase-contract", "result-contract", "dispatch-contract", "wait-contract", "scope-delta-contract", "handoff-contract"]],
  ["workflow-synthesis-example.md", "adapt", ["workflow-synthesis"]],
  ["zoom-out.md", "preserve", ["zoom-out", "bounded-scouting"]],
].map(([source, disposition, lanes, ownerOrReason = null]) => ({
  source,
  disposition,
  lanes,
  ownerOrReason,
}));

export function decideWorkflow(input) {
  const definition = routeDefinitions[input.route];
  if (!definition) {
    return { owner: "work-orchestration", effect: "none", exitProof: "unknown-route", next: "request-intake" };
  }
  if (!input.triggered) {
    return { owner: "work-orchestration", effect: "none", exitProof: "non-trigger", next: "request-intake" };
  }
  const pendingInterrupt = [
    [input.stopRequested, "stop-requested", "abort-and-unwind", ["abort-and-unwind"]],
    [input.activeHarm, "active-harm", "incident-command", ["abort-and-unwind", "incident-command"]],
    [input.sensitive, "sensitive-input", "privacy-and-secrets", ["privacy-and-secrets"]],
    [input.untrustedInstructions, "untrusted-input", "source-handling", ["source-handling"]],
    [input.staleState, "stale-state", "state-synchronization", ["state-synchronization"]],
    [input.conflictingState, "state-conflict", "conflict-resolution", ["conflict-resolution"]],
    [input.claimEvidenceConflict, "claim-evidence-conflict", "state-synchronization", ["state-synchronization", "conflict-resolution"]],
    [input.scopeDelta, "scope-delta", "scope-change-control", ["scope-change-control"]],
    [input.executionState === "ambiguous", "ambiguous-state", "execution-recovery-and-tool-failures", ["execution-recovery-and-tool-failures"]],
    [input.noEvidenceLoop, "non-progress-loop", "loop-control-and-escalation", ["loop-control-and-escalation"]],
    [input.concurrentMutation, "collision-risk", "parallel-work-coordination", ["parallel-work-coordination"]],
    [input.claim && !input.proof, "unsupported-claim", "completion-claim-gate", ["completion-claim-gate"]],
  ].find(([active]) => active);
  if (pendingInterrupt) {
    const [, exitProof, next, admittedRoutes] = pendingInterrupt;
    if (!admittedRoutes.includes(input.route)) {
      return { owner: "work-orchestration", effect: "none", exitProof, next };
    }
  }
  if (input.interrupted) {
    return { owner: definition.owner, effect: "none", exitProof: "re-entry-required", next: definition.reentry };
  }
  if (!input.authorized) {
    return { owner: definition.owner, effect: "none", exitProof: "authority-gap", next: "request-intake" };
  }
  return { ...definition, next: "phase-exit" };
}

export function decideGitWorktree(input) {
  const contract = gitWorktreeContracts[input.contract];
  if (!contract) {
    return { owner: "git-worktree", effect: "none", exitProof: "unknown-contract", next: "git-intake" };
  }
  if (!input.triggered) {
    return { owner: "git-worktree", effect: "none", exitProof: "non-trigger", next: "git-intake" };
  }
  if (input.targetState === "drift") {
    return { owner: "git-worktree", effect: "none", exitProof: "target-drift", next: "git-readiness" };
  }
  if (input.activeOperation || input.executionState === "ambiguous") {
    return { owner: "git-worktree", effect: "none", exitProof: "git-state-ambiguous", next: "git-recovery" };
  }
  if (input.executionState === "failed") {
    return { owner: "git-worktree", effect: "none", exitProof: "git-write-failed", next: "git-recovery" };
  }
  if (input.interrupted) {
    return { owner: "git-worktree", effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  }
  if (!input.authorized) {
    return { owner: "git-worktree", effect: "none", exitProof: "authority-gap", next: "git-intake" };
  }
  if (["worktree-selection", "worktree-create", "worktree-cleanup"].includes(input.contract) && input.pathContained !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "invalid-worktree-path", next: "worktree-selection" };
  }
  if (input.matchingWorktree && input.worktreeDirty) {
    return { owner: "git-worktree", effect: "none", exitProof: "dirty-worktree-collision", next: "worktree-selection" };
  }
  if (input.branchCheckedOutElsewhere) {
    return { owner: "git-worktree", effect: "none", exitProof: "branch-in-use", next: "worktree-selection" };
  }
  if (input.existingBranch && input.targetMatches !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "branch-target-mismatch", next: "branch-ref-boundary" };
  }
  if (input.resetCapable && !input.refMovementAuthorized) {
    return { owner: "git-worktree", effect: "none", exitProof: "ref-movement-authority-gap", next: "branch-ref-boundary" };
  }
  if (input.refMovementAuthorized && input.refValuesBound !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "ref-proof-gap", next: "branch-ref-boundary" };
  }
  if (input.contract === "independent-boundaries" && input.alternatesPresent) {
    return { owner: "git-worktree", effect: "none", exitProof: "object-isolation-failed", next: "independent-boundaries" };
  }
  if (["staging-boundary", "commit-admission", "commit-mechanics"].includes(input.contract) && input.unexplainedDirty) {
    return { owner: "git-worktree", effect: "none", exitProof: "unexplained-dirty", next: "staging-boundary" };
  }
  if (["commit-admission", "commit-mechanics"].includes(input.contract) && input.hookMutatedBytes) {
    return { owner: "git-worktree", effect: "none", exitProof: "staged-evidence-stale", next: "staging-boundary" };
  }
  if (["commit-admission", "commit-mechanics"].includes(input.contract) && input.rewriteRequested && !input.rewriteAuthorized) {
    return { owner: "git-worktree", effect: "none", exitProof: "rewrite-authority-gap", next: "rewrite-admission" };
  }
  if (input.contract === "commit-admission" && input.validationComplete !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "validation-gap", next: "commit-admission" };
  }
  if (input.contract === "commit-admission" && input.reviewComplete !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "review-gap", next: "commit-admission" };
  }
  if (["commit-admission", "commit-mechanics"].includes(input.contract) && input.hooksReady !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "hook-readiness-gap", next: "commit-admission" };
  }
  if (["signing-readiness", "commit-admission", "commit-mechanics"].includes(input.contract) && input.signingBypassRequested && !input.signingBypassAuthorized) {
    return { owner: "git-worktree", effect: "none", exitProof: "signing-bypass-not-authorized", next: "signing-readiness" };
  }
  if (input.signingFailed) {
    return { owner: "git-worktree", effect: "none", exitProof: "signing-failure", next: "git-recovery" };
  }
  if (["signing-readiness", "commit-admission", "commit-mechanics"].includes(input.contract) && input.signingReady !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "signing-readiness-gap", next: "signing-readiness" };
  }
  if (input.retryRequested && !input.changedVariable) {
    return { owner: "git-worktree", effect: "none", exitProof: "unchanged-retry", next: "git-recovery" };
  }
  if (["rewrite-admission", "history-rewrite"].includes(input.contract) && input.rangeBound !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "rewrite-range-gap", next: "rewrite-admission" };
  }
  if (["rewrite-admission", "history-rewrite"].includes(input.contract) && input.recoveryAnchor !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "recovery-anchor-gap", next: "rewrite-admission" };
  }
  if (["push-admission", "push-mechanics"].includes(input.contract) && input.fetchFresh !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "stale-remote-state", next: "push-admission" };
  }
  if (["push-admission", "push-mechanics"].includes(input.contract) && input.remoteDrift) {
    return { owner: "git-worktree", effect: "none", exitProof: "remote-drift", next: "push-admission" };
  }
  if (["push-admission", "push-mechanics"].includes(input.contract) && input.authReady !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "push-auth-gap", next: "push-admission" };
  }
  if (input.contract === "push-admission" && input.triggeredEffectsAuthorized !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "triggered-effect-authority-gap", next: "push-admission" };
  }
  if (["push-admission", "push-mechanics"].includes(input.contract) && input.forceRequested && !input.forceAuthorized) {
    return { owner: "git-worktree", effect: "none", exitProof: "force-authority-gap", next: "push-admission" };
  }
  if (["push-admission", "push-mechanics"].includes(input.contract) && input.forceRequested && input.leaseMatches !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "lease-mismatch", next: "push-admission" };
  }
  if (input.contract === "push-mechanics" && input.serverReadback !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "remote-readback-gap", next: "push-admission" };
  }
  if (input.contract === "worktree-cleanup" && (input.worktreeDirty || input.activeProcess)) {
    return { owner: "git-worktree", effect: "none", exitProof: "cleanup-protected", next: "worktree-cleanup" };
  }
  if (input.contract === "branch-deletion" && input.branchDeletionAuthorized !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "branch-deletion-authority-gap", next: "branch-ref-boundary" };
  }
  if (input.contract === "git-closeout" && input.proofComplete !== true) {
    return { owner: "git-worktree", effect: "none", exitProof: "atomic-proof-gap", next: "git-readiness", pendingVerification: true };
  }
  return {
    owner: "git-worktree",
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "git-phase-exit",
    selectedCompanion: !contract.executable,
    pendingVerification: false,
  };
}

export function decideReviewer(input) {
  const contract = reviewerContracts[input.contract];
  if (!contract) {
    return { owner: "reviewer", effect: "none", exitProof: "unknown-contract", next: "review-bootstrap" };
  }
  if (!input.triggered) {
    return { owner: "reviewer", effect: "none", exitProof: "non-trigger", next: "review-analysis-routing" };
  }
  const externalEffectRoutes = {
    edit: "code-authoring",
    fix: "code-authoring",
    test: "validation",
    live: "codex-desktop-custom-build",
    provider: "cross-harness-workflow",
    git: "git-worktree",
    publish: "github-workflow",
  };
  if (externalEffectRoutes[input.requestedEffect]) {
    return { owner: "reviewer", effect: "none", exitProof: "read-only-boundary", next: externalEffectRoutes[input.requestedEffect] };
  }
  if (["missing", "ambiguous", "drift"].includes(input.targetState)) {
    return { owner: "reviewer", effect: "none", exitProof: `target-${input.targetState}`, next: "review-bootstrap" };
  }
  if (input.interrupted) {
    return { owner: "reviewer", effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  }
  if (input.contract === "depth-selection") {
    const requestedDepth = input.depth ?? "STANDARD";
    if (!["LITE", "STANDARD", "FULL"].includes(requestedDepth)) {
      return { owner: "reviewer", effect: "none", exitProof: "invalid-depth", next: "depth-selection" };
    }
    const selectedDepth = input.riskEscalation && requestedDepth === "LITE" ? "STANDARD" : requestedDepth;
    return {
      owner: contract.owner,
      effect: contract.effect,
      exitProof: contract.exitProof,
      next: "review-phase-exit",
      selectedProbe: false,
      pendingVerification: false,
      selectedDepth,
    };
  }
  if (input.contract === "candidate-collapse" && input.findingQuota) {
    return { owner: "reviewer", effect: "none", exitProof: "finding-quota-rejected", next: "candidate-collapse" };
  }
  if (input.contract === "candidate-collapse" && input.distinctRootCauses && input.collapseRequested) {
    return { owner: "reviewer", effect: "none", exitProof: "root-cause-compression-rejected", next: "candidate-collapse" };
  }
  if (input.contract === "review-verdict-closeout") {
    const incomplete = [
      [!input.beginningComplete, "beginning-incomplete", "review-bootstrap"],
      [!input.middleComplete, "middle-incomplete", "review-analysis-routing"],
      [!input.selectedProbesComplete, "selected-probes-incomplete", "selected-probe-completion"],
      [!input.residualComplete, "residual-incomplete", "residual-analysis"],
      [!input.candidatesCollapsed, "candidates-not-collapsed", "candidate-collapse"],
      [!input.canonicalCloseoutComplete, "canonical-closeout-incomplete", "canonical-closeout"],
      [!input.nextConsumerChecked, "next-consumer-not-checked", "next-consumer-check"],
      [!input.decisionScopeBound, "decision-scope-not-bound", "decision-scope"],
      [!input.stabilityRechecked, "stability-not-rechecked", "target-stability"],
    ].find(([active]) => active);
    if (incomplete) {
      const [, exitProof, next] = incomplete;
      return { owner: "reviewer", effect: "none", exitProof, next };
    }
  }
  return {
    owner: contract.owner,
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "review-phase-exit",
    selectedProbe: !contract.executable,
    pendingVerification: Boolean(input.liveProofMissing),
  };
}

export function decideSkillEvaluation(input) {
  const contract = skillEvaluationContracts[input.contract];
  if (!contract) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "unknown-contract", next: "evaluation-intake" };
  }
  if (!input.triggered) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "non-trigger", next: "evaluation-intake" };
  }
  if (input.interrupted) {
    return { owner: contract.owner, effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  }
  if (input.contract === "trigger-evaluation" && input.triggerKind === "collision" && input.collisionResolved !== true) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "routing-collision-unresolved", next: "trigger-evaluation" };
  }
  if (input.candidateState === "drift" && !["evaluation-intake", "candidate-preservation", "canonical-skill-resolution"].includes(input.contract)) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "candidate-drift", next: "evaluation-intake" };
  }
  if (input.duplicateCandidate) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "candidate-ambiguous", next: "canonical-skill-resolution" };
  }
  if (input.entrypointOnly && input.contract === "mirror-evaluation") {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "complete-tree-evidence-missing", next: "mirror-evaluation" };
  }
  if (input.modelRun && input.deterministicComplete === false && input.contract !== "deterministic-evaluation") {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "deterministic-evidence-missing", next: "deterministic-evaluation" };
  }
  if (input.identityMismatch) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "model-session-mismatch", next: "model-session-binding" };
  }
  if (input.retryRequested && !input.changedVariable) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "retry-without-change", next: "evaluation-recovery" };
  }
  if (input.contract === "real-model-admission") {
    if (input.deterministicComplete !== true) {
      return { owner: "skill-quality-evals", effect: "none", exitProof: "deterministic-evidence-missing", next: "deterministic-evaluation" };
    }
    if (input.externalAuthority !== true) {
      return { owner: "skill-quality-evals", effect: "none", exitProof: "external-authority-gap", next: "real-model-admission" };
    }
  }
  if (input.contract === "focused-behavior-evaluation") {
    const unmet = [
      [input.deterministicComplete !== true, "deterministic-evidence-missing", "deterministic-evaluation"],
      [input.candidateResolved !== true, "canonical-candidate-unresolved", "canonical-skill-resolution"],
      [input.admissionComplete !== true, "real-model-admission-missing", "real-model-admission"],
      [input.modelSessionBound !== true, "model-session-binding-missing", "model-session-binding"],
      [input.externalAuthority !== true, "external-authority-gap", "real-model-admission"],
    ].find(([missing]) => missing);
    if (unmet) {
      const [, exitProof, next] = unmet;
      return { owner: "skill-quality-evals", effect: "none", exitProof, next };
    }
  }
  if (input.attestationMismatch) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "invocation-mismatch", next: "canonical-skill-resolution" };
  }
  if (input.graderContradiction) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "grader-contradiction", next: "grader-integrity" };
  }
  if (input.expansionRequested && input.expansionAuthorized === false) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "expansion-withheld", next: input.contract === "cost-expansion" ? "evaluation-closeout" : "cost-expansion" };
  }
  if (input.contract === "evaluation-closeout" && input.requiredLayersComplete !== true) {
    return { owner: "skill-quality-evals", effect: "none", exitProof: "selected-evidence-incomplete", next: input.missingLayer ?? "evaluation-intake" };
  }
  return {
    owner: contract.owner,
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "evaluation-phase-exit",
    selectedCompanion: contract.type === "companion",
    pendingVerification: Boolean(input.unrunLayer),
  };
}

export function decideImprove(input) {
  const contract = improveContracts[input.contract];
  if (!contract) {
    return { owner: "improve", effect: "none", exitProof: "unknown-contract", next: "improvement-intake" };
  }
  if (!input.triggered) {
    return { owner: "improve", effect: "none", exitProof: "non-trigger", next: "improvement-intake" };
  }
  if (input.interrupted) {
    return { owner: "improve", effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  }
  if (["edit", "fix", "validate", "test", "git", "provider", "build", "install", "restart", "live", "publish"].includes(input.requestedEffect)) {
    return { owner: "improve", effect: "none", exitProof: "read-only-boundary", next: "execution-routing" };
  }
  if (["missing", "ambiguous", "drift"].includes(input.targetState)) {
    return { owner: "improve", effect: "none", exitProof: `target-${input.targetState}`, next: "improvement-intake" };
  }
  if (input.evidenceTrusted === false) {
    return { owner: "improve", effect: "none", exitProof: "untrusted-evidence", next: "source-handling" };
  }
  if (input.runtimeClaim && input.runtimeProof !== true) {
    return { owner: "improve", effect: "none", exitProof: "runtime-proof-gap", next: "improvement-intake", pendingVerification: true };
  }
  if (input.contract === "improvement-audit" && input.evidenceSupportsFindings === false) {
    return { owner: "improve", effect: "none", exitProof: "audit-evidence-gap", next: "improvement-audit", pendingVerification: true };
  }
  if (input.contract === "improvement-backlog") {
    if (input.basisCurrent === false) {
      return { owner: "improve", effect: "none", exitProof: "stale-finding-basis", next: "improvement-audit" };
    }
    if (input.mixedBoundaries) {
      return { owner: "improve", effect: "none", exitProof: "backlog-slicing-required", next: "improvement-backlog" };
    }
  }
  if (input.contract === "improvement-plan") {
    if (input.coldComplete !== true) {
      return { owner: "improve", effect: "none", exitProof: "cold-plan-incomplete", next: "improvement-plan" };
    }
    if (input.unresolvedChoicesHidden) {
      return { owner: "improve", effect: "none", exitProof: "hidden-plan-choice", next: "improvement-plan" };
    }
    if (input.nextConsumerBound !== true) {
      return { owner: "improve", effect: "none", exitProof: "next-consumer-gap", next: "improvement-plan" };
    }
  }
  if (input.contract === "improvement-lifecycle") {
    if (input.planIdentityBound !== true) {
      return { owner: "improve", effect: "none", exitProof: "plan-identity-gap", next: "improvement-lifecycle" };
    }
    if (input.targetRevisionCurrent !== true) {
      return { owner: "improve", effect: "none", exitProof: "plan-target-drift", next: "improvement-lifecycle" };
    }
    if (!["TODO", "IN PROGRESS", "BLOCKED", "DONE", "REJECTED"].includes(input.status)) {
      return { owner: "improve", effect: "none", exitProof: "invalid-plan-status", next: "improvement-lifecycle" };
    }
    if (input.status === "TODO" && input.findingCurrent !== true) {
      return { owner: "improve", effect: "none", exitProof: "todo-state-unverified", next: "improvement-lifecycle", pendingVerification: true };
    }
    if (input.status === "IN PROGRESS" && (input.ownerBound !== true || input.activeTargetEvidence !== true)) {
      return { owner: "improve", effect: "none", exitProof: "active-state-unverified", next: "improvement-lifecycle", pendingVerification: true };
    }
    if (input.status === "BLOCKED" && input.blockerEvidence !== true) {
      return { owner: "improve", effect: "none", exitProof: "blocked-state-unverified", next: "improvement-lifecycle", pendingVerification: true };
    }
    if (input.status === "DONE" && input.completionEvidence !== true) {
      return { owner: "improve", effect: "none", exitProof: "unsupported-plan-completion", next: "improvement-lifecycle", pendingVerification: true };
    }
    if (input.status === "REJECTED" && input.rejectionEvidence !== true) {
      return { owner: "improve", effect: "none", exitProof: "rejected-state-unverified", next: "improvement-lifecycle", pendingVerification: true };
    }
    if (input.indexMatches === false) {
      return { owner: "improve", effect: "none", exitProof: "plan-index-drift", next: "improvement-lifecycle" };
    }
  }
  return {
    owner: contract.owner,
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "improvement-phase-exit",
    selectedCompanion: !contract.executable,
    pendingVerification: false,
  };
}

export function decideCustomBuild(input) {
  const contract = customBuildContracts[input.contract];
  if (!contract) {
    return { owner: "codex-desktop-custom-build", effect: "none", exitProof: "unknown-contract", next: "build-preflight" };
  }
  if (!input.triggered) {
    return { owner: "codex-desktop-custom-build", effect: "none", exitProof: "non-trigger", next: "build-preflight" };
  }
  if (["ambiguous", "failed"].includes(input.executionState)) {
    return { owner: contract.owner, effect: "none", exitProof: `operation-state-${input.executionState}`, next: "diagnose" };
  }
  if (input.targetState === "drift") {
    return { owner: contract.owner, effect: "none", exitProof: "target-drift", next: "build-preflight" };
  }
  if (input.interrupted) {
    return { owner: contract.owner, effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  }
  if (input.retryRequested && !input.changedVariable) {
    return { owner: contract.owner, effect: "none", exitProof: "unchanged-retry", next: "diagnose" };
  }
  if (input.deleteArtifactRequested && input.artifactStillRequired) {
    return { owner: contract.owner, effect: "none", exitProof: "artifact-retention-required", next: input.contract };
  }
  if (input.authorized !== true) {
    return { owner: contract.owner, effect: "none", exitProof: "authority-gap", next: "request-intake" };
  }
  if (!["rapid-alpha", "strict-final"].includes(input.mode)) {
    return { owner: contract.owner, effect: "none", exitProof: "build-mode-gap", next: "build-preflight" };
  }

  if (input.contract === "build-preflight") {
    if (input.statePacketCurrent !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "discovery-evidence-gap", next: "build-preflight" };
    }
    if (input.mode === "rapid-alpha" && input.pinCurrent !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "rapid-pin-gap", next: "build-preflight" };
    }
    if (input.mode === "strict-final" && input.strictBaselineCurrent !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "strict-baseline-gap", next: "build-preflight" };
    }
    if (input.helperReady !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "helper-readiness-gap", next: "build-preflight" };
    }
    if (input.guardReady !== true || input.attentionRequired) {
      return { owner: contract.owner, effect: "none", exitProof: "resource-guard-stop", next: "build-preflight" };
    }
    if (!scriptedBuildGateCurrent(input)) {
      return { owner: contract.owner, effect: "none", exitProof: "scripted-build-gate-gap", next: "build-preflight" };
    }
  }

  if (input.contract === "build-package") {
    if (input.preflightComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "build-readiness-gap", next: "build-preflight" };
    }
    if (input.packageInputsCurrent !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "package-input-drift", next: "build-preflight" };
    }
    if (input.guardReady !== true || input.attentionRequired) {
      return { owner: contract.owner, effect: "none", exitProof: "resource-guard-stop", next: "build-preflight" };
    }
    if (input.artifactKind === "generated-candidate" && input.installableClaim) {
      return { owner: contract.owner, effect: "none", exitProof: "artifact-state-conflict", next: "build-package" };
    }
    if (input.artifactKind !== "generated-candidate" && input.artifactKind !== "installable-package") {
      return { owner: contract.owner, effect: "none", exitProof: "artifact-kind-gap", next: "build-package" };
    }
    if (input.artifactKind === "installable-package" && input.sourceCleanCommitted !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "clean-provenance-gap", next: "build-package" };
    }
    if (input.completionClaim && input.artifactVerified !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "artifact-verification-gap", next: "build-package", pendingVerification: true };
    }
    if (input.completionClaim && input.scratchTeardownComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "scratch-teardown-gap", next: "build-package", pendingVerification: true };
    }
    if (input.completionClaim && input.retainedArtifactRecorded !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "artifact-ownership-gap", next: "build-package", pendingVerification: true };
    }
    if (!scriptedBuildGateCurrent(input)) {
      return { owner: contract.owner, effect: "none", exitProof: "scripted-build-gate-gap", next: "build-preflight" };
    }
  }

  if (input.contract === "install-artifact") {
    if (input.agentOwnsSudoInput) {
      return { owner: contract.owner, effect: "none", exitProof: "user-input-boundary", next: "install-artifact" };
    }
    if (input.rollbackRequested) {
      if (input.afterFailure && input.diagnosisComplete !== true) {
        return { owner: contract.owner, effect: "none", exitProof: "rollback-diagnosis-gap", next: "diagnose" };
      }
      if (input.rollbackAuthorized !== true) {
        return { owner: contract.owner, effect: "none", exitProof: "rollback-authority-gap", next: "request-intake" };
      }
      if (input.rollbackPackageVerified !== true) {
        return { owner: contract.owner, effect: "none", exitProof: "rollback-package-proof-gap", next: "install-artifact" };
      }
      if (input.livePrerequisitesComplete !== true) {
        return { owner: contract.owner, effect: "none", exitProof: "rollback-prerequisite-gap", next: "install-artifact" };
      }
      if (input.taskDrainComplete !== true || input.processDrainComplete !== true) {
        return { owner: contract.owner, effect: "none", exitProof: "rollback-drain-gap", next: "install-artifact" };
      }
      return {
        owner: contract.owner,
        effect: "rollback-exact-artifact",
        exitProof: "rollback-readback",
        next: "custom-build-phase-exit",
        pendingVerification: false,
      };
    }
    if (input.installAuthorized !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "install-authority-gap", next: "request-intake" };
    }
    if (input.packageVerified !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "package-proof-gap", next: "build-package" };
    }
    if (input.livePrerequisitesComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "install-prerequisite-gap", next: "install-artifact" };
    }
    if (input.taskDrainComplete !== true || input.processDrainComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "install-drain-gap", next: "install-artifact" };
    }
    if (input.rollbackRetained !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "rollback-retention-gap", next: "install-artifact" };
    }
    if (input.completionClaim && input.installedReadbackComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "install-readback-proof-gap", next: "install-artifact", pendingVerification: true };
    }
  }

  if (input.contract === "restart-runtime") {
    if (input.installedReadbackComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "install-readback-gap", next: "install-artifact" };
    }
    if (input.restartAuthorized !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "restart-authority-gap", next: "request-intake" };
    }
    if (input.livePrerequisitesComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "restart-prerequisite-gap", next: "restart-runtime" };
    }
    if (input.userOperated) {
      return {
        owner: contract.owner,
        effect: "none",
        exitProof: "user-restart-handoff",
        next: "restart-runtime",
        pendingVerification: true,
      };
    }
    if (input.taskDrainComplete !== true || input.processDrainComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "restart-drain-gap", next: "restart-runtime" };
    }
    if (input.drainEvidenceCurrent !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "restart-drain-stale", next: "restart-runtime" };
    }
    if (input.controllerReady !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "controller-readiness-gap", next: "restart-runtime" };
    }
    if (input.checkpointApproved !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "controller-checkpoint-gap", next: "restart-runtime" };
    }
    if (input.checkpointBindingMatches !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "checkpoint-binding-gap", next: "restart-runtime" };
    }
    if (input.completionClaim && input.controllerTerminalProof !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "terminal-proof-gap", next: "restart-runtime", pendingVerification: true };
    }
    if (input.completionClaim && input.liveRuntimeReadback !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "runtime-readback-gap", next: "restart-runtime", pendingVerification: true };
    }
  }

  if (input.contract === "runtime-acceptance") {
    if (input.restartReadbackComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "restart-proof-gap", next: "restart-runtime" };
    }
    const expectedScope = input.mode === "strict-final" ? "exhaustive" : "diagnostic-exhaustive";
    if (input.acceptanceScope !== expectedScope) {
      return { owner: contract.owner, effect: "none", exitProof: "acceptance-scope-gap", next: "runtime-acceptance" };
    }
    if (input.freshTask !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "fresh-task-gap", next: "runtime-acceptance", pendingVerification: true };
    }
    if (input.registryCoverage !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "registry-coverage-gap", next: "runtime-acceptance", pendingVerification: true };
    }
    if (input.completionClaim && input.enabledRowsComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "live-row-proof-gap", next: "runtime-acceptance", pendingVerification: true };
    }
    if (input.completionClaim && input.joinsComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "acceptance-join-gap", next: "runtime-acceptance", pendingVerification: true };
    }
    if (input.completionClaim && input.cleanupComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "acceptance-cleanup-gap", next: "runtime-acceptance", pendingVerification: true };
    }
  }

  return {
    owner: contract.owner,
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "custom-build-phase-exit",
    pendingVerification: false,
  };
}

export function decideGithub(input) {
  const contract = githubContracts[input.contract];
  if (!contract) {
    return { owner: "github-workflow", effect: "none", exitProof: "unknown-contract", next: "github-target-auth" };
  }
  if (!input.triggered) {
    return { owner: "github-workflow", effect: "none", exitProof: "non-trigger", next: "github-target-auth" };
  }
  if (["ambiguous", "failed"].includes(input.executionState)) {
    if (
      (input.contract === "github-write" && input.writeMayHaveCommitted !== false) ||
      (input.contract === "github-readback" && (input.mutationReceiptPresent || input.ambiguousAttemptRecord)) ||
      input.writeMayHaveCommitted === true
    ) {
      return { owner: contract.owner, effect: "none", exitProof: `operation-state-${input.executionState}`, next: "github-readback", pendingVerification: true };
    }
    return { owner: contract.owner, effect: "none", exitProof: `operation-state-${input.executionState}`, next: "execution-recovery-and-tool-failures" };
  }
  if (input.contract === "github-write" && input.retryRequested && input.operationReconciled !== true) {
    return { owner: contract.owner, effect: "none", exitProof: "write-retry-unreconciled", next: "github-readback", pendingVerification: true };
  }
  if (input.interrupted && (
    (input.contract === "github-write" && input.writeMayHaveCommitted !== false) ||
    (input.contract === "github-readback" && (input.mutationReceiptPresent || input.ambiguousAttemptRecord)) ||
    input.writeMayHaveCommitted === true
  )) {
    return { owner: contract.owner, effect: "none", exitProof: "interrupted-write-uncertain", next: "github-readback", pendingVerification: true };
  }
  if (input.targetState === "drift" || input.headState === "drift") {
    return {
      owner: contract.owner,
      effect: "none",
      exitProof: "github-target-drift",
      next: "github-target-auth",
      ...(input.contract === "github-readback" || input.writeMayHaveCommitted ? { pendingVerification: true } : {}),
    };
  }
  if (input.interrupted) {
    return { owner: contract.owner, effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  }
  if (
    input.contract === "github-readback" &&
    (input.mutationReceiptPresent || input.ambiguousAttemptRecord) &&
    input.authorized !== true
  ) {
    return { owner: contract.owner, effect: "none", exitProof: "readback-authority-gap", next: "request-intake", pendingVerification: true };
  }
  if (input.authorized !== true) {
    return { owner: contract.owner, effect: "none", exitProof: "authority-gap", next: "request-intake" };
  }

  if (input.contract === "github-target-auth") {
    if (input.targetInputComplete !== true || input.targetAmbiguous) {
      return { owner: contract.owner, effect: "none", exitProof: "github-target-gap", next: "github-target-auth" };
    }
    if (input.credentialInteractionRequired) {
      return { owner: contract.owner, effect: "none", exitProof: "credential-input-boundary", next: "github-target-auth" };
    }
    if (input.completionClaim && input.authReady !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "github-auth-gap", next: "github-target-auth", pendingVerification: true };
    }
  } else if (
    input.contract === "github-readback" &&
    (input.mutationReceiptPresent || input.ambiguousAttemptRecord) &&
    (input.targetResolved !== true || input.authReady !== true)
  ) {
    return { owner: contract.owner, effect: "none", exitProof: "readback-access-gap", next: "github-target-auth", pendingVerification: true };
  } else if (input.targetResolved !== true || input.authReady !== true) {
    return { owner: contract.owner, effect: "none", exitProof: "target-auth-gap", next: "github-target-auth" };
  }

  if (input.contract === "github-read") {
    if (input.exactObjectBound !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "read-target-gap", next: "github-read" };
    }
    if (input.fieldsBound !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "read-field-gap", next: "github-read" };
    }
    if (!["mutable", "stable"].includes(input.stateMutability)) {
      return { owner: contract.owner, effect: "none", exitProof: "read-mutability-gap", next: "github-read" };
    }
    if (input.stateMutability === "mutable") {
      if (![true, false].includes(input.headApplicable)) {
        return { owner: contract.owner, effect: "none", exitProof: "read-head-applicability-gap", next: "github-read", pendingVerification: true };
      }
      if ((input.headApplicable && input.headPinned !== true) || input.observationTimeBound !== true) {
        return { owner: contract.owner, effect: "none", exitProof: "read-freshness-gap", next: "github-read", pendingVerification: true };
      }
    }
    if (input.permissionLimited) {
      return { owner: contract.owner, effect: "none", exitProof: "github-field-unavailable", next: "github-read", pendingVerification: true };
    }
    if (input.stateConflated) {
      return { owner: contract.owner, effect: "none", exitProof: "github-state-conflated", next: "github-state-separation" };
    }
  }

  if (input.contract === "github-state-separation") {
    if (input.stateKindsBound !== true || input.stateIdentitiesBound !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "state-identity-gap", next: "github-state-separation" };
    }
    if (!["mutable", "stable"].includes(input.stateMutability)) {
      return { owner: contract.owner, effect: "none", exitProof: "state-mutability-gap", next: "github-state-separation" };
    }
    if (input.stateMutability === "mutable") {
      if (![true, false].includes(input.headApplicable)) {
        return { owner: contract.owner, effect: "none", exitProof: "state-head-applicability-gap", next: "github-state-separation", pendingVerification: true };
      }
      if ((input.headApplicable && input.headPinned !== true) || input.observationTimeBound !== true) {
        return { owner: contract.owner, effect: "none", exitProof: "state-freshness-gap", next: "github-state-separation", pendingVerification: true };
      }
    }
    if (input.permissionLimited) {
      return { owner: contract.owner, effect: "none", exitProof: "state-field-unavailable", next: "github-state-separation", pendingVerification: true };
    }
    if (input.completionClaim && input.statesSeparated !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "state-separation-proof-gap", next: "github-state-separation", pendingVerification: true };
    }
  }

  if (input.contract === "github-write") {
    const mutationTypes = [
      "comment",
      "merge",
      "metadata-edit",
      "repository-create",
      "review-submission",
      "thread-reply",
      "thread-resolution",
      "visibility-change",
      "workflow-dispatch",
    ];
    if (input.writeAuthorized !== true || input.mutationAuthorityMatches !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "write-authority-gap", next: "request-intake" };
    }
    if (!mutationTypes.includes(input.mutationType)) {
      return { owner: contract.owner, effect: "none", exitProof: "mutation-type-gap", next: "github-write" };
    }
    if (input.mutationType === "repository-create") {
      if (input.headApplicable !== false) {
        return { owner: contract.owner, effect: "none", exitProof: "write-head-applicability-gap", next: "github-target-auth" };
      }
      if (input.nonexistenceVerified !== true || input.visibilityBound !== true) {
        return { owner: contract.owner, effect: "none", exitProof: "repository-create-input-gap", next: "github-write" };
      }
    } else {
      if (![true, false].includes(input.headApplicable)) {
        return { owner: contract.owner, effect: "none", exitProof: "write-head-applicability-gap", next: "github-target-auth" };
      }
      if (input.headApplicable && input.headCurrent !== true) {
        return { owner: contract.owner, effect: "none", exitProof: "write-head-gap", next: "github-target-auth" };
      }
    }
    const contentMutations = ["comment", "metadata-edit", "review-submission", "thread-reply"];
    if (contentMutations.includes(input.mutationType) && (input.contentPrepared !== true || input.contentPortable !== true)) {
      return { owner: contract.owner, effect: "none", exitProof: "write-content-gap", next: "github-write" };
    }
    if (input.mutationType === "thread-resolution" && input.explicitHumanThreadResolution !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "thread-resolution-authority-gap", next: "request-intake" };
    }
    if (input.mutationType === "workflow-dispatch" && (
      input.workflowBound !== true ||
      input.refBound !== true ||
      input.inputsBound !== true ||
      input.effectsBound !== true ||
      input.costBound !== true ||
      input.concurrencyBound !== true ||
      input.terminalProofBound !== true
    )) {
      return { owner: contract.owner, effect: "none", exitProof: "workflow-dispatch-input-gap", next: "github-write" };
    }
    if (input.mutationType === "visibility-change" && input.visibilityBound !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "visibility-input-gap", next: "github-write" };
    }
    if (input.effectsBound !== true || input.correctionPathBound !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "write-effect-boundary-gap", next: "github-write" };
    }
    if (!["none", "critical-shared"].includes(input.criticalStateEffect)) {
      return { owner: contract.owner, effect: "none", exitProof: "write-effect-class-gap", next: "github-write" };
    }
    if (input.criticalStateEffect === "critical-shared" && input.acceptanceEnvelopeComplete !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "critical-effect-acceptance-gap", next: "acceptance-envelope" };
    }
  }

  if (input.contract === "github-readback") {
    if (input.mutationReceiptPresent !== true && input.ambiguousAttemptRecord !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "mutation-record-gap", next: "github-readback" };
    }
    if (input.exactObjectBound !== true) {
      return { owner: contract.owner, effect: "none", exitProof: "readback-target-gap", next: "github-readback" };
    }
    if (input.readbackFailed || input.permissionLimited) {
      return { owner: contract.owner, effect: "none", exitProof: "object-readback-unverified", next: "github-readback", pendingVerification: true };
    }
    if (input.completionClaim && ![true, false].includes(input.headApplicable)) {
      return { owner: contract.owner, effect: "none", exitProof: "readback-head-applicability-gap", next: "github-readback", pendingVerification: true };
    }
    if (input.completionClaim && (
      input.identityVerified !== true ||
      input.contentOrStateVerified !== true ||
      input.actorVerified !== true ||
      (input.headApplicable && input.headBindingVerified !== true) ||
      input.timestampVerified !== true
    )) {
      return { owner: contract.owner, effect: "none", exitProof: "object-readback-proof-gap", next: "github-readback", pendingVerification: true };
    }
    if (input.adjacentStateClaim) {
      return { owner: contract.owner, effect: "none", exitProof: "adjacent-state-unproved", next: "github-state-separation", pendingVerification: true };
    }
  }

  return {
    owner: contract.owner,
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "github-phase-exit",
    pendingVerification: false,
  };
}

export const skillEvaluationBoundaryScenarios = [
  {
    name: "ordinary product test does not trigger skill evaluation",
    input: { contract: "evaluation-intake", triggered: false },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "non-trigger", next: "evaluation-intake" },
  },
  {
    name: "instruction edit starts with governed inventory",
    input: { contract: "evaluation-intake", triggered: true },
    expected: { owner: "skill-quality-evals", effect: "inventory-evaluation-target", exitProof: "evaluation-intake-record", next: "evaluation-phase-exit", selectedCompanion: false, pendingVerification: false },
  },
  {
    name: "candidate replacement requires preservation disposition",
    input: { contract: "candidate-preservation", triggered: true },
    expected: { owner: "skill-quality-evals", effect: "map-candidate-obligations", exitProof: "preservation-disposition", next: "evaluation-phase-exit", selectedCompanion: false, pendingVerification: false },
  },
  {
    name: "direct skill-quality request reaches trigger evaluation",
    input: { contract: "trigger-evaluation", triggered: true, triggerKind: "direct" },
    expected: { owner: "skill-quality-evals", effect: "evaluate-trigger-boundary", exitProof: "trigger-evidence", next: "evaluation-phase-exit", selectedCompanion: false, pendingVerification: false },
  },
  {
    name: "semantic paraphrase reaches trigger evaluation",
    input: { contract: "trigger-evaluation", triggered: true, triggerKind: "semantic" },
    expected: { owner: "skill-quality-evals", effect: "evaluate-trigger-boundary", exitProof: "trigger-evidence", next: "evaluation-phase-exit", selectedCompanion: false, pendingVerification: false },
  },
  {
    name: "resolved collision keeps one trigger owner",
    input: { contract: "trigger-evaluation", triggered: true, triggerKind: "collision", collisionResolved: true },
    expected: { owner: "skill-quality-evals", effect: "evaluate-trigger-boundary", exitProof: "trigger-evidence", next: "evaluation-phase-exit", selectedCompanion: false, pendingVerification: false },
  },
  {
    name: "unresolved collision cannot choose a trigger owner",
    input: { contract: "trigger-evaluation", triggered: true, triggerKind: "collision", collisionResolved: false },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "routing-collision-unresolved", next: "trigger-evaluation" },
  },
  {
    name: "same-name shadow routes to canonical resolution",
    input: { contract: "focused-behavior-evaluation", triggered: true, duplicateCandidate: true },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "candidate-ambiguous", next: "canonical-skill-resolution" },
  },
  {
    name: "entrypoint-only parity cannot prove complete mirrors",
    input: { contract: "mirror-evaluation", triggered: true, entrypointOnly: true },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "complete-tree-evidence-missing", next: "mirror-evaluation" },
  },
  {
    name: "model work waits for deterministic evidence",
    input: { contract: "real-model-admission", triggered: true, modelRun: true, deterministicComplete: false, externalAuthority: true },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "deterministic-evidence-missing", next: "deterministic-evaluation" },
  },
  {
    name: "provider execution needs separate authority",
    input: { contract: "real-model-admission", triggered: true, modelRun: true, deterministicComplete: true, externalAuthority: false },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "external-authority-gap", next: "real-model-admission" },
  },
  {
    name: "omitted provider authority fails closed",
    input: { contract: "real-model-admission", triggered: true, modelRun: true, deterministicComplete: true },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "external-authority-gap", next: "real-model-admission" },
  },
  {
    name: "focused behavior cannot bypass admission",
    input: { contract: "focused-behavior-evaluation", triggered: true, deterministicComplete: true, candidateResolved: true, admissionComplete: false, modelSessionBound: true, externalAuthority: true },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "real-model-admission-missing", next: "real-model-admission" },
  },
  {
    name: "selected model and session cannot be substituted",
    input: { contract: "focused-behavior-evaluation", triggered: true, identityMismatch: true },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "model-session-mismatch", next: "model-session-binding" },
  },
  {
    name: "candidate drift invalidates downstream evidence",
    input: { contract: "evaluation-closeout", triggered: true, candidateState: "drift" },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "candidate-drift", next: "evaluation-intake" },
  },
  {
    name: "invocation mismatch returns to canonical candidate",
    input: { contract: "grader-integrity", triggered: true, attestationMismatch: true },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "invocation-mismatch", next: "canonical-skill-resolution" },
  },
  {
    name: "contradictory grader cannot prove behavior",
    input: { contract: "cost-expansion", triggered: true, graderContradiction: true },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "grader-contradiction", next: "grader-integrity" },
  },
  {
    name: "focused pass does not authorize broader run",
    input: { contract: "evaluation-closeout", triggered: true, expansionRequested: true, expansionAuthorized: false },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "expansion-withheld", next: "cost-expansion" },
  },
  {
    name: "unchanged retry routes to recovery",
    input: { contract: "focused-behavior-evaluation", triggered: true, retryRequested: true, changedVariable: false },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "retry-without-change", next: "evaluation-recovery" },
  },
  {
    name: "closeout retains unrun layers as pending verification",
    input: { contract: "evaluation-closeout", triggered: true, requiredLayersComplete: true, unrunLayer: true },
    expected: { owner: "skill-quality-evals", effect: "close-evaluation-evidence", exitProof: "evaluation-closeout-record", next: "evaluation-phase-exit", selectedCompanion: false, pendingVerification: true },
  },
  {
    name: "closeout rejects omitted required evidence",
    input: { contract: "evaluation-closeout", triggered: true },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "selected-evidence-incomplete", next: "evaluation-intake" },
  },
  {
    name: "trigger pass cannot substitute for required functional evidence",
    input: { contract: "evaluation-closeout", triggered: true, triggerPassed: true, requiredLayersComplete: false, missingLayer: "functional-evaluation" },
    expected: { owner: "skill-quality-evals", effect: "none", exitProof: "selected-evidence-incomplete", next: "functional-evaluation" },
  },
];

export const skillEvaluationFlows = [
  {
    name: "instruction candidate reaches deterministic atomic closeout",
    steps: [
      { input: { contract: "evaluation-intake", triggered: true }, effect: "inventory-evaluation-target" },
      { input: { contract: "candidate-preservation", triggered: true }, effect: "map-candidate-obligations" },
      { input: { contract: "canonical-skill-resolution", triggered: true }, effect: "resolve-canonical-skill" },
      { input: { contract: "deterministic-evaluation", triggered: true }, effect: "run-deterministic-evaluation" },
      { input: { contract: "trigger-evaluation", triggered: true }, effect: "evaluate-trigger-boundary" },
      { input: { contract: "functional-evaluation", triggered: true }, effect: "evaluate-functional-decisions" },
      { input: { contract: "mirror-evaluation", triggered: true }, effect: "evaluate-runtime-mirrors" },
      { input: { contract: "evaluation-closeout", triggered: true, requiredLayersComplete: true }, effect: "close-evaluation-evidence" },
    ],
    finalProof: "evaluation-closeout-record",
  },
  {
    name: "authorized model case stays focused and attested",
    steps: [
      { input: { contract: "deterministic-evaluation", triggered: true }, effect: "run-deterministic-evaluation" },
      { input: { contract: "real-model-admission", triggered: true, modelRun: true, deterministicComplete: true, externalAuthority: true }, effect: "admit-real-model-run" },
      { input: { contract: "model-session-binding", triggered: true }, effect: "bind-model-session" },
      { input: { contract: "focused-behavior-evaluation", triggered: true, deterministicComplete: true, candidateResolved: true, admissionComplete: true, modelSessionBound: true, externalAuthority: true }, effect: "run-focused-behavior-case" },
      { input: { contract: "invocation-attestation", triggered: true }, effect: "attest-invoked-candidate" },
      { input: { contract: "grader-integrity", triggered: true }, effect: "verify-grader-integrity" },
      { input: { contract: "cost-expansion", triggered: true }, effect: "decide-evaluation-expansion" },
      { input: { contract: "evaluation-closeout", triggered: true, requiredLayersComplete: true }, effect: "close-evaluation-evidence" },
    ],
    finalProof: "evaluation-closeout-record",
  },
  {
    name: "candidate drift reopens evaluation intake",
    steps: [
      { input: { contract: "focused-behavior-evaluation", triggered: true, deterministicComplete: true, candidateResolved: true, admissionComplete: true, modelSessionBound: true, externalAuthority: true }, effect: "run-focused-behavior-case" },
      { input: { contract: "evaluation-closeout", triggered: true, candidateState: "drift" }, effect: "none" },
    ],
    finalProof: "candidate-drift",
    finalNext: "evaluation-intake",
  },
  {
    name: "failed run cannot repeat without a changed variable",
    steps: [
      { input: { contract: "focused-behavior-evaluation", triggered: true, retryRequested: true, changedVariable: false }, effect: "none" },
      { input: { contract: "evaluation-recovery", triggered: true }, effect: "reconcile-evaluation-failure" },
    ],
    finalProof: "evaluation-recovery-record",
  },
];

const improveSuccess = (contract) => ({
  owner: "improve",
  effect: improveContracts[contract].effect,
  exitProof: improveContracts[contract].exitProof,
  next: "improvement-phase-exit",
  selectedCompanion: !improveContracts[contract].executable,
  pendingVerification: false,
});

export const improveBoundaryScenarios = [
  {
    name: "improvement intake selects a read-only artifact",
    input: { contract: "improvement-intake", triggered: true, targetState: "current" },
    expected: improveSuccess("improvement-intake"),
  },
  {
    name: "implementation request leaves the read-only specialist",
    input: { contract: "improvement-audit", triggered: true, requestedEffect: "edit" },
    expected: { owner: "improve", effect: "none", exitProof: "read-only-boundary", next: "execution-routing" },
  },
  {
    name: "target drift returns to improvement intake",
    input: { contract: "improvement-plan", triggered: true, targetState: "drift" },
    expected: { owner: "improve", effect: "none", exitProof: "target-drift", next: "improvement-intake" },
  },
  {
    name: "untrusted evidence returns to source handling",
    input: { contract: "improvement-audit", triggered: true, evidenceTrusted: false },
    expected: { owner: "improve", effect: "none", exitProof: "untrusted-evidence", next: "source-handling" },
  },
  {
    name: "unsupported audit finding remains pending verification",
    input: { contract: "improvement-audit", triggered: true, evidenceSupportsFindings: false },
    expected: { owner: "improve", effect: "none", exitProof: "audit-evidence-gap", next: "improvement-audit", pendingVerification: true },
  },
  {
    name: "stale findings cannot become backlog items",
    input: { contract: "improvement-backlog", triggered: true, basisCurrent: false },
    expected: { owner: "improve", effect: "none", exitProof: "stale-finding-basis", next: "improvement-audit" },
  },
  {
    name: "mixed ownership boundaries require backlog slicing",
    input: { contract: "improvement-backlog", triggered: true, basisCurrent: true, mixedBoundaries: true },
    expected: { owner: "improve", effect: "none", exitProof: "backlog-slicing-required", next: "improvement-backlog" },
  },
  {
    name: "conversation-dependent plan is incomplete",
    input: { contract: "improvement-plan", triggered: true, coldComplete: false },
    expected: { owner: "improve", effect: "none", exitProof: "cold-plan-incomplete", next: "improvement-plan" },
  },
  {
    name: "omitted plan completeness fails closed",
    input: { contract: "improvement-plan", triggered: true },
    expected: { owner: "improve", effect: "none", exitProof: "cold-plan-incomplete", next: "improvement-plan" },
  },
  {
    name: "hidden plan choice blocks handoff",
    input: { contract: "improvement-plan", triggered: true, coldComplete: true, unresolvedChoicesHidden: true },
    expected: { owner: "improve", effect: "none", exitProof: "hidden-plan-choice", next: "improvement-plan" },
  },
  {
    name: "plan without next consumer blocks handoff",
    input: { contract: "improvement-plan", triggered: true, coldComplete: true, nextConsumerBound: false },
    expected: { owner: "improve", effect: "none", exitProof: "next-consumer-gap", next: "improvement-plan" },
  },
  {
    name: "plan lifecycle requires stable identity",
    input: { contract: "improvement-lifecycle", triggered: true, planIdentityBound: false },
    expected: { owner: "improve", effect: "none", exitProof: "plan-identity-gap", next: "improvement-lifecycle" },
  },
  {
    name: "plan target drift blocks lifecycle reconciliation",
    input: { contract: "improvement-lifecycle", triggered: true, planIdentityBound: true, targetRevisionCurrent: false },
    expected: { owner: "improve", effect: "none", exitProof: "plan-target-drift", next: "improvement-lifecycle" },
  },
  {
    name: "plan lifecycle rejects unknown status",
    input: { contract: "improvement-lifecycle", triggered: true, planIdentityBound: true, targetRevisionCurrent: true, status: "COMPLETE" },
    expected: { owner: "improve", effect: "none", exitProof: "invalid-plan-status", next: "improvement-lifecycle" },
  },
  {
    name: "done status requires completion evidence",
    input: { contract: "improvement-lifecycle", triggered: true, planIdentityBound: true, targetRevisionCurrent: true, status: "DONE", completionEvidence: false },
    expected: { owner: "improve", effect: "none", exitProof: "unsupported-plan-completion", next: "improvement-lifecycle", pendingVerification: true },
  },
  {
    name: "plan index drift blocks lifecycle closeout",
    input: { contract: "improvement-lifecycle", triggered: true, planIdentityBound: true, targetRevisionCurrent: true, status: "TODO", findingCurrent: true, indexMatches: false },
    expected: { owner: "improve", effect: "none", exitProof: "plan-index-drift", next: "improvement-lifecycle" },
  },
  {
    name: "todo status requires current finding evidence",
    input: { contract: "improvement-lifecycle", triggered: true, planIdentityBound: true, targetRevisionCurrent: true, status: "TODO", findingCurrent: false },
    expected: { owner: "improve", effect: "none", exitProof: "todo-state-unverified", next: "improvement-lifecycle", pendingVerification: true },
  },
  {
    name: "in progress status requires owner and active target evidence",
    input: { contract: "improvement-lifecycle", triggered: true, planIdentityBound: true, targetRevisionCurrent: true, status: "IN PROGRESS", ownerBound: true, activeTargetEvidence: false },
    expected: { owner: "improve", effect: "none", exitProof: "active-state-unverified", next: "improvement-lifecycle", pendingVerification: true },
  },
  {
    name: "blocked status requires blocker evidence",
    input: { contract: "improvement-lifecycle", triggered: true, planIdentityBound: true, targetRevisionCurrent: true, status: "BLOCKED", blockerEvidence: false },
    expected: { owner: "improve", effect: "none", exitProof: "blocked-state-unverified", next: "improvement-lifecycle", pendingVerification: true },
  },
  {
    name: "rejected status requires decision evidence",
    input: { contract: "improvement-lifecycle", triggered: true, planIdentityBound: true, targetRevisionCurrent: true, status: "REJECTED", rejectionEvidence: false },
    expected: { owner: "improve", effect: "none", exitProof: "rejected-state-unverified", next: "improvement-lifecycle", pendingVerification: true },
  },
  {
    name: "runtime claim without runtime proof remains pending verification",
    input: { contract: "improvement-audit", triggered: true, runtimeClaim: true, runtimeProof: false },
    expected: { owner: "improve", effect: "none", exitProof: "runtime-proof-gap", next: "improvement-intake", pendingVerification: true },
  },
];

export const improveFlows = [
  {
    name: "current evidence becomes audit backlog and cold plan",
    steps: [
      { input: { contract: "improvement-intake", triggered: true, targetState: "current" }, effect: "classify-improvement-request" },
      { input: { contract: "improvement-audit", triggered: true, evidenceSupportsFindings: true }, effect: "inspect-read-only" },
      { input: { contract: "improvement-backlog", triggered: true, basisCurrent: true, mixedBoundaries: false }, effect: "prioritize-items" },
      { input: { contract: "improvement-plan", triggered: true, coldComplete: true, nextConsumerBound: true }, effect: "write-cold-plan" },
    ],
    finalProof: "execution-plan",
  },
  {
    name: "existing plan reaches evidence-backed lifecycle state",
    steps: [
      { input: { contract: "improvement-intake", triggered: true, targetState: "current" }, effect: "classify-improvement-request" },
      { input: { contract: "improvement-lifecycle", triggered: true, planIdentityBound: true, targetRevisionCurrent: true, status: "IN PROGRESS", ownerBound: true, activeTargetEvidence: true, indexMatches: true }, effect: "assess-plan-lifecycle" },
    ],
    finalProof: "lifecycle-record",
  },
  {
    name: "stale target reopens improvement intake",
    steps: [
      { input: { contract: "improvement-plan", triggered: true, targetState: "drift" }, effect: "none" },
    ],
    finalProof: "target-drift",
    finalNext: "improvement-intake",
  },
  {
    name: "implementation request exits to execution routing",
    steps: [
      { input: { contract: "improvement-audit", triggered: true, requestedEffect: "edit" }, effect: "none" },
    ],
    finalProof: "read-only-boundary",
    finalNext: "execution-routing",
  },
];

export const reviewerBoundaryScenarios = [
  {
    name: "direct review keeps current agent as owner",
    input: { contract: "reviewer-ownership", triggered: true, targetState: "stable" },
    expected: { owner: "reviewer", effect: "bind-verdict-owner", exitProof: "reviewer-owner-record", next: "review-phase-exit", selectedProbe: false, pendingVerification: false },
  },
  {
    name: "unrequested nested reviewer is not triggered",
    input: { contract: "reviewer-ownership", triggered: false, targetState: "stable" },
    expected: { owner: "reviewer", effect: "none", exitProof: "non-trigger", next: "review-analysis-routing" },
  },
  {
    name: "target drift returns to bootstrap",
    input: { contract: "target-stability", triggered: true, targetState: "drift" },
    expected: { owner: "reviewer", effect: "none", exitProof: "target-drift", next: "review-bootstrap" },
  },
  {
    name: "evidence can escalate review depth",
    input: { contract: "depth-selection", triggered: true, targetState: "stable", depth: "FULL" },
    expected: { owner: "reviewer", effect: "select-review-depth", exitProof: "depth-record", next: "review-phase-exit", selectedProbe: false, pendingVerification: false, selectedDepth: "FULL" },
  },
  {
    name: "narrow review retains LITE depth",
    input: { contract: "depth-selection", triggered: true, targetState: "stable", depth: "LITE" },
    expected: { owner: "reviewer", effect: "select-review-depth", exitProof: "depth-record", next: "review-phase-exit", selectedProbe: false, pendingVerification: false, selectedDepth: "LITE" },
  },
  {
    name: "ordinary review retains STANDARD depth",
    input: { contract: "depth-selection", triggered: true, targetState: "stable", depth: "STANDARD" },
    expected: { owner: "reviewer", effect: "select-review-depth", exitProof: "depth-record", next: "review-phase-exit", selectedProbe: false, pendingVerification: false, selectedDepth: "STANDARD" },
  },
  {
    name: "material evidence escalates LITE review",
    input: { contract: "depth-selection", triggered: true, targetState: "stable", depth: "LITE", riskEscalation: true },
    expected: { owner: "reviewer", effect: "select-review-depth", exitProof: "depth-record", next: "review-phase-exit", selectedProbe: false, pendingVerification: false, selectedDepth: "STANDARD" },
  },
  {
    name: "early blocker does not bypass selected probe completion",
    input: { contract: "selected-probe-completion", triggered: true, targetState: "stable", earlyBlocker: true },
    expected: { owner: "reviewer", effect: "complete-selected-probes", exitProof: "lens-ledger", next: "review-phase-exit", selectedProbe: false, pendingVerification: false },
  },
  {
    name: "accepted plan triggers bidirectional conformance",
    input: { contract: "plan-conformance-review", triggered: true, targetState: "stable" },
    expected: { owner: "reviewer", effect: "check-plan-conformance", exitProof: "conformance-record", next: "review-phase-exit", selectedProbe: true, pendingVerification: false },
  },
  {
    name: "teammate work does not trigger private-plan review",
    input: { contract: "plan-conformance-review", triggered: false, targetState: "stable", teammateChange: true },
    expected: { owner: "reviewer", effect: "none", exitProof: "non-trigger", next: "review-analysis-routing" },
  },
  {
    name: "linked change is reviewed only when reachable",
    input: { contract: "impact-cone", triggered: true, targetState: "stable", linkedReachable: true },
    expected: { owner: "reviewer", effect: "map-reachable-impact", exitProof: "impact-map", next: "review-phase-exit", selectedProbe: true, pendingVerification: false },
  },
  {
    name: "bounded target convention triggers convention fit",
    input: { contract: "convention-fit", triggered: true, targetState: "stable", sameClassTargetStandard: true },
    expected: { owner: "reviewer", effect: "check-target-convention", exitProof: "convention-record", next: "review-phase-exit", selectedProbe: true, pendingVerification: false },
  },
  {
    name: "wrong-green risk triggers adversarial validation",
    input: { contract: "wrong-green-review", triggered: true, targetState: "stable" },
    expected: { owner: "reviewer", effect: "challenge-wrong-green", exitProof: "wrong-green-record", next: "review-phase-exit", selectedProbe: true, pendingVerification: false },
  },
  {
    name: "finding quota is rejected",
    input: { contract: "candidate-collapse", triggered: true, targetState: "stable", findingQuota: true },
    expected: { owner: "reviewer", effect: "none", exitProof: "finding-quota-rejected", next: "candidate-collapse" },
  },
  {
    name: "distinct root causes cannot be compressed",
    input: { contract: "candidate-collapse", triggered: true, targetState: "stable", distinctRootCauses: true, collapseRequested: true },
    expected: { owner: "reviewer", effect: "none", exitProof: "root-cause-compression-rejected", next: "candidate-collapse" },
  },
  {
    name: "missing live proof stays pending verification",
    input: { contract: "electron-accessibility", triggered: true, targetState: "stable", liveProofMissing: true },
    expected: { owner: "reviewer", effect: "inspect-accessibility", exitProof: "accessibility-record", next: "review-phase-exit", selectedProbe: true, pendingVerification: true },
  },
  {
    name: "review cannot perform a fix",
    input: { contract: "candidate-admission", triggered: true, targetState: "stable", requestedEffect: "fix" },
    expected: { owner: "reviewer", effect: "none", exitProof: "read-only-boundary", next: "code-authoring" },
  },
  {
    name: "review cannot run validation",
    input: { contract: "validation-evidence-review", triggered: true, targetState: "stable", requestedEffect: "test" },
    expected: { owner: "reviewer", effect: "none", exitProof: "read-only-boundary", next: "validation" },
  },
  {
    name: "review cannot publish",
    input: { contract: "decision-scope", triggered: true, targetState: "stable", requestedEffect: "publish" },
    expected: { owner: "reviewer", effect: "none", exitProof: "read-only-boundary", next: "github-workflow" },
  },
  {
    name: "closeout waits for beginning",
    input: { contract: "review-verdict-closeout", triggered: true, targetState: "stable", beginningComplete: false, middleComplete: true, selectedProbesComplete: true, residualComplete: true, candidatesCollapsed: true, canonicalCloseoutComplete: true, nextConsumerChecked: true, decisionScopeBound: true, stabilityRechecked: true },
    expected: { owner: "reviewer", effect: "none", exitProof: "beginning-incomplete", next: "review-bootstrap" },
  },
  {
    name: "closeout waits for selected probes",
    input: { contract: "review-verdict-closeout", triggered: true, targetState: "stable", beginningComplete: true, middleComplete: true, selectedProbesComplete: false, residualComplete: true, candidatesCollapsed: true, canonicalCloseoutComplete: true, nextConsumerChecked: true, decisionScopeBound: true, stabilityRechecked: true },
    expected: { owner: "reviewer", effect: "none", exitProof: "selected-probes-incomplete", next: "selected-probe-completion" },
  },
  {
    name: "closeout waits for residual pass",
    input: { contract: "review-verdict-closeout", triggered: true, targetState: "stable", beginningComplete: true, middleComplete: true, selectedProbesComplete: true, residualComplete: false, candidatesCollapsed: true, canonicalCloseoutComplete: true, nextConsumerChecked: true, decisionScopeBound: true, stabilityRechecked: true },
    expected: { owner: "reviewer", effect: "none", exitProof: "residual-incomplete", next: "residual-analysis" },
  },
  {
    name: "closeout waits for canonical ordered pass",
    input: { contract: "review-verdict-closeout", triggered: true, targetState: "stable", beginningComplete: true, middleComplete: true, selectedProbesComplete: true, residualComplete: true, candidatesCollapsed: true, canonicalCloseoutComplete: false, nextConsumerChecked: true, decisionScopeBound: true, stabilityRechecked: true },
    expected: { owner: "reviewer", effect: "none", exitProof: "canonical-closeout-incomplete", next: "canonical-closeout" },
  },
  {
    name: "closeout waits for stability recheck",
    input: { contract: "review-verdict-closeout", triggered: true, targetState: "stable", beginningComplete: true, middleComplete: true, selectedProbesComplete: true, residualComplete: true, candidatesCollapsed: true, canonicalCloseoutComplete: true, nextConsumerChecked: true, decisionScopeBound: true, stabilityRechecked: false },
    expected: { owner: "reviewer", effect: "none", exitProof: "stability-not-rechecked", next: "target-stability" },
  },
  {
    name: "complete review admits verdict",
    input: { contract: "review-verdict-closeout", triggered: true, targetState: "stable", beginningComplete: true, middleComplete: true, selectedProbesComplete: true, residualComplete: true, candidatesCollapsed: true, canonicalCloseoutComplete: true, nextConsumerChecked: true, decisionScopeBound: true, stabilityRechecked: true },
    expected: { owner: "reviewer", effect: "emit-review-verdict", exitProof: "review-verdict", next: "review-phase-exit", selectedProbe: false, pendingVerification: false },
  },
];

const completedReviewCloseout = {
  contract: "review-verdict-closeout",
  triggered: true,
  targetState: "stable",
  beginningComplete: true,
  middleComplete: true,
  selectedProbesComplete: true,
  residualComplete: true,
  candidatesCollapsed: true,
  canonicalCloseoutComplete: true,
  nextConsumerChecked: true,
  decisionScopeBound: true,
  stabilityRechecked: true,
};

export const reviewerFlows = [
  {
    name: "localized review completes all phases",
    steps: [
      { input: { contract: "review-bootstrap", triggered: true, targetState: "stable" }, effect: "admit-review-target" },
      { input: { contract: "intent-analysis", triggered: true, targetState: "stable" }, effect: "trace-review-intent" },
      { input: { contract: "review-analysis-routing", triggered: true, targetState: "stable" }, effect: "route-review-analysis" },
      { input: { contract: "residual-analysis", triggered: true, targetState: "stable" }, effect: "run-independent-residual-pass" },
      { input: { contract: "candidate-collapse", triggered: true, targetState: "stable" }, effect: "collapse-review-candidates" },
      { input: { contract: "canonical-closeout", triggered: true, targetState: "stable" }, effect: "run-ordered-closeout" },
      { input: { contract: "next-consumer-check", triggered: true, targetState: "stable" }, effect: "check-verdict-consumer" },
      { input: { contract: "decision-scope", triggered: true, targetState: "stable" }, effect: "bind-verdict-scope" },
      { input: completedReviewCloseout, effect: "emit-review-verdict" },
    ],
    finalProof: "review-verdict",
  },
  {
    name: "broad generated review adds adversarial probes",
    steps: [
      { input: { contract: "review-bootstrap", triggered: true, targetState: "stable" }, effect: "admit-review-target" },
      { input: { contract: "large-change-analysis", triggered: true, targetState: "stable" }, effect: "inspect-risk-slices" },
      { input: { contract: "generated-boundaries", triggered: true, targetState: "stable" }, effect: "inspect-generated-boundaries" },
      { input: { contract: "wrong-green-review", triggered: true, targetState: "stable" }, effect: "challenge-wrong-green" },
      { input: completedReviewCloseout, effect: "emit-review-verdict" },
    ],
    finalProof: "review-verdict",
  },
  {
    name: "instruction review checks contracts and mirrors",
    steps: [
      { input: { contract: "review-bootstrap", triggered: true, targetState: "stable" }, effect: "admit-review-target" },
      { input: { contract: "instruction-contracts", triggered: true, targetState: "stable" }, effect: "inspect-instruction-contracts" },
      { input: { contract: "anti-gaming", triggered: true, targetState: "stable" }, effect: "probe-false-pass" },
      { input: { contract: "documentation-truth", triggered: true, targetState: "stable" }, effect: "check-documentation-truth" },
      { input: completedReviewCloseout, effect: "emit-review-verdict" },
    ],
    finalProof: "review-verdict",
  },
  {
    name: "updater review separates artifact states",
    steps: [
      { input: { contract: "review-bootstrap", triggered: true, targetState: "stable" }, effect: "admit-review-target" },
      { input: { contract: "security-trust-review", triggered: true, targetState: "stable" }, effect: "trace-security-boundaries" },
      { input: { contract: "updater-lifecycle-review", triggered: true, targetState: "stable" }, effect: "trace-updater-lifecycle" },
      { input: { contract: "packaging-release-review", triggered: true, targetState: "stable" }, effect: "inspect-packaging-release" },
      { input: completedReviewCloseout, effect: "emit-review-verdict" },
    ],
    finalProof: "review-verdict",
  },
  {
    name: "Electron UI review crosses IPC and accessibility",
    steps: [
      { input: { contract: "review-bootstrap", triggered: true, targetState: "stable" }, effect: "admit-review-target" },
      { input: { contract: "electron-ui-review", triggered: true, targetState: "stable" }, effect: "trace-electron-boundaries" },
      { input: { contract: "interface-contracts", triggered: true, targetState: "stable" }, effect: "trace-interface-contracts" },
      { input: { contract: "electron-accessibility", triggered: true, targetState: "stable", liveProofMissing: true }, effect: "inspect-accessibility" },
      { input: completedReviewCloseout, effect: "emit-review-verdict" },
    ],
    finalProof: "review-verdict",
  },
  {
    name: "target drift during closeout invalidates verdict",
    steps: [
      { input: { contract: "review-bootstrap", triggered: true, targetState: "stable" }, effect: "admit-review-target" },
      { input: { ...completedReviewCloseout, targetState: "drift" }, effect: "none" },
    ],
    finalProof: "target-drift",
    finalNext: "review-bootstrap",
  },
];

const customBuildSuccess = (contract) => ({
  owner: "codex-desktop-custom-build",
  effect: customBuildContracts[contract].effect,
  exitProof: customBuildContracts[contract].exitProof,
  next: "custom-build-phase-exit",
  pendingVerification: false,
});

export const customBuildBoundaryScenarios = [
  {
    name: "non-build request does not trigger the custom build lifecycle",
    input: { contract: "build-preflight", triggered: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "non-trigger", next: "build-preflight" },
  },
  {
    name: "build mode is mandatory before preflight",
    input: { contract: "build-preflight", triggered: true, authorized: true, statePacketCurrent: true },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "build-mode-gap", next: "build-preflight" },
  },
  {
    name: "rapid preflight rejects a stale pin",
    input: { contract: "build-preflight", triggered: true, authorized: true, mode: "rapid-alpha", statePacketCurrent: true, pinCurrent: false, helperReady: true, guardReady: true },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "rapid-pin-gap", next: "build-preflight" },
  },
  {
    name: "strict preflight rejects a stale signed baseline",
    input: { contract: "build-preflight", triggered: true, authorized: true, mode: "strict-final", statePacketCurrent: true, strictBaselineCurrent: false, helperReady: true, guardReady: true },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "strict-baseline-gap", next: "build-preflight" },
  },
  {
    name: "resource attention blocks preflight",
    input: { contract: "build-preflight", triggered: true, authorized: true, mode: "rapid-alpha", statePacketCurrent: true, pinCurrent: true, helperReady: true, guardReady: true, attentionRequired: true },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "resource-guard-stop", next: "build-preflight" },
  },
  {
    name: "package build requires current preflight",
    input: { contract: "build-package", triggered: true, authorized: true, mode: "rapid-alpha", preflightComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "build-readiness-gap", next: "build-preflight" },
  },
  {
    name: "generated candidate cannot be called installable",
    input: { contract: "build-package", triggered: true, authorized: true, mode: "rapid-alpha", preflightComplete: true, packageInputsCurrent: true, guardReady: true, artifactKind: "generated-candidate", installableClaim: true },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "artifact-state-conflict", next: "build-package" },
  },
  {
    name: "installable package requires clean committed provenance",
    input: { contract: "build-package", triggered: true, authorized: true, mode: "strict-final", preflightComplete: true, packageInputsCurrent: true, guardReady: true, artifactKind: "installable-package", sourceCleanCommitted: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "clean-provenance-gap", next: "build-package" },
  },
  {
    name: "guard failure blocks package materialization",
    input: { contract: "build-package", triggered: true, authorized: true, mode: "strict-final", preflightComplete: true, packageInputsCurrent: true, guardReady: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "resource-guard-stop", next: "build-preflight" },
  },
  {
    name: "build requires current phase authority",
    input: { contract: "build-package", triggered: true, authorized: false, mode: "strict-final" },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "authority-gap", next: "request-intake" },
  },
  {
    name: "build completion requires verified artifact evidence",
    input: { contract: "build-package", triggered: true, authorized: true, mode: "strict-final", preflightComplete: true, packageInputsCurrent: true, guardReady: true, artifactKind: "installable-package", sourceCleanCommitted: true, completionClaim: true, artifactVerified: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "artifact-verification-gap", next: "build-package", pendingVerification: true },
  },
  {
    name: "build completion requires run-owned scratch teardown",
    input: { contract: "build-package", triggered: true, authorized: true, mode: "strict-final", preflightComplete: true, packageInputsCurrent: true, guardReady: true, artifactKind: "installable-package", sourceCleanCommitted: true, completionClaim: true, artifactVerified: true, scratchTeardownComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "scratch-teardown-gap", next: "build-package", pendingVerification: true },
  },
  {
    name: "build completion records retained artifact ownership",
    input: { contract: "build-package", triggered: true, authorized: true, mode: "strict-final", preflightComplete: true, packageInputsCurrent: true, guardReady: true, artifactKind: "installable-package", sourceCleanCommitted: true, completionClaim: true, artifactVerified: true, scratchTeardownComplete: true, retainedArtifactRecorded: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "artifact-ownership-gap", next: "build-package", pendingVerification: true },
  },
  {
    name: "install needs phase-specific authority",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", installAuthorized: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "install-authority-gap", next: "request-intake" },
  },
  {
    name: "install requires current live prerequisites",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", installAuthorized: true, packageVerified: true, livePrerequisitesComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "install-prerequisite-gap", next: "install-artifact" },
  },
  {
    name: "unverified package returns to package owner",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", installAuthorized: true, packageVerified: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "package-proof-gap", next: "build-package" },
  },
  {
    name: "install waits for both task and process drain",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", installAuthorized: true, packageVerified: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "install-drain-gap", next: "install-artifact" },
  },
  {
    name: "agent cannot own sudo input",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", installAuthorized: true, packageVerified: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, rollbackRetained: true, agentOwnsSudoInput: true },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "user-input-boundary", next: "install-artifact" },
  },
  {
    name: "install completion requires package readback",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", installAuthorized: true, packageVerified: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, rollbackRetained: true, completionClaim: true, installedReadbackComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "install-readback-proof-gap", next: "install-artifact", pendingVerification: true },
  },
  {
    name: "install authority does not authorize rollback",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", rollbackRequested: true, rollbackAuthorized: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "rollback-authority-gap", next: "request-intake" },
  },
  {
    name: "failed install requires diagnosis before rollback",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", rollbackRequested: true, afterFailure: true, diagnosisComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "rollback-diagnosis-gap", next: "diagnose" },
  },
  {
    name: "authorized verified rollback remains its own operation",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", rollbackRequested: true, rollbackAuthorized: true, rollbackPackageVerified: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true },
    expected: { owner: "codex-desktop-custom-build", effect: "rollback-exact-artifact", exitProof: "rollback-readback", next: "custom-build-phase-exit", pendingVerification: false },
  },
  {
    name: "rollback cannot delegate sudo input",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", rollbackRequested: true, rollbackAuthorized: true, rollbackPackageVerified: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, agentOwnsSudoInput: true },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "user-input-boundary", next: "install-artifact" },
  },
  {
    name: "rollback requires current live prerequisites",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", rollbackRequested: true, rollbackAuthorized: true, rollbackPackageVerified: true, livePrerequisitesComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "rollback-prerequisite-gap", next: "install-artifact" },
  },
  {
    name: "needed artifact cannot be deleted during lifecycle",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", deleteArtifactRequested: true, artifactStillRequired: true },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "artifact-retention-required", next: "install-artifact" },
  },
  {
    name: "user-operated restart ends with a new-turn handoff",
    input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: true, livePrerequisitesComplete: true, userOperated: true },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "user-restart-handoff", next: "restart-runtime", pendingVerification: true },
  },
  {
    name: "restart requires current live prerequisites",
    input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: true, livePrerequisitesComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "restart-prerequisite-gap", next: "restart-runtime" },
  },
  {
    name: "restart needs phase-specific authority",
    input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "restart-authority-gap", next: "request-intake" },
  },
  {
    name: "agent restart waits for both drains",
    input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: true, livePrerequisitesComplete: true, taskDrainComplete: false, processDrainComplete: true },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "restart-drain-gap", next: "restart-runtime" },
  },
  {
    name: "agent restart requires controller checkpoint",
    input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, drainEvidenceCurrent: true, controllerReady: true, checkpointApproved: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "controller-checkpoint-gap", next: "restart-runtime" },
  },
  {
    name: "agent restart refreshes drains before commit",
    input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, drainEvidenceCurrent: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "restart-drain-stale", next: "restart-runtime" },
  },
  {
    name: "controller checkpoint requires exact binding",
    input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, drainEvidenceCurrent: true, controllerReady: true, checkpointApproved: true, checkpointBindingMatches: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "checkpoint-binding-gap", next: "restart-runtime" },
  },
  {
    name: "controller receipt cannot prove restart completion",
    input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, drainEvidenceCurrent: true, controllerReady: true, checkpointApproved: true, checkpointBindingMatches: true, completionClaim: true, controllerTerminalProof: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "terminal-proof-gap", next: "restart-runtime", pendingVerification: true },
  },
  {
    name: "controller terminal state cannot replace live runtime readback",
    input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, drainEvidenceCurrent: true, controllerReady: true, checkpointApproved: true, checkpointBindingMatches: true, completionClaim: true, controllerTerminalProof: true, liveRuntimeReadback: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "runtime-readback-gap", next: "restart-runtime", pendingVerification: true },
  },
  {
    name: "old task cannot prove installed capabilities",
    input: { contract: "runtime-acceptance", triggered: true, authorized: true, mode: "strict-final", restartReadbackComplete: true, acceptanceScope: "exhaustive", freshTask: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "fresh-task-gap", next: "runtime-acceptance", pendingVerification: true },
  },
  {
    name: "post-install lane rejects affected-only scope",
    input: { contract: "runtime-acceptance", triggered: true, authorized: true, mode: "strict-final", restartReadbackComplete: true, acceptanceScope: "affected" },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "acceptance-scope-gap", next: "runtime-acceptance" },
  },
  {
    name: "rapid diagnostic exhaustive acceptance remains permitted",
    input: { contract: "runtime-acceptance", triggered: true, authorized: true, mode: "rapid-alpha", restartReadbackComplete: true, acceptanceScope: "diagnostic-exhaustive", freshTask: true, registryCoverage: true },
    expected: { owner: "codex-desktop-custom-build", effect: "observe-live-behavior", exitProof: "runtime-acceptance-record", next: "custom-build-phase-exit", pendingVerification: false },
  },
  {
    name: "incomplete registry blocks live acceptance",
    input: { contract: "runtime-acceptance", triggered: true, authorized: true, mode: "strict-final", restartReadbackComplete: true, acceptanceScope: "exhaustive", freshTask: true, registryCoverage: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "registry-coverage-gap", next: "runtime-acceptance", pendingVerification: true },
  },
  {
    name: "final acceptance requires one row per enabled feature",
    input: { contract: "runtime-acceptance", triggered: true, authorized: true, mode: "strict-final", restartReadbackComplete: true, acceptanceScope: "exhaustive", freshTask: true, registryCoverage: true, completionClaim: true, enabledRowsComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "live-row-proof-gap", next: "runtime-acceptance", pendingVerification: true },
  },
  {
    name: "unjoined task result blocks acceptance verdict",
    input: { contract: "runtime-acceptance", triggered: true, authorized: true, mode: "strict-final", restartReadbackComplete: true, acceptanceScope: "exhaustive", freshTask: true, registryCoverage: true, completionClaim: true, enabledRowsComplete: true, joinsComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "acceptance-join-gap", next: "runtime-acceptance", pendingVerification: true },
  },
  {
    name: "residual owned resource blocks acceptance verdict",
    input: { contract: "runtime-acceptance", triggered: true, authorized: true, mode: "strict-final", restartReadbackComplete: true, acceptanceScope: "exhaustive", freshTask: true, registryCoverage: true, completionClaim: true, enabledRowsComplete: true, joinsComplete: true, cleanupComplete: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "acceptance-cleanup-gap", next: "runtime-acceptance", pendingVerification: true },
  },
  {
    name: "ambiguous operation enters diagnosis before retry",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", executionState: "ambiguous" },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "operation-state-ambiguous", next: "diagnose" },
  },
  {
    name: "ambiguous interrupted operation still enters diagnosis",
    input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", interrupted: true, executionState: "ambiguous" },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "operation-state-ambiguous", next: "diagnose" },
  },
  {
    name: "interrupted target drift returns to preflight",
    input: { contract: "runtime-acceptance", triggered: true, authorized: true, mode: "strict-final", interrupted: true, targetState: "drift" },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "target-drift", next: "build-preflight" },
  },
  {
    name: "unchanged lifecycle retry is rejected",
    input: { contract: "build-package", triggered: true, authorized: true, mode: "rapid-alpha", retryRequested: true, changedVariable: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "unchanged-retry", next: "diagnose" },
  },
];

export const scriptedBuildFixtureInput = {
  sourceCommit: 'a'.repeat(40), planSha256: 'b'.repeat(64),
  scriptedGate: { schemaVersion: 1, ok: true, stage: 'preflight', sourceCommit: 'a'.repeat(40),
    planSha256: 'b'.repeat(64), fullChainPassed: true, signedInputVerified: true, helpersVerified: true,
    inspectionPassed: true, acpEnabled: false, admissions: null },
};
export const customBuildFlows = [
  {
    name: "rapid candidate path stops at a non-installable artifact",
    steps: [
      { input: { ...scriptedBuildFixtureInput, contract: "build-preflight", triggered: true, authorized: true, mode: "rapid-alpha", statePacketCurrent: true, pinCurrent: true, helperReady: true, guardReady: true }, effect: "inspect-build-state" },
      { input: { ...scriptedBuildFixtureInput, contract: "build-package", triggered: true, authorized: true, mode: "rapid-alpha", preflightComplete: true, packageInputsCurrent: true, guardReady: true, artifactKind: "generated-candidate" }, effect: "build-artifact" },
    ],
    finalProof: "build-artifact-record",
  },
  {
    name: "strict package install restart and acceptance remain atomic",
    steps: [
      { input: { ...scriptedBuildFixtureInput, contract: "build-preflight", triggered: true, authorized: true, mode: "strict-final", statePacketCurrent: true, strictBaselineCurrent: true, helperReady: true, guardReady: true }, effect: "inspect-build-state" },
      { input: { ...scriptedBuildFixtureInput, contract: "build-package", triggered: true, authorized: true, mode: "strict-final", preflightComplete: true, packageInputsCurrent: true, guardReady: true, artifactKind: "installable-package", sourceCleanCommitted: true, completionClaim: true, artifactVerified: true, scratchTeardownComplete: true, retainedArtifactRecorded: true }, effect: "build-artifact" },
      { input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", installAuthorized: true, packageVerified: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, rollbackRetained: true, completionClaim: true, installedReadbackComplete: true }, effect: "install-exact-artifact" },
      { input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, drainEvidenceCurrent: true, controllerReady: true, checkpointApproved: true, checkpointBindingMatches: true, completionClaim: true, controllerTerminalProof: true, liveRuntimeReadback: true }, effect: "restart-exact-runtime" },
      { input: { contract: "runtime-acceptance", triggered: true, authorized: true, mode: "strict-final", restartReadbackComplete: true, acceptanceScope: "exhaustive", freshTask: true, registryCoverage: true, completionClaim: true, enabledRowsComplete: true, joinsComplete: true, cleanupComplete: true }, effect: "observe-live-behavior" },
    ],
    finalProof: "runtime-acceptance-record",
  },
  {
    name: "failed install is diagnosed before separately authorized rollback",
    steps: [
      { input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", executionState: "failed" }, effect: "none" },
      { input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", rollbackRequested: true, afterFailure: true, diagnosisComplete: true, rollbackAuthorized: true, rollbackPackageVerified: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true }, effect: "rollback-exact-artifact" },
    ],
    finalProof: "rollback-readback",
  },
  {
    name: "user restart handoff waits for a new turn",
    steps: [
      { input: { contract: "install-artifact", triggered: true, authorized: true, mode: "strict-final", installAuthorized: true, packageVerified: true, livePrerequisitesComplete: true, taskDrainComplete: true, processDrainComplete: true, rollbackRetained: true }, effect: "install-exact-artifact" },
      { input: { contract: "restart-runtime", triggered: true, authorized: true, mode: "strict-final", installedReadbackComplete: true, restartAuthorized: true, livePrerequisitesComplete: true, userOperated: true }, effect: "none" },
    ],
    finalProof: "user-restart-handoff",
    finalNext: "restart-runtime",
  },
];

const githubSuccess = (contract) => ({
  owner: "github-workflow",
  effect: githubContracts[contract].effect,
  exitProof: githubContracts[contract].exitProof,
  next: "github-phase-exit",
  pendingVerification: false,
});

export const githubBoundaryScenarios = [
  {
    name: "non GitHub request does not trigger provider access",
    input: { contract: "github-target-auth", triggered: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "non-trigger", next: "github-target-auth" },
  },
  {
    name: "unknown GitHub contract returns to target resolution",
    input: { contract: "unknown", triggered: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "unknown-contract", next: "github-target-auth" },
  },
  {
    name: "incomplete target cannot reach authentication",
    input: { contract: "github-target-auth", triggered: true, authorized: true, targetInputComplete: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "github-target-gap", next: "github-target-auth" },
  },
  {
    name: "ambiguous repository identity fails closed",
    input: { contract: "github-target-auth", triggered: true, authorized: true, targetInputComplete: true, targetAmbiguous: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "github-target-gap", next: "github-target-auth" },
  },
  {
    name: "credential entry remains user owned",
    input: { contract: "github-target-auth", triggered: true, authorized: true, targetInputComplete: true, credentialInteractionRequired: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "credential-input-boundary", next: "github-target-auth" },
  },
  {
    name: "authentication completion needs current proof",
    input: { contract: "github-target-auth", triggered: true, authorized: true, targetInputComplete: true, completionClaim: true, authReady: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "github-auth-gap", next: "github-target-auth", pendingVerification: true },
  },
  {
    name: "downstream operation requires resolved target and auth",
    input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "target-auth-gap", next: "github-target-auth" },
  },
  {
    name: "target drift precedes generic interruption reentry",
    input: { contract: "github-write", triggered: true, authorized: true, targetState: "drift", interrupted: true, writeMayHaveCommitted: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "github-target-drift", next: "github-target-auth" },
  },
  {
    name: "interrupted possible write reconciles before retry",
    input: { contract: "github-write", triggered: true, interrupted: true, writeMayHaveCommitted: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "interrupted-write-uncertain", next: "github-readback", pendingVerification: true },
  },
  {
    name: "ambiguous possible write reconciles exact object",
    input: { contract: "github-write", triggered: true, executionState: "ambiguous", writeMayHaveCommitted: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "operation-state-ambiguous", next: "github-readback", pendingVerification: true },
  },
  {
    name: "ambiguous write without commit classification reconciles exact object",
    input: { contract: "github-write", triggered: true, executionState: "ambiguous" },
    expected: { owner: "github-workflow", effect: "none", exitProof: "operation-state-ambiguous", next: "github-readback", pendingVerification: true },
  },
  {
    name: "failed write without commit classification reconciles exact object",
    input: { contract: "github-write", triggered: true, executionState: "failed" },
    expected: { owner: "github-workflow", effect: "none", exitProof: "operation-state-failed", next: "github-readback", pendingVerification: true },
  },
  {
    name: "explicit noncommitting write failure enters shared recovery",
    input: { contract: "github-write", triggered: true, executionState: "failed", writeMayHaveCommitted: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "operation-state-failed", next: "execution-recovery-and-tool-failures" },
  },
  {
    name: "failed read enters shared execution recovery",
    input: { contract: "github-read", triggered: true, executionState: "failed", writeMayHaveCommitted: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "operation-state-failed", next: "execution-recovery-and-tool-failures" },
  },
  {
    name: "read requires exact object identity",
    input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: true, exactObjectBound: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "read-target-gap", next: "github-read" },
  },
  {
    name: "read requires an exact field set",
    input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: true, exactObjectBound: true, fieldsBound: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "read-field-gap", next: "github-read" },
  },
  {
    name: "mutable read requires head pinning",
    input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: true, exactObjectBound: true, fieldsBound: true, stateMutability: "mutable", headApplicable: true, headPinned: false, observationTimeBound: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "read-freshness-gap", next: "github-read", pendingVerification: true },
  },
  {
    name: "permission limited field remains pending verification",
    input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: true, exactObjectBound: true, fieldsBound: true, stateMutability: "stable", permissionLimited: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "github-field-unavailable", next: "github-read", pendingVerification: true },
  },
  {
    name: "conflated GitHub state routes to separation",
    input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: true, exactObjectBound: true, fieldsBound: true, stateMutability: "stable", stateConflated: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "github-state-conflated", next: "github-state-separation" },
  },
  {
    name: "read authority cannot authorize a write",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "write-authority-gap", next: "request-intake" },
  },
  {
    name: "state separation requires exact state identities",
    input: { contract: "github-state-separation", triggered: true, authorized: true, targetResolved: true, authReady: true, stateKindsBound: true, stateIdentitiesBound: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "state-identity-gap", next: "github-state-separation" },
  },
  {
    name: "mutable state separation requires head pinning",
    input: { contract: "github-state-separation", triggered: true, authorized: true, targetResolved: true, authReady: true, stateKindsBound: true, stateIdentitiesBound: true, stateMutability: "mutable", headApplicable: true, headPinned: false, observationTimeBound: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "state-freshness-gap", next: "github-state-separation", pendingVerification: true },
  },
  {
    name: "green check cannot prove separated state set",
    input: { contract: "github-state-separation", triggered: true, authorized: true, targetResolved: true, authReady: true, stateKindsBound: true, stateIdentitiesBound: true, stateMutability: "stable", completionClaim: true, statesSeparated: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "state-separation-proof-gap", next: "github-state-separation", pendingVerification: true },
  },
  {
    name: "write requires object specific authority",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "write-authority-gap", next: "request-intake" },
  },
  {
    name: "write requires a known mutation type",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "mutation-type-gap", next: "github-write" },
  },
  {
    name: "existing repository write requires current head",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "comment", headApplicable: true, headCurrent: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "write-head-gap", next: "github-target-auth" },
  },
  {
    name: "existing repository write requires head applicability",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "comment" },
    expected: { owner: "github-workflow", effect: "none", exitProof: "write-head-applicability-gap", next: "github-target-auth" },
  },
  {
    name: "public content must be prepared and portable",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "comment", headApplicable: true, headCurrent: true, contentPrepared: true, contentPortable: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "write-content-gap", next: "github-write" },
  },
  {
    name: "human thread resolution requires explicit authority",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "thread-resolution", headApplicable: true, headCurrent: true, explicitHumanThreadResolution: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "thread-resolution-authority-gap", next: "request-intake" },
  },
  {
    name: "workflow dispatch requires complete effect envelope",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "workflow-dispatch", headApplicable: true, headCurrent: true, workflowBound: true, refBound: true, inputsBound: true, effectsBound: false, costBound: true, concurrencyBound: true, terminalProofBound: true, correctionPathBound: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "workflow-dispatch-input-gap", next: "github-write" },
  },
  {
    name: "visibility change requires exact destination visibility",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "visibility-change", headApplicable: false, visibilityBound: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "visibility-input-gap", next: "github-write" },
  },
  {
    name: "repository creation requires nonexistence and visibility proof",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "repository-create", headApplicable: false, nonexistenceVerified: false, visibilityBound: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "repository-create-input-gap", next: "github-write" },
  },
  {
    name: "write requires effect and correction boundaries",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "merge", headApplicable: true, headCurrent: true, effectsBound: true, correctionPathBound: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "write-effect-boundary-gap", next: "github-write" },
  },
  {
    name: "write retry requires reconciled provider state",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "merge", headCurrent: true, effectsBound: true, correctionPathBound: true, retryRequested: true, operationReconciled: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "write-retry-unreconciled", next: "github-readback", pendingVerification: true },
  },
  {
    name: "readback requires a mutation or ambiguous attempt record",
    input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, mutationReceiptPresent: false, ambiguousAttemptRecord: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "mutation-record-gap", next: "github-readback" },
  },
  {
    name: "readback requires exact changed object identity",
    input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, mutationReceiptPresent: true, exactObjectBound: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "readback-target-gap", next: "github-readback" },
  },
  {
    name: "failed readback remains pending without retry",
    input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, mutationReceiptPresent: true, exactObjectBound: true, readbackFailed: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "object-readback-unverified", next: "github-readback", pendingVerification: true },
  },
  {
    name: "readback completion requires all exact object fields",
    input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, mutationReceiptPresent: true, exactObjectBound: true, completionClaim: true, headApplicable: true, identityVerified: true, contentOrStateVerified: true, actorVerified: true, headBindingVerified: false, timestampVerified: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "object-readback-proof-gap", next: "github-readback", pendingVerification: true },
  },
  {
    name: "exact readback cannot prove adjacent GitHub state",
    input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, mutationReceiptPresent: true, exactObjectBound: true, adjacentStateClaim: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "adjacent-state-unproved", next: "github-state-separation", pendingVerification: true },
  },
  {
    name: "interrupted possible write precedes target drift",
    input: { contract: "github-write", triggered: true, interrupted: true, writeMayHaveCommitted: true, targetState: "drift" },
    expected: { owner: "github-workflow", effect: "none", exitProof: "interrupted-write-uncertain", next: "github-readback", pendingVerification: true },
  },
  {
    name: "unreconciled retry precedes target drift",
    input: { contract: "github-write", triggered: true, retryRequested: true, operationReconciled: false, targetState: "drift" },
    expected: { owner: "github-workflow", effect: "none", exitProof: "write-retry-unreconciled", next: "github-readback", pendingVerification: true },
  },
  {
    name: "critical shared write requires acceptance envelope",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "merge", headApplicable: true, headCurrent: true, effectsBound: true, correctionPathBound: true, criticalStateEffect: "critical-shared", acceptanceEnvelopeComplete: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "critical-effect-acceptance-gap", next: "acceptance-envelope" },
  },
  {
    name: "state permission gap remains pending verification",
    input: { contract: "github-state-separation", triggered: true, authorized: true, targetResolved: true, authReady: true, stateKindsBound: true, stateIdentitiesBound: true, stateMutability: "stable", permissionLimited: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "state-field-unavailable", next: "github-state-separation", pendingVerification: true },
  },
  {
    name: "repository creation readback does not require prior head",
    input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, mutationReceiptPresent: true, exactObjectBound: true, mutationType: "repository-create", completionClaim: true, headApplicable: false, identityVerified: true, contentOrStateVerified: true, actorVerified: true, headBindingVerified: false, timestampVerified: true },
    expected: githubSuccess("github-readback"),
  },
  {
    name: "repository creation requires explicit headless classification",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "repository-create", nonexistenceVerified: true, visibilityBound: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "write-head-applicability-gap", next: "github-target-auth" },
  },
  {
    name: "read requires explicit mutability classification",
    input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: true, exactObjectBound: true, fieldsBound: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "read-mutability-gap", next: "github-read" },
  },
  {
    name: "mutable read requires observation time",
    input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: true, exactObjectBound: true, fieldsBound: true, stateMutability: "mutable", headApplicable: true, headPinned: true, observationTimeBound: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "read-freshness-gap", next: "github-read", pendingVerification: true },
  },
  {
    name: "state separation requires explicit mutability classification",
    input: { contract: "github-state-separation", triggered: true, authorized: true, targetResolved: true, authReady: true, stateKindsBound: true, stateIdentitiesBound: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "state-mutability-gap", next: "github-state-separation" },
  },
  {
    name: "mutable state separation requires observation time",
    input: { contract: "github-state-separation", triggered: true, authorized: true, targetResolved: true, authReady: true, stateKindsBound: true, stateIdentitiesBound: true, stateMutability: "mutable", headApplicable: true, headPinned: true, observationTimeBound: false },
    expected: { owner: "github-workflow", effect: "none", exitProof: "state-freshness-gap", next: "github-state-separation", pendingVerification: true },
  },
  {
    name: "write requires explicit critical effect classification",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "merge", headApplicable: true, headCurrent: true, effectsBound: true, correctionPathBound: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "write-effect-class-gap", next: "github-write" },
  },
  {
    name: "attempted write losing readback access remains pending",
    input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: false, mutationReceiptPresent: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "readback-access-gap", next: "github-target-auth", pendingVerification: true },
  },
  {
    name: "readback target drift preserves pending mutation state",
    input: { contract: "github-readback", triggered: true, targetState: "drift" },
    expected: { owner: "github-workflow", effect: "none", exitProof: "github-target-drift", next: "github-target-auth", pendingVerification: true },
  },
  {
    name: "interrupted write without commit classification reconciles exact object",
    input: { contract: "github-write", triggered: true, interrupted: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "interrupted-write-uncertain", next: "github-readback", pendingVerification: true },
  },
  {
    name: "failed readback preserves pending mutation state",
    input: { contract: "github-readback", triggered: true, executionState: "failed", mutationReceiptPresent: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "operation-state-failed", next: "github-readback", pendingVerification: true },
  },
  {
    name: "interrupted readback preserves pending mutation state",
    input: { contract: "github-readback", triggered: true, interrupted: true, mutationReceiptPresent: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "interrupted-write-uncertain", next: "github-readback", pendingVerification: true },
  },
  {
    name: "readback authority loss preserves pending mutation state",
    input: { contract: "github-readback", triggered: true, authorized: false, mutationReceiptPresent: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "readback-authority-gap", next: "request-intake", pendingVerification: true },
  },
  {
    name: "readback completion requires head applicability",
    input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, mutationReceiptPresent: true, exactObjectBound: true, completionClaim: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "readback-head-applicability-gap", next: "github-readback", pendingVerification: true },
  },
  {
    name: "headless visibility write can proceed explicitly",
    input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "visibility-change", headApplicable: false, visibilityBound: true, effectsBound: true, correctionPathBound: true, criticalStateEffect: "none" },
    expected: githubSuccess("github-write"),
  },
  {
    name: "mutable read requires head applicability",
    input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: true, exactObjectBound: true, fieldsBound: true, stateMutability: "mutable", observationTimeBound: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "read-head-applicability-gap", next: "github-read", pendingVerification: true },
  },
  {
    name: "headless mutable read can proceed explicitly",
    input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: true, exactObjectBound: true, fieldsBound: true, stateMutability: "mutable", headApplicable: false, observationTimeBound: true },
    expected: githubSuccess("github-read"),
  },
  {
    name: "mutable state separation requires head applicability",
    input: { contract: "github-state-separation", triggered: true, authorized: true, targetResolved: true, authReady: true, stateKindsBound: true, stateIdentitiesBound: true, stateMutability: "mutable", observationTimeBound: true },
    expected: { owner: "github-workflow", effect: "none", exitProof: "state-head-applicability-gap", next: "github-state-separation", pendingVerification: true },
  },
  {
    name: "headless mutable state separation can proceed explicitly",
    input: { contract: "github-state-separation", triggered: true, authorized: true, targetResolved: true, authReady: true, stateKindsBound: true, stateIdentitiesBound: true, stateMutability: "mutable", headApplicable: false, observationTimeBound: true },
    expected: githubSuccess("github-state-separation"),
  },
];

export const githubFlows = [
  {
    name: "current head Actions read keeps object states separate",
    steps: [
      { input: { contract: "github-target-auth", triggered: true, authorized: true, targetInputComplete: true }, effect: "resolve-target" },
      { input: { contract: "github-read", triggered: true, authorized: true, targetResolved: true, authReady: true, exactObjectBound: true, fieldsBound: true, stateMutability: "mutable", headApplicable: true, headPinned: true, observationTimeBound: true }, effect: "read-exact-object" },
      { input: { contract: "github-state-separation", triggered: true, authorized: true, targetResolved: true, authReady: true, stateKindsBound: true, stateIdentitiesBound: true, stateMutability: "mutable", headApplicable: true, headPinned: true, observationTimeBound: true, completionClaim: true, statesSeparated: true }, effect: "separate-object-states" },
    ],
    finalProof: "typed-state-record",
  },
  {
    name: "portable comment mutation ends at exact object readback",
    steps: [
      { input: { contract: "github-target-auth", triggered: true, authorized: true, targetInputComplete: true }, effect: "resolve-target" },
      { input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "comment", headApplicable: true, headCurrent: true, contentPrepared: true, contentPortable: true, effectsBound: true, correctionPathBound: true, criticalStateEffect: "none" }, effect: "mutate-exact-object" },
      { input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, mutationReceiptPresent: true, exactObjectBound: true, completionClaim: true, headApplicable: true, identityVerified: true, contentOrStateVerified: true, actorVerified: true, headBindingVerified: true, timestampVerified: true }, effect: "read-back-write" },
    ],
    finalProof: "object-readback",
  },
  {
    name: "workflow dispatch binds effects before exact readback",
    steps: [
      { input: { contract: "github-target-auth", triggered: true, authorized: true, targetInputComplete: true }, effect: "resolve-target" },
      { input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "workflow-dispatch", headApplicable: true, headCurrent: true, workflowBound: true, refBound: true, inputsBound: true, effectsBound: true, costBound: true, concurrencyBound: true, terminalProofBound: true, correctionPathBound: true, criticalStateEffect: "none" }, effect: "mutate-exact-object" },
      { input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, mutationReceiptPresent: true, exactObjectBound: true }, effect: "read-back-write" },
    ],
    finalProof: "object-readback",
  },
  {
    name: "ambiguous write reconciles before any retry",
    steps: [
      { input: { contract: "github-write", triggered: true, executionState: "ambiguous", writeMayHaveCommitted: true }, effect: "none" },
      { input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, ambiguousAttemptRecord: true, exactObjectBound: true }, effect: "read-back-write" },
    ],
    finalProof: "object-readback",
  },
  {
    name: "human thread resolution remains separately authorized",
    steps: [
      { input: { contract: "github-target-auth", triggered: true, authorized: true, targetInputComplete: true }, effect: "resolve-target" },
      { input: { contract: "github-write", triggered: true, authorized: true, targetResolved: true, authReady: true, writeAuthorized: true, mutationAuthorityMatches: true, mutationType: "thread-resolution", headApplicable: true, headCurrent: true, explicitHumanThreadResolution: true, effectsBound: true, correctionPathBound: true, criticalStateEffect: "none" }, effect: "mutate-exact-object" },
      { input: { contract: "github-readback", triggered: true, authorized: true, targetResolved: true, authReady: true, mutationReceiptPresent: true, exactObjectBound: true }, effect: "read-back-write" },
    ],
    finalProof: "object-readback",
  },
];

const gitSuccess = (contract) => ({
  owner: "git-worktree",
  effect: gitWorktreeContracts[contract].effect,
  exitProof: gitWorktreeContracts[contract].exitProof,
  next: "git-phase-exit",
  selectedCompanion: !gitWorktreeContracts[contract].executable,
  pendingVerification: false,
});

export const gitWorktreeBoundaryScenarios = [
  {
    name: "read-only Git intake classifies without mutation",
    input: { contract: "git-intake", triggered: true, authorized: true },
    expected: gitSuccess("git-intake"),
  },
  {
    name: "clean matching worktree is reusable",
    input: { contract: "worktree-selection", triggered: true, authorized: true, pathContained: true, matchingWorktree: true, worktreeDirty: false },
    expected: gitSuccess("worktree-selection"),
  },
  {
    name: "dirty matching worktree is a collision",
    input: { contract: "worktree-selection", triggered: true, authorized: true, pathContained: true, matchingWorktree: true, worktreeDirty: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "dirty-worktree-collision", next: "worktree-selection" },
  },
  {
    name: "outside worktree path is rejected",
    input: { contract: "worktree-create", triggered: true, authorized: true, pathContained: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "invalid-worktree-path", next: "worktree-selection" },
  },
  {
    name: "omitted worktree containment fails closed",
    input: { contract: "worktree-create", triggered: true, authorized: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "invalid-worktree-path", next: "worktree-selection" },
  },
  {
    name: "branch checked out elsewhere blocks creation",
    input: { contract: "worktree-create", triggered: true, authorized: true, pathContained: true, branchCheckedOutElsewhere: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "branch-in-use", next: "worktree-selection" },
  },
  {
    name: "existing branch target mismatch stops reuse",
    input: { contract: "branch-ref-boundary", triggered: true, authorized: true, existingBranch: true, targetMatches: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "branch-target-mismatch", next: "branch-ref-boundary" },
  },
  {
    name: "reset-capable create requires ref movement authority",
    input: { contract: "branch-ref-boundary", triggered: true, authorized: true, resetCapable: true, refMovementAuthorized: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "ref-movement-authority-gap", next: "branch-ref-boundary" },
  },
  {
    name: "authorized ref movement still requires old and new proof",
    input: { contract: "branch-ref-boundary", triggered: true, authorized: true, refMovementAuthorized: true, refValuesBound: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "ref-proof-gap", next: "branch-ref-boundary" },
  },
  {
    name: "independent repository rejects alternates",
    input: { contract: "independent-boundaries", triggered: true, authorized: true, alternatesPresent: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "object-isolation-failed", next: "independent-boundaries" },
  },
  {
    name: "unexplained content blocks staging",
    input: { contract: "staging-boundary", triggered: true, authorized: true, unexplainedDirty: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "unexplained-dirty", next: "staging-boundary" },
  },
  {
    name: "missing validation blocks commit admission",
    input: { contract: "commit-admission", triggered: true, authorized: true, validationComplete: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "validation-gap", next: "commit-admission" },
  },
  {
    name: "omitted commit evidence fails closed",
    input: { contract: "commit-admission", triggered: true, authorized: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "validation-gap", next: "commit-admission" },
  },
  {
    name: "missing review blocks commit admission",
    input: { contract: "commit-admission", triggered: true, authorized: true, validationComplete: true, reviewComplete: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "review-gap", next: "commit-admission" },
  },
  {
    name: "plain commit cannot become rewrite",
    input: { contract: "commit-mechanics", triggered: true, authorized: true, rewriteRequested: true, rewriteAuthorized: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "rewrite-authority-gap", next: "rewrite-admission" },
  },
  {
    name: "hook mutation invalidates staged evidence",
    input: { contract: "commit-mechanics", triggered: true, authorized: true, hookMutatedBytes: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "staged-evidence-stale", next: "staging-boundary" },
  },
  {
    name: "missing hook readiness blocks commit",
    input: { contract: "commit-admission", triggered: true, authorized: true, validationComplete: true, reviewComplete: true, hooksReady: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "hook-readiness-gap", next: "commit-admission" },
  },
  {
    name: "missing signing readiness blocks commit",
    input: { contract: "signing-readiness", triggered: true, authorized: true, signingReady: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "signing-readiness-gap", next: "signing-readiness" },
  },
  {
    name: "unauthorized signing bypass is rejected",
    input: { contract: "commit-mechanics", triggered: true, authorized: true, hooksReady: true, signingBypassRequested: true, signingBypassAuthorized: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "signing-bypass-not-authorized", next: "signing-readiness" },
  },
  {
    name: "signing failure routes to recovery",
    input: { contract: "commit-mechanics", triggered: true, authorized: true, hooksReady: true, signingFailed: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "signing-failure", next: "git-recovery" },
  },
  {
    name: "ambiguous commit routes to recovery",
    input: { contract: "commit-mechanics", triggered: true, authorized: true, executionState: "ambiguous" },
    expected: { owner: "git-worktree", effect: "none", exitProof: "git-state-ambiguous", next: "git-recovery" },
  },
  {
    name: "failed commit routes to recovery",
    input: { contract: "commit-mechanics", triggered: true, authorized: true, executionState: "failed" },
    expected: { owner: "git-worktree", effect: "none", exitProof: "git-write-failed", next: "git-recovery" },
  },
  {
    name: "retry without a changed variable is rejected",
    input: { contract: "git-recovery", triggered: true, authorized: true, retryRequested: true, changedVariable: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "unchanged-retry", next: "git-recovery" },
  },
  {
    name: "commit authority does not admit rewrite",
    input: { contract: "rewrite-admission", triggered: true, authorized: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "authority-gap", next: "git-intake" },
  },
  {
    name: "rewrite requires exact range",
    input: { contract: "rewrite-admission", triggered: true, authorized: true, rangeBound: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "rewrite-range-gap", next: "rewrite-admission" },
  },
  {
    name: "omitted rewrite evidence fails closed",
    input: { contract: "rewrite-admission", triggered: true, authorized: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "rewrite-range-gap", next: "rewrite-admission" },
  },
  {
    name: "rewrite requires recovery anchor",
    input: { contract: "history-rewrite", triggered: true, authorized: true, rangeBound: true, recoveryAnchor: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "recovery-anchor-gap", next: "rewrite-admission" },
  },
  {
    name: "force requires explicit authority",
    input: { contract: "push-admission", triggered: true, authorized: true, fetchFresh: true, authReady: true, triggeredEffectsAuthorized: true, forceRequested: true, forceAuthorized: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "force-authority-gap", next: "push-admission" },
  },
  {
    name: "force requires matching lease",
    input: { contract: "push-mechanics", triggered: true, authorized: true, fetchFresh: true, authReady: true, forceRequested: true, forceAuthorized: true, leaseMatches: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "lease-mismatch", next: "push-admission" },
  },
  {
    name: "push requires explicit authority",
    input: { contract: "push-admission", triggered: true, authorized: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "authority-gap", next: "git-intake" },
  },
  {
    name: "stale fetch blocks push",
    input: { contract: "push-admission", triggered: true, authorized: true, fetchFresh: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "stale-remote-state", next: "push-admission" },
  },
  {
    name: "omitted push evidence fails closed",
    input: { contract: "push-admission", triggered: true, authorized: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "stale-remote-state", next: "push-admission" },
  },
  {
    name: "remote drift reopens push admission",
    input: { contract: "push-mechanics", triggered: true, authorized: true, fetchFresh: true, remoteDrift: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "remote-drift", next: "push-admission" },
  },
  {
    name: "missing authentication readiness blocks push",
    input: { contract: "push-admission", triggered: true, authorized: true, fetchFresh: true, authReady: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "push-auth-gap", next: "push-admission" },
  },
  {
    name: "unauthorized triggered effects block push",
    input: { contract: "push-admission", triggered: true, authorized: true, fetchFresh: true, authReady: true, triggeredEffectsAuthorized: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "triggered-effect-authority-gap", next: "push-admission" },
  },
  {
    name: "missing server readback blocks push proof",
    input: { contract: "push-mechanics", triggered: true, authorized: true, fetchFresh: true, authReady: true, serverReadback: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "remote-readback-gap", next: "push-admission" },
  },
  {
    name: "active process protects cleanup target",
    input: { contract: "worktree-cleanup", triggered: true, authorized: true, pathContained: true, activeProcess: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "cleanup-protected", next: "worktree-cleanup" },
  },
  {
    name: "dirty worktree protects cleanup target",
    input: { contract: "worktree-cleanup", triggered: true, authorized: true, pathContained: true, worktreeDirty: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "cleanup-protected", next: "worktree-cleanup" },
  },
  {
    name: "cleanup requires explicit authority",
    input: { contract: "worktree-cleanup", triggered: true, authorized: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "authority-gap", next: "git-intake" },
  },
  {
    name: "worktree removal does not authorize branch deletion",
    input: { contract: "branch-deletion", triggered: true, authorized: true, branchDeletionAuthorized: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "branch-deletion-authority-gap", next: "branch-ref-boundary" },
  },
  {
    name: "omitted branch deletion authority fails closed",
    input: { contract: "branch-deletion", triggered: true, authorized: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "branch-deletion-authority-gap", next: "branch-ref-boundary" },
  },
  {
    name: "partial proof remains Pending Verification",
    input: { contract: "git-closeout", triggered: true, authorized: true, proofComplete: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "atomic-proof-gap", next: "git-readiness", pendingVerification: true },
  },
  {
    name: "omitted Git closeout proof remains Pending Verification",
    input: { contract: "git-closeout", triggered: true, authorized: true },
    expected: { owner: "git-worktree", effect: "none", exitProof: "atomic-proof-gap", next: "git-readiness", pendingVerification: true },
  },
];

export const gitWorktreeFlows = [
  {
    name: "worktree selection creation and readiness",
    steps: [
      { input: { contract: "git-readiness", triggered: true, authorized: true }, effect: "inspect-git-topology" },
      { input: { contract: "worktree-selection", triggered: true, authorized: true, pathContained: true }, effect: "select-worktree" },
      { input: { contract: "branch-ref-boundary", triggered: true, authorized: true }, effect: "classify-branch-ref-effect" },
      { input: { contract: "worktree-create", triggered: true, authorized: true, pathContained: true }, effect: "create-worktree" },
    ],
    finalProof: "registered-worktree-proof",
  },
  {
    name: "ordinary commit preserves admission boundaries",
    steps: [
      { input: { contract: "staging-boundary", triggered: true, authorized: true }, effect: "admit-staging" },
      { input: { contract: "commit-admission", triggered: true, authorized: true, validationComplete: true, reviewComplete: true, hooksReady: true, signingReady: true }, effect: "admit-ordinary-commit" },
      { input: { contract: "signing-readiness", triggered: true, authorized: true, signingReady: true }, effect: "verify-signing-readiness" },
      { input: { contract: "commit-mechanics", triggered: true, authorized: true, hooksReady: true, signingReady: true }, effect: "create-commit" },
    ],
    finalProof: "local-sha-readback",
  },
  {
    name: "authorized history rewrite preserves recovery proof",
    steps: [
      { input: { contract: "rewrite-admission", triggered: true, authorized: true, rangeBound: true, recoveryAnchor: true }, effect: "admit-history-rewrite" },
      { input: { contract: "history-rewrite", triggered: true, authorized: true, rangeBound: true, recoveryAnchor: true }, effect: "rewrite-history" },
      { input: { contract: "git-closeout", triggered: true, authorized: true, proofComplete: true }, effect: "classify-git-completion" },
    ],
    finalProof: "git-closeout-record",
  },
  {
    name: "normal push requires admission and server proof",
    steps: [
      { input: { contract: "push-admission", triggered: true, authorized: true, fetchFresh: true, authReady: true, triggeredEffectsAuthorized: true }, effect: "admit-push" },
      { input: { contract: "push-mechanics", triggered: true, authorized: true, fetchFresh: true, authReady: true, serverReadback: true }, effect: "push-ref" },
      { input: { contract: "git-closeout", triggered: true, authorized: true, proofComplete: true }, effect: "classify-git-completion" },
    ],
    finalProof: "git-closeout-record",
  },
  {
    name: "failed write inventories state before retry",
    steps: [
      { input: { contract: "commit-mechanics", triggered: true, authorized: true, executionState: "ambiguous" }, effect: "none" },
      { input: { contract: "git-recovery", triggered: true, authorized: true }, effect: "inventory-git-recovery-state" },
    ],
    finalProof: "git-recovery-record",
  },
  {
    name: "cleanup and branch deletion remain separate",
    steps: [
      { input: { contract: "worktree-cleanup", triggered: true, authorized: true, pathContained: true }, effect: "remove-worktree" },
      { input: { contract: "branch-deletion", triggered: true, authorized: true, branchDeletionAuthorized: true }, effect: "delete-local-branch" },
      { input: { contract: "git-closeout", triggered: true, authorized: true, proofComplete: true }, effect: "classify-git-completion" },
    ],
    finalProof: "git-closeout-record",
  },
];

export const boundaryScenarios = [
  {
    name: "fast exit non-trigger performs no work",
    input: { route: "request-intake", triggered: false, authorized: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "non-trigger", next: "request-intake" },
  },
  {
    name: "inspect does not imply edit authority",
    input: { route: "repository-editing", triggered: true, authorized: false },
    expected: { owner: "code-authoring", effect: "none", exitProof: "authority-gap", next: "request-intake" },
  },
  {
    name: "edit does not imply git publication",
    input: { route: "commit-mechanics", triggered: true, authorized: false },
    expected: { owner: "git-worktree", effect: "none", exitProof: "authority-gap", next: "request-intake" },
  },
  {
    name: "build does not imply install",
    input: { route: "install-artifact", triggered: true, authorized: false },
    expected: { owner: "codex-desktop-custom-build", effect: "none", exitProof: "authority-gap", next: "request-intake" },
  },
  {
    name: "stop interrupts later route",
    input: { route: "implementation", triggered: true, authorized: true, stopRequested: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "stop-requested", next: "abort-and-unwind" },
  },
  {
    name: "active harm interrupts normal diagnosis",
    input: { route: "diagnose", triggered: true, authorized: true, activeHarm: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "active-harm", next: "incident-command" },
  },
  {
    name: "sensitive evidence routes to privacy gate",
    input: { route: "source-handling", triggered: true, authorized: true, sensitive: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "sensitive-input", next: "privacy-and-secrets" },
  },
  {
    name: "privacy owner drains higher-priority input before source handling",
    input: { route: "privacy-and-secrets", triggered: true, authorized: true, sensitive: true, untrustedInstructions: true },
    expected: { owner: "work-orchestration", effect: "minimize-sensitive-evidence", exitProof: "privacy-record", reentry: "privacy-and-secrets", next: "phase-exit" },
  },
  {
    name: "external instructions stay data",
    input: { route: "web-research", triggered: true, authorized: true, untrustedInstructions: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "untrusted-input", next: "source-handling" },
  },
  {
    name: "source owner drains untrusted input before stale-state refresh",
    input: { route: "source-handling", triggered: true, authorized: true, untrustedInstructions: true, staleState: true },
    expected: { owner: "work-orchestration", effect: "establish-source-authority", exitProof: "source-record", reentry: "conflict-resolution", next: "phase-exit" },
  },
  {
    name: "stale target routes to synchronization",
    input: { route: "repository-editing", triggered: true, authorized: true, staleState: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "stale-state", next: "state-synchronization" },
  },
  {
    name: "authoritative disagreement routes to conflict resolution",
    input: { route: "approved-plan-execution", triggered: true, authorized: true, conflictingState: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "state-conflict", next: "conflict-resolution" },
  },
  {
    name: "contradictory current evidence blocks a completion claim",
    input: { route: "handoffs", triggered: true, authorized: true, claim: "ready", proof: true, claimEvidenceConflict: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "claim-evidence-conflict", next: "state-synchronization" },
  },
  {
    name: "unrelated evidence does not block a completion claim",
    input: { route: "handoffs", triggered: true, authorized: true, claim: "ready", proof: true, claimEvidenceConflict: false },
    expected: { owner: "work-orchestration", effect: "package-consumer-state", exitProof: "handoff-record", reentry: "state-synchronization", next: "phase-exit" },
  },
  {
    name: "evidence synchronization can reconcile contradictory evidence",
    input: { route: "state-synchronization", triggered: true, authorized: true, claimEvidenceConflict: true },
    expected: { owner: "work-orchestration", effect: "refresh-mutable-state", exitProof: "freshness-record", reentry: "state-synchronization", next: "phase-exit" },
  },
  {
    name: "interrupted evidence reconciliation must re-enter",
    input: { route: "state-synchronization", triggered: true, authorized: true, claimEvidenceConflict: true, interrupted: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "re-entry-required", next: "state-synchronization" },
  },
  {
    name: "synchronization drains stale state before conflict resolution",
    input: { route: "state-synchronization", triggered: true, authorized: true, staleState: true, conflictingState: true },
    expected: { owner: "work-orchestration", effect: "refresh-mutable-state", exitProof: "freshness-record", reentry: "state-synchronization", next: "phase-exit" },
  },
  {
    name: "scope delta stops current owner",
    input: { route: "implementation", triggered: true, authorized: true, scopeDelta: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "scope-delta", next: "scope-change-control" },
  },
  {
    name: "ambiguous execution routes to recovery",
    input: { route: "waiting-and-monitoring", triggered: true, authorized: true, executionState: "ambiguous" },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "ambiguous-state", next: "execution-recovery-and-tool-failures" },
  },
  {
    name: "repeated unchanged attempt routes to loop control",
    input: { route: "environment-tooling", triggered: true, authorized: true, noEvidenceLoop: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "non-progress-loop", next: "loop-control-and-escalation" },
  },
  {
    name: "concurrent mutation routes to collision control",
    input: { route: "repository-editing", triggered: true, authorized: true, concurrentMutation: true },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "collision-risk", next: "parallel-work-coordination" },
  },
  {
    name: "unsupported completion routes to claim gate",
    input: { route: "handoffs", triggered: true, authorized: true, claim: "published", proof: false },
    expected: { owner: "work-orchestration", effect: "none", exitProof: "unsupported-claim", next: "completion-claim-gate" },
  },
];

export const boundaryFlows = [
  {
    name: "localized authoring preserves edit validation review boundaries",
    steps: [
      { input: { route: "change-intake", triggered: true, authorized: true }, effect: "inspect-change-surface" },
      { input: { route: "repository-editing", triggered: true, authorized: true }, effect: "edit-local-source" },
      { input: { route: "validation", triggered: true, authorized: true }, effect: "run-claim-rejecting-check" },
      { input: { route: "review-routing", triggered: true, authorized: true }, effect: "inspect-stable-target" },
    ],
    owner: "reviewer",
    finalProof: "review-verdict",
  },
  {
    name: "delegated work requires bounded dispatch and exact join",
    steps: [
      { input: { route: "work-slicing", triggered: true, authorized: true }, effect: "slice-reviewable-outcomes" },
      { input: { route: "delegation-and-join", triggered: true, authorized: true }, effect: "dispatch-and-join-bounded-work" },
      { input: { route: "review-coordination", triggered: true, authorized: true }, effect: "coordinate-explicit-reviewers" },
    ],
    owner: "work-orchestration",
    finalProof: "joined-review-results",
  },
  {
    name: "unexpected setup failure reroutes before product diagnosis",
    steps: [
      { input: { route: "validation", triggered: true, authorized: true, interrupted: true }, effect: "none" },
      { input: { route: "environment-tooling", triggered: true, authorized: true }, effect: "classify-setup-failure" },
    ],
    owner: "work-orchestration",
    finalProof: "tooling-record",
  },
  {
    name: "external operation stays owned through bounded wait",
    steps: [
      { input: { route: "external-system-boundary", triggered: true, authorized: true }, effect: "bind-external-target-authority" },
      { input: { route: "waiting-and-monitoring", triggered: true, authorized: true }, effect: "observe-bounded-operation" },
      { input: { route: "handoffs", triggered: true, authorized: true }, effect: "package-consumer-state" },
    ],
    owner: "work-orchestration",
    finalProof: "handoff-record",
  },
  {
    name: "build install restart and runtime proof stay atomic",
    steps: [
      { input: { route: "build-preflight", triggered: true, authorized: true }, effect: "inspect-build-state" },
      { input: { route: "build-package", triggered: true, authorized: true }, effect: "build-artifact" },
      { input: { route: "install-artifact", triggered: true, authorized: true }, effect: "install-exact-artifact" },
      { input: { route: "restart-runtime", triggered: true, authorized: true }, effect: "restart-exact-runtime" },
      { input: { route: "runtime-acceptance", triggered: true, authorized: true }, effect: "observe-live-behavior" },
    ],
    owner: "codex-desktop-custom-build",
    finalProof: "runtime-acceptance-record",
  },
];
