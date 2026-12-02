// Host CLI input only; never accept this receipt from an ACP prompt or model.
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { verifyRecordedIsolatedWorktree } from "../../linux-features/acp-task-ui/host-isolated-worktree.mjs";

const file = process.argv[2];
if (!file || !path.isAbsolute(file) || await realpath(file) !== file) throw new Error("Exact receipt path required");
const info = await lstat(file);
if (!info.isFile() || info.size > 16384 || info.uid !== process.getuid() || (info.mode & 0o077))
  throw new Error("Private host receipt required");
const receipt = JSON.parse(await readFile(file, "utf8"));
const verified = await verifyRecordedIsolatedWorktree(receipt);
if (path.relative(verified.path, file).split(path.sep)[0] !== "..")
  throw new Error("Receipt must be outside the agent clone");
process.stdout.write(verified.path + "\n");
