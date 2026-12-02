import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { kernelMirrorFailures, loadWorkflowKernel } from "./lib/workflow-kernel.mjs";
import { decideWorkflow, laneContracts } from "./workflow-policy.mjs";

const entry = "# Kernel\n## Classification And Fast Exit\nRequired guard.\n[Policy](references/routing-policy.md)\n";
const policy = "# Policy\nRequired guard.\n[Safety](./safety.md#gate)\n[Owner](../../reviewer/SKILL.md)\n";
test("design authoring has a registered owner, authority boundary and interruption route", () => {
  assert.equal(laneContracts["design-authoring"].owner, "code-authoring");
  const input = { route: "design-authoring", triggered: true, authorized: true };
  assert.equal(decideWorkflow(input).effect, "produce-bounded-design-artifact");
  assert.equal(decideWorkflow({ ...input, authorized: false }).effect, "none");
  assert.equal(decideWorkflow({ ...input, triggered: false }).effect, "none");
  assert.deepEqual(decideWorkflow({ ...input, interrupted: true }),
    { owner: "code-authoring", effect: "none", exitProof: "re-entry-required", next: "design-authoring" });
});
function fixture(t) {
  const root = mkdtempSync(join(os.tmpdir(), "workflow-kernel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const roots = ["codex", "claude", "agents"].map(runtime => join(root, runtime, "work-orchestration"));
  for (const path of roots) {
    mkdirSync(join(path, "references"), { recursive: true });
    writeFileSync(join(path, "SKILL.md"), entry);
    writeFileSync(join(path, "references/routing-policy.md"), policy);
  }
  return roots;
}

test("closure rebases preserved contracts without treating the aggregator as a lane", t => {
  const [root] = fixture(t);
  const result = loadWorkflowKernel(root, { requiredEntry: ["Required guard"],
    requiredAnchors: ["classification-and-fast-exit"] });
  assert.deepEqual(result.errors, []);
  assert.ok(result.links.has("references/safety.md#gate"));
  assert.ok(result.links.has("../reviewer/SKILL.md"));
  assert.ok(!result.links.has("references/routing-policy.md"));
  assert.ok(result.text.includes("Required guard"));
});

test("oversized entries and missing policy links are rejected by the validator's loader", t => {
  const [root] = fixture(t);
  writeFileSync(join(root, "SKILL.md"), entry + "x".repeat(6144));
  assert.match(loadWorkflowKernel(root).errors.join("\n"), /kernel budget exceeded/);
  writeFileSync(join(root, "SKILL.md"), entry.replace("references/routing-policy.md", "references/wrong.md"));
  assert.match(loadWorkflowKernel(root).errors.join("\n"), /must link its preserved policy/);
  unlinkSync(join(root, "references/routing-policy.md"));
  assert.match(loadWorkflowKernel(root).errors.join("\n"), /missing kernel policy/);
});

test("public receipt anchors and eager guards cannot be moved only into lazy policy", t => {
  const [root] = fixture(t);
  writeFileSync(join(root, "SKILL.md"), entry.replace("Classification And Fast Exit", "Receipt").replace("Required guard.", ""));
  const errors = loadWorkflowKernel(root, { requiredEntry: ["Required guard"],
    requiredAnchors: ["classification-and-fast-exit"] }).errors;
  assert.ok(errors.some(error => error.includes("missing eager kernel guard")));
  assert.ok(errors.some(error => error.includes("missing public kernel anchor")));
});

test("entry and preserved-policy mirror drift are both rejected", t => {
  const roots = fixture(t);
  assert.deepEqual(kernelMirrorFailures(roots), []);
  writeFileSync(join(roots[1], "SKILL.md"), entry + "drift");
  writeFileSync(join(roots[2], "references/routing-policy.md"), policy + "drift");
  assert.equal(kernelMirrorFailures(roots).length, 2);
});

test("helper authority and full evidence duties cannot disappear into an unchecked lazy policy", t => {
  const [root] = fixture(t);
  const guards = ["Only explicit user opt-in authorizes the chat helper.",
    "Read-only gists cannot replace mandatory full evidence.",
    "Peer coordination needs direct human authorization."];
  writeFileSync(join(root, "references/routing-policy.md"), policy + guards.join("\n"));
  assert.deepEqual(loadWorkflowKernel(root, { requiredPolicy: guards }).errors, []);
  for (const guard of guards) {
    writeFileSync(join(root, "references/routing-policy.md"), policy + guards.filter(text => text !== guard).join("\n"));
    assert.ok(loadWorkflowKernel(root, { requiredPolicy: guards }).errors.some(error =>
      error === `missing preserved policy guard: ${guard}`));
  }
});

test("real eager kernels fit the measured target and preserve the public receipt anchor", () => {
  const repository = resolve(dirname(new URL(import.meta.url).pathname), "..");
  for (const skill of ["work-orchestration", "codex-desktop-custom-build"]) {
    const roots = [".codex", ".claude", ".agents"].map(root => join(repository, root, "skills", skill));
    const result = loadWorkflowKernel(roots[0], { requiredAnchors: skill === "work-orchestration"
      ? ["classification-and-fast-exit", "required-user-input-gate", "task-identity-before-delegation"] : ["completion"] });
    assert.deepEqual(result.errors, []);
    assert.ok(result.bytes <= 6144);
    assert.deepEqual(kernelMirrorFailures(roots), []);
    assert.equal(result.policy, readFileSync(join(roots[0], "references/routing-policy.md"), "utf8"));
  }
});
