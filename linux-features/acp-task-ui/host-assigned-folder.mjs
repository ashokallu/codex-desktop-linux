// Owner-selected workspace folder for an ACP agent. The owner's composer supplies
// the path and access mode through the host grant; model tool arguments never do.
//
// The module validates a folder, binds its identity and Git state, and produces
// the exact authority an agent launch needs:
//   * read-only   -> a `read-only` session whose folder is mounted --ro-bind;
//   * read-write  -> a `current-branch` writer whose proof is the production
//                    checkout identity (inspectCurrentCheckout for Git folders,
//                    inspectPlainCheckout for plain directories);
//   * trusted full host -> the same folder as the process working directory. A
//                    trusted session has the desktop account's access, so the
//                    folder is a starting point, not a boundary.
// Nothing here clones, copies, resets, deletes, or writes the folder. Git runs
// through the host runner, which disables hooks and optional index locks and
// refuses executable filters. That runner searches upward for a .git marker, so
// it is called only in a folder that has its own .git entry.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { isolatedGit } from "./host-isolated-worktree.mjs";
import { inspectCurrentCheckout, inspectPlainCheckout } from "./host-current-checkout-target.mjs";

export const ASSIGNED_FOLDER_SCHEMA = "acp-assigned-folder-v1";
export const ASSIGNED_FOLDER_ACCESS = Object.freeze(["read-only", "read-write"]);

const MAX_PATH_BYTES = 4096;
const MAX_GIT_FILE_BYTES = 16 * 1024;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const KINDS = Object.freeze(["directory", "git-repository", "git-worktree"]);
const ROUTE_FOR_ACCESS = Object.freeze({ "read-only": "read-only", "read-write": "current-branch" });
const RESERVED_MOUNTS = ["/workspace", "/proc", "/dev", "/usr", "/bin", "/lib", "/lib64",
  "/etc", "/opt", "/sandbox-home", "/bridge", "/agy-bridge", "/config", "/data",
  "/state", "/cache", "/run", "/sys"];

export class AssignedFolderError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "AssignedFolderError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) { throw new AssignedFolderError(code, message, details); }

const contained = (root, value) => value === root || value.startsWith(root + path.sep);
const identityOf = info => ({ dev: info.dev.toString(), ino: info.ino.toString() });
const sameIdentity = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;

function requestPath(value) {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value) > MAX_PATH_BYTES ||
      !path.isAbsolute(value) || /[\0\r\n]/.test(value) || path.normalize(value) !== value ||
      (value !== path.parse(value).root && value.endsWith(path.sep)))
    fail("ASSIGNED_FOLDER_PATH_INVALID", "assigned folder must be an exact absolute directory path");
  return value;
}

async function stableDirectory(target, code, message) {
  let info;
  try { info = await lstat(target, { bigint: true }); }
  catch { fail(code, message); }
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(target) !== target)
    fail(code, message);
  return identityOf(info);
}

