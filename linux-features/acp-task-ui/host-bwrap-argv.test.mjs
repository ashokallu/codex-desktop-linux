import assert from "node:assert/strict";
import test from "node:test";
import * as core from "../../scripts/acp/bubblewrap-argv.mjs";
import * as transport from "../../scripts/acp/stdio-transport.mjs";
import * as mirror from "./host-bwrap-argv.mjs";

// Every boundary query, on argv shapes that matter: values spelled as the separator,
// a command argument spelled like a mount option, a missing separator, and bad grammar.
const samples = [
  ["--unshare-all", "--die-with-parent", "--bind", "/src", "/workspace", "--", "/bin/sh", "-c", "true"],
  ["--setenv", "--", "X", "--chdir", "/workspace", "--", "/bin/true"],
  ["--bind", "/src", "/workspace", "/bin/true", "--bind", "/decoy", "/workspace"],
  ["--tmpfs", "--", "--ro-bind", "/x", "/y", "--", "cmd"],
  ["--remount-ro", "/", "--", "/bin/true"],
  ["--setenv", "--remount-ro", "x", "--remount-ro", "/", "--", "/bin/true"],
  ["--future-option", "--", "/bin/true"],
  ["--bind", "/src"],
  [],
];

function outcome(fn) {
  try { return fn(); } catch (error) { return `threw:${error.message}`; }
}

test("the core transport re-exports the canonical grammar it validates with", () => {
  for (const name of ["BWRAP_OPTION_ARITY", "BWRAP_MOUNT_OPTIONS", "parseBwrapArgv", "bwrapGrammarOrNull",
    "bwrapBoundaryIndex", "bwrapDestination"]) assert.equal(transport[name], core[name], name);
});

test("the feature mirror and the canonical core share one option table and mount table", () => {
  assert.deepEqual([...mirror.BWRAP_OPTION_ARITY], [...core.BWRAP_OPTION_ARITY]);
  assert.deepEqual([...mirror.BWRAP_MOUNT_OPTIONS], [...core.BWRAP_MOUNT_OPTIONS]);
  const tableSamples = [
    [{ flag: '--bind', values: ['/work', '/workspace'] }, { flag: '--ro-bind', values: ['/work/sub', '/workspace/sub'] }],
    [{ flag: '--bind', values: ['/work', '//workspace'] }, { flag: '--remount-ro', values: ['//workspace/sub'] }],
    [{ flag: '--remount-ro', values: ['/workspace/sub'] }, { flag: '--bind', values: ['/work', '/workspace'] }, { flag: '--bind', values: ['/work/sub', '/workspace/sub'] }],
    [{ flag: '--bind', values: ['/work', '/workspace'] }, { flag: '--dir', values: ['/workspace/sub'] }],
    // A mount the sandbox cannot reproduce is refused before the subtree
    // filter, even when it lands outside the subtree: dropping it would widen
    // the mirror.
    [{ flag: '--dev-bind', values: ['/dev/null', '/dev/null'] }, { flag: '--bind', values: ['/work', '/workspace'] }],
    [{ flag: '--bind', values: ['/work', '/workspace'] }, { flag: '--dev-bind', values: ['/dev/null', '/dev/null'] }],
    // An ancestor mount after a mount inside the subtree hides that mount, so
    // the table would not describe the sandbox any more.
    [{ flag: '--bind', values: ['/work', '/workspace'] }, { flag: '--tmpfs', values: ['/'] }],
    [{ flag: '--bind', values: ['/work', '/workspace'] }, { flag: '--bind', values: ['/other', '/other'] }],
    [{ flag: '--bind', values: ['/work', '/workspace'] }, { flag: '--dir', values: ['/'] }],
  ];
  for (const opts of tableSamples) {
    assert.deepEqual(outcome(() => mirror.bwrapMountTable(opts, { root: '/workspace' })),
      outcome(() => core.bwrapMountTable(opts, { root: '/workspace' })));
  }
});

test("the feature mirror and the canonical core parse and locate boundaries identically", () => {
  for (const args of samples) {
    assert.deepEqual(mirror.bwrapGrammarOrNull(args), core.bwrapGrammarOrNull(args), JSON.stringify(args));
    for (const remountRo of [false, true]) {
      assert.equal(outcome(() => mirror.bwrapBoundaryIndex(args, { remountRo })),
        outcome(() => core.bwrapBoundaryIndex(args, { remountRo })), `${JSON.stringify(args)} remountRo=${remountRo}`);
    }
  }
  for (const value of ["//workspace", "workspace", "/workspace/.", "/a/../b", "", "/workspace/"]) {
    assert.equal(outcome(() => mirror.bwrapDestination(value)), outcome(() => core.bwrapDestination(value)), value);
  }
});

test("an option value spelled as the separator never ends the options", () => {
  assert.equal(core.bwrapBoundaryIndex(["--setenv", "--", "X", "--", "/bin/true"]), 3);
  assert.equal(core.bwrapBoundaryIndex(["--setenv", "--", "X", "/bin/true"]), 3);
  assert.equal(core.bwrapBoundaryIndex(["--setenv", "--remount-ro", "X", "--remount-ro", "/", "--", "/bin/true"],
    { remountRo: true }), 3);
  assert.equal(core.bwrapBoundaryIndex(["--setenv", "--remount-ro", "X", "--remount-ro", "/", "--", "/bin/true"]), 5);
  assert.throws(() => core.bwrapBoundaryIndex(["--bind", "/src"]), /ACP_BWRAP_ARGV_INVALID/);
});

test('feature and core mount tables refuse hidden workspace mounts and unreproducible descriptors', () => {
  const cases = [
    [{ flag: '--bind', values: ['/source', '/workspace'] }, { flag: '--ro-bind', values: ['/replacement', '/'] }],
    [{ flag: '--ro-bind-fd', values: ['3', '/outside'] }],
  ];
  for (const options of cases) {
    for (const implementation of [core, mirror]) {
      assert.throws(() => implementation.bwrapMountTable(options, { root: '/workspace' }),
        /ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE/);
    }
  }
});
