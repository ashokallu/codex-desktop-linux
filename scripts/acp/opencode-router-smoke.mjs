// Provider-free Desktop host registration check against a disposable staged
// feature closure. No owner task is created and no ACP prompt is sent.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAcpChildTaskRouter } from "../../linux-features/acp-task-ui/host-runtime.mjs";

const sourceRoot = path.resolve("linux-features/acp-task-ui");
const coreRoot = path.resolve("scripts/acp");
const manifest = readFileSync(path.join(sourceRoot, "acp-core-files.txt"), "utf8")
  .split("\n").map((line) => line.trim()).filter(Boolean);
const resources = JSON.parse(readFileSync(path.join(sourceRoot, "feature.json"), "utf8")).resources;
const disposable = mkdtempSync(path.join(tmpdir(), "codex-desktop-acp-router-"));
const staged = path.join(disposable, "feature");
const store = path.join(disposable, "store");
let result;
try {
  for (const resource of resources) {
    const destination = path.join(staged, path.basename(resource.target));
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(sourceRoot, resource.source), destination);
  }
  for (const relative of manifest) {
    const destination = path.join(staged, "acp", relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(coreRoot, relative), destination);
  }
  mkdirSync(store, { mode: 0o700 });
  const router = await createAcpChildTaskRouter({ featureDir: staged, rootDir: store });
  if (!router.available) throw new Error("staged ACP router unavailable");
  const refresh = await router.route("refreshAgentModels", { kind: "opencode" });
  const piRefresh = await router.route("refreshAgentModels", { kind: "pi" });
  const list = await router.route("eligibleAgents", {});
  const agent = list.json?.agents?.find((entry) => entry.kind === "opencode");
  const pi = list.json?.agents?.find((entry) => entry.kind === "pi");
  result = { refreshOk: refresh.ok === true, listOk: list.ok === true,
    eligible: agent?.eligible === true, status: agent?.status ?? null,
    models: agent?.modelOptions?.map((entry) => entry.id).sort() ?? [],
    metaEfforts: agent?.modelOptions?.find((entry) => entry.id ===
      "meta/muse-spark-1.3-contributor")?.effortOptions ?? [],
    piRefreshOk: piRefresh.ok === true, piEligible: pi?.eligible === true,
    piOptions: pi?.modelOptions ?? [],
    claudeStatus: list.json?.agents?.find((entry) => entry.kind === "claude-code")?.status ?? null };
  if (!result.refreshOk || !result.listOk || !result.eligible ||
      JSON.stringify(result.models) !== JSON.stringify([
        "deepseek/deepseek-v4-flash", "meta/muse-spark-1.3-contributor",
        "openrouter/deepseek/deepseek-v4.1-flash",
      ]) || result.metaEfforts.length !== 1 ||
      result.metaEfforts[0].id !== "default" || !result.piRefreshOk ||
      !result.piEligible ||
      !result.piOptions.some((option) => option.id === "xai/grok-4.7" &&
        option.effortOptions?.some((effort) => effort.id === "xhigh")) ||
      !result.piOptions.some((option) => option.id === "meta/muse-spark-1.3" &&
        option.effortOptions?.some((effort) => effort.id === "max")) ||
      !result.piOptions.every((option) => option.id.startsWith("xai/") ||
        option.id.startsWith("meta/"))) {
    throw new Error(`staged OpenCode host registration failed: ${JSON.stringify(result)}`);
  }
} finally {
  rmSync(disposable, { recursive: true, force: false });
}
process.stdout.write(`${JSON.stringify(result)}\n`);