// Reads Git state through the host runner. Every query is read-only and runs in
// a folder whose own .git entry was already located.
async function gitState(folder, kind) {
  // isolatedGit resolves to the execFile result; callers want its stdout.
  const git = async (args, options) => (await isolatedGit(folder, args, options)).stdout;
  let toplevel, gitDirectory, commonDirectory;
  try {
    toplevel = (await git(["rev-parse", "--show-toplevel"])).trim();
    gitDirectory = (await git(["rev-parse", "--absolute-git-dir"])).trim();
    commonDirectory = path.resolve(folder, (await git(["rev-parse", "--git-common-dir"])).trim());
  } catch (error) {
    if (error?.code === "UNSAFE_GIT_CONFIG")
      fail("ASSIGNED_FOLDER_GIT_UNSAFE", "the repository's Git configuration or layout cannot be safely inspected");
    fail("ASSIGNED_FOLDER_GIT_UNAVAILABLE", "the folder's Git repository could not be inspected",
      { git: error?.code ?? "unknown" });
  }
  if (toplevel !== folder)
    fail("ASSIGNED_FOLDER_GIT_LAYOUT_UNSUPPORTED", "assign the repository top-level folder");
  if (kind === "git-repository" && (gitDirectory !== path.join(folder, ".git") || commonDirectory !== gitDirectory))
    fail("ASSIGNED_FOLDER_GIT_LAYOUT_UNSUPPORTED", "the repository's Git directory is not its .git entry");
  if (kind === "git-worktree" && contained(folder, commonDirectory))
    fail("ASSIGNED_FOLDER_GIT_LAYOUT_UNSUPPORTED", "the common Git directory lies inside the folder");
  const gitDirectoryIdentity = await stableDirectory(gitDirectory, "ASSIGNED_FOLDER_GIT_LAYOUT_UNSUPPORTED",
    "the Git directory must be a real directory");
  const gitCommonIdentity = gitDirectory === commonDirectory ? gitDirectoryIdentity
    : await stableDirectory(commonDirectory, "ASSIGNED_FOLDER_GIT_LAYOUT_UNSUPPORTED",
      "the common Git directory must be a real directory");

  let head = null;
  try { head = (await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).trim(); } catch { head = null; }
  if (head !== null && !COMMIT.test(head)) fail("ASSIGNED_FOLDER_GIT_UNAVAILABLE", "HEAD is not a commit");
  let branch = null;
  try { branch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"])).trim() || null; }
  catch { branch = null; }

  return Object.freeze({
    head, branch, gitDirectory, gitDirectoryIdentity, gitCommonDirectory: commonDirectory,
    gitCommonIdentity,
  });
}

async function inspectGit(folder) {
  let marker;
  try { marker = await lstat(path.join(folder, ".git"), { bigint: true }); }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    fail("ASSIGNED_FOLDER_GIT_ENTRY_INVALID", "the folder's .git entry cannot be inspected");
  }
  if (marker.isSymbolicLink() || !(marker.isDirectory() || marker.isFile()))
    fail("ASSIGNED_FOLDER_GIT_ENTRY_INVALID", "the folder's .git entry must be a directory or a regular file");
  if (marker.isFile() && marker.size > BigInt(MAX_GIT_FILE_BYTES))
    fail("ASSIGNED_FOLDER_GIT_ENTRY_INVALID", "the folder's .git file is too large");
  const kind = marker.isFile() ? "git-worktree" : "git-repository";
  return { kind, git: await gitState(folder, kind) };
}

function assertBinding(binding) {
  if (binding === null || typeof binding !== "object" || binding.schema !== ASSIGNED_FOLDER_SCHEMA ||
      !ASSIGNED_FOLDER_ACCESS.includes(binding.access) || !KINDS.includes(binding.kind) ||
      typeof binding.identity?.dev !== "string" || typeof binding.identity?.ino !== "string" ||
      (binding.kind === "directory") !== (binding.git === null) ||
      (binding.proof != null && (typeof binding.proof !== "object" || Array.isArray(binding.proof))))
    fail("ASSIGNED_FOLDER_INVALID", "assigned folder binding is malformed");
  requestPath(binding.path);
  if (binding.git !== null && (typeof binding.git?.gitDirectory !== "string" ||
      typeof binding.git?.gitCommonDirectory !== "string"))
    fail("ASSIGNED_FOLDER_INVALID", "assigned folder Git binding is malformed");
  return binding;
}

// Binds an owner-selected folder. A read-only request and a read/write request
// are validated identically; the route decision happens in
// assertAssignedFolderRoute. Nothing is created, copied, or written.
export async function validateAssignedFolder(request, options = {}) {
  if (request === null || typeof request !== "object" || Array.isArray(request) ||
      Object.keys(request).some(key => key !== "path" && key !== "access"))
    fail("ASSIGNED_FOLDER_INVALID", "assigned folder request must contain only path and access");
  if (!ASSIGNED_FOLDER_ACCESS.includes(request.access))
    fail("ASSIGNED_FOLDER_INVALID", "assigned folder access must be read-only or read-write");
  const folder = requestPath(request.path);
  let info;
  try { info = await lstat(folder, { bigint: true }); }
  catch (error) {
    if (error?.code === "ENOENT") fail("ASSIGNED_FOLDER_NOT_FOUND", "assigned folder does not exist");
    fail("ASSIGNED_FOLDER_UNAVAILABLE", "assigned folder cannot be inspected");
  }
  if (info.isSymbolicLink()) {
    const canonical = await realpath(folder).catch(() => null);
    fail("ASSIGNED_FOLDER_ALIAS", "assigned folder must not be a symbolic link", { canonical });
  }
  if (!info.isDirectory()) fail("ASSIGNED_FOLDER_NOT_DIRECTORY", "assigned folder must be a directory");
  try { await access(folder, constants.R_OK | constants.X_OK |
    (request.access === "read-write" ? constants.W_OK : 0)); }
  catch { fail("ASSIGNED_FOLDER_UNAVAILABLE", "the desktop user cannot access the folder in the selected mode"); }
  const canonical = await realpath(folder);
  if (canonical !== folder)
    fail("ASSIGNED_FOLDER_ALIAS", "assigned folder path must be canonical", { canonical });
  const git = await inspectGit(folder);
  return Object.freeze({ schema: ASSIGNED_FOLDER_SCHEMA, path: folder, access: request.access,
    kind: git?.kind ?? "directory", identity: identityOf(info), git: git?.git ?? null });
}

