import { createHash } from "node:crypto";
import fs from "node:fs";
import { lstat, readFile, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";

// Same byte and entry budgets, and error class, as the system tree walker.
const MAX_PI_TREE_BYTES = 1024 * 1024 * 1024;
const MAX_PI_TREE_ENTRIES = 100000;

// An unpinned runtime is trustworthy only if its entire tree and path cannot
// be replaced or modified by an unprivileged user. Symlinks must stay inside
// the tree; special files and oversized trees are refused.
export function isImmutableRuntimeTree(root, { ownerUid = 0, checkAncestors = true } = {}) {
  try {
    if (!path.isAbsolute(root) || fs.realpathSync(root) !== root) return false;
    if (!Number.isSafeInteger(ownerUid) || ownerUid < 0) return false;
    if (checkAncestors) {
      for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
        const info = fs.lstatSync(dir);
        if (!info.isDirectory() || info.uid !== ownerUid || (info.mode & 0o022) !== 0) return false;
        if (dir === path.dirname(dir)) break;
      }
    }
    const pending = [root];
    let count = 0;
    while (pending.length) {
      if (++count > MAX_PI_TREE_ENTRIES) return false;
      const entry = pending.pop();
      const info = fs.lstatSync(entry);
      if (info.uid !== ownerUid) return false;
      if (info.isSymbolicLink()) {
        const target = fs.realpathSync(entry);
        if (target !== root && !target.startsWith(root + path.sep)) return false;
      } else if ((info.mode & 0o022) !== 0) return false;
      else if (info.isDirectory()) {
        for (const name of fs.readdirSync(entry)) pending.push(path.join(entry, name));
      } else if (!info.isFile()) return false;
    }
    return fs.lstatSync(root).isDirectory();
  } catch {
    return false;
  }
}

// Pin the *whole* installed adapter and Pi CLI closures, not just their
// entrypoints. A mutable transitive dependency otherwise bypasses version
// matching while still executing inside the child sandbox.
export async function piTreeDigest(root, { maxBytes = MAX_PI_TREE_BYTES, maxEntries = MAX_PI_TREE_ENTRIES } = {}) {
  // A budget that cannot bound the walk is refused, not read as unlimited.
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !Number.isSafeInteger(maxEntries) || maxEntries < 0) {
    throw new Error("SYSTEM_TREE_BUDGET_INVALID");
  }
  const exactRoot = await realpath(root);
  if (exactRoot !== root) throw new Error("Pi dependency root is a symlink");
  const hash = createHash("sha256");
  // Read a small bounded batch concurrently, then hash in traversal order.
  // This preserves the existing closure digest while avoiding a separate
  // thread-pool round trip for every file in large dependency trees.
  let batch = [];
  // Every entry's identity is taken when the walk reaches it and checked again
  // after the walk, so a file rewritten while later files are read cannot pass as
  // the tree that was digested. The digest bytes themselves are unchanged.
  const seen = [];
  let totalBytes = 0;
  const identity = info => [info.dev, info.ino, info.size, info.mode, info.mtimeMs, info.ctimeMs].join(":");
  async function flush() {
    const results = await Promise.all(batch.map(async entry => {
      if (entry.type === "F") return readFile(entry.file);
      if (entry.type === "L") {
        // The link text is what the digest pins, so every hop it takes must stay in
        // the tree: its lexical target, the parent chain of that target, and the
        // final target. Checking only the final target lets a relay outside the
        // tree return the walk to an in-tree file that the digest never changes with.
        const link = await readlink(entry.file);
        const lexical = path.resolve(path.dirname(entry.file), link);
        const inside = candidate => candidate === root || candidate.startsWith(root + path.sep);
        // The root has no parent inside the tree, so a link that names the root is
        // checked by its final target alone.
        if (!inside(lexical) || (lexical !== root && !inside(await realpath(path.dirname(lexical)))) ||
          !inside(await realpath(entry.file)))
          throw new Error("SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT");
        return link;
      }
      return null;
    }));
    for (let i = 0; i < batch.length; i++) {
      const entry = batch[i];
      hash.update(`${entry.type}\0${entry.relative}\0`);
      if (entry.type === "F") { hash.update(results[i]); hash.update("\0"); }
      else if (entry.type === "L") hash.update(`${results[i]}\0`);
    }
    batch = [];
  }
  async function visit(relative) {
    const entries = await readdir(path.join(root, relative), { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const next = path.join(relative, entry.name);
      const file = path.join(root, next);
      const type = entry.isDirectory() ? "D" : entry.isFile() ? "F" : entry.isSymbolicLink() ? "L" : null;
      if (type === null) throw new Error("Pi dependency tree contains an unsupported entry");
      if (seen.length >= maxEntries) throw new Error("SYSTEM_TREE_TOO_LARGE");
      batch.push({ type, relative: next, file });
      const info = await lstat(file);
      if (type === "F" && (totalBytes += info.size) > maxBytes) throw new Error("SYSTEM_TREE_TOO_LARGE");
      seen.push({ file, info });
      if (batch.length === 4) await flush();
      if (type === "D") await visit(next);
    }
  }
  await visit("");
  await flush();
  for (const { file, info } of seen) {
    if (identity(await lstat(file)) !== identity(info)) throw new Error("Pi dependency tree changed while it was read");
  }
  return hash.digest("hex");
}
