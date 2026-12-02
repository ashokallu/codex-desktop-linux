"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");

const command = (file, args, cwd) => execFileSync(file, args, {
  cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 120_000,
}).trim();
function hash(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(fd).isFile()) throw Error("BUILD_FOOTPRINT_FILE_UNSAFE");
    const digest = createHash("sha256"), buffer = Buffer.allocUnsafe(256 * 1024);
    for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null));) digest.update(buffer.subarray(0, n));
    return digest.digest("hex");
  } finally { fs.closeSync(fd); }
}
const rounded = n => Math.ceil(n / 4096) * 4096;

// Parse the data archive without extraction or execution of maintainer scripts.
// tarfile accounts for GNU/PAX metadata rather than parsing human-readable tar output.
const archiveScan = String.raw`
import json, subprocess, sys, tarfile
p = subprocess.Popen(["dpkg-deb", "--fsys-tarfile", sys.argv[1]], stdout=subprocess.PIPE)
try:
    size = count = asar = 0
    archive_paths = {
        "usr/lib/chatgpt/resources/app.asar",
        "usr/lib/chatgpt/resources/webview.asar",
    }
    seen = set()
    with tarfile.open(fileobj=p.stdout, mode="r|") as archive:
        for member in archive:
            if not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
                raise ValueError("unsupported data archive member")
            count += 1
            size += 4096 + ((member.size + 4095) // 4096) * 4096
            name = member.name.removeprefix("./")
            if name in archive_paths:
                if name in seen or not member.isfile() or member.size <= 0:
                    raise ValueError("ambiguous ASAR")
                seen.add(name)
                asar += ((member.size + 4095) // 4096) * 4096
    while p.stdout.read(262144):
        pass
    if p.wait() != 0 or "usr/lib/chatgpt/resources/app.asar" not in seen:
        raise ValueError("incomplete data archive")
    print(json.dumps({"bytes": size, "inodes": count, "asarBytes": asar}))
finally:
    p.stdout.close()
    if p.poll() is None:
        p.terminate()
        p.wait()
`;

function captureFootprint({ repo, upstreamDeb, upstreamSha256, featureConfig, prebuiltRoot }) {
  for (const file of [repo, upstreamDeb, featureConfig, prebuiltRoot])
    if (!path.isAbsolute(file) || fs.realpathSync(file) !== file) throw Error("BUILD_FOOTPRINT_PATH_UNSAFE");
  if (command("git", ["status", "--porcelain=v1"], repo)) throw Error("BUILD_CLEAN_COMMIT_REQUIRED");
  if (hash(upstreamDeb) !== upstreamSha256) throw Error("BUILD_FOOTPRINT_PACKAGE_CHANGED");
  const archive = JSON.parse(command("python3", ["-c", archiveScan, upstreamDeb]));
  if (![archive.bytes, archive.inodes, archive.asarBytes].every(n => Number.isSafeInteger(n) && n > 0))
    throw Error("BUILD_FOOTPRINT_ARCHIVE_INVALID");
  const tracked = command("git", ["ls-files", "-z"], repo).split("\0").filter(Boolean);
  let sourceBytes = 0;
  const directories = new Set();
  for (const name of tracked) {
    const st = fs.lstatSync(path.join(repo, name));
    if (!st.isFile() && !st.isSymbolicLink()) throw Error("BUILD_FOOTPRINT_SOURCE_UNSAFE");
    sourceBytes += rounded(st.size) + 4096;
    for (let dir = path.dirname(name); dir !== "."; dir = path.dirname(dir)) directories.add(dir);
  }
  sourceBytes += directories.size * 4096;
  const builderBytes = Number(command("du", ["-s", "-B1", prebuiltRoot]).split(/\s/)[0]);
  const builderInodes = Number(command("du", ["--inodes", "-s", prebuiltRoot]).split(/\s/)[0]);
  // The entire verified data payload, tracked source and prebuilt builder are
  // deliberately larger than the staged app subset. No compression is assumed.
  const appBytes = archive.bytes + sourceBytes + builderBytes + 64 * 1024 * 1024;
  const appInodes = archive.inodes + tracked.length + directories.size + builderInodes + 1024;
  const packageBytes = appBytes + builderBytes + sourceBytes;
  if (![builderBytes, builderInodes, sourceBytes, appBytes, appInodes, packageBytes].every(n => Number.isSafeInteger(n) && n > 0))
    throw Error("BUILD_FOOTPRINT_OVERFLOW");
  if (hash(upstreamDeb) !== upstreamSha256) throw Error("BUILD_FOOTPRINT_PACKAGE_CHANGED");
  return { schemaVersion: 1, kind: "signed-data-archive-bound", repo, upstreamDeb, upstreamSha256,
    sourceCommit: command("git", ["rev-parse", "HEAD"], repo), featureConfig, featureSha256: hash(featureConfig),
    prebuiltRoot, archive, sourceBytes, builderBytes, builderInodes, appBytes, appInodes, packageBytes };
}
function readFootprint(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 16384) throw Error("BUILD_FOOTPRINT_MANIFEST_UNSAFE");
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  if (value.schemaVersion !== 1 || value.kind !== "signed-data-archive-bound" ||
      JSON.stringify(captureFootprint(value)) !== JSON.stringify(value)) throw Error("BUILD_FOOTPRINT_CHANGED");
  return value;
}
module.exports = { captureFootprint, readFootprint };
