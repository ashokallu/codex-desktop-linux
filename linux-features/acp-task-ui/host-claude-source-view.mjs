// Candidate source-bound Claude workspace. This is deliberately not wired into
// the admitted empty-workspace runtime or packaged as an active host resource.
// The host must use first-party parent-task identity to resolve the checkout,
// curate the committed file list itself, and re-admit the changed confinement
// before passing mountArgs to a child launcher.

import { createReadonlySourceSnapshot } from "./host-readonly-source-snapshot.mjs";

const WORKSPACE = "/workspace";

/**
 * prepareClaudeSourceView is a host-only integration seam, not an ACP request
 * handler. Neither callback may derive authority from child/model/renderer
 * text. resolveTaskSource must prove the parent owns its exact checkout and
 * return its current committed HEAD. selectFiles must curate non-secret paths.
 * The caller must reap every process using the mount before closing the view.
 */
export async function prepareClaudeSourceView({ parentTaskId, resolveTaskSource,
  selectFiles } = {}) {
  if (typeof parentTaskId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(parentTaskId) ||
      typeof resolveTaskSource !== "function" || typeof selectFiles !== "function") {
    throw new TypeError("Claude source view requires an exact parent task and trusted host resolvers");
  }
  const source = await resolveTaskSource(parentTaskId);
  if (source?.parentTaskId !== parentTaskId) {
    throw new Error("Claude source checkout is not bound to the exact parent task");
  }
  const selection = await selectFiles({ parentTaskId, checkoutPath: source.checkoutPath,
    expectedHead: source.expectedHead });
  if (selection?.parentTaskId !== parentTaskId) {
    throw new Error("Claude source file selection is not bound to the exact parent task");
  }
  const snapshot = await createReadonlySourceSnapshot({
    checkoutPath: source.checkoutPath, expectedHead: source.expectedHead,
    parentTaskId, relativePaths: selection.relativePaths,
  });
  const mountArgs = Object.freeze(["--ro-bind", snapshot.root, WORKSPACE]);
  let launchAttempted = false;
  let closed = false;
  return Object.freeze({ parentTaskId, sourceRevision: snapshot.sourceRevision,
    head: snapshot.head, files: snapshot.files, workspace: WORKSPACE,
    // A namespace also needs an empty /workspace mountpoint, no ambient host
    // workspace/home binds, and a fresh confinement and role admission.
    bindForLaunch({ parentTaskId: requestedParentTaskId } = {}) {
      if (closed || launchAttempted || requestedParentTaskId !== parentTaskId) {
        throw new Error("Claude source mount is closed, already used, or bound to another parent");
      }
      launchAttempted = true;
      return mountArgs;
    },
    async close({ processCleanup } = {}) {
      if (closed) return;
      if (launchAttempted && processCleanup?.status !== "CONFIRMED_EMPTY") {
        throw new Error("Claude source mount requires confirmed process cleanup before close");
      }
      await snapshot.close();
      closed = true;
    },
  });
}
