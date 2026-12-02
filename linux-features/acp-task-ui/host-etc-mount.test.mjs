import assert from "node:assert/strict";
import test from "node:test";

import { codexSandboxArgs } from "./host-codex-runtime.mjs";
import { createAgySandboxArgs } from "./host-agy-runtime.mjs";
import { composeClaudeSandboxArgs } from "./host-claude-runtime.mjs";
import { sandboxArgs as piSandboxArgs } from "./host-pi-runtime.mjs";
import { piApiKeySandboxArgs } from "./host-pi-api-key-runtime.mjs";

function mountIndex(args, flag, destination) {
  return args.findIndex((value, index) => value === flag && args[index + 1] === destination);
}

test("ACP runtimes seal the private /etc mount after its required read-only files", () => {
  const piFiles = { adapterRoot: "/adapter", piRoot: "/pi", node: "/node", launcher: "/launcher" };
  const cases = [
    ["Codex", codexSandboxArgs({ root: "/adapter", node: "/node", auth: "/auth" }, ["/bin/true"])],
    ["AGY", createAgySandboxArgs("/adapter", "/group", ["/bin/true"])],
    ["Claude", composeClaudeSandboxArgs({ root: "/adapter", node: "/node", cli: "/cli", credential: "/auth" }, ["/bin/true"])],
    ["Pi subscription", piSandboxArgs(piFiles, "/run", { socketName: "probe" })],
    ["Pi API key", piApiKeySandboxArgs(piFiles, "/run", { socketName: "probe" })],
  ];
  for (const [name, args] of cases) {
    const mount = mountIndex(args, "--tmpfs", "/etc");
    const seal = mountIndex(args, "--remount-ro", "/etc");
    const ssl = mountIndex(args, "--ro-bind", "/etc/ssl");
    assert.ok(mount >= 0, `${name} must mount a private /etc filesystem`);
    assert.ok(ssl > mount && seal > ssl, `${name} must seal /etc after binding certificates`);
    assert.equal(mountIndex(args, "--dir", "/etc"), -1, `${name} must not leave a writable /etc directory`);
  }
});
