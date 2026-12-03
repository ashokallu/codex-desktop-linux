"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const repoRoot = path.resolve(__dirname, "../..");

test("local Node runner selects tracked JavaScript tests and uses a fresh TMPDIR", (t) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "local-node-checks-"));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const fixture = path.join(scratch, "repo");
    const bin = path.join(scratch, "bin");
    fs.mkdirSync(fixture);
    fs.mkdirSync(bin);
    const env = {
        HOME: scratch,
        PATH: bin + path.delimiter + process.env.PATH,
        TMPDIR: scratch,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        NODE_TEST_CONCURRENCY: "1",
    };
    const tracked = ["plain.test.js", "nested/test.js", "nested/suite.test.mjs", "helper.js"];
    for (const name of [...tracked, "untracked.test.js"]) {
        const file = path.join(fixture, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "");
    }
    execFileSync("git", ["init", "-q"], { cwd: fixture, env });
    execFileSync("git", ["add", "--", ...tracked], { cwd: fixture, env });

    // Record the runner's invocation without starting any test workers.
    fs.writeFileSync(path.join(bin, "node"), [
        "#!/bin/sh",
        'case "$1" in',
        '  scripts/ci/manage-labels.js) [ "$#" -eq 2 ] && [ "$2" = --check ] ;;',
        '  --test) printf "%s\\n" "$TMPDIR" "$@" ;;',
        "  *) exit 1 ;;",
        "esac",
        "",
    ].join("\n"), { mode: 0o755 });
    const output = execFileSync("bash", [path.join(__dirname, "run-node-checks.sh"), "tests"],
        { cwd: fixture, env, encoding: "utf8" });
    const [tmpDir, ...args] = output.trimEnd().split("\n");
    assert.equal(path.dirname(tmpDir), scratch);
    assert.equal(fs.existsSync(tmpDir), false);
    assert.ok(args.includes("--test"));
    assert.deepEqual(args.filter((arg) => !arg.startsWith("--")), ["nested/test.js", "plain.test.js"]);
});

test("local Node and container smoke paths retain package verification coverage", () => {
    const regression = "scripts/lib/install-verification.test.js";
    const tracked = execFileSync("git", ["ls-files", "*.test.js", "*/test.js"],
        { cwd: repoRoot, encoding: "utf8" }).split("\n");
    assert.ok(tracked.includes(regression));

    const smoke = fs.readFileSync(path.join(repoRoot, "tests/scripts_smoke.sh"), "utf8");
    const smokeCommands = smoke.replace(/\\\n/g, " ").split("\n");
    assert.ok(smokeCommands.some((line) => line.startsWith("node --test ") && line.split(/\s+/).includes(regression)));
    const entrypoint = fs.readFileSync(path.join(__dirname, "container-entrypoint.sh"), "utf8");
    assert.match(entrypoint, /bash tests\/scripts_smoke\.sh/);
});