// Re-validates a stored binding immediately before a launch. Identity or Git
// directory changes refuse the launch. Read-only sessions observe the live folder,
// so HEAD changes are reported as drift. A read-write binding must
// reproduce its stored writer proof exactly. That proof covers the root, the Git
// entry and HEAD. It does not cover the agent's own edits, which are expected.
export async function verifyAssignedFolderForLaunch(binding, options = {}) {
  assertBinding(binding);
  const current = await validateAssignedFolder({ path: binding.path, access: binding.access }, options);
  if (!sameIdentity(current.identity, binding.identity) || current.kind !== binding.kind)
    fail("ASSIGNED_FOLDER_IDENTITY_CHANGED", "assigned folder changed after it was bound; choose it again");
  if (binding.git !== null) {
    const same = current.git.gitDirectory === binding.git.gitDirectory &&
      current.git.gitCommonDirectory === binding.git.gitCommonDirectory &&
      sameIdentity(current.git.gitDirectoryIdentity, binding.git.gitDirectoryIdentity) &&
      sameIdentity(current.git.gitCommonIdentity, binding.git.gitCommonIdentity);
    if (!same) fail("ASSIGNED_FOLDER_IDENTITY_CHANGED", "the folder's Git directory changed after it was bound");
  }
  const drift = Object.freeze({
    headChanged: current.git?.head !== binding.git?.head,
  });
  if (binding.access === "read-only") {
    return Object.freeze({ current, drift, mountArgs: assignedFolderMountArgs(current), proof: null });
  }
  const proof = await writableWorkspaceProof(current);
  if (binding.proof == null || JSON.stringify(proof) !== JSON.stringify(binding.proof))
    fail("ASSIGNED_FOLDER_IDENTITY_CHANGED",
      "the writable folder's checkout identity changed after it was bound; choose it again");
  return Object.freeze({ current, drift, mountArgs: null, proof });
}

// The writer proof for a read-write assignment is the production checkout
// identity. A plain directory uses the plain proof. A Git folder uses the checkout
// proof, which needs an exact HEAD commit and refuses writable hard links and
// symbolic links in the working tree or the Git metadata.
export async function writableWorkspaceProof(binding) {
  assertBinding(binding);
  if (binding.access !== "read-write")
    fail("ASSIGNED_FOLDER_TARGET_MISMATCH", "only a read-write assignment has a writer proof");
  const writerId = "owner-folder-" + createHash("sha256")
    .update(JSON.stringify([binding.path, binding.identity])).digest("hex").slice(0, 40);
  try {
    if (binding.kind === "directory") return await inspectPlainCheckout({ writerId, checkoutPath: binding.path });
    if (binding.git.head === null)
      fail("ASSIGNED_FOLDER_HEAD_UNBORN", "a writable Git folder needs a first commit; commit it or assign it read-only");
    return await inspectCurrentCheckout({ writerId, checkoutPath: binding.path, headCommit: binding.git.head });
  } catch (error) {
    if (error instanceof AssignedFolderError) throw error;
    fail("ASSIGNED_FOLDER_WRITE_PROOF_FAILED", "the writable folder cannot be bound: " + (error?.message ?? "unknown"),
      { reason: error?.message ?? null });
  }
}

