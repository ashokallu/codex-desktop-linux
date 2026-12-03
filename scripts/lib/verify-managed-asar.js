"use strict";

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const pkg = require("./managed-asar-package.json");

const asarVersion = pkg.dependencies["@electron/asar"];
const minimumNode = pkg.engines.node.slice(2);
const recordName = "files.sha256";

function requireSupportedNode(version = process.versions.node) {
  const [major, minor] = version.split(".").map(Number);
  const [minMajor, minMinor] = minimumNode.split(".").map(Number);
  if (!(major > minMajor || (major === minMajor && minor >= minMinor))) {
    throw Error("ASAR requires Node.js " + minimumNode + " or newer, found " + version);
  }
}

function fileSha256(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (let n; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      hash.update(chunk.subarray(0, n));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

function executable(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || !(stat.mode & 0o111)) throw Error("Expected executable: " + file);
}

function toolchainDigest(root) {
  if (!fs.lstatSync(root).isDirectory()) throw Error("Expected an ASAR toolchain directory");
  const hash = createHash("sha256");
  function walk(dir, relative) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!relative && name === recordName) continue;
      const file = path.join(dir, name);
      const entry = path.join(relative, name);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        hash.update(JSON.stringify([entry, "directory"]) + "\n");
        walk(file, entry);
      } else if (stat.isFile()) {
        hash.update(JSON.stringify([entry, Boolean(stat.mode & 0o111), fileSha256(file)]) + "\n");
      } else {
        throw Error("Unexpected ASAR toolchain entry: " + entry);
      }
    }
  }
  walk(root, "");
  executable(path.join(root, "asar"));
  for (const filename of ["package.json", "package-lock.json"]) {
    if (!fs.readFileSync(path.join(root, filename))
      .equals(fs.readFileSync(path.join(__dirname, "managed-asar-" + filename)))) {
      throw Error("ASAR toolchain differs from the pinned " + filename);
    }
  }
  return hash.digest("hex");
}

function recordToolchain(root) {
  fs.writeFileSync(path.join(root, recordName), toolchainDigest(root) + "\n", { flag: "wx" });
}

function verifyToolchain(root) {
  const record = path.join(root, recordName);
  const stat = fs.lstatSync(record);
  if (!stat.isFile() || stat.size !== 65 || fs.readFileSync(record, "utf8") !== toolchainDigest(root) + "\n") {
    throw Error("ASAR toolchain integrity check failed");
  }
}

function probeToolchain(root, bundledNode) {
  verifyToolchain(root);
  executable(bundledNode);
  const version = execFileSync(path.join(root, "asar"), ["--version"], {
    encoding: "utf8",
    env: { ...process.env, PATH: path.dirname(bundledNode) + path.delimiter + (process.env.PATH || "/usr/bin:/bin") },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  }).trim();
  if (version !== "v" + asarVersion) throw Error("Expected bundled ASAR " + asarVersion);
}

function readAsarHeader(archive) {
  const fd = fs.openSync(archive, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    // ASAR starts with a Pickle containing the size of the header Pickle.
    const prefix = Buffer.alloc(16);
    if (fs.readSync(fd, prefix, 0, prefix.length, 0) !== prefix.length) {
      throw Error("Truncated ASAR header");
    }
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    if (prefix.readUInt32LE(0) !== 4 || prefix.readUInt32LE(8) !== headerSize - 4 ||
        headerSize !== 8 + Math.ceil(jsonSize / 4) * 4 ||
        headerSize > 64 * 1024 * 1024 || headerSize > fs.fstatSync(fd).size - 8) {
      throw Error("Invalid ASAR header size");
    }
    const json = Buffer.alloc(jsonSize);
    if (fs.readSync(fd, json, 0, jsonSize, 16) !== jsonSize) throw Error("Truncated ASAR header");
    return JSON.parse(json.toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

function verifyUnpackedFiles(archive) {
  const sidecar = archive + ".unpacked";
  function visit(files, dir) {
    if (!files || typeof files !== "object" || Array.isArray(files)) throw Error("Invalid ASAR directory");
    for (const [name, entry] of Object.entries(files)) {
      if (!name || name === "." || name === ".." || /[/\\\0]/.test(name) || !entry || typeof entry !== "object") {
        throw Error("Invalid ASAR entry");
      }
      const relative = path.join(dir, name);
      if ("files" in entry) {
        visit(entry.files, relative);
      } else if (entry.unpacked === true) {
        const file = path.join(sidecar, relative);
        for (let parent = path.dirname(file); parent !== path.dirname(sidecar); parent = path.dirname(parent)) {
          if (!fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
            throw Error("Missing or unsafe ASAR sidecar directory for " + relative);
          }
        }
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if ("link" in entry) {
          const target = typeof entry.link === "string" && path.normalize(entry.link);
          if (!target || path.isAbsolute(target) || target === ".." || target.startsWith("../") ||
              !stat?.isSymbolicLink() || fs.readlinkSync(file) !== path.relative(dir || ".", target)) {
            throw Error("Missing or incorrect unpacked ASAR link: " + relative);
          }
        } else if (!stat?.isFile() || stat.size !== entry.size ||
            (entry.integrity && (entry.integrity.algorithm !== "SHA256" ||
              fileSha256(file) !== entry.integrity.hash))) {
          throw Error("Missing or incorrect unpacked ASAR file: " + relative);
        }
      }
    }
  }
  visit(readAsarHeader(archive).files, "");
}

module.exports = { asarVersion, requireSupportedNode, recordToolchain, verifyToolchain, probeToolchain,
  fileSha256, verifyUnpackedFiles };

if (require.main === module) {
  try {
    const [action, first, second] = process.argv.slice(2);
    if (action === "node") requireSupportedNode();
    else if (action === "version") console.log(asarVersion);
    else if (action === "record" && first) recordToolchain(first);
    else if (action === "verify" && first) verifyToolchain(first);
    else if (action === "probe" && first && second) probeToolchain(first, second);
    else if (action === "unpacked" && first) verifyUnpackedFiles(first);
    else throw Error("Expected node, version, record DIR, verify DIR, probe DIR NODE, or unpacked ARCHIVE");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
