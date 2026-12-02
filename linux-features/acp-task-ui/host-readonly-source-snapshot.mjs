// Build an explicit, immutable source view for a future ACP read role.
// This does not grant an agent tools or change any existing admission.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_FILES = 64;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const PRIVATE_NAME = /(?:^|[._-])(?:auth|credentials?|env|keys?|passwords?|private|secrets?|tokens?|api[._-]?keys?|service[._-]?accounts?|id_rsa|id_ed25519)(?:$|[._-])/i;
const SOURCE_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".css", ".go", ".h", ".html", ".java", ".js",
  ".json", ".jsx", ".md", ".mjs", ".py", ".rs", ".sh", ".sql",
  ".ts", ".tsx", ".txt", ".yaml", ".yml",
]);
const decoder = new TextDecoder("utf-8", { fatal: true });

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function validateRelativeFile(relative) {
  if (typeof relative !== "string" || relative.length === 0 || relative.length > 240 ||
      path.posix.isAbsolute(relative) || relative.includes("\\") || relative.includes("\0")) {
    throw new TypeError("ACP source selection needs a bounded relative POSIX path");
  }
  const parts = relative.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith(".") ||
      PRIVATE_NAME.test(part) || !/^[A-Za-z0-9_+.-]+$/.test(part))) {
    throw new TypeError("ACP source selection contains a hidden, private, or unsafe path component");
  }
  if (!SOURCE_EXTENSIONS.has(path.posix.extname(relative).toLowerCase())) {
    throw new TypeError("ACP source selection is not an allowlisted text source type");
  }
  return relative;
}

async function git(checkoutPath, args, maxBuffer = 4096) {
  const { stdout } = await execFileAsync("git", ["-C", checkoutPath, ...args], {
    encoding: "buffer", timeout: 5_000, maxBuffer,
    env: {
      PATH: "/usr/bin:/bin", LANG: "C.UTF-8", GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  return stdout;
}

function exactTreeEntry(raw, relative) {
  const lines = raw.toString("utf8").split("\0").filter(Boolean);
  if (lines.length !== 1) throw new Error("ACP source selection is absent or ambiguous in the pinned commit");
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/.exec(lines[0]);
  if (!match || match[3] !== relative) {
    throw new Error("ACP source selection is not one regular file in the pinned commit");
  }
  return match[2];
}

async function removeOwnedSnapshot(root, selected) {
  const dirs = new Set([root]);
  for (const file of selected) {
    let dir = path.dirname(path.join(root, file.relative));
    while (dir !== root) { dirs.add(dir); dir = path.dirname(dir); }
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try { await chmod(dir, 0o700); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  await rm(root, { recursive: true });
}

/**
 * Materialize only caller-curated committed text files. Filename exclusions
 * cannot prove content is non-secret; a trusted owner must curate each path.
 * The caller must prove
 * parentTaskId belongs to checkoutPath before invoking this helper, then reap
 * all agent mounts/processes before close(). Nothing here admits file tools.
 */
export async function createReadonlySourceSnapshot({ checkoutPath, expectedHead,
  parentTaskId, relativePaths } = {}) {
  if (typeof checkoutPath !== "string" || !path.isAbsolute(checkoutPath) ||
      typeof expectedHead !== "string" || !/^[0-9a-f]{40,64}$/.test(expectedHead) ||
      typeof parentTaskId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(parentTaskId) ||
      !Array.isArray(relativePaths) || relativePaths.length === 0 ||
      relativePaths.length > MAX_FILES) {
    throw new TypeError("ACP source snapshot requires exact checkout, commit, task, and bounded file selection");
  }
  if (await realpath(checkoutPath) !== checkoutPath || !(await stat(checkoutPath)).isDirectory()) {
    throw new Error("ACP source checkout is not an exact directory");
  }
  const paths = relativePaths.map(validateRelativeFile);
  if (new Set(paths).size !== paths.length) throw new TypeError("ACP source selection has duplicate paths");
  const topLevel = (await git(checkoutPath, ["rev-parse", "--show-toplevel"])).toString("utf8").trim();
  const head = (await git(checkoutPath, ["rev-parse", "HEAD"])).toString("utf8").trim();
  if (topLevel !== checkoutPath || head !== expectedHead) {
    throw new Error("ACP source checkout or HEAD changed before snapshot creation");
  }

  const selected = [];
  let totalBytes = 0;
  for (const relative of paths) {
    const entry = exactTreeEntry(await git(checkoutPath,
      ["ls-tree", "-z", expectedHead, "--", `:(literal)${relative}`], 4096), relative);
    const size = Number((await git(checkoutPath, ["cat-file", "-s", entry])).toString("utf8").trim());
    if (!Number.isSafeInteger(size) || size > MAX_FILE_BYTES || totalBytes + size > MAX_TOTAL_BYTES) {
      throw new Error("ACP source selection exceeds the file or total byte limit");
    }
    const bytes = await git(checkoutPath, ["cat-file", "blob", entry], MAX_FILE_BYTES + 1024);
    if (bytes.length !== size || bytes.includes(0)) throw new Error("ACP source selection is not an exact text blob");
    decoder.decode(bytes);
    totalBytes += size;
    selected.push({ relative, bytes, sha256: sha256(bytes) });
  }
  if ((await git(checkoutPath, ["rev-parse", "HEAD"])).toString("utf8").trim() !== expectedHead) {
    throw new Error("ACP source HEAD changed during snapshot creation");
  }

  const root = await mkdtemp(path.join(os.tmpdir(), "codex-acp-source-"));
  let complete = false;
  try {
    for (const file of selected) {
      const destination = path.join(root, file.relative);
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const handle = await open(destination,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o400);
      try { await handle.writeFile(file.bytes); }
      finally { await handle.close(); }
      await chmod(destination, 0o400);
    }
    // The mount is read-only too; local mode protects the snapshot before mount.
    const dirs = new Set([root]);
    for (const file of selected) {
      let dir = path.dirname(path.join(root, file.relative));
      while (dir !== root) { dirs.add(dir); dir = path.dirname(dir); }
    }
    for (const dir of [...dirs].sort((a, b) => b.length - a.length)) await chmod(dir, 0o500);
    complete = true;
  } finally {
    if (!complete) await removeOwnedSnapshot(root, selected);
  }
  const files = Object.freeze(selected.map(({ relative, bytes, sha256: digest }) =>
    Object.freeze({ path: relative, bytes: bytes.length, sha256: digest })));
  const sourceRevision = sha256(Buffer.from(JSON.stringify({ parentTaskId, checkoutPath,
    expectedHead, files }), "utf8"));
  let closed = false;
  return Object.freeze({ root, parentTaskId, checkoutPath, head: expectedHead,
    files, totalBytes, sourceRevision,
    async close() {
      if (closed) return;
      await removeOwnedSnapshot(root, selected);
      closed = true;
    },
  });
}
