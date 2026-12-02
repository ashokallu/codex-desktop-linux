import assert from "node:assert/strict";
import test from "node:test";
import { withWriterJobBubblewrapInfo } from "../../scripts/acp/opencode-shell-broker.mjs";
import { applyAgyReadOnlyProjectView } from "./host-agy-project-view.mjs";
import { deepSeekWriterScopeArgs } from "./host-deepseek-runtime.mjs";

test("the agy project view replaces the real workspace mount, not a command argument spelled like one", () => {
  const view = { projectRoot: "/project", root: "/view", mounts: ["--ro-bind", "/view/canary", "/workspace/canary"] };
  assert.deepEqual(applyAgyReadOnlyProjectView(["--unshare-all", "--setenv", "--", "X", "--ro-bind", "/project",
    "/workspace", "--", "/bin/sh", "-c", "true", "--ro-bind", "/decoy", "/workspace"], view), ["--unshare-all",
    "--setenv", "--", "X", "--ro-bind", "/view", "/workspace", "--ro-bind", "/view/canary", "/workspace/canary",
    "--", "/bin/sh", "-c", "true", "--ro-bind", "/decoy", "/workspace"]);
  assert.deepEqual(applyAgyReadOnlyProjectView(["--unshare-all", "--ro-bind", "/project", "/workspace", "--", "/bin/true"],
    view), ["--unshare-all", "--ro-bind", "/view", "/workspace", "--ro-bind", "/view/canary", "/workspace/canary",
    "--", "/bin/true"]);
});

test("the DeepSeek writer gate sits before the real separator when an option value is \"--\"", () => {
  assert.deepEqual(deepSeekWriterScopeArgs(["--setenv", "--", "X", "--chdir", "/workspace", "--", "/bin/sh", "-c", "run"],
    "/feature/host-scope-gate"), ["--setenv", "--", "X", "--chdir", "/workspace", "--ro-bind", "/feature/host-scope-gate",
    "/opt/acp-writer-scope-gate", "--", "/opt/acp-writer-scope-gate", "/bin/sh", "-c", "run"]);
});

test("the writer job info descriptor sits before the real separator when an option value is \"--\"", () => {
  assert.deepEqual(withWriterJobBubblewrapInfo(["--setenv", "--", "X", "--", "/bin/sh", "-c", "run"]),
    ["--setenv", "--", "X", "--info-fd", "4", "--", "/bin/sh", "-c", "run"]);
  assert.deepEqual(withWriterJobBubblewrapInfo(["--unshare-all", "--", "/bin/sh"]),
    ["--unshare-all", "--info-fd", "4", "--", "/bin/sh"]);
});
