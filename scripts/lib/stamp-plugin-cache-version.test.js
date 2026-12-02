"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { digestTemplate, stampPluginCacheVersion } = require("./stamp-plugin-cache-version.js");
const repoRoot = path.resolve(__dirname, "../..");

function template(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-plugin-template-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [relative, contents] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), contents);
  }
  return root;
}

const manifest = `${JSON.stringify({ name: "demo", version: "0.1.0-alpha1", skills: "./skills/" }, null, 2)}\n`;

test("a plugin's cache version changes with anything an agent would read", (t) => {
  const base = template(t, { ".codex-plugin/plugin.json": manifest, "skills/demo/SKILL.md": "rule one\n" });
  const edited = template(t, { ".codex-plugin/plugin.json": manifest, "skills/demo/SKILL.md": "rule two\n" });
  const renamed = template(t, { ".codex-plugin/plugin.json": manifest, "skills/other/SKILL.md": "rule one\n" });
  const added = template(t, {
    ".codex-plugin/plugin.json": manifest,
    "skills/demo/SKILL.md": "rule one\n",
    "skills/demo/references/detail.md": "rule one, in detail\n",
  });

  assert.equal(digestTemplate(base), digestTemplate(base), "the digest must not depend on when it is taken");
  assert.notEqual(digestTemplate(edited), digestTemplate(base), "an edited skill must change the key");
  assert.notEqual(digestTemplate(renamed), digestTemplate(base), "a renamed skill must change the key");
  assert.notEqual(digestTemplate(added), digestTemplate(base), "a new reference file must change the key");
  assert.match(digestTemplate(base), /^[0-9a-f]{12}$/);
});

test("a stamped version keeps the release version and stays a valid pre-release", (t) => {
  const source = template(t, { ".codex-plugin/plugin.json": manifest, "skills/demo/SKILL.md": "rule one\n" });
  const staged = template(t, { ".codex-plugin/plugin.json": manifest });

  const stamped = stampPluginCacheVersion(source, path.join(staged, ".codex-plugin/plugin.json"));
  assert.equal(stamped, `0.1.0-alpha1.c${digestTemplate(source)}`);
  // A digest that happened to be all digits would be a numeric pre-release
  // identifier, where a leading zero is not a valid version.
  assert.match(stamped, /^0\.1\.0-alpha1\.c[0-9a-f]{12}$/);
  const written = JSON.parse(fs.readFileSync(path.join(staged, ".codex-plugin/plugin.json"), "utf8"));
  assert.equal(written.version, stamped);
  assert.equal(written.name, "demo", "stamping must not disturb the rest of the manifest");
});

test("a template that ships a symlink is refused rather than digested", (t) => {
  const source = template(t, { ".codex-plugin/plugin.json": manifest, "skills/demo/SKILL.md": "rule one\n" });
  fs.symlinkSync(path.join(source, "skills/demo/SKILL.md"), path.join(source, "skills/demo/ALIAS.md"));
  // The digest would describe the target's bytes while the install ships a
  // link, so the key would not describe what the runtime reads.
  assert.throws(() => digestTemplate(source), /contains a symlink/);
});

test("the shipped plugin templates that carry skills are the ones that get a key", () => {
  // Only a template an agent reads from can go stale in a way that matters,
  // and both of these have: acp-client served a five-day-old orchestration
  // skill and computer-use a six-day-old desktop-task-coordination.
  const templates = path.join(repoRoot, "plugins/openai-bundled/plugins");
  const withSkills = fs.readdirSync(templates)
    .filter((name) => fs.existsSync(path.join(templates, name, "skills")))
    .sort();
  assert.deepEqual(withSkills, ["acp-client", "computer-use"]);
  for (const name of withSkills) {
    assert.match(digestTemplate(path.join(templates, name)), /^[0-9a-f]{12}$/);
  }
});