function assertStillBoundSync(target, identity, code, message) {
  try {
    const info = lstatSync(target, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(target) !== target ||
        !sameIdentity(identityOf(info), identity)) fail(code, message);
  } catch (error) {
    if (error instanceof AssignedFolderError) throw error;
    fail(code, message);
  }
}

function readGitPointer(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_GIT_FILE_BYTES) throw Error("invalid Git pointer");
    const buffer = Buffer.alloc(MAX_GIT_FILE_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length !== info.size) throw Error("changed Git pointer");
    return buffer.subarray(0, length).toString("utf8");
  } finally { closeSync(fd); }
}

// Read-only mount arguments for a confined session. The folder is bound with
// --ro-bind as /workspace, so the sandbox cannot write it. A linked worktree's
// common Git directory, or a separate Git directory outside the folder, is also
// bound read-only so Git can read history. Writable folders are mounted by the
// current-checkout writer from writableWorkspaceProof, never by this function.
export function assignedFolderMountArgs(binding) {
  assertBinding(binding);
  if (binding.access !== "read-only")
    fail("ASSIGNED_FOLDER_TARGET_MISMATCH", "a writable folder is mounted by the current-checkout writer");
  assertStillBoundSync(binding.path, binding.identity, "ASSIGNED_FOLDER_IDENTITY_CHANGED",
    "assigned folder changed before sandbox launch");
  const args = ["--ro-bind", binding.path, "/workspace"];
  if (binding.git === null) return args;
  const { gitCommonDirectory: common, gitDirectory, gitCommonIdentity, gitDirectoryIdentity } = binding.git;
  if (binding.kind === "git-worktree") {
    try {
      const dotGit = path.join(binding.path, ".git");
      const pointer = readGitPointer(dotGit).match(/^gitdir: ([^\r\n]+)\r?\n?$/)?.[1];
      const backlink = readGitPointer(path.join(gitDirectory, "gitdir")).trim();
      const commonName = readGitPointer(path.join(gitDirectory, "commondir")).trim();
      if (!pointer || /[\0\r\n]/.test(backlink) || /[\0\r\n]/.test(commonName) ||
          path.resolve(binding.path, pointer) !== gitDirectory ||
          path.resolve(gitDirectory, backlink) !== dotGit ||
          path.resolve(gitDirectory, commonName) !== common ||
          !contained(path.join(common, "worktrees"), gitDirectory) ||
          contained(binding.path, common) || contained(common, binding.path) ||
          RESERVED_MOUNTS.some(reserved => contained(reserved, common) || contained(common, reserved)))
        throw Error("changed Git pointer");
    } catch {
      fail("ASSIGNED_FOLDER_GIT_IDENTITY_CHANGED", "the folder's Git worktree layout changed before sandbox launch");
    }
  }
  const targets = [[common, gitCommonIdentity]];
  if (gitDirectory !== common && !contained(common, gitDirectory)) targets.push([gitDirectory, gitDirectoryIdentity]);
  for (const [target, identity] of targets) {
    if (contained(binding.path, target)) continue;
    assertStillBoundSync(target, identity, "ASSIGNED_FOLDER_GIT_IDENTITY_CHANGED",
      "the folder's Git directory changed before sandbox launch");
    const parents = [];
    for (let value = path.dirname(target); value !== path.parse(value).root; value = path.dirname(value))
      parents.unshift(value);
    for (const parent of parents) args.push("--dir", parent);
    args.push("--ro-bind", target, target);
  }
  return args;
}

// Access and target must agree. A read-only folder runs as a read-only session.
// A read-write folder runs as a current-branch writer on that same folder. Trusted
// full-host access may combine with either; the caller must already hold a
// launch-ready trusted-host selection for the target.
export function assertAssignedFolderRoute(binding, { targetMode, trustedHost = false } = {}) {
  assertBinding(binding);
  if (ROUTE_FOR_ACCESS[binding.access] !== targetMode)
    fail("ASSIGNED_FOLDER_TARGET_MISMATCH", binding.access === "read-write"
      ? "a read-write assigned folder runs as a current-branch writer"
      : "a read-only assigned folder runs as a read-only session");
  if (typeof trustedHost !== "boolean") fail("ASSIGNED_FOLDER_INVALID", "trustedHost must be a boolean");
  return true;
}
