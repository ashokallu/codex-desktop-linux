import assert from "node:assert/strict";
import test from "node:test";
import { collectOAuthModelOptions, assertPromptFreeProbeEvidence, openCodeOAuthEffortControl } from "./host-opencode-oauth-runtime.mjs";
import { collectOpenCodeModelOptions } from "./host-opencode-runtime.mjs";

test('ordinary OpenCode discovery ignores the retained effort selector only for Step 5', async () => {
  const models = [
    { value: 'opencode-go/step-5', name: 'Step 5' },
    { value: 'opencode-go/step-5-variant', name: 'Variant-capable sibling' },
  ];
  const mode = { id: 'mode', currentValue: 'readonly-contributor' };
  const model = { id: 'model', type: 'select', currentValue: models[1].value, options: models };
  const variants = [
    { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' }, { value: 'default', name: 'Default' },
  ];
  const effort = { id: 'effort', type: 'select', currentValue: 'high', options: variants };
  const job = { jobId: 'config-probe', configSelections: [mode, model, effort] };
  const selected = [];
  const core = { async setConfigOption(_jobId, id, value) {
    assert.equal(id, model.id);
    selected.push(value);
    return { ...job, configSelections: [mode, { ...model, currentValue: value }, effort] };
  } };
  assert.deepEqual(await collectOpenCodeModelOptions(core, job, mode, model, models), [
    { id: models[0].value, label: models[0].name,
      effortOptions: [{ id: 'default', label: 'Provider default (no ACP effort control)' }] },
    { id: models[1].value, label: models[1].name,
      effortOptions: variants.map(({ value, name }) => ({ id: value, label: name })) },
  ]);
  assert.deepEqual(selected, models.map(entry => entry.value));
});

test('Step 5 stays provider-default when OpenCode retains another model’s effort selector', async () => {
  const step5 = 'opencode-go/step-5';
  const other = 'opencode-go/other';
  const job = {
    jobId: 'fixture',
    configSelections: [
      { id: 'model', type: 'select', currentValue: other, options: [
        { value: other, name: 'Other model' }, { value: step5, name: 'Step 5' },
      ] },
      { id: 'mode', currentValue: 'readonly-contributor' },
      { id: 'effort', type: 'select', options: [{ value: 'high', name: 'High' }] },
    ],
  };
  const core = { async setConfigOption(_jobId, _id, value) {
    job.configSelections[0].currentValue = value;
    return job;
  } };
  for (const hasDefault of [false, true]) {
    if (hasDefault) job.configSelections[2].options.push({ value: 'default', name: 'Default' });
    assert.equal(openCodeOAuthEffortControl(job, step5), null);
    const { modelOptions } = await collectOAuthModelOptions(core, job, [other, step5]);
    assert.deepEqual(modelOptions.map(model => model.effortOptions.map(effort => effort.id)),
      [hasDefault ? ['high', 'default'] : ['high'], ['default']]);
  }
});

test("catalog evidence rejects actual probe egress even when a separate preflight was clean", () => {
  const containment = { workspace: "empty-readonly", repositoryMounted: false,
    directNetwork: "unavailable", tools: "denied", permissions: "denied", bootstrapNetwork: "disabled",
    networkNamespace: { isolated: true }, providerEgress: { connectAuthority: "api.x.ai:443", acceptedConnections: 0 } };
  const cleanup = { status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: false, runRootRemoved: true,
    providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0, acceptedConnections: 0 } };
  assertPromptFreeProbeEvidence(containment, cleanup, "api.x.ai:443", "xai");
  assert.throws(() => assertPromptFreeProbeEvidence(containment,
    { ...cleanup, providerEgress: { ...cleanup.providerEgress, acceptedConnections: 1 } }, "api.x.ai:443", "xai"), /zero provider/);
  assert.throws(() => assertPromptFreeProbeEvidence({ ...containment, tools: "unrestricted" }, cleanup, "api.x.ai:443", "xai"), /confinement/);
});

function fixture(efforts) {
  const calls = [];
  const config = (id) => [{ id: "mode", currentValue: "readonly-contributor" },
    { id: "model", type: "select", currentValue: id,
      options: Object.keys(efforts).map((value) => ({ value, name: value })) },
    ...(efforts[id] === null ? [] : [{ id: "effort", type: "select",
      options: efforts[id].map((value) => ({ value, name: value })) }])];
  return { calls, job: { jobId: "probe", configSelections: config(Object.keys(efforts)[0]) },
    core: { async setConfigOption(jobId, key, id) {
      calls.push(id); return { jobId, configSelections: config(id) };
    } } };
}

test("sibling models receive only reasoning controls observed after selecting each model", async () => {
  const f = fixture({ "openai/luna": ["low", "medium"], "openai/astra": ["high"] });
  const result = await collectOAuthModelOptions(f.core, f.job, ["openai/luna", "openai/astra", "openai/missing"]);
  assert.deepEqual(f.calls, ["openai/astra"]);
  assert.deepEqual(result.modelOptions.map((m) => [m.id, m.effortOptions.map((e) => e.id)]),
    [["openai/luna", ["low", "medium"]], ["openai/astra", ["high"]]]);
});

test("absent reasoning control is distinct from malformed or empty advertised control", async () => {
  const absent = fixture({ "openai/none": null });
  const result = await collectOAuthModelOptions(absent.core, absent.job, ["openai/none"]);
  assert.deepEqual(result.modelOptions[0].effortOptions.map((e) => e.id), ["default"]);
  const malformed = fixture({ "openai/broken": [] });
  await assert.rejects(collectOAuthModelOptions(malformed.core, malformed.job, ["openai/broken"]), /malformed/);
});

test("model echo drift fails discovery instead of publishing another model's options", async () => {
  const f = fixture({ "openai/luna": ["low"], "openai/astra": ["high"] });
  f.core.setConfigOption = async () => f.job;
  await assert.rejects(collectOAuthModelOptions(f.core, f.job, ["openai/astra"]), /unexpectedly/);
});
